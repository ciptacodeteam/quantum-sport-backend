import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  courts: vi.fn(),
  slots: vi.fn(),
  bookings: vi.fn(),
  rules: vi.fn(),
  packages: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({
  db: {
    court: { findMany: mocks.courts },
    slot: { findMany: mocks.slots },
    booking: { findMany: mocks.bookings },
    membership: { findMany: mocks.packages },
  },
}))
vi.mock('./tariff-policy.service', () => ({ getTariffPeriods: mocks.rules }))
import {
  courtPayment,
  getCourtPerformance,
  intervalHours,
  type PerformanceBooking,
} from './court-performance.service'
const court = {
  id: 'court-1',
  name: 'Court 1',
  sport: 'PADEL',
  branchId: 'cemara',
  isActive: true,
  bookingWindowMonths: null,
}
const slot = (id: string, hour: number, available = false) => ({
  id,
  courtId: court.id,
  court,
  // Wall-clock hours stored as UTC components (timestamp without time zone)
  startAt: new Date(`2026-10-01T${String(hour).padStart(2, '0')}:00:00Z`),
  endAt: new Date(`2026-10-01T${String(hour + 1).padStart(2, '0')}:00:00Z`),
  isAvailable: available,
  scheduleClosed: false,
})
const booking = (overrides: Record<string, unknown> = {}) =>
  ({
    id: 'b1',
    purpose: 'REGULAR',
    user: { name: 'Customer' },
    invoice: { id: 'i1', number: 'INV-1', status: 'PAID' },
    membershipUserId: null,
    membershipUser: null,
    courtDiscountPrice: 200000,
    totalPrice: 200000,
    promoDiscountAmount: 0,
    recurringOccurrences: [],
    createdAt: new Date('2026-09-30T00:00:00Z'),
    details: [
      {
        id: 'd1',
        slotId: 's1',
        price: 200000,
        discountPrice: 200000,
        slot: slot('s1', 6),
      },
    ],
    ...overrides,
  }) as unknown as PerformanceBooking
beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-01T06:30:00+07:00'))
  vi.clearAllMocks()
  mocks.courts.mockResolvedValue([court])
  mocks.slots.mockResolvedValue([
    slot('s1', 6),
    slot('s2', 7, true),
    { ...slot('s3', 8, false), scheduleClosed: true },
  ])
  mocks.bookings.mockResolvedValue([booking()])
  mocks.rules.mockResolvedValue([])
  mocks.packages.mockResolvedValue([])
})
afterEach(() => vi.useRealTimers())
it('merges overlapping intervals and clips to the requested reporting period', () => {
  expect(
    intervalHours(
      [
        { startAt: new Date(0), endAt: new Date(7200000) },
        { startAt: new Date(3600000), endAt: new Date(10800000) },
      ],
      new Date(1800000),
      new Date(9000000),
    ),
  ).toBe(2)
})
it('allocates order promo to courts only and excludes unpaid invoices', () => {
  const b = booking({
    courtDiscountPrice: 200000,
    totalPrice: 270000,
    promoDiscountAmount: 30000,
  })
  expect(courtPayment(b)).toBe(180000)
  expect(
    courtPayment({ ...b, invoice: { ...b.invoice!, status: 'PENDING' } }),
  ).toBe(0)
})
it('uses WIB playing dates, excludes closures, counts occupied slots even when unavailable', async () => {
  const report = await getCourtPerformance('2026-10-01', '2026-10-01')
  expect(mocks.bookings.mock.calls[0][0].where.status).toBe('CONFIRMED')
  expect(mocks.slots.mock.calls[0][0].where.startAt.lt).toEqual(
    new Date('2026-10-02T00:00:00Z'),
  )
  expect(report.summary).toMatchObject({
    hours: 1,
    pastHours: 0.5,
    upcomingHours: 0.5,
    capacityHours: 2,
    occupancy: 50,
    paidRevenue: 200000,
    realizedRevenue: 100000,
    bookings: 1,
  })
})
it('counts hours booked on the selected WIB day even when play is outside that day', async () => {
  const futureSlot = {
    ...slot('future', 6),
    startAt: new Date('2026-10-10T06:00:00Z'),
    endAt: new Date('2026-10-10T08:00:00Z'),
  }
  mocks.bookings.mockResolvedValue([
    booking({
      id: 'earlier-order',
      createdAt: new Date('2026-09-30T16:59:59.999Z'),
    }),
    booking({
      id: 'today-order',
      createdAt: new Date('2026-09-30T17:00:00Z'),
      details: [
        {
          id: 'future-detail',
          slotId: futureSlot.id,
          price: 200000,
          discountPrice: 200000,
          slot: futureSlot,
        },
      ],
    }),
    booking({
      id: 'next-day-order',
      createdAt: new Date('2026-10-01T17:00:00Z'),
      details: [
        {
          id: 'later-detail',
          slotId: futureSlot.id,
          price: 200000,
          discountPrice: 200000,
          slot: futureSlot,
        },
      ],
    }),
  ])
  const report = await getCourtPerformance('2026-10-01', '2026-10-01')
  expect(report.summary.createdBookingHours).toBe(2)
  expect(report.summary.hours).toBe(1)
  expect(report.rows.map((row) => row.bookingId)).toEqual(['earlier-order'])
  expect(mocks.bookings.mock.calls[0][0].where.OR).toContainEqual({
    createdAt: {
      gte: new Date('2026-09-30T17:00:00Z'),
      lt: new Date('2026-10-01T17:00:00Z'),
    },
  })
})

