import { beforeEach, expect, it, vi } from 'vitest'
import {
  stopRecurringBooking,
  extendRecurringBooking,
} from './recurring-booking.service'
import { clubNowAsWallDate } from '@/lib/club-time'
import { dateOnly } from '@/lib/recurring-booking'

const mocks = vi.hoisted(() => ({
  db: {} as any,
  plan: vi.fn(),
  cancel: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({ db: mocks.db }))
vi.mock('./recurring-plan.service', () => ({
  planRecurringSessions: mocks.plan,
}))
vi.mock('./booking-cancel.service', () => ({
  cancelBookingAndReleaseResources: mocks.cancel,
}))
const now = new Date('2026-12-04T03:00:00Z')
let rule: any
let tx: any
beforeEach(() => {
  vi.clearAllMocks()
  rule = {
    id: 'rule',
    userId: 'user',
    branchId: 'branch',
    membershipUserId: 'pack',
    isActive: true,
    stoppedAt: null,
    startDate: dateOnly('2026-12-01'),
    endDate: null,
    processedThrough: dateOnly('2027-01-04'),
    weekdays: [1],
    templates: [
      {
        courtId: 'court',
        courtName: 'Court',
        time: '19:00',
        durationMinutes: 60,
      },
    ],
  }
  tx = {
    $queryRaw: vi.fn(),
    recurringBooking: {
      findUnique: vi.fn(async () => rule),
      findUniqueOrThrow: vi.fn(async () => rule),
      update: vi.fn(async ({ data }) => {
        rule = { ...rule, ...data }
        return rule
      }),
    },
    recurringBookingOccurrence: {
      findMany: vi.fn(async () => []),
      update: vi.fn(),
    },
    invoice: { updateMany: vi.fn() },
    payment: { updateMany: vi.fn() },
  }
  Object.assign(mocks.db, {
    recurringBooking: tx.recurringBooking,
    $transaction: async (fn: any) => fn(tx),
  })
  mocks.cancel.mockResolvedValue({ cancelled: true })
  mocks.plan.mockResolvedValue([])
})
it('stops fully-generated finite rules and cancels their future bookings and invoices', async () => {
  rule.isActive = false
  rule.endDate = dateOnly('2027-01-01')
  tx.recurringBookingOccurrence.findMany.mockResolvedValue([
    {
      id: 'occ',
      booking: {
        id: 'booking',
        recurringOccurrences: [{ seriesId: 'rule' }],
      },
    },
  ])
  const result = await stopRecurringBooking('rule', now)
  expect(result).toMatchObject({ isActive: false, stoppedAt: now })
  expect(tx.recurringBookingOccurrence.findMany).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        seriesId: 'rule',
        booking: {
          status: 'CONFIRMED',
          details: {
            some: {},
            every: { slot: { startAt: { gt: clubNowAsWallDate(now) } } },
          },
        },
      },
    }),
  )
  expect(mocks.cancel).toHaveBeenCalledWith(
    tx,
    expect.objectContaining({
      bookingId: 'booking',
      expectedStatus: 'CONFIRMED',
      now,
    }),
  )
  expect(tx.invoice.updateMany).toHaveBeenCalledWith({
    where: { bookingId: 'booking' },
    data: { status: 'CANCELLED', cancelledAt: now },
  })
  expect(tx.payment.updateMany).toHaveBeenCalledWith({
    where: { invoice: { bookingId: 'booking' } },
    data: { status: 'CANCELLED', cancelledAt: now },
  })
})
it('does not cancel invoices or release resources twice for an already cancelled booking', async () => {
  mocks.cancel.mockResolvedValue({ cancelled: false })
  tx.recurringBookingOccurrence.findMany.mockResolvedValue([
    {
      id: 'occ',
      booking: {
        id: 'booking',
        recurringOccurrences: [{ seriesId: 'rule' }],
      },
    },
  ])
  await stopRecurringBooking('rule', now)
  expect(tx.invoice.updateMany).not.toHaveBeenCalled()
  expect(tx.payment.updateMany).not.toHaveBeenCalled()
})
it('also cleans up remaining future bookings when stopping an old stopped rule', async () => {
  rule.isActive = false
  rule.stoppedAt = new Date('2026-12-01T00:00:00Z')
  tx.recurringBookingOccurrence.findMany.mockResolvedValue([
    {
      id: 'occ',
      booking: {
        id: 'booking',
        recurringOccurrences: [{ seriesId: 'rule' }],
      },
    },
  ])
  const result = await stopRecurringBooking('rule', now)
  expect(result.stoppedAt).toEqual(new Date('2026-12-01T00:00:00Z'))
  expect(mocks.cancel).toHaveBeenCalledOnce()
})
it('the generator never adds bookings to a stopped rule', async () => {
  rule.isActive = false
  await extendRecurringBooking('rule', now)
  expect(mocks.plan).not.toHaveBeenCalled()
})
it('authorizes the branch-scoped rule before starting raw locks', async () => {
  tx.recurringBooking.findUnique.mockResolvedValue(null)
  await expect(stopRecurringBooking('other-branch', now)).rejects.toThrow(
    'tidak ditemukan',
  )
  expect(tx.$queryRaw).not.toHaveBeenCalled()
})
it('rejects legacy shared bookings instead of cancelling unrelated reservations', async () => {
  tx.recurringBookingOccurrence.findMany.mockResolvedValue([
    {
      id: 'occ',
      booking: {
        id: 'booking',
        recurringOccurrences: [{ seriesId: 'rule' }, { seriesId: 'other' }],
      },
    },
  ])
  await expect(stopRecurringBooking('rule', now)).rejects.toThrow('gabungan')
  expect(mocks.cancel).not.toHaveBeenCalled()
})
