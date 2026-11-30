import { expect, it } from 'vitest'
import { selectRecurringMembership } from './recurring-membership-selection'
const now = new Date('2026-11-20')
const old = {
  id: 'old',
  createdAt: new Date('2026-01-01'),
  startDate: new Date('2026-01-01'),
  endDate: new Date('2027-01-01'),
  remainingSessions: 2,
  isExpired: false,
  isSuspended: false,
  invoice: { status: 'PAID', paidAt: new Date('2026-01-01') },
}
const fresh = {
  ...old,
  id: 'new',
  remainingSessions: 100,
  createdAt: new Date('2026-02-01'),
  invoice: { status: 'PAID', paidAt: new Date('2026-02-01') },
}
it('consumes oldest purchase first regardless of source pointer and expiry ordering', () => {
  expect(
    selectRecurringMembership(
      [fresh, { ...old, endDate: new Date('2028-01-01') }],
      'new',
      now,
      () => true,
    )?.id,
  ).toBe('old')
})
it('moves on only when the old quota is exhausted', () => {
  expect(
    selectRecurringMembership(
      [{ ...old, remainingSessions: 0 }, fresh],
      'old',
      now,
      () => true,
    )?.id,
  ).toBe('new')
})
it('keeps the existing source for debt when all quota is spent', () => {
  expect(
    selectRecurringMembership(
      [
        { ...old, remainingSessions: -2 },
        { ...fresh, remainingSessions: 0 },
      ],
      'old',
      now,
      () => true,
    )?.id,
  ).toBe('old')
})
it('preserves the existing routine allowance on an expired source with remaining quota', () => {
  expect(
    selectRecurringMembership(
      [{ ...old, endDate: new Date('2026-10-01'), isExpired: true }, fresh],
      'old',
      now,
      () => true,
    )?.id,
  ).toBe('old')
})
it.each([
  { invoice: { status: 'PENDING' } },
  { isSuspended: true },
  { startDate: new Date('2027-01-01') },
])('does not consume unavailable old packs: %j', (override) => {
  expect(
    selectRecurringMembership(
      [{ ...old, ...override }, fresh],
      'new',
      now,
      () => true,
    )?.id,
  ).toBe('new')
})
it('skips packs incompatible with the playing time', () => {
  expect(
    selectRecurringMembership([old, fresh], 'old', now, (p) => p.id !== 'old')
      ?.id,
  ).toBe('new')
})
it('still debits a previously reserved session to its source if tariff rules changed and no other package qualifies', () => {
  expect(
    selectRecurringMembership([old, fresh], 'old', now, () => false)?.id,
  ).toBe('old')
})
