import { beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({
  tx: {} as any,
  rules: [] as any[],
  payload: {} as any,
}))
vi.mock('@/lib/prisma', () => ({
  db: { $transaction: (fn: any) => fn(mocks.tx) },
}))
vi.mock('@/lib/create-app', () => ({
  factory: { createHandlers: (...handlers: any[]) => handlers },
}))
vi.mock('@/services/membership-renewal.service', () => ({
  lockCustomerWallet: vi.fn(),
}))
vi.mock('@/services/slot-claim.service', () => ({
  claimSlotsAtomically: vi.fn(),
}))
vi.mock('@/services/coach-booking-conflict.service', () => ({
  assertCoachSlotsDoNotConflict: vi.fn(),
}))
vi.mock('@/services/tariff-policy.service', () => ({
  getTariffPeriods: async () => mocks.rules,
}))
vi.mock('@/services/recurring-booking.service', () => ({
  createRecurringBooking: vi.fn(),
}))
vi.mock('@/lib/utils', () => ({
  generateInvoiceNumber: async () => 'INV-ADMIN-TEST',
}))
import { adminCheckoutHandler } from './checkout.handler'
const range = {
  startAt: new Date('2040-01-02T10:00:00Z'),
  endAt: new Date('2040-01-02T11:00:00Z'),
}
beforeEach(() => {
  vi.clearAllMocks()
  const court = {
    ...range,
    id: 'court-slot',
    branchId: 'cemara',
    courtId: 'court',
    court: { sport: 'PADEL' },
    price: 150000,
    discountPrice: 0,
    bookingDetails: [],
  }
  const coach = {
    ...range,
    id: 'coach-slot',
    staff: { coachType: 'PADEL' },
    price: 200000,
    bookingCoaches: [],
  }
  mocks.rules = [
    {
      branchId: 'cemara',
      sport: 'PADEL',
      effectiveFrom: '2039-01-01',
      happyStart: 6,
      happyEnd: 15,
      peakStart: 15,
      peakEnd: 24,
      happyCoachDiscount: 45000,
      peakCoachDiscount: 25000,
    },
  ]
  mocks.payload = {
    paymentMethodId: 'cash',
    userId: 'customer',
    totalHours: 1,
    courtSlots: ['court-slot'],
    coachSlots: ['coach-slot'],
    useMembership: false,
  }
  mocks.tx = {
    $queryRaw: vi.fn(),
    paymentMethod: {
      findFirst: vi.fn().mockResolvedValue({
        id: 'cash',
        name: 'Tunai Kasir',
        isActive: true,
        isOffline: true,
        channel: null,
      }),
    },
    payment: { create: vi.fn().mockResolvedValue({ id: 'recorded-payment' }) },
    user: { findUnique: vi.fn().mockResolvedValue({ id: 'customer' }) },
    slot: {
      findMany: vi
        .fn()
        .mockImplementation(({ where }) =>
          where.type === 'COACH' ? [coach] : [court],
        ),
    },
    booking: {
      create: vi.fn().mockResolvedValue({ id: 'booking' }),
      update: vi.fn(),
    },
    bookingDetail: {
      create: vi.fn(),
      findFirst: vi
        .fn()
        .mockResolvedValue({ id: 'detail', discountPrice: 150000 }),
      update: vi.fn(),
    },
    bookingCoachType: { findFirst: vi.fn().mockResolvedValue({ id: 'type' }) },
    bookingCoach: { create: vi.fn() },
    invoice: { create: vi.fn().mockResolvedValue({ id: 'invoice' }) },
  }
})
async function checkout(role = 'ADMIN') {
  const json = vi.fn()
  await (adminCheckoutHandler.at(-1) as any)(
    {
      get: () => ({ id: 'admin', role }),
      req: { valid: () => mocks.payload },
      var: { logger: { info: vi.fn(), warn: vi.fn(), fatal: vi.fn() } },
      json,
    },
    vi.fn(),
  )
  return json
}
it('persists the configured discount in court detail, booking totals and invoice in one admin checkout', async () => {
  const json = await checkout()
  expect(mocks.tx.bookingDetail.update).toHaveBeenCalledWith({
    where: { id: 'detail' },
    data: { discountPrice: { decrement: 45000 } },
  })
  expect(mocks.tx.booking.update).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        totalPrice: 305000,
        courtDiscountPrice: 105000,
      }),
    }),
  )
  expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ total: 305000 }),
    }),
  )
  expect(json).toHaveBeenCalledWith(
    expect.objectContaining({ success: true }),
    200,
  )
})
it('charges the normal court amount when no coach is selected or the configured amount is zero', async () => {
  mocks.payload.coachSlots = []
  await checkout()
  expect(mocks.tx.bookingDetail.update).not.toHaveBeenCalled()
  expect(mocks.tx.booking.update).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ totalPrice: 150000 }),
    }),
  )
  mocks.payload.coachSlots = ['coach-slot']
  mocks.rules[0].happyCoachDiscount = 0
  await checkout()
  expect(mocks.tx.bookingDetail.update).not.toHaveBeenCalled()
  expect(mocks.tx.booking.update).toHaveBeenLastCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ totalPrice: 350000 }),
    }),
  )
})
it('caps the coaching discount at the paid court price', async () => {
  mocks.rules[0].happyCoachDiscount = 500000
  await checkout()
  expect(mocks.tx.bookingDetail.update).toHaveBeenCalledWith(
    expect.objectContaining({ data: { discountPrice: { decrement: 150000 } } }),
  )
  expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ total: 200000 }),
    }),
  )
})

