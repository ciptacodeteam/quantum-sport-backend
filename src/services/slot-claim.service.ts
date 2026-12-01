import { branchContext } from '@/lib/branch-context'
import { rollingBookingWindowWhere } from '@/lib/rolling-booking-window'
import { BadRequestException } from '@/exceptions'
import type { Prisma, SlotType } from '@prisma/client'
import { lockStaffSlots } from './staff-slot-claim.service'

type Tx = Prisma.TransactionClient

/**
 * Atomically claim slots by flipping isAvailable true → false.
 * Concurrent checkouts cannot both succeed for the same slots.
 */
export async function claimSlotsAtomically(
  tx: Tx,
  {
    slotIds,
    type,
    startsAfter,
    windowAt,
    allowOutsideWindow = false,
    unavailableMessage = 'One or more slots not found or unavailable',
  }: {
    slotIds: string[]
    type: SlotType
    startsAfter?: Date
    windowAt?: Date
    /** Trusted recurring scheduler only; regular checkout enforces the authenticated role horizon. */
    allowOutsideWindow?: boolean
    unavailableMessage?: string
  },
): Promise<void> {
  if (slotIds.length === 0) {
    return
  }

  const uniqueSlotIds = Array.from(new Set(slotIds))
  if (type === 'COACH' || type === 'BALLBOY')
    await lockStaffSlots(tx, uniqueSlotIds, type)
  const claimed = await tx.slot.updateMany({
    where: {
      id: { in: uniqueSlotIds },
      type,
      isAvailable: true,
      ...(type === 'COURT'
        ? {
            ...(allowOutsideWindow
              ? { scheduleClosed: false }
              : rollingBookingWindowWhere(
                  windowAt,
                  branchContext.getStore()?.staffRole,
                )),
            bookingDetails: {
              none: { booking: { status: { not: 'CANCELLED' } } },
            },
          }
        : { scheduleClosed: false }),
      ...(startsAfter ? { startAt: { gt: startsAfter } } : {}),
    },
    data: {
      isAvailable: false,
    },
  })

  if (claimed.count !== uniqueSlotIds.length) {
    throw new BadRequestException(unavailableMessage)
  }
}

/**
 * Release slots held by a booking that is being rebuilt/cleared.
 */
export async function releaseSlotsByIds(
  tx: Tx,
  slotIds: string[],
): Promise<void> {
  const uniqueSlotIds = Array.from(new Set(slotIds.filter(Boolean)))
  if (uniqueSlotIds.length === 0) {
    return
  }

  await tx.slot.updateMany({
    where: { id: { in: uniqueSlotIds } },
    data: { isAvailable: true },
  })
}
