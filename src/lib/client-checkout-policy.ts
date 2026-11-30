import { BadRequestException } from '@/exceptions'

export function assertClientCheckoutAddOnsAllowed(selection: {
  coachSlots?: unknown[]
  ballboySlots?: unknown[]
  inventories?: unknown[]
  recurringBooking?: unknown
}) {
  if (selection.recurringBooking !== undefined)
    throw new BadRequestException(
      'Booking rutin hanya dapat dibuat melalui admin.',
    )
  if (
    [selection.coachSlots, selection.inventories].some(
      (items) => items && items.length > 0,
    )
  ) {
    throw new BadRequestException(
      'Coach dan perlengkapan hanya dapat dipesan melalui admin.',
    )
  }
}
