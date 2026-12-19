import { beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  booking: null as any,
  restored: 1,
  tx: {} as any,
  lock: vi.fn(),
  restore: vi.fn(),
}))
vi.mock('@/lib/utils', () => ({
  generateInvoiceNumber: async () => 'INV-TEST',
}))
vi.mock('@/lib/prisma', () => ({
  db: {
    booking: { findFirst: async () => ({ userId: 'customer' }) },
    $transaction: async (fn: any) => fn(mocks.tx),
  },
}))
vi.mock('./membership-renewal.service', () => ({
  lockCustomerWallet: mocks.lock,
}))
vi.mock('./membership-booking.service', () => ({
  restoreMembershipSessionsForCancelledBooking: mocks.restore,
}))
import {
  recordCorrectionPayment,
  convertMembershipToRegular,
} from './membership-to-regular.service'
beforeEach(() => {
  vi.clearAllMocks()
  mocks.booking = {
    id: 'booking',
    userId: 'customer',
    status: 'CONFIRMED',
    purpose: 'REGULAR',
    membershipUserId: 'pack',
    membershipSessionsUsed: 1,
    invoice: { id: 'invoice', status: 'PAID' },
    details: [{ slot: { endAt: new Date('2020-01-01') } }],
    adminNote: 'catatan',
  }
  mocks.restore.mockResolvedValue(1)
  mocks.tx = {
    $queryRaw: vi.fn(),
    booking: {
      findFirst: vi.fn(async () => ({ ...mocks.booking })),
      update: vi.fn(async ({ data }: any) =>
        Object.assign(mocks.booking, data),
      ),
    },
  }
})
it('returns the used quota and changes the classification without changing invoice or services', async () => {
  expect(await convertMembershipToRegular('booking', 'super')).toEqual({
    bookingId: 'booking',
    restoredSessions: 1,
  })
  expect(mocks.restore).toHaveBeenCalledWith(
    mocks.tx,
    expect.objectContaining({ membershipUserId: 'pack' }),
  )
  expect(mocks.tx.booking.update).toHaveBeenCalledWith({
    where: { id: 'booking' },
    data: expect.objectContaining({
      cashierId: 'super',
      membershipUserId: null,
      membershipSessionsUsed: 0,
      adminNote: expect.stringContaining('[MEMBERSHIP_CORRECTION]'),
    }),
  })
  expect(mocks.tx.booking.update.mock.calls[0][0].data).not.toHaveProperty(
    'totalPrice',
  )
  await expect(convertMembershipToRegular('booking', 'super')).rejects.toThrow(
    /sudah dikoreksi/,
  )
  expect(mocks.restore).toHaveBeenCalledTimes(1)
})
it('refuses to mark a booking corrected if the entire quota cannot be returned', async () => {
  mocks.restore.mockResolvedValue(0)
  await expect(convertMembershipToRegular('booking', 'super')).rejects.toThrow(
    /seluruhnya/,
  )
  expect(mocks.tx.booking.update).not.toHaveBeenCalled()
})
it('rejects a future booking and does not restore quota', async () => {
  mocks.booking.details[0].slot.endAt = new Date('2099-01-01')
  await expect(convertMembershipToRegular('booking', 'super')).rejects.toThrow(
    /selesai/,
  )
  expect(mocks.restore).not.toHaveBeenCalled()
})

it('keeps the original cashier when one is already recorded', async () => {
  mocks.booking.cashierId = 'original-cashier'
  await convertMembershipToRegular('booking', 'super')
  expect(mocks.tx.booking.update).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ cashierId: 'original-cashier' }),
    }),
  )
})

it('requires a correction and records a single backdated court receipt', async () => {
  const paidAt = new Date('2026-12-03T04:00:00Z')
  const pay = () =>
    recordCorrectionPayment('booking', 'super', {
      paidAt,
      amount: 150000,
      paymentMethodId: 'cash',
    })
  await expect(pay()).rejects.toThrow(/syarat/)
  await convertMembershipToRegular('booking', 'super')
  mocks.tx.payment = {
    findUnique: vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ id: 'p' }),
    create: vi.fn().mockResolvedValue({ id: 'p' }),
  }
  mocks.tx.paymentMethod = {
    findFirst: async () => ({ id: 'cash', isActive: true, isOffline: true }),
  }
  mocks.tx.booking.create = vi.fn().mockResolvedValue({ id: 'child' })
  mocks.tx.invoice = { create: vi.fn() }
  await pay()
  expect(mocks.tx.payment.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      externalRef: 'membership-correction:booking',
      paidAt,
      amount: 150000,
    }),
  })
  expect(mocks.tx.invoice.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      bookingId: 'child',
      paidAt,
      total: 150000,
    }),
  })
  await expect(pay()).rejects.toThrow(/sudah tercatat/)
  expect(mocks.tx.invoice.create).toHaveBeenCalledTimes(1)
})