it('validates and saves the selected coaching group with the booked coach', async () => {
  const [coach] = await mocks.tx.slot.findMany({ where: { type: 'COACH' } })
  coach.staff.id = 'staff-coach'
  coach.staff.coachingGroups = [
    {
      group: {
        id: 'academy',
        name: 'SR Academy',
        isActive: true,
        sports: ['PADEL'],
        branches: [{ branchId: 'cemara' }],
      },
    },
  ]
  coach.branchId = 'cemara'
  mocks.tx.$queryRaw = vi.fn()
  mocks.tx.coachingGroup = {
    findFirst: vi.fn().mockResolvedValue({ id: 'academy', name: 'SR Academy' }),
  }
  mocks.payload.coachGroups = [
    { slotId: 'coach-slot', coachingGroupId: 'academy' },
  ]
  await checkout()
  expect(mocks.tx.coachingGroup.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        id: 'academy',
        sports: { hasEvery: ['PADEL'] },
        coaches: { some: { staffId: 'staff-coach' } },
      }),
    }),
  )
  expect(mocks.tx.bookingCoach.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        coachingGroupId: 'academy',
        coachingGroupName: 'SR Academy',
        slotId: 'coach-slot',
      }),
    }),
  )
})
it('refuses a group that does not contain the selected coach or match its branch and sport', async () => {
  mocks.tx.$queryRaw = vi.fn()
  mocks.tx.coachingGroup = { findFirst: vi.fn().mockResolvedValue(null) }
  mocks.payload.coachGroups = [
    { slotId: 'coach-slot', coachingGroupId: 'other-group' },
  ]
  await expect(checkout()).rejects.toThrow('Coach tidak tersedia di grup')
  expect(mocks.tx.bookingCoach.create).not.toHaveBeenCalled()
  expect(mocks.tx.invoice.create).not.toHaveBeenCalled()
})

it.each(['PADEL', 'TENNIS'] as const)(
  'books a ballboy on %s courts regardless of legacy sport and saves the court assignment',
  async (sport) => {
    const [court] = await mocks.tx.slot.findMany({ where: { type: 'COURT' } })
    court.court.sport = sport
    const ballboy = {
      ...range,
      id: 'ballboy-slot',
      staff: { coachType: sport },
      price: 45000,
      bookingBallboys: [],
    }
    mocks.tx.slot.findMany.mockImplementation(({ where }: any) =>
      where.type === 'BALLBOY' ? [ballboy] : [court],
    )
    mocks.tx.bookingBallboy = { create: vi.fn() }
    mocks.payload.coachSlots = []
    mocks.payload.ballboySlots = [
      { slotId: 'ballboy-slot', courtSlotId: 'court-slot' },
    ]
    await checkout()
    expect(mocks.tx.bookingBallboy.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          slotId: 'ballboy-slot',
          courtSlotId: 'court-slot',
        }),
      }),
    )
    expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ total: 195000 }),
      }),
    )
    ballboy.staff.coachType = sport === 'PADEL' ? 'TENNIS' : 'PADEL'
    mocks.tx.bookingBallboy.create.mockClear()
    await checkout()
    expect(mocks.tx.bookingBallboy.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ courtSlotId: 'court-slot' }),
      }),
    )
  },
)

