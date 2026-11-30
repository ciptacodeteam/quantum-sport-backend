import { expect, it, vi } from 'vitest'
import { applyPaidMembershipRenewal } from './membership-renewal.service'

it('paying a new package preserves the routine on its older wallet while old quota remains', async () => {
  const old = {
    id: 'old',
    userId: 'customer',
    createdAt: new Date('2025-01-01'),
    startDate: new Date('2025-01-01'),
    endDate: new Date('2028-01-01'),
    remainingSessions: 4,
    isExpired: false,
    isSuspended: false,
    membership: { sport: 'PADEL' },
    invoice: { status: 'PAID', paidAt: new Date('2025-01-01') },
    debtSettledSessions: 0,
    debtsReceived: [],
  }
  const fresh = {
    ...old,
    id: 'new',
    createdAt: new Date('2026-01-01'),
    renewalAppliedAt: null,
    remainingSessions: 100,
    invoice: { status: 'PAID', paidAt: new Date('2026-01-01') },
  }
  const tx = {
    $queryRaw: vi.fn(),
    membershipUser: {
      findUnique: vi.fn().mockResolvedValue(fresh),
      findMany: vi
        .fn()
        .mockImplementation(async ({ include }) =>
          include.debtsReceived ? [old, fresh] : [old],
        ),
      update: vi.fn().mockResolvedValue(fresh),
      updateMany: vi.fn(),
    },
    recurringBooking: { updateMany: vi.fn() },
  }
  await applyPaidMembershipRenewal(tx as any, 'new', new Date('2026-11-01'))
  expect(tx.recurringBooking.updateMany).not.toHaveBeenCalled()
  expect(tx.membershipUser.update).toHaveBeenCalledExactlyOnceWith({
    where: { id: 'new' },
    data: { renewalAppliedAt: new Date('2026-11-01') },
  })
  expect(tx.membershipUser.updateMany).toHaveBeenCalledWith({
    where: { id: { in: [] } },
    data: { isExpired: true },
  })
})
