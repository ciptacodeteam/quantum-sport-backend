import type { Prisma } from '@prisma/client'
import { BadRequestException } from '@/exceptions'
import { generateInvoiceNumber } from '@/lib/utils'
import type { RescheduleCharge } from '@/lib/reschedule-charge'

/** Record a new receipt; never change the amount or payment date of the original invoice. */
export async function recordAdditionalCharge(
  tx: Prisma.TransactionClient,
  charge:
    | RescheduleCharge
    | {
        source: 'MEMBERSHIP_CORRECTION'
        courtBookingId: string
        courtAmount: number
        services: []
      },
  input: {
    branchId: string
    userId: string | null
    actorId: string
    paymentMethodId?: string
    paidAt?: Date
  },
) {
  const total =
    charge.courtAmount +
    charge.services.reduce((sum, line) => sum + line.amount, 0)
  if (!total) return null
  if (!input.userId || !input.paymentMethodId)
    throw new BadRequestException(
      'Pilih metode pembayaran untuk pembayaran tambahan.',
    )
  await tx.$queryRaw`SELECT id FROM payment_methods WHERE id = ${input.paymentMethodId} FOR SHARE`
  const method = await tx.paymentMethod.findFirst({
    where: {
      id: input.paymentMethodId,
      isActive: true,
      OR: [
        { isOffline: true },
        {
          channel: {
            in: ['CASH', 'EDC', 'QRIS_STATIC', 'BANK_TRANSFER_MANUAL'],
          },
        },
      ],
    },
  })
  if (
    !method ||
    !method.isActive ||
    !(
      method.isOffline ||
      ['CASH', 'EDC', 'QRIS_STATIC', 'BANK_TRANSFER_MANUAL'].includes(
        method.channel ?? '',
      )
    )
  )
    throw new BadRequestException('Metode pembayaran harus aktif dan offline.')
  const now = new Date()
  const correction = charge.source === 'MEMBERSHIP_CORRECTION'
  const paidAt = input.paidAt ?? now
  const booking = await tx.booking.create({
    data: {
      branchId: input.branchId,
      userId: input.userId,
      cashierId: input.actorId,
      serviceForBookingId: charge.courtBookingId,
      status: 'CONFIRMED',
      totalPrice: total,
      courtNormalPrice: charge.courtAmount,
      courtDiscountPrice: charge.courtAmount,
      adminNote: correction
        ? 'Pembayaran lapangan setelah koreksi membership.'
        : 'Tambahan biaya reschedule lapangan dan layanan.',
    },
  })
  const payment = await tx.payment.create({
    data: {
      paymentMethodId: method.id,
      status: 'PAID',
      amount: total,
      fees: 0,
      paidAt,
      externalRef: correction
        ? 'membership-correction:' + charge.courtBookingId
        : undefined,
      meta: { ...charge, receivedBy: input.actorId, methodName: method.name },
    },
  })
  return tx.invoice.create({
    data: {
      branchId: input.branchId,
      bookingId: booking.id,
      userId: input.userId,
      number: await generateInvoiceNumber(),
      paymentId: payment.id,
      subtotal: total,
      total,
      processingFee: 0,
      status: 'PAID',
      paidAt,
      issuedAt: now,
      dueDate: now,
    },
  })
}