it('records the chosen offline method on the paid payment record and links it to the invoice', async () => {
  await checkout()
  expect(mocks.tx.paymentMethod.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        id: 'cash',
        isActive: true,
        OR: expect.arrayContaining([{ isOffline: true }]),
      }),
    }),
  )
  expect(mocks.tx.payment.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        paymentMethodId: 'cash',
        amount: 305000,
        status: 'PAID',
        fees: 0,
        meta: expect.objectContaining({
          source: 'ADMIN_COURT_BOOKING',
          receivedBy: 'admin',
        }),
      }),
    }),
  )
  expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        paymentId: 'recorded-payment',
        total: 305000,
        status: 'PAID',
      }),
    }),
  )
})
it('rejects paid bookings without an offline method', async () => {
  delete mocks.payload.paymentMethodId
  await expect(checkout()).rejects.toThrow('Pilih metode pembayaran offline')
  expect(mocks.tx.invoice.create).not.toHaveBeenCalled()
  expect(mocks.tx.payment.create).not.toHaveBeenCalled()
})
it('rejects an unavailable, inactive or online-only method before creating the invoice', async () => {
  mocks.tx.paymentMethod.findFirst.mockResolvedValue(null)
  await expect(checkout()).rejects.toThrow('tidak tersedia atau nonaktif')
  expect(mocks.tx.invoice.create).not.toHaveBeenCalled()
  expect(mocks.tx.payment.create).not.toHaveBeenCalled()
})
it('allows a free booking without recording a fictitious payment method', async () => {
  const [court] = await mocks.tx.slot.findMany({ where: { type: 'COURT' } })
  court.price = 0
  mocks.payload.coachSlots = []
  delete mocks.payload.paymentMethodId
  await checkout()
  expect(mocks.tx.payment.create).not.toHaveBeenCalled()
  expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ total: 0, status: 'PAID' }),
    }),
  )
})
it.each([
  { sport: 'PADEL', date: '2040-01-07', total: 1100000 },
  { sport: 'TENNIS', date: '2040-01-07', total: 1100000 },
  { sport: 'PADEL', date: '2040-01-09', total: 950000 },
  { sport: 'TENNIS', date: '2040-01-09', total: 950000 },
])(
  'keeps $sport court discounts separate from coach prices on $date',
  async ({ sport, date, total }) => {
    const [baseCourt] = await mocks.tx.slot.findMany({
      where: { type: 'COURT' },
    })
    const [baseCoach] = await mocks.tx.slot.findMany({
      where: { type: 'COACH' },
    })
    const courts = Array.from({ length: 5 }, (_, i) => ({
      ...baseCourt,
      id: `court-${i}`,
      branchId: 'cemara',
      court: { sport },
      startAt: new Date(`${date}T${String(13 + i).padStart(2, '0')}:00:00Z`),
      endAt: new Date(`${date}T${String(14 + i).padStart(2, '0')}:00:00Z`),
    }))
    const coaches = courts.map((court, i) => ({
      ...baseCoach,
      id: `coach-${i}`,
      staffId: 'coach-a',
      staff: { coachType: sport },
      startAt: court.startAt,
      endAt: court.endAt,
      additionalHourPrice: 100000,
    }))
    mocks.rules = [
      {
        ...mocks.rules[0],
        sport,
        happyCoachDiscount: 50000,
        peakCoachDiscount: 100000,
        happyAllDayDays: [6, 7],
      },
    ]
    mocks.payload = {
      ...mocks.payload,
      totalHours: 5,
      courtSlots: courts.map((s) => s.id),
      coachSlots: coaches.map((s) => s.id).reverse(),
    }
    mocks.tx.slot.findMany.mockImplementation(({ where }: any) =>
      where.type === 'COACH' ? coaches.reverse() : courts,
    )
    await checkout()
    const charged = mocks.tx.bookingCoach.create.mock.calls.map(
      ([args]: any) => args.data,
    )
    expect(charged.find((row: any) => row.slotId === 'coach-0').price).toBe(
      200000,
    )
    expect(
      charged
        .filter((row: any) => row.slotId !== 'coach-0')
        .every((row: any) => row.price === 100000),
    ).toBe(true)
    // Weekends use Happy Hour throughout; weekdays cross into Peak Hour at 15:00.
    expect(mocks.tx.bookingDetail.update).toHaveBeenCalledTimes(5)
    expect(mocks.tx.bookingDetail.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { discountPrice: { decrement: 50000 } },
      }),
    )
    expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ total }),
      }),
    )
  },
)

