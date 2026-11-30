import { membershipAtPurchase } from '@/lib/membership-purchase'
import { db } from '@/lib/prisma'

type PackageState = {
  startDate: Date
  endDate: Date
  remainingSessions: number
  isExpired: boolean
  isSuspended: boolean
  invoice?: { status: string } | null
}
export function getTrackedPackageStatus(pack: PackageState, now = new Date()) {
  if (pack.invoice && pack.invoice.status !== 'PAID') {
    return ['PENDING', 'HOLD', 'AWAITING_CONFIRMATION'].includes(
      pack.invoice.status,
    )
      ? 'PENDING'
      : 'PAYMENT_FAILED'
  }
  if (pack.endDate <= now) return 'EXPIRED'
  if (pack.isSuspended) return 'SUSPENDED'
  if (pack.remainingSessions <= 0) return 'EXHAUSTED'
  if (pack.isExpired) return 'EXPIRED'
  if (pack.startDate > now) return 'UPCOMING'
  return 'ACTIVE'
}

/** Shared wallet tracking for the customer and admin views. */
export async function getMembershipTracking(
  userId: string,
  packageId?: string,
) {
  const packages = await db.membershipUser.findMany({
    where: {
      userId,
      ...(packageId ? { id: packageId } : {}),
      invoice: { status: 'PAID' },
    },
    orderBy: { createdAt: 'desc' },
    select: {
      purchasedSessions: true,
      purchasedDuration: true,
      purchasedType: true,
      id: true,
      startDate: true,
      endDate: true,
      remainingSessions: true,
      debtSettledSessions: true,
      debtsTransferred: {
        select: { sessions: true, restoredSessions: true },
      },
      sessionDebits: {
        where: { reversedAt: null },
        select: {
          sessions: true,
          detail: {
            select: {
              court: { select: { id: true, name: true } },
              slot: {
                select: {
                  courtId: true,
                  startAt: true,
                  endAt: true,
                  court: { select: { id: true, name: true } },
                },
              },
              booking: {
                select: {
                  id: true,
                  status: true,
                  createdAt: true,
                  branch: { select: { id: true, name: true, address: true } },
                  invoice: { select: { number: true } },
                },
              },
            },
          },
        },
      },
      isExpired: true,
      isSuspended: true,
      membership: {
        select: {
          name: true,
          sport: true,
          type: true,
          sessions: true,
          duration: true,
        },
      },
      invoice: { select: { number: true, status: true } },
      usedBookings: {
        where: {
          membershipSessionsUsed: { gt: 0 },
          recurringOccurrences: { none: {} },
          details: { none: { membershipDebits: { some: {} } } },
        },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          status: true,
          membershipSessionsUsed: true,
          createdAt: true,
          cancelledAt: true,
          branch: { select: { id: true, name: true, address: true } },
          invoice: { select: { number: true, status: true } },
          details: {
            select: {
              court: { select: { id: true, name: true } },
              slot: {
                select: {
                  courtId: true,
                  startAt: true,
                  endAt: true,
                  court: { select: { id: true, name: true } },
                },
              },
            },
          },
        },
      },
    },
  })
  const now = new Date()
  return {
    packages: packages
      .filter((pack) => pack.invoice?.status === 'PAID')
      .map((pack) => {
        const normalUsage = pack.usedBookings.map((booking) => ({
          id: booking.id,
          status: booking.status,
          hours: booking.membershipSessionsUsed,
          createdAt: booking.createdAt,
          invoiceNumber: booking.invoice?.number ?? null,
          branch: booking.branch,
          details: booking.details,
        }))
        const recurringUsage = new Map<string, (typeof normalUsage)[number]>()
        for (const debit of pack.sessionDebits ?? []) {
          const booking = debit.detail.booking
          const entry = recurringUsage.get(booking.id) ?? {
            id: booking.id,
            status: booking.status,
            hours: 0,
            createdAt: booking.createdAt,
            invoiceNumber: booking.invoice?.number ?? null,
            branch: booking.branch,
            details: [],
          }
          entry.hours += debit.sessions
          entry.details.push({
            court: debit.detail.court,
            slot: debit.detail.slot,
          })
          recurringUsage.set(booking.id, entry)
        }
        const usage = [...normalUsage, ...recurringUsage.values()]
        return {
          id: pack.id,
          name: pack.membership.name,
          sport: pack.membership.sport,
          type: membershipAtPurchase(pack).membership.type,
          status: getTrackedPackageStatus(pack, now),
          totalHours: membershipAtPurchase(pack).membership.sessions,
          remainingHours: pack.remainingSessions,
          debtSettledHours: pack.debtSettledSessions ?? 0,
          debtTransferredHours: (pack.debtsTransferred ?? []).reduce(
            (sum, debt) => sum + debt.sessions - debt.restoredSessions,
            0,
          ),
          usedHours: usage
            .filter((booking) => booking.status === 'CONFIRMED')
            .reduce((sum, booking) => sum + booking.hours, 0),
          heldHours: usage
            .filter((booking) => booking.status === 'HOLD')
            .reduce((sum, booking) => sum + booking.hours, 0),
          startDate: pack.startDate,
          endDate: pack.endDate,
          remainingDays: Math.max(
            0,
            Math.ceil((pack.endDate.getTime() - now.getTime()) / 86400000),
          ),
          purchaseInvoice: pack.invoice,
          usage,
        }
      }),
  }
}
