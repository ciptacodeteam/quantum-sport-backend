import { expect, it } from 'vitest'
import { correctedCourtPrices } from './corrected-booking-pricing.service'

it('applies the applicable peak coach discount to the matching court only', () => {
  const slot = {
    id: 'slot',
    branchId: 'cemara',
    startAt: new Date('2026-12-03T18:00:00Z'),
    endAt: new Date('2026-12-03T19:00:00Z'),
  }
  const booking = {
    details: [
      {
        slotId: 'slot',
        slot,
        court: { sport: 'TENNIS' },
        price: 250000,
        discountPrice: 0,
      },
    ],
    coaches: [{ slot, status: 'CONFIRMED', inHouseUsage: null }],
  }
  const rules = [
    {
      branchId: 'cemara',
      sport: 'TENNIS' as const,
      effectiveFrom: '2026-11-01',
      happyStart: 6,
      happyEnd: 15,
      peakStart: 15,
      peakEnd: 24,
      happyCoachDiscount: 50000,
      peakCoachDiscount: 100000,
    },
  ]
  expect(correctedCourtPrices(booking, rules).get('slot')).toBe(150000)
  booking.coaches[0].status = 'CANCELLED'
  expect(correctedCourtPrices(booking, rules).get('slot')).toBe(250000)
})