it('limits creation-date hours to the selected court and includes the final WIB day of a range', async () => {
  const otherSlot = {
    ...slot('other', 6),
    courtId: 'court-2',
    court: { ...court, id: 'court-2' },
  }
  mocks.bookings.mockResolvedValue([
    booking({
      createdAt: new Date('2026-10-02T16:59:59.999Z'),
      details: [
        booking().details[0],
        { ...booking().details[0], id: 'other-detail', slot: otherSlot },
      ],
    }),
  ])
  const report = await getCourtPerformance('2026-10-01', '2026-10-02', court.id)
  expect(report.summary.createdBookingHours).toBe(1)
  expect(mocks.bookings.mock.calls[0][0].where.details).toEqual({
    some: { slot: { courtId: court.id } },
  })
})

it('keeps the original invoice value and purchased quota when catalogue price and quota change', async () => {
  mocks.bookings.mockResolvedValue([
    booking({
      membershipUserId: 'mu',
      courtDiscountPrice: 0,
      totalPrice: 0,
      membershipUser: {
        membershipId: 'pack',
        purchasedSessions: 50,
        membership: { name: '50-hour', sessions: 100, price: 12500000 },
        invoice: { status: 'PAID', total: 5100000, processingFee: 100000 },
      },
    }),
  ])
  const report = await getCourtPerformance('2026-10-01', '2026-10-01')
  expect(report.summary).toMatchObject({
    membershipHours: 1,
    nonMembershipHours: 0,
    paidRevenue: 0,
    membershipAllocation: 100000,
    revenue: 100000,
  })
  expect(report.rows[0].categoryId).toBe('membership:pack')
})
it('does not spread payment for courts outside the selected court into selected rows', async () => {
  mocks.bookings.mockResolvedValue([
    booking({
      courtDiscountPrice: 400000,
      totalPrice: 400000,
      details: [
        {
          id: 'd1',
          slotId: 's1',
          price: 200000,
          discountPrice: 200000,
          slot: slot('s1', 6),
        },
        {
          id: 'd2',
          slotId: 'other',
          price: 200000,
          discountPrice: 200000,
          slot: {
            ...slot('other', 6),
            court: { ...court, id: 'court-2' },
            courtId: 'court-2',
          },
        },
      ],
    }),
  ])
  const report = await getCourtPerformance(
    '2026-10-01',
    '2026-10-01',
    'court-1',
  )
  expect(report.summary.paidRevenue).toBe(200000)
  expect(report.rows).toHaveLength(1)
})
it('separates membership and regular details in the same booking without counting the booking twice', async () => {
  const base = booking()
  mocks.bookings.mockResolvedValue([
    booking({
      membershipUserId: 'mu',
      membershipUser: {
        membershipId: 'pack',
        purchasedSessions: 50,
        membership: { name: 'Pack', sessions: 50 },
        invoice: { status: 'PAID', total: 5000000, processingFee: 0 },
      },
      details: [
        { ...base.details[0], discountPrice: 0 },
        { ...base.details[0], id: 'd2', slotId: 's2', slot: slot('s2', 7) },
      ],
    }),
  ])
  const report = await getCourtPerformance('2026-10-01', '2026-10-01')
  expect(report.summary).toMatchObject({
    membershipHours: 1,
    nonMembershipHours: 1,
    bookings: 1,
    paidRevenue: 200000,
    membershipAllocation: 100000,
  })
  expect(
    report.categories
      .filter((c) => c.bookings)
      .reduce((s, c) => s + c.bookings, 0),
  ).toBe(2)
})
it('surfaces membership hours without a paid purchase instead of inventing a rate', async () => {
  mocks.bookings.mockResolvedValue([
    booking({
      membershipUserId: 'mu',
      courtDiscountPrice: 0,
      totalPrice: 0,
      membershipUser: {
        membershipId: 'pack',
        purchasedSessions: 50,
        membership: { name: 'Pack', sessions: 50 },
        invoice: null,
      },
    }),
  ])
  expect(
    (await getCourtPerformance('2026-10-01', '2026-10-01')).summary,
  ).toMatchObject({ unvaluedMembershipHours: 1, membershipAllocation: 0 })
})
it('resolves effective sport tariff rules at playing time and retains booked closures in capacity', async () => {
  mocks.rules.mockResolvedValue([
    {
      branchId: 'cemara',
      sport: 'PADEL',
      effectiveFrom: '2026-10-01',
      happyStart: 7,
      happyEnd: 15,
      peakStart: 0,
      peakEnd: 7,
    },
  ])
  mocks.slots.mockResolvedValue([{ ...slot('s1', 6), scheduleClosed: true }])
  const report = await getCourtPerformance('2026-10-01', '2026-10-01')
  expect(report.rows[0].band).toBe('peakHour')
  expect(report.summary.occupancy).toBe(100)
})
it('returns zero occupancy with no published capacity or bookings', async () => {
  mocks.slots.mockResolvedValue([])
  mocks.bookings.mockResolvedValue([])
  const report = await getCourtPerformance('2026-10-01', '2026-10-01')
  expect(report.summary).toMatchObject({
    capacityHours: 0,
    occupancy: 0,
    hours: 0,
    revenue: 0,
    bookings: 0,
  })
})

