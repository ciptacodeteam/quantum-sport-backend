import { expect, it } from 'vitest'
import { courtBookingRange } from './court-booking-range'
const now = new Date('2026-10-31T03:00:00Z')
it('clamps a one-month rolling window at the inclusive Jakarta calendar-month boundary', () => {
  expect(
    courtBookingRange([{ bookingWindowMonths: 1, slot: [] }], now),
  ).toEqual({ startDate: '2026-10-31', endDate: '2026-11-30', months: 1 })
})
it('does not silently extend configured windows by three months for unpublished manual courts', () => {
  expect(
    courtBookingRange(
      [
        { bookingWindowMonths: 1, slot: [] },
        { bookingWindowMonths: null, slot: [] },
      ],
      now,
    ).endDate,
  ).toBe('2026-11-30')
})
it('bounds manual schedules by their published final slot and uses the longest actual court window', () => {
  expect(
    courtBookingRange(
      [
        {
          bookingWindowMonths: null,
          slot: [{ startAt: new Date('2026-11-10T16:00:00Z') }],
        },
        { bookingWindowMonths: 1, slot: [] },
      ],
      now,
    ).endDate,
  ).toBe('2026-11-30')
  expect(
    courtBookingRange(
      [
        {
          bookingWindowMonths: null,
          slot: [{ startAt: new Date('2026-11-10T16:00:00Z') }],
        },
      ],
      now,
    ).endDate,
  ).toBe('2026-11-10')
})
it('does not invent future capacity when there are no active courts', () => {
  expect(courtBookingRange([], now).endDate).toBe('2026-10-31')
})

it('keeps the public calendar short while extending staff calendars', () => {
  const courts = [
    { bookingWindowMonths: 1, adminBookingWindowMonths: 3, slot: [] },
  ]
  const now = new Date('2026-12-01T03:00:00Z')
  expect(courtBookingRange(courts, now).endDate).toBe('2027-01-01')
  for (const role of ['SUPER_ADMIN', 'CASHIER']) {
    expect(courtBookingRange(courts, now, role)).toMatchObject({
      months: 3,
      endDate: '2027-03-01',
    })
  }
  expect(courtBookingRange(courts, now, 'ADMIN').endDate).toBe('2027-01-01')
})
