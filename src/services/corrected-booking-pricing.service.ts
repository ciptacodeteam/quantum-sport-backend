import { getCourtCoachBundleDiscountByCourtSlot } from './booking-bundle-discount.service'
import type { TariffRule } from '@/lib/tariff-period'

// These are estimates: a membership checkout did not snapshot a regular coaching tariff.
export function correctedCourtPrices(booking: any, rules: TariffRule[]) {
  const courts = booking.details.map((detail: any) => ({
    ...detail.slot,
    court: detail.court,
  }))
  const coaches = booking.coaches
    .filter((coach: any) => coach.status !== 'CANCELLED' && !coach.inHouseUsage)
    .map((coach: any) => coach.slot)
    .filter(Boolean)
  const discounts = getCourtCoachBundleDiscountByCourtSlot(
    courts,
    coaches,
    rules,
  )
  return new Map<string, number>(
    booking.details.map((detail: any) => {
      const base =
        detail.discountPrice > 0 ? detail.discountPrice : detail.price
      return [
        detail.slotId,
        Math.max(0, base - (discounts.get(detail.slotId) ?? 0)),
      ]
    }),
  )
}