it('counts HOLD reservations in operational capacity without counting their hours as confirmed', async () => {
  mocks.slots.mockResolvedValue([
    slot('s1', 6),
    { ...slot('hold', 7), bookingDetails: [{ id: 'hold-detail' }] },
  ])
  const report = await getCourtPerformance('2026-10-01', '2026-10-01')
  expect(report.summary).toMatchObject({
    capacityHours: 2,
    hours: 1,
    occupancy: 50,
  })
})
it('excludes unbooked capacity beyond a shortened rolling horizon but preserves confirmed reservations', async () => {
  mocks.courts.mockResolvedValue([{ ...court, bookingWindowMonths: 1 }])
  mocks.slots.mockResolvedValue([
    slot('s1', 6),
    {
      ...slot('old-generated', 7, true),
      startAt: new Date('2026-12-01T00:00:00Z'),
      endAt: new Date('2026-12-01T01:00:00Z'),
    },
  ])
  const report = await getCourtPerformance('2026-10-01', '2026-12-31')
  expect(report.summary.capacityHours).toBe(1)
})
it('compares branches using playing location and weighted capacity, including cross-branch Value Pack purchases', async () => {
  const secondCourt = {
    ...court,
    id: 'court-2',
    branchId: 's-parman',
    name: 'Court 1',
    branch: { name: 'S. Parman' },
  }
  const secondSlot = {
    ...slot('s2', 7),
    courtId: secondCourt.id,
    court: secondCourt,
  }
  mocks.courts.mockResolvedValue([
    { ...court, branch: { name: 'Cemara' } },
    secondCourt,
  ])
  mocks.slots.mockResolvedValue([
    slot('s1', 6),
    secondSlot,
    ...[8, 9].map((h) => ({
      ...slot(`s${h}`, h, true),
      courtId: secondCourt.id,
      court: secondCourt,
    })),
  ])
  mocks.bookings.mockResolvedValue([
    booking(),
    booking({
      id: 'b2',
      membershipUserId: 'mu',
      courtDiscountPrice: 0,
      totalPrice: 0,
      membershipUser: {
        membershipId: 'pack',
        purchasedSessions: 50,
        membership: { name: '50-hour', sessions: 50 },
        invoice: {
          branchId: 'cemara',
          status: 'PAID',
          total: 5000000,
          processingFee: 0,
        },
      },
      details: [
        {
          id: 'd2',
          slotId: 's2',
          price: 200000,
          discountPrice: 0,
          slot: secondSlot,
        },
      ],
    }),
  ])
  const report = await getCourtPerformance('2026-10-01', '2026-10-01')
  expect(report.branchSummary.find((b) => b.id === 'cemara')).toMatchObject({
    paidRevenue: 200000,
    membershipAllocation: 0,
    occupancy: 100,
  })
  expect(report.branchSummary.find((b) => b.id === 's-parman')).toMatchObject({
    paidRevenue: 0,
    membershipAllocation: 100000,
    capacityHours: 3,
    occupiedHours: 1,
  })
  expect(report.summary.occupancy).toBe(50)
  expect(report.branchSummary.reduce((sum, b) => sum + b.revenue, 0)).toBe(
    report.summary.revenue,
  )
})