it.each([1, 3])(
  'checks out a prepaid in-house hour for %s participants without stacking the club discount',
  async (participants) => {
    mocks.payload.coachSlots = []
    mocks.payload.inHouseSelections = [
      {
        walletId: 'wallet',
        courtSlotId: 'court-slot',
        coachSlotId: 'coach-slot',
        participants,
      },
    ]
    mocks.tx.inHouseWallet = {
      findFirst: vi.fn().mockResolvedValue({
        id: 'wallet',
        staffId: 'andi',
        branchId: 'cemara',
        userId: 'customer',
        packageName: 'Andi 5 jam',
        hourlyPrice: 900000,
        courtHourlyShare: 250000,
        extraParticipantHourlyPrice: 100000,
        staff: { isActive: true, role: 'COACH', coachType: 'PADEL' },
      }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    }
    mocks.tx.slot.findFirst = vi.fn().mockResolvedValue({
      id: 'coach-slot',
      staffId: 'andi',
      branchId: 'cemara',
      ...range,
    })
    mocks.tx.bookingDetail.findFirst.mockResolvedValue({
      id: 'detail',
      slotId: 'court-slot',
      discountPrice: 150000,
      slot: {
        id: 'court-slot',
        branchId: 'cemara',
        court: { sport: 'PADEL' },
        ...range,
      },
    })
    await checkout()
    expect(mocks.tx.bookingDetail.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'detail' },
      data: { discountPrice: 250000 },
    })
    expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ total: (participants - 1) * 100000 }),
      }),
    )
    expect(mocks.tx.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          totalPrice: (participants - 1) * 100000,
          courtDiscountPrice: 250000,
        }),
      }),
    )
    expect(mocks.tx.payment.create).toHaveBeenCalledTimes(
      participants === 1 ? 0 : 1,
    )
  },
)
it('rejects applying court membership to the same prepaid coaching checkout', async () => {
  mocks.payload.useMembership = true
  mocks.payload.inHouseSelections = [
    {
      walletId: 'wallet',
      courtSlotId: 'court-slot',
      coachSlotId: 'coach-slot',
      participants: 1,
    },
  ]
  await expect(checkout()).rejects.toThrow(/membership/)
  expect(mocks.tx.invoice.create).not.toHaveBeenCalled()
})

it.each([
  [10, 150000, 1],
  [18, 350000, 1],
  [10, 150000, 2],
  [18, 350000, 2],
])(
  'saves fixed in-house court prices in the actual invoice for two %s:00 hours at regular %s with %s participants',
  async (hour, regularPrice, participants) => {
    mocks.rules[0].inHouseCourtHourlyPrice = 250000
    const courts = [0, 1].map((index) => ({
      id: `court-${index}`,
      courtId: 'court',
      branchId: 'cemara',
      court: { sport: 'PADEL' },
      price: regularPrice,
      discountPrice: 0,
      bookingDetails: [],
      startAt: new Date(`2040-01-02T${hour + index}:00:00Z`),
      endAt: new Date(`2040-01-02T${hour + index + 1}:00:00Z`),
    }))
    const coaches = courts.map((court, index) => ({
      id: `coach-${index}`,
      staffId: 'andi',
      branchId: 'cemara',
      price: 750000,
      additionalHourPrice: 100000,
      staff: {
        id: 'andi',
        isActive: true,
        role: 'COACH',
        coachType: 'PADEL',
        isInHouseCoach: true,
      },
      startAt: court.startAt,
      endAt: court.endAt,
    }))
    const expectedTotal = 2000000 + (participants - 1) * 200000
    mocks.payload = {
      ...mocks.payload,
      totalHours: 2,
      courtSlots: courts.map((slot) => slot.id),
      coachSlots: [],
      expectedTotal,
      inHouseSelections: coaches.map((coach, index) => ({
        staffId: 'andi',
        courtSlotId: courts[index].id,
        coachSlotId: coach.id,
        participants,
      })),
    }
    mocks.tx.slot.findMany.mockImplementation(({ where }: any) =>
      where.type === 'COACH' ? coaches : courts,
    )
    mocks.tx.slot.findFirst = vi
      .fn()
      .mockImplementation(({ where }: any) =>
        coaches.find((coach) => coach.id === where.id),
      )
    mocks.tx.bookingDetail.findFirst.mockImplementation(({ where }: any) => {
      const court = courts.find((court) => court.id === where.slotId)!
      return {
        id: `detail-${court.id}`,
        slotId: court.id,
        discountPrice: court.price,
        slot: court,
      }
    })
    await checkout()
    expect(mocks.tx.bookingDetail.update).toHaveBeenCalledTimes(2)
    for (const [args] of mocks.tx.bookingDetail.update.mock.calls)
      expect(args.data).toEqual({ discountPrice: 250000 })
    expect(mocks.tx.booking.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          courtNormalPrice: regularPrice * 2,
          courtDiscountPrice: 500000,
          totalPrice: expectedTotal,
        }),
      }),
    )
    expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ total: expectedTotal }),
      }),
    )
    for (const [args] of mocks.tx.bookingCoach.create.mock.calls)
      expect(args.data.price).toBe(750000 + (participants - 1) * 100000)
  },
)

