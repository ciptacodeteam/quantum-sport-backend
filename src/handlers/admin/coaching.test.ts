import { beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  occupied: vi.fn(),
  update: vi.fn(),
  coaches: vi.fn(),
  ballboys: vi.fn(),
  activityDetails: vi.fn(),
}))
vi.mock('@/lib/create-app', () => ({
  factory: { createHandlers: (...handlers: unknown[]) => handlers },
}))
vi.mock('@/lib/prisma', () => ({
  db: {
    bookingCoach: { findMany: mocks.coaches },
    bookingBallboy: { findMany: mocks.ballboys },
    $transaction: (fn: any) =>
      fn({
        slot: {
          findFirst: async () => ({
            id: 'slot',
            staffId: 'ballboy',
            price: 45000,
          }),
          count: mocks.occupied,
          update: mocks.update,
        },
        staff: {
          findFirst: async () => ({
            id: 'ballboy',
            role: 'BALLBOY',
            branchId: 'cemara',
          }),
        },
        $queryRaw: vi.fn(),
      }),
  },
}))
import { Hono } from 'hono'
import {
  listCoachingBookingsHandler,
  attachCoachingHandler,
  toggleCoachingSlotHandler,
} from './coaching.handler'
const request = (body: Record<string, unknown>) =>
  (toggleCoachingSlotHandler.at(-1) as any)({
    req: {
      valid: (type: string) => (type === 'param' ? { id: 'slot' } : body),
    },
    json: (body: unknown) => body,
    set: mocks.activityDetails,
  })
beforeEach(() => {
  vi.clearAllMocks()
  mocks.coaches.mockResolvedValue([])
  mocks.ballboys.mockResolvedValue([])
  mocks.occupied.mockResolvedValue(0)
  mocks.update.mockResolvedValue({
    id: 'slot',
    price: 60000,
    isAvailable: true,
  })
})
it('updates an individual service price without toggling its availability', async () => {
  await request({ price: 60000 })
  expect(mocks.update).toHaveBeenCalledWith({
    where: { id: 'slot' },
    data: { price: 60000, isAvailable: undefined },
  })
  expect(mocks.activityDetails).toHaveBeenCalledWith('activityDetails', {
    previousPrice: 45000,
    newPrice: 60000,
    staffId: 'ballboy',
  })
})
it('protects the price of an occupied slot after acquiring the staff lock', async () => {
  mocks.occupied.mockResolvedValue(1)
  await expect(request({ price: 60000 })).rejects.toThrow('dibooking')
  expect(mocks.update).not.toHaveBeenCalled()
})

const validationApp = new Hono().post(
  '/:id',
  attachCoachingHandler[0] as any,
  attachCoachingHandler[1] as any,
  (c) => c.json({ valid: true }),
)
it.each([
  { slotIds: ['coach'], manualPayment: { method: 'EDC', received: false } },
  { slotIds: ['coach'], manualPayment: { method: 'QRIS_STATIC' } },
  {
    slotIds: ['coach'],
    manualPayment: { method: 'BANK_TRANSFER_MANUAL', received: false },
  },
  { slotId: 'coach', slotIds: ['ballboy'] },
  { slotIds: ['a', 'b', 'c'] },
])(
  'rejects invalid or unconfirmed service payment payloads: %j',
  async (body) => {
    const res = await validationApp.request('/detail', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    expect(res.status).toBe(422)
  },
)
it.each(['EDC', 'QRIS_STATIC', 'BANK_TRANSFER_MANUAL'])(
  'accepts a combined service selection with an explicitly received %s payment',
  async (method) => {
    const res = await validationApp.request('/detail', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slotIds: ['coach', 'ballboy'],
        paymentMethodId: 'offline-method',
        manualPayment: { method, received: true },
      }),
    })
    expect(res.status).toBe(200)
  },
)

it.each(['COACH', 'BALLBOY'])(
  'limits %s rows by playing date before the 500-row cap',
  async (kind) => {
    await (listCoachingBookingsHandler.at(-1) as any)({
      req: {
        valid: () => ({ kind, dateFrom: '2026-11-03', dateTo: '2026-11-03' }),
      },
      json: (value: unknown) => value,
    })
    const query = (kind === 'COACH' ? mocks.coaches : mocks.ballboys).mock
      .calls[0][0]
    expect(query.where).toEqual({
      slot: {
        startAt: {
          gte: new Date('2026-11-03T00:00:00Z'),
          lt: new Date('2026-11-04T00:00:00Z'),
        },
      },
    })
    expect(query.take).toBe(500)
  },
)
it('rejects invalid coach/ballboy date ranges before querying bookings', async () => {
  const a = new Hono().get(
    '/',
    listCoachingBookingsHandler[0] as any,
    listCoachingBookingsHandler.at(-1) as any,
  )
  expect(
    (await a.request('/?kind=COACH&dateFrom=2026-11-05&dateTo=2026-11-03'))
      .status,
  ).toBe(422)
  expect(mocks.coaches).not.toHaveBeenCalled()
})