it('excludes event and training reservations from every performance metric, category and branch total', async () => {
  const regular = booking({ createdAt: new Date('2026-09-30T18:00:00Z') })
  mocks.bookings.mockResolvedValue([regular])
  const expected = await getCourtPerformance('2026-10-01', '2026-10-01')
  const internal = ['EVENT', 'COACH_TRAINING'].map((purpose, index) =>
    booking({
      purpose,
      invoice: null,
      id: `internal-${index}`,
      createdAt: regular.createdAt,
      courtDiscountPrice: 900000,
      totalPrice: 900000,
      details: [
        {
          ...regular.details[0],
          id: `internal-detail-${index}`,
          slotId: `internal-slot-${index}`,
          price: 900000,
          slot: slot(`internal-slot-${index}`, 9 + index),
        },
      ],
      ...(purpose === 'COACH_TRAINING'
        ? {
            membershipUserId: 'internal-pack',
            courtDiscountPrice: 0,
            membershipUser: {
              membershipId: 'internal-pack',
              purchasedSessions: 10,
              membership: { name: 'Internal pack', sessions: 10 },
              invoice: { status: 'PAID', total: 10000000, processingFee: 0 },
            },
          }
        : {}),
    }),
  )
  mocks.slots.mockResolvedValue([
    slot('s1', 6),
    slot('s2', 7, true),
    { ...slot('s3', 8), scheduleClosed: true },
    ...internal.flatMap((item) => item.details.map((detail) => detail.slot)),
  ])
  // Intentionally include internal rows despite the database filter to protect
  // aggregation from future query changes and historical bad financial data.
  mocks.bookings.mockResolvedValue([regular, ...internal])
  const report = await getCourtPerformance('2026-10-01', '2026-10-01')
  expect(mocks.bookings.mock.calls.at(-1)![0].where).toMatchObject({
    status: 'CONFIRMED',
    AND: [
      {
        OR: [
          { purpose: 'REGULAR' },
          { purpose: 'EVENT', invoice: { is: { status: 'PAID' } } },
        ],
      },
    ],
  })
  expect(
    mocks.slots.mock.calls.at(-1)![0].select.bookingDetails.where.booking,
  ).toEqual({ status: 'HOLD', purpose: 'REGULAR' })
  expect(report).toEqual(expected)
  expect(report.summary.createdBookingHours).toBe(1)
  expect(report.rows.map((row) => row.bookingId)).toEqual(['b1'])
})
it.each(['EVENT', 'COACH_TRAINING'] as const)(
  'returns no customer revenue or playing metrics for an internal-only %s period',
  async (purpose) => {
    mocks.bookings.mockResolvedValue([
      booking({
        purpose,
        invoice: null,
        createdAt: new Date('2026-09-30T18:00:00Z'),
      }),
    ])
    const report = await getCourtPerformance('2026-10-01', '2026-10-01')
    expect(report.rows).toEqual([])
    expect(report.summary).toMatchObject({
      hours: 0,
      createdBookingHours: 0,
      bookings: 0,
      paidRevenue: 0,
      membershipAllocation: 0,
      revenue: 0,
      realizedRevenue: 0,
      nonMembershipHours: 0,
      membershipHours: 0,
      occupiedHours: 0,
      occupancy: 0,
    })
    expect(
      report.courtSummary.every(
        (court) => court.hours === 0 && court.revenue === 0,
      ),
    ).toBe(true)
    expect(
      report.branchSummary.every(
        (branch) => branch.bookings === 0 && branch.revenue === 0,
      ),
    ).toBe(true)
  },
)

