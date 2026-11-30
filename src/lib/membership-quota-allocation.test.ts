import { expect, it } from 'vitest'
import { allocateMembershipQuota } from './membership-quota-allocation'
it('combines leftovers from two wallets even within one slot', () => {
  const result = allocateMembershipQuota(
    [{ id: 'slot', minutes: 180, membershipUserIds: ['old', 'new'] }],
    [
      { id: 'old', remainingSessions: 1 },
      { id: 'new', remainingSessions: 2 },
    ],
  )
  expect(result).toEqual([
    { slotId: 'slot', membershipUserId: 'old', minutes: 60, sessions: 1 },
    { slotId: 'slot', membershipUserId: 'new', minutes: 120, sessions: 2 },
  ])
})
it('moves flexible quota so restricted-hour quota can cover its eligible slot', () => {
  const result = allocateMembershipQuota(
    [
      { id: 'evening', minutes: 60, membershipUserIds: ['all', 'after'] },
      { id: 'morning', minutes: 60, membershipUserIds: ['all'] },
    ],
    [
      { id: 'all', remainingSessions: 1 },
      { id: 'after', remainingSessions: 1 },
    ],
  )
  expect(result).toEqual([
    { slotId: 'morning', membershipUserId: 'all', minutes: 60, sessions: 1 },
    { slotId: 'evening', membershipUserId: 'after', minutes: 60, sessions: 1 },
  ])
})
it('never partially discounts a slot whose total quota cannot cover it', () => {
  const result = allocateMembershipQuota(
    [
      { id: 'large', minutes: 180, membershipUserIds: ['a'] },
      { id: 'small', minutes: 60, membershipUserIds: ['a'] },
    ],
    [{ id: 'a', remainingSessions: 1 }],
  )
  expect(result).toEqual([
    { slotId: 'small', membershipUserId: 'a', minutes: 60, sessions: 1 },
  ])
})
it('rounds once per wallet rather than once per half-hour slot', () => {
  const result = allocateMembershipQuota(
    [
      { id: 'first', minutes: 30, membershipUserIds: ['a'] },
      { id: 'second', minutes: 30, membershipUserIds: ['a'] },
    ],
    [{ id: 'a', remainingSessions: 1 }],
  )
  expect(result.map((row) => row.sessions)).toEqual([1, 0])
  expect(result.reduce((sum, row) => sum + row.minutes, 0)).toBe(60)
})
it('does not spend unselected or incompatible quota', () => {
  expect(
    allocateMembershipQuota(
      [{ id: 'slot', minutes: 60, membershipUserIds: ['missing'] }],
      [{ id: 'other', remainingSessions: 100 }],
    ),
  ).toEqual([])
})
