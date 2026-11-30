import { membershipAtPurchase } from '@/lib/membership-purchase'
import { selectRecurringMembership } from '@/lib/recurring-membership-selection'
import { isSlotAllowedForMembershipType } from '@/lib/membership-hours'
import { getTariffPeriods } from './tariff-policy.service'
import {
  lockCustomerWallet,
  settleCustomerMembershipDebt,
  withCustomerWallet,
} from './membership-renewal.service'
import { clubNowAsWallDate } from '@/lib/club-time'
import { db } from '@/lib/prisma'
import { withBranchContext } from '@/lib/branch-context'
import { calculateMembershipSessionsForCourtSlots } from './membership-booking.service'

/** One ledger entry per slot makes retries and concurrent workers charge exactly once. */
export async function chargeDueRecurringMembershipSessions(now = new Date()) {
  const nowWall = clubNowAsWallDate(now)
  const due = await db.bookingDetail.findMany({
    where: {
      membershipDebits: { none: {} },
      slot: { startAt: { lte: nowWall } },
      booking: {
        status: 'CONFIRMED',
        membershipUserId: { not: null },
        recurringOccurrences: { some: {} },
      },
    },
    orderBy: [{ slot: { startAt: 'asc' } }, { id: 'asc' }],
    select: {
      id: true,
      bookingId: true,
      booking: { select: { branchId: true, userId: true } },
    },
  })
  for (const candidate of due) {
    await withBranchContext(
      {
        branchId: candidate.booking.branchId,
        isAdmin: true,
        isSuperAdmin: true,
      },
      () =>
        db.$transaction(async (tx) => {
          if (!candidate.booking.userId) return
          await lockCustomerWallet(tx, candidate.booking.userId)
          // Cancellation also updates this row; whichever gets the lock first wins.
          await tx.$queryRaw`SELECT id FROM bookings WHERE id = ${candidate.bookingId} FOR UPDATE`
          const detail = await tx.bookingDetail.findUnique({
            where: { id: candidate.id },
            include: {
              membershipDebits: true,
              slot: true,
              booking: {
                include: {
                  recurringOccurrences: {
                    take: 1,
                    include: {
                      series: { select: { id: true, membershipUserId: true } },
                    },
                  },
                },
              },
            },
          })
          if (
            !detail ||
            detail.membershipDebits.length > 0 ||
            detail.booking.status !== 'CONFIRMED' ||
            detail.booking.recurringOccurrences.length === 0 ||
            !detail.booking.membershipUserId ||
            !detail.booking.userId ||
            detail.slot.startAt > nowWall
          )
            return
          const sessions = calculateMembershipSessionsForCourtSlots([
            detail.slot,
          ])
          if (!sessions) return
          const sourceMembershipUserId =
            detail.booking.recurringOccurrences[0]?.series.membershipUserId ??
            detail.booking.membershipUserId
          const source = await withCustomerWallet(() =>
            tx.membershipUser.findUnique({
              where: { id: sourceMembershipUserId },
              include: {
                membership: true,
                invoice: { select: { status: true, paidAt: true } },
              },
            }),
          )
          if (!source || source.isSuspended) return
          const packs = await withCustomerWallet(() =>
            tx.membershipUser.findMany({
              where: {
                userId: detail.booking.userId!,
                membership: { sport: source.membership.sport },
                invoice: { status: 'PAID' },
              },
              include: {
                membership: true,
                invoice: { select: { status: true, paidAt: true } },
              },
            }),
          )
          const rules = await getTariffPeriods(tx)
          const payer = selectRecurringMembership(
            packs,
            sourceMembershipUserId,
            now,
            (pack) =>
              isSlotAllowedForMembershipType(
                membershipAtPurchase(pack).membership.type,
                detail.slot.startAt,
                {
                  rules,
                  branchId: detail.slot.branchId,
                  sport: source.membership.sport,
                  endAt: detail.slot.endAt,
                },
              ),
          )
          if (!payer) return
          const membershipUserId = payer.id
          const series = detail.booking.recurringOccurrences[0]?.series
          if (series && series.membershipUserId !== membershipUserId)
            await withCustomerWallet(() =>
              tx.recurringBooking.update({
                where: { id: series.id },
                data: { membershipUserId },
              }),
            )
          await withCustomerWallet(() =>
            tx.membershipSessionDebit.create({
              data: {
                branchId: detail.booking.branchId,
                detailId: detail.id,
                membershipUserId,
                sessions,
                chargedAt: now,
              },
            }),
          )
          // Negative balances and an elapsed membership endDate do not stop an existing rule.
          await withCustomerWallet(() =>
            tx.membershipUser.update({
              where: { id: membershipUserId },
              data: { remainingSessions: { decrement: sessions } },
            }),
          )
          await settleCustomerMembershipDebt(tx, detail.booking.userId, now)
          await tx.booking.update({
            where: { id: detail.bookingId },
            data: { membershipSessionsUsed: { increment: sessions } },
          })
        }),
    )
  }
  return due.length
}