it('loads Management eligibility from the database and records its court and coach prices in the invoice', async () => {
  mocks.rules[0] = {
    ...mocks.rules[0],
    inHouseCourtHourlyPrice: 250000,
    managementCourtHourlyPrice: 200000,
    managementCoachHourlyPrice: 600000,
  }
  mocks.payload = {
    ...mocks.payload,
    coachSlots: [],
    expectedTotal: 800000,
    inHouseSelections: [
      {
        staffId: 'andi',
        courtSlotId: 'court-slot',
        coachSlotId: 'coach-slot',
        participants: 1,
      },
    ],
  }
  mocks.tx.user.findUnique.mockResolvedValue({
    id: 'customer',
    isManagement: true,
    managementCourtHourlyPrice: 200000,
    managementCoachHourlyPrice: 600000,
    managementValidFrom: new Date('2040-01-01T00:00:00Z'),
    managementValidUntil: new Date('2040-01-02T00:00:00Z'),
  })
  const coach = {
    ...range,
    id: 'coach-slot',
    staffId: 'andi',
    branchId: 'cemara',
    price: 750000,
    staff: {
      id: 'andi',
      role: 'COACH',
      isActive: true,
      isInHouseCoach: true,
      coachType: 'PADEL',
    },
  }
  const court = {
    ...range,
    id: 'court-slot',
    branchId: 'cemara',
    courtId: 'court',
    court: { sport: 'PADEL' },
    price: 150000,
    discountPrice: 0,
    bookingDetails: [],
  }
  mocks.tx.slot.findMany.mockImplementation(({ where }: any) =>
    where.type === 'COACH' ? [coach] : [court],
  )
  mocks.tx.slot.findFirst = vi.fn().mockResolvedValue(coach)
  mocks.tx.bookingDetail.findFirst.mockResolvedValue({
    id: 'detail',
    slotId: 'court-slot',
    discountPrice: 150000,
    slot: court,
  })
  await checkout()
  expect(mocks.tx.user.findUnique).toHaveBeenCalledWith({
    where: { id: 'customer' },
    select: {
      id: true,
      isManagement: true,
      managementValidFrom: true,
      managementValidUntil: true,
      managementCourtHourlyPrice: true,
      managementCoachHourlyPrice: true,
      managementExtraParticipantHourlyPrice: true,
      managementPadelHappyHourlyPrice: true,
      managementPadelPeakHourlyPrice: true,
      managementTennisHappyHourlyPrice: true,
      managementTennisPeakHourlyPrice: true,
    },
  })
  expect(mocks.tx.booking.update).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        courtDiscountPrice: 200000,
        totalPrice: 800000,
      }),
    }),
  )
  expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ total: 800000 }),
    }),
  )
  expect(mocks.tx.bookingCoach.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      price: 600000,
      description: expect.stringContaining('Management'),
    }),
  })
})

it.each([2, 4])(
  'charges configured extra member rates and records the count for %i club members',
  async (participants) => {
    mocks.payload.coachGroups = [
      { slotId: 'coach-slot', coachingGroupId: 'academy', participants },
    ]
    mocks.payload.coachDescription = 'Andi, Budi, Citra, Dedi'
    mocks.tx.coachingGroup = {
      findFirst: vi
        .fn()
        .mockResolvedValue({ id: 'academy', name: 'SR Academy' }),
    }
    const coach = (
      await mocks.tx.slot.findMany({ where: { type: 'COACH' } })
    )[0]
    coach.price = 150000
    coach.additionalHourPrice = 50000
    coach.staff.id = 'coach'
    coach.branchId = 'cemara'
    coach.staff.coachingGroups = [
      {
        coachingGroupId: 'academy',
        group: { id: 'academy', name: 'SR Academy' },
      },
    ]
    await checkout()
    expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          total: 105000 + 150000 + (participants - 1) * 50000,
        }),
      }),
    )
    expect(mocks.tx.bookingCoach.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          description: `Jumlah member: ${participants}\nAndi, Budi, Citra, Dedi`,
          price: 150000 + (participants - 1) * 50000,
        }),
      }),
    )
  },
)