it('flags an unknown historical quota rather than valuing hours using the edited catalogue', async () => {
  mocks.bookings.mockResolvedValue([
    booking({
      membershipUserId: 'mu',
      courtDiscountPrice: 0,
      totalPrice: 0,
      membershipUser: {
        membershipId: 'pack',
        purchasedSessions: null,
        membership: { name: 'Edited pack', sessions: 100, price: 12500000 },
        invoice: { status: 'PAID', total: 10000000, processingFee: 0 },
      },
    }),
  ])
  const report = await getCourtPerformance('2026-10-01', '2026-10-01')
  expect(report.summary).toMatchObject({
    membershipHours: 1,
    membershipAllocation: 0,
    unvaluedMembershipHours: 1,
  })
})

it('includes paid events in court revenue', async () => {
  mocks.bookings.mockResolvedValue([booking({ purpose: 'EVENT' })])
  const report = await getCourtPerformance('2026-10-01', '2026-10-01')
  expect(report.summary.revenue).toBe(200000)
})

it('classifies a corrected membership as manually paid, not complimentary, without inventing revenue', async () => {
  mocks.bookings.mockResolvedValue([
    booking({
      courtDiscountPrice: 0,
      totalPrice: 45000,
      adminNote: '[MEMBERSHIP_CORRECTION] {"sessions":1}',
    }),
  ])
  const report = await getCourtPerformance('2026-10-01', '2026-10-01')
  expect(report.rows[0]).toMatchObject({
    categoryId: 'regular:happyHour',
    category: 'Non-membership · Happy Hour',
    revenue: 0,
  })
  expect(report.summary.nonMembershipHours).toBe(1)
})
it('continues to classify zero-priced regular bookings as complimentary', async () => {
  mocks.bookings.mockResolvedValue([
    booking({ courtDiscountPrice: 0, totalPrice: 0 }),
  ])
  const report = await getCourtPerformance('2026-10-01', '2026-10-01')
  expect(report.rows[0].categoryId).toBe('complimentary')
})

it('allocates the additional receipt to the corrected court excluding the original ballboy', async () => {
  mocks.bookings.mockResolvedValue([{
    ...booking({ courtDiscountPrice: 0, totalPrice: 45000, adminNote: '[MEMBERSHIP_CORRECTION] {}' }),
    serviceBookings: [{ totalPrice: 150000 }],
  }])
  const report = await getCourtPerformance('2026-10-01', '2026-10-01')
  expect(report.rows[0].revenue).toBe(150000)
})
