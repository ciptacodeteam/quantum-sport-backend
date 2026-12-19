import { BadRequestException, NotFoundException } from '@/exceptions'
import { db } from '@/lib/prisma'
import { clubNowAsWallDate } from '@/lib/club-time'
import { recordAdditionalCharge } from './reschedule-charge.service'
import { lockCustomerWallet } from './membership-renewal.service'
import { restoreMembershipSessionsForCancelledBooking } from './membership-booking.service'

/** Convert an already played booking without changing its historical invoice. */
export async function convertMembershipToRegular(
  bookingId: string,
  actorId: string,
) {
  const identity = await db.booking.findFirst({
    where: { id: bookingId },
    select: { userId: true },
  })
  if (!identity?.userId) throw new NotFoundException('Booking tidak ditemukan.')
  return db.$transaction(async (tx) => {
    await lockCustomerWallet(tx, identity.userId!)
    await tx.$queryRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`
    const booking = await tx.booking.findFirst({
      where: { id: bookingId, userId: identity.userId },
      include: { details: { include: { slot: true } }, invoice: true },
    })
    if (!booking) throw new NotFoundException('Booking tidak ditemukan.')
    if (
      booking.status !== 'CONFIRMED' ||
      booking.purpose !== 'REGULAR' ||
      !booking.membershipUserId ||
      booking.membershipSessionsUsed <= 0 ||
      booking.invoice?.status !== 'PAID'
    )
      throw new BadRequestException(
        'Booking bukan membership lunas dengan kuota terpakai, atau sudah dikoreksi.',
      )
    if (
      !booking.details.length ||
      booking.details.some((detail) => detail.slot.endAt > clubNowAsWallDate())
    )
      throw new BadRequestException(
        'Koreksi hanya tersedia setelah seluruh jadwal lapangan selesai.',
      )
    const restored = await restoreMembershipSessionsForCancelledBooking(
      tx,
      booking,
    )
    if (restored !== booking.membershipSessionsUsed)
      throw new BadRequestException(
        'Kuota tidak dapat dikembalikan seluruhnya. Periksa riwayat membership customer.',
      )
    const audit = `[MEMBERSHIP_CORRECTION] ${JSON.stringify({ actorId, at: new Date().toISOString(), membershipUserId: booking.membershipUserId, sessions: restored, invoiceId: booking.invoice.id })}`
    await tx.booking.update({
      where: { id: bookingId },
      data: {
        cashierId: booking.cashierId ?? actorId,
        membershipUserId: null,
        membershipSessionsUsed: 0,
        adminNote: [booking.adminNote, audit].filter(Boolean).join('\n'),
      },
    })
    return { bookingId, restoredSessions: restored }
  })
}

export async function recordCorrectionPayment(
  bookingId: string,
  actorId: string,
  input: { amount: number; paidAt: Date; paymentMethodId: string },
) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`
    const booking = await tx.booking.findFirst({
      where: { id: bookingId },
      include: { invoice: true },
    })
    if (!booking) throw new NotFoundException('Booking tidak ditemukan.')
    if (
      booking.status !== 'CONFIRMED' ||
      booking.purpose !== 'REGULAR' ||
      booking.membershipUserId ||
      booking.invoice?.status !== 'PAID' ||
      !/^\[MEMBERSHIP_CORRECTION\] /m.test(booking.adminNote ?? '')
    )
      throw new BadRequestException(
        'Booking tidak memenuhi syarat pembayaran koreksi.',
      )
    if (
      await tx.payment.findUnique({
        where: { externalRef: 'membership-correction:' + bookingId },
      })
    )
      throw new BadRequestException('Pembayaran lapangan sudah tercatat.')
    return recordAdditionalCharge(
      tx,
      {
        source: 'MEMBERSHIP_CORRECTION',
        courtBookingId: bookingId,
        courtAmount: input.amount,
        services: [],
      },
      {
        branchId: booking.branchId,
        userId: booking.userId,
        actorId,
        paymentMethodId: input.paymentMethodId,
        paidAt: input.paidAt,
      },
    )
  })
}