it.each([1, 2])(
  'charges two full club coach hours for %i members in the actual invoice',
  async (participants) => {
    const [baseCourt] = await mocks.tx.slot.findMany({
      where: { type: 'COURT' },
    })
    const [baseCoach] = await mocks.tx.slot.findMany({
      where: { type: 'COACH' },
    })
    const courts = [0, 1].map((index) => ({
      ...baseCourt,
      id: `court-${index}`,
      startAt: new Date(+range.startAt + index * 3600000),
      endAt: new Date(+range.endAt + index * 3600000),
    }))
    const coaches = courts.map((court, index) => ({
      ...baseCoach,
      id: `coach-${index}`,
      staffId: 'club-coach',
      staff: { ...baseCoach.staff, id: 'club-coach' },
      branchId: 'cemara',
      price: 150000,
      additionalHourPrice: 50000,
      startAt: court.startAt,
      endAt: court.endAt,
    }))
    mocks.tx.coachingGroup = {
      findFirst: vi
        .fn()
        .mockResolvedValue({ id: 'academy', name: 'SR Academy' }),
    }
    const coachTotal = (150000 + (participants - 1) * 50000) * 2
    mocks.payload = {
      ...mocks.payload,
      totalHours: 2,
      courtSlots: courts.map((slot) => slot.id),
      coachSlots: coaches.map((slot) => slot.id).reverse(),
      coachGroups: coaches.map((slot) => ({
        slotId: slot.id,
        coachingGroupId: 'academy',
        participants,
      })),
      expectedTotal: 210000 + coachTotal,
    }
    mocks.tx.slot.findMany.mockImplementation(({ where }: any) =>
      where.type === 'COACH' ? coaches : courts,
    )
    await checkout()
    const charged = mocks.tx.bookingCoach.create.mock.calls.map(
      ([args]: any) => args.data.price,
    )
    expect(charged).toEqual([coachTotal / 2, coachTotal / 2])
    expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ total: 210000 + coachTotal }),
      }),
    )
  },
)

it.each(['ADMIN', 'SUPER_ADMIN', 'CASHIER'])(
  '%s can book a settled coach at zero while retaining the court tariff',
  async (role) => {
    mocks.payload.coachSettlements = [{ slotId: 'coach-slot', isSettled: true }]
    mocks.payload.expectedTotal = 105000
    await checkout(role)
    expect(mocks.tx.bookingCoach.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          price: 0,
          isClubSettled: true,
          clubSettlementUpdatedById: 'admin',
          clubSettlementUpdatedAt: expect.any(Date),
        }),
      }),
    )
    expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ total: 105000 }),
      }),
    )
  },
)
it('rejects unauthorized or unrelated coach settlement flags before creating a booking', async () => {
  mocks.payload.coachSettlements = [{ slotId: 'coach-slot', isSettled: true }]
  await expect(checkout('ADMIN_VIEWER')).rejects.toThrow(/Admin/)
  mocks.payload.coachSettlements = [{ slotId: 'not-selected', isSettled: true }]
  await expect(checkout()).rejects.toThrow(/Status lunas/)
})

it.each(['ADMIN', 'CASHIER'])(
  'charges the management court tariff without a coach for %s',
  async (role) => {
    mocks.payload.coachSlots = []
    mocks.payload.expectedTotal = 100000
    Object.assign(mocks.rules[0], {
      managementPadelHappyHourlyPrice: 100000,
      managementCoachHourlyPrice: 0,
    })
    mocks.tx.user.findUnique.mockResolvedValue({
      id: 'customer',
      isManagement: true,
      managementPadelHappyHourlyPrice: 100000,
    })
    const json = await checkout(role)
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true }),
      200,
    )
    expect(mocks.tx.bookingDetail.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ price: 150000, discountPrice: 100000 }),
    })
    expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ total: 100000 }),
      }),
    )
  },
)
it('does not subtract a club coach bundle discount from the fixed management court tariff', async () => {
  Object.assign(mocks.rules[0], {
    managementPadelHappyHourlyPrice: 100000,
    managementCoachHourlyPrice: 0,
  })
  mocks.tx.user.findUnique.mockResolvedValue({
    id: 'customer',
    isManagement: true,
    managementPadelHappyHourlyPrice: 100000,
  })
  mocks.payload.expectedTotal = 300000
  const json = await checkout()
  expect(json).toHaveBeenCalledWith(
    expect.objectContaining({ success: true }),
    200,
  )
  expect(mocks.tx.bookingDetail.update).not.toHaveBeenCalled()
  expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ total: 300000 }),
    }),
  )
})
it.each([
  { isManagement: false },
  { isManagement: true, managementValidFrom: new Date('2040-01-03T00:00:00Z') },
])(
  'retains the regular court tariff outside management eligibility %j',
  async (customer) => {
    mocks.payload.coachSlots = []
    Object.assign(mocks.rules[0], {
      managementPadelHappyHourlyPrice: 100000,
      managementCoachHourlyPrice: 0,
    })
    mocks.tx.user.findUnique.mockResolvedValue({
      id: 'customer',
      managementPadelHappyHourlyPrice: 100000,
      managementCoachHourlyPrice: 0,
      ...customer,
    })
    mocks.payload.expectedTotal = 150000
    const json = await checkout()
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true }),
      200,
    )
    expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ total: 150000 }),
      }),
    )
  },
)