it('rejects coach and ballboy without a selected offline payment method', async () => {
  const res = await validationApp.request('/detail', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ slotIds: ['coach', 'ballboy'] }),
  })
  expect(res.status).toBe(422)
})

it.each(['COACH', 'BALLBOY'])(
  'returns the creating cashier and creation time for %s',
  async (kind) => {
    const createdAt = new Date('2026-11-08T11:35:00Z')
    const cashier = { id: 'cashier-fitri', name: 'Fitri' }
    const find = kind === 'COACH' ? mocks.coaches : mocks.ballboys
    find.mockResolvedValue([
      {
        id: 'service',
        bookingId: 'booking',
        ...(kind === 'COACH'
          ? {
              isClubSettled: true,
              clubSettlementUpdatedAt: createdAt,
              clubSettlementUpdatedById: 'cashier-fitri',
            }
          : {}),
        createdAt,
        slot: {
          staff: { name: 'Petugas' },
          startAt: new Date('2026-11-09T19:00:00Z'),
          endAt: new Date('2026-11-09T20:00:00Z'),
        },
        courtSlot: null,
        price: 45000,
        status: 'CONFIRMED',
        booking: {
          user: { name: 'Budi', phone: '' },
          cashier,
          status: 'CONFIRMED',
          invoice: null,
        },
      },
    ])
    const response = await (listCoachingBookingsHandler.at(-1) as any)({
      req: { valid: () => ({ kind }) },
      json: (value: unknown) => value,
    })
    expect(response.data[0]).toMatchObject({ createdAt, cashier })
    if (kind === 'COACH')
      expect(response.data[0]).toMatchObject({
        isClubSettled: true,
        clubSettlementUpdatedAt: createdAt,
        clubSettlementUpdatedById: 'cashier-fitri',
      })
    else expect(response.data[0]).not.toHaveProperty('isClubSettled')
    expect(find.mock.calls[0][0].include.booking.include.cashier).toEqual({
      select: { id: true, name: true },
    })
  },
)

it.each(['COACH', 'BALLBOY'])(
  'recovers legacy %s courts by hour while preserving explicit links and ambiguous rows',
  async (kind) => {
    const slot = {
      startAt: new Date('2026-11-25T17:00:00Z'),
      endAt: new Date('2026-11-25T18:00:00Z'),
      staff: { name: 'Coach' },
    }
    const court = { slot: { ...slot, court: { name: 'Court 7' } } }
    const base = {
      id: 'service',
      bookingId: 'booking',
      slot,
      courtSlot: null,
      status: 'CONFIRMED',
      price: 0,
      booking: { status: 'CONFIRMED', details: [court] },
    }
    const find = kind === 'COACH' ? mocks.coaches : mocks.ballboys
    find.mockResolvedValue([
      base,
      { ...base, courtSlot: { court: { name: 'Court 1' } } },
      { ...base, booking: { ...base.booking, details: [court, court] } },
      { ...base, booking: { ...base.booking, details: [] } },
      {
        ...base,
        booking: {
          ...base.booking,
          details: [
            {
              slot: { ...court.slot, endAt: new Date('2026-11-25T19:00:00Z') },
            },
          ],
        },
      },
    ])
    const response = await (listCoachingBookingsHandler.at(-1) as any)({
      req: { valid: () => ({ kind }) },
      json: (value: unknown) => value,
    })
    expect(response.data.map((row: any) => row.court)).toEqual([
      'Court 7',
      'Court 1',
      '-',
      '-',
      '-',
    ])
    expect(find.mock.calls[0][0].include.booking.include.details).toBeDefined()
  },
)

it('filters coach bookings by the saved club before the 500-row limit', async () => {
  await (listCoachingBookingsHandler.at(-1) as any)({
    req: {
      valid: () => ({
        kind: 'COACH',
        coachingGroupId: 'club-a',
        dateFrom: '2026-11-03',
        dateTo: '2026-11-03',
      }),
    },
    json: (value: unknown) => value,
  })
  expect(mocks.coaches).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        coachingGroupId: 'club-a',
        slot: {
          startAt: {
            gte: new Date('2026-11-03T00:00:00Z'),
            lt: new Date('2026-11-04T00:00:00Z'),
          },
        },
      },
      take: 500,
    }),
  )
})
