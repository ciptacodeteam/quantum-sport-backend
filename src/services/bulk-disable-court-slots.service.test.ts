import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ findMany: vi.fn(), updateMany: vi.fn() }))
vi.mock('@/lib/prisma', () => ({
  db: { $transaction: async (fn: any) => fn({ slot: mocks }) },
}))

import { bulkDisableCourtSlots } from './bulk-disable-court-slots.service'
import { bulkDisableCourtSlotsSchema } from '@/lib/validation'

const payload = {
  courtId: 'court',
  fromDate: '2026-11-01',
  toDate: '2026-11-01',
  days: [7],
  startHour: 17,
  endHour: 22,
}
beforeEach(() => vi.clearAllMocks())

it('filters by Jakarta weekday and hours, and excludes bookings atomically when disabling', async () => {
  mocks.findMany.mockResolvedValue([
    { id: 'before', startAt: new Date('2026-11-01T16:00:00Z') },
    { id: 'start', startAt: new Date('2026-11-01T17:00:00Z') },
    { id: 'booked-or-closed', startAt: new Date('2026-11-01T18:00:00Z') },
    { id: 'last', startAt: new Date('2026-11-01T21:00:00Z') },
    { id: 'end', startAt: new Date('2026-11-01T22:00:00Z') },
    { id: 'monday', startAt: new Date('2026-11-02T17:00:00Z') },
  ])
  mocks.updateMany.mockResolvedValue({ count: 2 })
  expect(await bulkDisableCourtSlots(payload)).toEqual({
    matchedCount: 3,
    updatedCount: 2,
    skippedCount: 1,
  })
  expect(mocks.findMany.mock.calls[0][0].where).toEqual({
    courtId: 'court',
    type: 'COURT',
    startAt: {
      gte: new Date('2026-11-01T00:00:00Z'),
      lt: new Date('2026-11-02T00:00:00Z'),
    },
  })
  expect(mocks.updateMany).toHaveBeenCalledWith({
    where: {
      id: { in: ['start', 'booked-or-closed', 'last'] },
      courtId: 'court',
      type: 'COURT',
      isAvailable: true,
      scheduleClosed: false,
      bookingDetails: { none: { booking: { status: { not: 'CANCELLED' } } } },
    },
    data: { isAvailable: false },
  })
})

it('includes evening slots through 23:00 when closing until midnight', async () => {
  mocks.findMany.mockResolvedValue([
    { id: 'early', startAt: new Date('2027-01-01T05:00:00Z') },
    { id: 'six', startAt: new Date('2027-01-01T06:00:00Z') },
    { id: 'four', startAt: new Date('2027-01-01T16:00:00Z') },
    { id: 'eleven', startAt: new Date('2027-01-01T23:00:00Z') },
    { id: 'next-day', startAt: new Date('2027-01-02T00:00:00Z') },
  ])
  mocks.updateMany.mockResolvedValue({ count: 3 })
  await bulkDisableCourtSlots({ ...payload, fromDate: '2027-01-01', toDate: '2027-01-01', days: [5], startHour: 6, endHour: 24 })
  expect(mocks.updateMany.mock.calls[0][0].where.id.in).toEqual(['six', 'four', 'eleven'])
  expect(mocks.findMany.mock.calls[0][0].where.startAt).toEqual({
    gte: new Date('2027-01-01T00:00:00Z'),
    lt: new Date('2027-01-02T00:00:00Z'),
  })
})

it('does not write when no slots match', async () => {
  mocks.findMany.mockResolvedValue([])
  expect(await bulkDisableCourtSlots(payload)).toEqual({
    matchedCount: 0,
    updatedCount: 0,
    skippedCount: 0,
  })
  expect(mocks.updateMany).not.toHaveBeenCalled()
})

it.each([
  { toDate: '2026-10-31' },
  { fromDate: '2026-02-30' },
  { fromDate: '2026-11-01T00:00:00Z' },
  { days: [] },
  { days: [0] },
  { days: [1.5] },
  { endHour: 17 },
  { startHour: 17.5 },
  { endHour: 25 },
])('rejects invalid bulk filters: %j', (invalid) => {
  expect(
    bulkDisableCourtSlotsSchema.safeParse({ ...payload, ...invalid }).success,
  ).toBe(false)
})

it('accepts midnight as the exclusive end of the selected day without price fields', () => {
  expect(
    bulkDisableCourtSlotsSchema.safeParse({ ...payload, endHour: 24 }).success,
  ).toBe(true)
})
