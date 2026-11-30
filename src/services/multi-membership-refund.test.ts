import { expect, it, vi } from 'vitest'
import { restoreMembershipSessionsForCancelledBooking } from './membership-booking.service'
import { finalizeSuccessfulPayment } from './payment-reconcile.service'

function fixture() {
  const debits = [
    {
      id: 'd1',
      membershipUserId: 'old',
      sessions: 1,
      reversedAt: null as Date | null,
    },
    {
      id: 'd2',
      membershipUserId: 'new',
      sessions: 2,
      reversedAt: null as Date | null,
    },
  ]
  const wallets = [
    { id: 'old', remainingSessions: 0, endDate: new Date('2035-01-01') },
    { id: 'new', remainingSessions: 0, endDate: new Date('2035-01-01') },
  ]
  const booking = {
    id: 'booking',
    userId: 'customer',
    membershipUserId: 'old',
    membershipSessionsUsed: 3,
    recurringOccurrences: [],
    status: 'CANCELLED',
  }
  const tx = {
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    booking: {
      findUnique: vi.fn().mockResolvedValue(booking),
      update: vi.fn(),
    },
    bookingDetail: {
      findMany: vi.fn().mockResolvedValue([{ slotId: 'slot' }]),
    },
    bookingCoach: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn(),
    },
    bookingBallboy: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn(),
    },
    bookingInventory: { findMany: vi.fn().mockResolvedValue([]) },
    slot: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    invoice: {
      findUnique: vi
        .fn()
        .mockResolvedValue({
          id: 'invoice',
          status: 'EXPIRED',
          bookingId: 'booking',
          booking,
        }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    membershipSessionDebit: {
      findMany: vi.fn().mockImplementation(async () => debits),
      update: vi
        .fn()
        .mockImplementation(async ({ where, data }) =>
          Object.assign(debits.find((d) => d.id === where.id)!, data),
        ),
      updateMany: vi.fn().mockImplementation(async ({ data }) => {
        debits.forEach((d) => Object.assign(d, data))
        return { count: debits.length }
      }),
    },
    membershipDebtTransfer: { findMany: vi.fn().mockResolvedValue([]) },
    membershipUser: {
      findUniqueOrThrow: vi
        .fn()
        .mockImplementation(async ({ where }) =>
          wallets.find((w) => w.id === where.id),
        ),
      update: vi.fn().mockImplementation(async ({ where, data }) => {
        const wallet = wallets.find((w) => w.id === where.id)!
        wallet.remainingSessions += data.remainingSessions.increment
        return wallet
      }),
      updateMany: vi.fn().mockImplementation(async ({ where, data }) => {
        const wallet = wallets.find((w) => w.id === where.id)!
        if (wallet.remainingSessions < where.remainingSessions.gte)
          return { count: 0 }
        wallet.remainingSessions -= data.remainingSessions.decrement
        return { count: 1 }
      }),
    },
  }
  return { tx, debits, wallets, booking }
}
it('refunds a combined ordinary booking to the actual wallets exactly once', async () => {
  const { tx, wallets, booking } = fixture()
  expect(
    await restoreMembershipSessionsForCancelledBooking(tx as any, booking),
  ).toBe(3)
  expect(wallets.map((w) => w.remainingSessions)).toEqual([1, 2])
  expect(
    await restoreMembershipSessionsForCancelledBooking(tx as any, booking),
  ).toBe(0)
  expect(wallets.map((w) => w.remainingSessions)).toEqual([1, 2])
  expect(tx.membershipUser.update).toHaveBeenCalledTimes(2)
})
it('reclaims each original wallet when a refunded booking is revived by late payment', async () => {
  const { tx, wallets, booking, debits } = fixture()
  await restoreMembershipSessionsForCancelledBooking(tx as any, booking)
  expect(
    await finalizeSuccessfulPayment(tx as any, { invoiceId: 'invoice' }),
  ).toMatchObject({ outcome: 'confirmed', revived: true })
  expect(wallets.map((w) => w.remainingSessions)).toEqual([0, 0])
  expect(debits.every((d) => d.reversedAt === null)).toBe(true)
})
it('requires review if one original wallet no longer has its refunded quota for late payment', async () => {
  const { tx, wallets, booking } = fixture()
  await restoreMembershipSessionsForCancelledBooking(tx as any, booking)
  wallets[1]!.remainingSessions = 0
  expect(
    await finalizeSuccessfulPayment(tx as any, { invoiceId: 'invoice' }),
  ).toMatchObject({ outcome: 'paid_needs_manual_review' })
  expect(tx.$executeRaw).toHaveBeenCalledWith(
    expect.arrayContaining(['ROLLBACK TO SAVEPOINT revive_cancelled_booking']),
  )
  expect(tx.membershipSessionDebit.updateMany).not.toHaveBeenCalled()
})