it('uses the normal court tariff when the account price is zero', async () => {
  mocks.payload.coachSlots = []
  mocks.payload.expectedTotal = 150000
  Object.assign(mocks.rules[0], {
    managementCourtHourlyPrice: 12345,
    managementCoachHourlyPrice: 12345,
  })
  mocks.tx.user.findUnique.mockResolvedValue({
    id: 'customer',
    isManagement: true,
    managementCourtHourlyPrice: 0,
    managementCoachHourlyPrice: 0,
  })
  const json = await checkout('CASHIER')
  expect(json).toHaveBeenCalledWith(
    expect.objectContaining({ success: true }),
    200,
  )
  expect(mocks.tx.bookingDetail.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ discountPrice: 150000 }),
  })
  expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ total: 150000 }),
    }),
  )
})

it.each([
  ['PADEL', 'TENNIS'],
  ['TENNIS', 'PADEL'],
])(
  'never debits a %s package for %s court slots',
  async (packageSport, courtSport) => {
    const [court] = await mocks.tx.slot.findMany({ where: { type: 'COURT' } })
    court.court.sport = courtSport
    mocks.tx.slot.findMany.mockResolvedValue([court])
    mocks.payload.coachSlots = []
    mocks.payload.useMembership = true
    mocks.payload.expectedTotal = 150000
    mocks.tx.membershipUser = {
      findMany: vi.fn().mockResolvedValue([
        {
          id: 'wrong-wallet',
          remainingSessions: 78,
          membership: { sport: packageSport, type: 'ALL_HOUR' },
        },
      ]),
      update: vi.fn(),
      updateMany: vi.fn(),
    }
    const json = await checkout('CASHIER')
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ success: true }),
      200,
    )
    expect(mocks.tx.membershipUser.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ membership: { sport: courtSport } }),
      }),
    )
    expect(mocks.tx.membershipUser.update).not.toHaveBeenCalled()
    expect(mocks.tx.membershipUser.updateMany).not.toHaveBeenCalled()
    expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ total: 150000 }),
      }),
    )
  },
)

it('persists the matching court slot on a regular coach checkout', async () => {
  await checkout()
  expect(mocks.tx.bookingCoach.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      slotId: 'coach-slot',
      courtSlotId: 'court-slot',
    }),
  })
})

it.each([
  ['PADEL', 10, 100000],
  ['PADEL', 18, 150000],
  ['TENNIS', 10, 80000],
  ['TENNIS', 18, 120000],
])(
  'persists %s at hour %s using the standalone Happy/Peak price in the invoice',
  async (sport, hour, expected) => {
    const [court] = await mocks.tx.slot.findMany({ where: { type: 'COURT' } })
    const startAt = new Date(
      `2040-01-02T${String(hour).padStart(2, '0')}:00:00Z`,
    )
    mocks.tx.slot.findMany.mockResolvedValue([
      {
        ...court,
        startAt,
        endAt: new Date(+startAt + 3600000),
        court: { sport },
      },
    ])
    mocks.tx.user.findUnique.mockResolvedValue({
      id: 'customer',
      isManagement: true,
      managementValidUntil: new Date('2020-01-01T00:00:00Z'),
      managementCourtHourlyPrice: 1,
      managementCoachHourlyPrice: 1,
      managementPadelHappyHourlyPrice: 100000,
      managementPadelPeakHourlyPrice: 150000,
      managementTennisHappyHourlyPrice: 80000,
      managementTennisPeakHourlyPrice: 120000,
    })
    mocks.payload.coachSlots = []
    mocks.payload.expectedTotal = expected
    await checkout('CASHIER')
    expect(mocks.tx.bookingDetail.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ discountPrice: expected }),
    })
    expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ total: expected }),
      }),
    )
  },
)

