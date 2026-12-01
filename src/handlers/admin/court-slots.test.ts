vi.mock('@/services/rolling-court-schedule.service', () => ({
  ensureRollingCourtSchedules: vi.fn(),
}))
import { beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  slots: vi.fn(),
  oneSlot: vi.fn(),
  update: vi.fn(),
  fetched: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({
  db: {
    slot: { findMany: mocks.slots, findUnique: mocks.oneSlot },
    $transaction: (fn: any) =>
      fn({
        slot: { updateMany: mocks.update, findUniqueOrThrow: mocks.fetched },
      }),
  },
}))
vi.mock('@/lib/create-app', () => ({
  factory: { createHandlers: (...handlers: unknown[]) => handlers },
}))
vi.mock('@/services/upload.service', () => ({
  getFileUrl: async (value: string) => value,
  deleteFile: vi.fn(),
  uploadFile: vi.fn(),
}))
vi.mock('@/services/costing.service', () => ({
  bulkUpdateCourtSlotPricing: vi.fn(),
  updateSlotPricing: vi.fn(),
}))
import { ensureRollingCourtSchedules } from '@/services/rolling-court-schedule.service'
import {
  getAvailableCourtSlotsHandler,
  updateCourtSlotAvailabilityHandler,
} from './court.handler'

beforeEach(() => vi.clearAllMocks())
const slot = {
  id: 'slot',
  price: 200000,
  discountPrice: 0,
  court: { id: 'court', name: 'Court 1', image: null },
  isAvailable: true,
  startAt: new Date('2026-10-27T12:00:00Z'),
  endAt: new Date('2026-10-27T13:00:00Z'),
  createdAt: new Date(),
  updatedAt: new Date(),
  bookingDetails: [],
}
async function request(includeUnavailable?: string, role?: string) {
  const context = {
    get: () => ({ role }),
    req: { valid: () => ({ includeUnavailable }) },
    var: { logger: { fatal: vi.fn() } },
    json: (body: any) => body,
  }
  return (getAvailableCourtSlotsHandler.at(-1) as any)(context, vi.fn())
}
it('includes booked hours in the price schedule while preserving their unavailable status', async () => {
  mocks.slots.mockResolvedValue([
    slot,
    {
      ...slot,
      id: 'booked',
      bookingDetails: [{ booking: { status: 'CONFIRMED' } }],
    },
    { ...slot, id: 'hold', bookingDetails: [{ booking: { status: 'HOLD' } }] },
    { ...slot, id: 'closed', isAvailable: false },
  ])
  const response = await request('true')
  expect(mocks.slots.mock.calls[0][0].where).not.toHaveProperty(
    'bookingDetails',
  )
  expect(mocks.slots.mock.calls[0][0].where).not.toHaveProperty('isAvailable')
  expect(
    response.data.map(({ availabilityStatus, isAvailable, price }: any) => ({
      availabilityStatus,
      isAvailable,
      price,
    })),
  ).toEqual([
    { availabilityStatus: 'AVAILABLE', isAvailable: true, price: 200000 },
    { availabilityStatus: 'BOOKED', isAvailable: false, price: 200000 },
    { availabilityStatus: 'ON_HOLD', isAvailable: false, price: 200000 },
    { availabilityStatus: 'UNAVAILABLE', isAvailable: false, price: 200000 },
  ])
  expect(response.data[1]).not.toHaveProperty('bookingDetails')
})
it('preserves the available-only default for other callers', async () => {
  mocks.slots.mockResolvedValue([slot])
  await request()
  expect(mocks.slots.mock.calls[0][0].where).toMatchObject({
    isAvailable: true,
    bookingDetails: { none: { booking: { status: { not: 'CANCELLED' } } } },
  })
})

async function toggle(isAvailable = true) {
  return (updateCourtSlotAvailabilityHandler.at(-1) as any)(
    {
      req: {
        valid: (target: string) =>
          target === 'param' ? { id: 'slot' } : { isAvailable },
      },
      var: { logger: { fatal: vi.fn() } },
      json: (body: any) => body,
    },
    vi.fn(),
  )
}
it('rejects manually reopening slots with active bookings or weekly rule closures', async () => {
  mocks.oneSlot.mockResolvedValue({
    ...slot,
    type: 'COURT',
    isAvailable: false,
    bookingDetails: [{ id: 'booking-detail' }],
  })
  await expect(toggle()).rejects.toThrow('active bookings')
  mocks.oneSlot.mockResolvedValue({
    ...slot,
    type: 'COURT',
    isAvailable: false,
    scheduleClosed: true,
  })
  await expect(toggle()).rejects.toThrow('aturan jadwal')
  expect(mocks.update).not.toHaveBeenCalled()
})
it('rejects a manual toggle if a checkout changed availability concurrently', async () => {
  mocks.oneSlot.mockResolvedValue({ ...slot, type: 'COURT', isAvailable: true })
  mocks.update.mockResolvedValue({ count: 0 })
  await expect(toggle(false)).rejects.toThrow('Status slot sudah berubah')
  expect(mocks.update).toHaveBeenCalledWith({
    where: {
      id: 'slot',
      isAvailable: true,
      bookingDetails: { none: { booking: { status: { not: 'CANCELLED' } } } },
    },
    data: { isAvailable: false },
  })
})

it('keeps slot reads independent from coach and ballboy synchronization and strips heavy pricing configuration', async () => {
  mocks.slots.mockResolvedValue([
    {
      ...slot,
      court: {
        ...slot.court,
        rollingPricing: {
          closedHours: [13],
          bulkRules: [{ kind: 'pricing', note: 'large configuration' }],
        },
      },
    },
    {
      ...slot,
      id: 'closed-hour',
      startAt: new Date('2026-10-27T13:00:00Z'),
      endAt: new Date('2026-10-27T14:00:00Z'),
      court: { ...slot.court, rollingPricing: { closedHours: [13] } },
    },
  ])
  const response = await request('true')
  expect(ensureRollingCourtSchedules).toHaveBeenCalledWith(
    undefined,
    expect.any(Date),
    { includeServices: false },
  )
  expect(response.data).toHaveLength(1)
  expect(response.data[0].court).toMatchObject({ id: 'court', name: 'Court 1' })
  expect(response.data[0].court).not.toHaveProperty('rollingPricing')
})

it.each(['SUPER_ADMIN', 'CASHIER', 'ADMIN', undefined])(
  'uses the authenticated role when listing slots: %s',
  async (role) => {
    mocks.slots.mockResolvedValue([])
    await request(undefined, role)
    const privileged = role === 'SUPER_ADMIN' || role === 'CASHIER'
    expect(mocks.slots.mock.calls[0][0].where.OR[1].court.is).toEqual({
      [privileged ? 'adminBookingWindowMonths' : 'bookingWindowMonths']: 1,
    })
  },
)
