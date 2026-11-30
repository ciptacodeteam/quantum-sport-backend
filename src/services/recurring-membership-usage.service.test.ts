import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  due: vi.fn(),
  detail: vi.fn(),
  debit: vi.fn(),
  membership: vi.fn(),
  booking: vi.fn(),
  lock: vi.fn(),
  settle: vi.fn(),
  packs: vi.fn(),
  source: vi.fn(),
  series: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({
  db: {
    bookingDetail: { findMany: mocks.due },
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({
        $queryRaw: vi.fn(),
        bookingDetail: { findUnique: mocks.detail },
        membershipSessionDebit: { create: mocks.debit },
        membershipUser: {
          update: mocks.membership,
          findMany: mocks.packs,
          findUnique: mocks.source,
        },
        booking: { update: mocks.booking },
        recurringBooking: { update: mocks.series },
      }),
  },
}))
vi.mock('./membership-renewal.service', () => ({
  lockCustomerWallet: mocks.lock,
  settleCustomerMembershipDebt: mocks.settle,
  withCustomerWallet: (fn: () => unknown) => fn(),
}))
vi.mock('@/lib/branch-context', () => ({
  withBranchContext: (_context: unknown, fn: () => unknown) => fn(),
}))
vi.mock('./tariff-policy.service', () => ({ getTariffPeriods: async () => [] }))
import { chargeDueRecurringMembershipSessions } from './recurring-membership-usage.service'

function detail(wall: string) {
  const startAt = new Date(`${wall}Z`)
  return {
    id: 'detail',
    bookingId: 'booking',
    membershipDebits: [],
    slot: { startAt, endAt: new Date(+startAt + 3_600_000) },
    booking: {
      branchId: 'cemara',
      userId: 'customer',
      membershipUserId: 'pack',
      status: 'CONFIRMED',
      recurringOccurrences: [
        { series: { id: 'series', membershipUserId: 'pack' } },
      ],
    },
  }
}
beforeEach(() => {
  vi.clearAllMocks()
  const pack = {
    id: 'pack',
    createdAt: new Date('2026-01-01'),
    startDate: new Date('2026-01-01'),
    endDate: new Date('2027-01-01'),
    remainingSessions: 5,
    isExpired: false,
    isSuspended: false,
    membership: { sport: 'PADEL', type: 'ALL_HOUR' },
    purchasedType: 'ALL_HOUR',
    invoice: { status: 'PAID', paidAt: new Date('2026-01-01') },
  }
  mocks.source.mockResolvedValue(pack)
  mocks.packs.mockResolvedValue([pack])
  mocks.due.mockResolvedValue([
    {
      id: 'detail',
      bookingId: 'booking',
      booking: { branchId: 'cemara', userId: 'customer' },
    },
  ])
})

it.each(['2026-11-13T18:00:00', '2026-11-14T00:00:00'])(
  'debits at the WIB start %s, never before it, and only once on retries',
  async (wall) => {
    const source = detail(wall)
    mocks.detail.mockResolvedValue(source)
    const start = new Date(`${wall}+07:00`)
    // Even a stale candidate list must not cause an early debit.
    await chargeDueRecurringMembershipSessions(new Date(+start - 1))
    expect(mocks.debit).not.toHaveBeenCalled()
    expect(mocks.membership).not.toHaveBeenCalled()
    await chargeDueRecurringMembershipSessions(start)
    expect(mocks.due).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          slot: { startAt: { lte: source.slot.startAt } },
        }),
      }),
    )
    expect(mocks.debit).toHaveBeenCalledExactlyOnceWith({
      data: {
        branchId: 'cemara',
        detailId: 'detail',
        membershipUserId: 'pack',
        sessions: 1,
        chargedAt: start,
      },
    })
    expect(mocks.membership).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'pack' },
      data: { remainingSessions: { decrement: 1 } },
    })
    mocks.detail.mockResolvedValue({
      ...source,
      membershipDebits: [{ id: 'charged' }],
    })
    await chargeDueRecurringMembershipSessions(new Date(+start + 60_000))
    expect(mocks.debit).toHaveBeenCalledTimes(1)
    expect(mocks.membership).toHaveBeenCalledTimes(1)
  },
)

it('catches up a session after the scheduler was delayed, using the actual charge timestamp', async () => {
  mocks.detail.mockResolvedValue(detail('2026-11-13T18:00:00'))
  const now = new Date('2026-11-13T18:04:00+07:00')
  await chargeDueRecurringMembershipSessions(now)
  expect(mocks.debit).toHaveBeenCalledWith({
    data: expect.objectContaining({ chargedAt: now, sessions: 1 }),
  })
})

it('uses the older paid wallet even when an existing rule points at the newer purchase', async () => {
  const source = detail('2026-11-13T18:00:00')
  mocks.detail.mockResolvedValue(source)
  const current = await mocks.source()
  mocks.packs.mockResolvedValue([
    current,
    {
      ...current,
      id: 'older-pack',
      createdAt: new Date('2025-01-01'),
      invoice: { status: 'PAID', paidAt: new Date('2025-01-01') },
    },
  ])
  await chargeDueRecurringMembershipSessions(
    new Date('2026-11-13T18:01:00+07:00'),
  )
  expect(mocks.debit).toHaveBeenCalledWith({
    data: expect.objectContaining({ membershipUserId: 'older-pack' }),
  })
})
it('moves to the next purchase after the old quota is exhausted', async () => {
  mocks.detail.mockResolvedValue(detail('2026-11-13T18:00:00'))
  const source = await mocks.source()
  mocks.packs.mockResolvedValue([
    { ...source, remainingSessions: 0 },
    {
      ...source,
      id: 'new-pack',
      createdAt: new Date('2026-02-01'),
      invoice: { status: 'PAID', paidAt: new Date('2026-02-01') },
    },
  ])
  await chargeDueRecurringMembershipSessions(
    new Date('2026-11-13T18:01:00+07:00'),
  )
  expect(mocks.debit).toHaveBeenCalledWith({
    data: expect.objectContaining({ membershipUserId: 'new-pack' }),
  })
  expect(mocks.series).toHaveBeenCalledWith({
    where: { id: 'series' },
    data: { membershipUserId: 'new-pack' },
  })
})

it('never debits an ordinary booking even if a stale candidate still has a membership wallet', async () => {
  const source = detail('2026-11-13T18:00:00')
  mocks.detail.mockResolvedValue({
    ...source,
    booking: { ...source.booking, recurringOccurrences: [] },
  })
  await chargeDueRecurringMembershipSessions(
    new Date('2026-11-13T18:01:00+07:00'),
  )
  expect(mocks.debit).not.toHaveBeenCalled()
  expect(mocks.membership).not.toHaveBeenCalled()
  expect(mocks.packs).not.toHaveBeenCalled()
})
it('selects only confirmed recurring reservations for automatic debiting, never package owners alone', async () => {
  mocks.due.mockResolvedValue([])
  await chargeDueRecurringMembershipSessions()
  expect(mocks.due).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        booking: {
          status: 'CONFIRMED',
          membershipUserId: { not: null },
          recurringOccurrences: { some: {} },
        },
      }),
    }),
  )
  expect(mocks.membership).not.toHaveBeenCalled()
})