function membershipPacks() {
  const old = {
    id: 'old-pack',
    createdAt: new Date('2025-01-01'),
    remainingSessions: 2,
    purchasedType: 'ALL_HOUR',
    membership: { sport: 'PADEL', type: 'ALL_HOUR' },
    invoice: { status: 'PAID', paidAt: new Date('2025-01-01') },
  }
  const fresh = {
    ...old,
    id: 'new-pack',
    remainingSessions: 100,
    createdAt: new Date('2026-01-01'),
    invoice: { status: 'PAID', paidAt: new Date('2026-01-01') },
  }
  mocks.tx.membershipUser = {
    findMany: vi
      .fn()
      .mockImplementation(async ({ where }) =>
        [fresh, old].filter((p) => !where.id || p.id === where.id),
      ),
    update: vi.fn(),
  }
  mocks.payload.coachSlots = []
  mocks.payload.useMembership = true
  return { old, fresh }
}
it.each(['ADMIN', 'CASHIER'])(
  'honors an explicit package choice for %s with ownership and payment filters',
  async (role) => {
    membershipPacks()
    mocks.payload.membershipUserId = 'new-pack'
    await checkout(role)
    expect(mocks.tx.membershipUser.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          userId: 'customer',
          id: 'new-pack',
          invoice: { status: 'PAID' },
          remainingSessions: { gte: 1 },
        }),
      }),
    )
    expect(mocks.tx.membershipUser.update).toHaveBeenCalledWith({
      where: { id: 'new-pack' },
      data: { remainingSessions: 99, isExpired: false },
    })
  },
)
it('rejects an unavailable explicit package instead of silently charging a different wallet or cash', async () => {
  membershipPacks()
  mocks.payload.membershipUserId = 'another-customers-pack'
  await expect(checkout()).rejects.toThrow('Paket pilihan tidak tersedia')
  expect(mocks.tx.membershipUser.update).not.toHaveBeenCalled()
  expect(mocks.tx.invoice.create).not.toHaveBeenCalled()
})
it('uses oldest positive quota for a new routine even if a newer package was selected for ordinary booking', async () => {
  membershipPacks()
  mocks.payload.membershipUserId = 'new-pack'
  mocks.payload.recurringBooking = { mode: 'ROLLING' }
  await checkout('CASHIER')
  expect(
    mocks.tx.membershipUser.findMany.mock.calls[0][0].where.id,
  ).toBeUndefined()
  expect(mocks.tx.membershipUser.update).not.toHaveBeenCalled()
  expect(mocks.tx.booking.update).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        membershipUserId: 'old-pack',
        membershipSessionsUsed: 0,
      }),
    }),
  )
})
it('starts a routine on the next purchase when the old quota is already spent', async () => {
  const { old, fresh } = membershipPacks()
  mocks.tx.membershipUser.findMany.mockResolvedValue([
    { ...old, remainingSessions: 0 },
    fresh,
  ])
  mocks.payload.recurringBooking = { mode: 'ROLLING' }
  await checkout()
  expect(mocks.tx.booking.update).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        membershipUserId: 'new-pack',
        membershipSessionsUsed: 0,
      }),
    }),
  )
})

it.each([2, 3, 4])(
  'saves hourly discount for a %i-hour court and charges the reduced invoice',
  async (hours) => {
    mocks.payload.coachSlots = []
    mocks.payload.courtDiscountPerHour = 50000
    const [court] = await mocks.tx.slot.findMany({ where: { type: 'COURT' } })
    court.endAt = new Date(+court.startAt + hours * 3600000)
    court.price = hours * 200000
    mocks.tx.bookingDetail.findFirstOrThrow = vi
      .fn()
      .mockResolvedValue({ id: 'detail', discountPrice: court.price })
    await checkout()
    expect(mocks.tx.bookingDetail.update).toHaveBeenCalledWith({
      where: { id: 'detail' },
      data: { discountPrice: { decrement: hours * 50000 } },
    })
    expect(mocks.tx.booking.update).toHaveBeenCalledWith({
      where: { id: 'booking' },
      data: { courtDiscountPerHour: 50000 },
    })
    expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ total: hours * 150000 }),
      }),
    )
  },
)
it('caps manual discount after the coaching discount without discounting the coach', async () => {
  mocks.payload.courtDiscountPerHour = 500000
  mocks.tx.bookingDetail.findFirstOrThrow = vi
    .fn()
    .mockResolvedValue({ id: 'detail', discountPrice: 105000 })
  await checkout()
  expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ total: 200000 }),
    }),
  )
})

it('records a paid event with its hourly discount and invoice', async () => {
  Object.assign(mocks.payload, {
    purpose: 'EVENT',
    activityName: 'Turnamen',
    coachSlots: [],
    courtDiscountPerHour: 30000,
  })
  mocks.tx.bookingDetail.findFirstOrThrow = vi
    .fn()
    .mockResolvedValue({ id: 'detail', discountPrice: 150000 })
  await checkout()
  expect(mocks.tx.booking.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        purpose: 'EVENT',
        activityName: 'Turnamen',
      }),
    }),
  )
  expect(mocks.tx.invoice.create).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ total: 120000, status: 'PAID' }),
    }),
  )
})
