import { PrismaClient } from '@prisma/client'

const args = process.argv.slice(2)
const targets = args.filter((arg) => arg.startsWith('--target-branch='))
const targetBranch = targets[0]?.slice('--target-branch='.length)
const ids = args.filter(
  (arg) => arg !== '--apply' && !arg.startsWith('--target-branch='),
)
if (
  targets.length !== 1 ||
  !targetBranch ||
  !ids.length ||
  ids.some((id) => id.startsWith('-'))
) {
  console.error(
    'Gunakan: bun scripts/repair-internal-booking-branch.ts --target-branch=ID_CABANG BOOKING_ID [BOOKING_ID...] [--apply]',
  )
  process.exit(1)
}
const db = new PrismaClient()

try {
  for (const id of [...new Set(ids)]) {
    const result = await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM bookings WHERE id = ${id} FOR UPDATE`
        const booking = await tx.booking.findUnique({
          where: { id },
          include: {
            details: {
              include: {
                slot: {
                  include: {
                    court: true,
                    bookingDetails: {
                      include: {
                        booking: { select: { id: true, status: true } },
                      },
                    },
                  },
                },
              },
            },
            invoice: true,
            coaches: { select: { id: true } },
            ballboys: { select: { id: true } },
            inventories: { select: { id: true } },
            serviceBookings: { select: { id: true } },
          },
        })
        if (!booking) throw new Error(`${id}: booking tidak ditemukan`)
        if (
          booking.purpose === 'REGULAR' ||
          booking.status !== 'CONFIRMED' ||
          booking.invoice ||
          booking.coaches.length ||
          booking.ballboys.length ||
          booking.inventories.length ||
          booking.serviceBookings.length ||
          booking.serviceForBookingId
        )
          throw new Error(
            `${id}: booking memiliki pembayaran, layanan, atau status yang memerlukan pemeriksaan manual`,
          )
        if (!booking.details.length) throw new Error(`${id}: tidak ada slot`)
        if (
          booking.details.some(
            ({ courtId, slot }) =>
              !slot.court ||
              slot.type !== 'COURT' ||
              slot.branchId !== targetBranch ||
              slot.court.branchId !== targetBranch ||
              slot.courtId !== courtId,
          )
        )
          throw new Error(
            `${id}: cabang atau hubungan slot dan lapangan tidak sesuai`,
          )
        if (
          booking.details.some(({ slot }) =>
            slot.bookingDetails.some(
              (detail) =>
                detail.booking.id !== id &&
                detail.booking.status !== 'CANCELLED',
            ),
          )
        )
          throw new Error(`${id}: ada booking aktif lain pada slot yang sama`)
        if (booking.details.some(({ slot }) => slot.isAvailable))
          throw new Error(
            `${id}: ada slot yang tidak terkunci, periksa manual sebelum memperbaiki`,
          )
        const plan = {
          id,
          fromBranch: booking.branchId,
          toBranch: targetBranch,
          slots: booking.details.length,
          applied: false,
        }
        if (args.includes('--apply') && booking.branchId !== targetBranch) {
          await tx.booking.update({
            where: { id },
            data: { branchId: targetBranch },
          })
          plan.applied = true
        }
        return plan
      },
      { isolationLevel: 'Serializable' },
    )
    console.log(JSON.stringify(result))
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Perbaikan gagal')
  process.exitCode = 1
} finally {
  await db.$disconnect()
}
