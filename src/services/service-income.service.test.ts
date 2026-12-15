import { beforeEach, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import * as XLSX from 'xlsx'
const mocks = vi.hoisted(() => ({
  invoices: vi.fn(),
  usages: vi.fn(),
  hourly: vi.fn(),
  coaches: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({
  db: {
    invoice: { findMany: mocks.invoices },
    inHouseUsage: { findMany: mocks.usages },
    bookingCoach: { findMany: mocks.hourly },
    staff: { findMany: mocks.coaches },
  },
}))
import {
  allocateServicePayment,
  buildServiceIncome,
  getServiceIncome,
} from './service-income.service'
import {
  serviceIncomeHandler,
  serviceIncomeExportHandler,
} from '@/handlers/admin/service-income.handler'

const item = (id: string, price: number, group = 'club-a') => ({
  id,
  price,
  status: 'CONFIRMED',
  coachingGroupId: group,
  coachingGroupName: group === 'club-a' ? 'Club A' : 'Club B',
  slot: {
    staff: { id: `staff-${id}`, name: `Petugas ${id}`, coachType: 'PADEL' },
    startAt: new Date('2026-11-10T12:00:00Z'),
    endAt: new Date('2026-11-10T13:00:00Z'),
  },
})
const invoice = () => ({
  id: 'invoice',
  number: 'INV-001',
  status: 'PAID',
  paidAt: new Date('2026-11-05T17:30:00Z'),
  total: 405000,
  processingFee: 5000,
  branchId: 'cemara',
  branch: { name: 'Cemara' },
  user: { name: 'Andi' },
  booking: {
    id: 'booking',
    status: 'CONFIRMED',
    purpose: 'REGULAR',
    totalPrice: 400000,
    promoDiscountAmount: 0,
    coaches: [item('coach', 150000)],
    ballboys: [item('ballboy', 50000)],
  },
})
const build = (
  data: unknown[],
  filters = {},
  clubs?: Parameters<typeof buildServiceIncome>[2],
) =>
  buildServiceIncome(
    data as Parameters<typeof buildServiceIncome>[0],
    filters,
    clubs,
  )
beforeEach(() => {
  vi.clearAllMocks()
  mocks.invoices.mockResolvedValue([invoice()])
  mocks.usages.mockResolvedValue([])
  mocks.hourly.mockResolvedValue([])
  mocks.coaches.mockResolvedValue([])
})

it('pays 100% of service income, excludes court and fees, and keeps ballboys unassigned', () => {
  const report = build([invoice()])
  expect(report.summary).toEqual({
    totalAmount: 200000,
    coachAmount: 150000,
    ballboyAmount: 50000,
    unassignedAmount: 50000,
    invoiceCount: 1,
    sessions: 2,
    clubCount: 1,
  })
  expect(report.clubs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: 'club-a',
        name: 'Club A',
        totalAmount: 150000,
      }),
      expect.objectContaining({
        id: 'unassigned',
        name: 'Tanpa Club',
        totalAmount: 50000,
      }),
    ]),
  )
  expect(report.rows.find((row) => row.service === 'COACH')).toMatchObject({
    staffName: 'Petugas coach',
    clubName: 'Club A',
    startAt: '2026-11-10 12:00:00',
    amount: 150000,
  })
  expect(report.rows.reduce((sum, row) => sum + row.amount, 0)).toBe(
    report.summary.totalAmount,
  )
  expect(report.staff.reduce((sum, row) => sum + row.amount, 0)).toBe(
    report.summary.totalAmount,
  )
})

it('allocates order promos to services without paying out the court share or fees', () => {
  const data = invoice()
  data.total = 365000
  data.booking.totalPrice = 360000
  data.booking.promoDiscountAmount = 40000
  const report = build([data])
  expect(report.summary).toMatchObject({
    totalAmount: 180000,
    coachAmount: 135000,
    ballboyAmount: 45000,
  })
  expect(report.rows.reduce((sum, row) => sum + row.discount, 0)).toBe(20000)
})

it('does not reallocate cancelled service income to the remaining club', () => {
  const data = invoice()
  data.booking.coaches[0].status = 'CANCELLED'
  data.total = 365000
  data.booking.totalPrice = 360000
  data.booking.promoDiscountAmount = 40000
  expect(build([data]).summary).toMatchObject({
    totalAmount: 45000,
    coachAmount: 0,
    ballboyAmount: 45000,
  })
})

it.each(['PENDING', 'REFUNDED', 'CANCELLED', 'EXPIRED'])(
  'excludes %s invoices',
  (status) => {
    expect(build([{ ...invoice(), status }]).summary.totalAmount).toBe(0)
  },
)
it('excludes cancelled bookings, internal bookings and missing paid date', () => {
  const original = invoice()
  expect(
    build([
      { ...original, booking: { ...original.booking, status: 'CANCELLED' } },
      {
        ...original,
        booking: { ...original.booking, purpose: 'COACH_TRAINING' },
      },
      { ...original, paidAt: null },
    ]).rows,
  ).toEqual([])
})

const zeroCoachInvoice = () => {
  const data = invoice()
  data.total = 0
  data.processingFee = 0
  data.booking.totalPrice = 0
  data.booking.coaches = [item('free-coach', 0, 'club-b')]
  data.booking.ballboys = []
  return data
}

it('shows zero-price coaches and their clubs without adding income', () => {
  const report = build([zeroCoachInvoice()])
  expect(report.rows).toEqual([
    expect.objectContaining({
      id: 'COACH:free-coach',
      clubId: 'club-b',
      clubName: 'Club B',
      servicePrice: 0,
      discount: 0,
      amount: 0,
      hours: 1,
      isClubSettled: false,
    }),
  ])
  expect(report.summary).toMatchObject({
    totalAmount: 0,
    coachAmount: 0,
    sessions: 1,
    clubCount: 1,
  })
  expect(report.clubs).toEqual([
    expect.objectContaining({
      id: 'club-b',
      totalAmount: 0,
      sessions: 1,
      hours: 1,
    }),
  ])
  expect(report.staff).toEqual([
    expect.objectContaining({
      name: 'Petugas free-coach',
      amount: 0,
      sessions: 1,
    }),
  ])
  expect(report.options.clubs).toEqual([{ id: 'club-b', name: 'Club B' }])
})

it('filters zero-price coaches by recorded club and staff while keeping paid totals unchanged', () => {
  const data = invoice()
  data.booking.coaches.push(item('free-coach', 0, 'club-b'))
  expect(build([data]).summary.totalAmount).toBe(200000)
  const report = build([data], {
    service: 'COACH',
    clubId: 'club-b',
    staffId: 'staff-free-coach',
  })
  expect(report.rows.map((row) => row.id)).toEqual(['COACH:free-coach'])
  expect(report.summary).toMatchObject({ totalAmount: 0, sessions: 1 })
  expect(report.options.clubs).toContainEqual({ id: 'club-a', name: 'Club A' })
  expect(report.options.clubs).toContainEqual({ id: 'club-b', name: 'Club B' })
  expect(build([data], { service: 'BALLBOY', clubId: 'club-b' }).rows).toEqual(
    [],
  )
  expect(build([data], { staffId: 'other', clubId: 'club-b' }).rows).toEqual([])
})

it('excludes cancelled zero-price coaches and keeps free ballboy behavior unchanged', () => {
  const data = zeroCoachInvoice()
  data.booking.coaches[0].status = 'CANCELLED'
  data.booking.ballboys = [item('free-ballboy', 0)]
  expect(build([data]).rows).toEqual([])
  expect(build([data]).options.clubs).toEqual([])
})

it('preserves the recorded club even after its record is removed', () => {
  const data = invoice()
  data.booking.coaches[0].coachingGroupId = null as unknown as string
  expect(build([data]).clubs).toContainEqual(
    expect.objectContaining({
      id: 'archived:Club A',
      name: 'Club A',
      coachAmount: 150000,
    }),
  )
})

it('keeps summaries, staff and details consistent with club, person and service filters', () => {
  const data = invoice()
  data.booking.coaches.push(item('coach-b', 100000, 'club-b'))
  const report = build([data], {
    clubId: 'club-b',
    staffId: 'staff-coach-b',
    service: 'COACH',
  })
  expect(report.summary).toMatchObject({
    totalAmount: 100000,
    sessions: 1,
    invoiceCount: 1,
    clubCount: 1,
  })
  expect(report.rows).toHaveLength(1)
  expect(report.options.clubs).toHaveLength(3)
  expect(build([data], { clubId: 'unassigned' }).summary.totalAmount).toBe(
    50000,
  )
})

it('rounds in whole rupiah without creating or overpaying service income', () => {
  expect(allocateServicePayment([1, 1, 1], 3, 2)).toEqual([1, 1, 0])
  expect(allocateServicePayment([100, 100], 200, 500)).toEqual([100, 100])
  expect(allocateServicePayment([0], 0, 0)).toEqual([0])
  for (let paid = 0; paid < 40; paid++) {
    const result = allocateServicePayment([7, 11, 13], 40, paid)
    expect(result.every(Number.isInteger)).toBe(true)
    expect(result.reduce((sum, value) => sum + value, 0)).toBeLessThanOrEqual(
      paid,
    )
  }
})

it('queries the same branch-scoped paid invoice set by payment date, not session date', async () => {
  const from = new Date('2026-11-05T17:00:00Z'),
    to = new Date('2026-11-06T16:59:59.999Z')
  await getServiceIncome(from, to)
  expect(mocks.invoices.mock.calls[0][0].where).toEqual({
    status: 'PAID',
    paidAt: { gte: from, lte: to },
    booking: {
      is: {
        status: 'CONFIRMED',
        purpose: { in: ['REGULAR', 'EVENT'] },
        OR: [
          { coaches: { some: {} } },
          { ballboys: { some: {} } },
          { serviceForBookingId: { not: null } },
        ],
      },
    },
  })
})

const request = (query: string, role?: string, exportFile = false) => {
  const app = new Hono<any>()
  app.use('*', async (c, next) => {
    if (role) c.set('admin', { role })
    await next()
  })
  if (exportFile) app.get('/report', ...serviceIncomeExportHandler)
  else app.get('/report', ...serviceIncomeHandler)
  return app.request(`/report?${query}`)
}
const valid = 'startDate=2026-11-05T17:00:00Z&endDate=2026-11-06T16:59:59.999Z'
it('moves historic income, zero-price sessions, filter options and Excel rows to the current coach group', async () => {
  const data = invoice()
  data.booking.coaches.push(item('free', 0))
  mocks.invoices.mockResolvedValue([data])
  mocks.coaches.mockResolvedValue(
    ['staff-coach', 'staff-free'].map((id) => ({
      id,
      coachingGroups: [{ group: { id: 'club-b', name: 'Club B' } }],
    })),
  )
  const report = await getServiceIncome(
    new Date('2026-11-01'),
    new Date('2026-11-30'),
    { clubId: 'club-b' },
  )
  expect(report.rows).toHaveLength(2)
  expect(
    report.rows.every(
      (row) => row.clubId === 'club-b' && row.clubName === 'Club B',
    ),
  ).toBe(true)
  expect(report.summary).toMatchObject({ totalAmount: 150000, sessions: 2 })
  expect(report.options.clubs).not.toContainEqual({
    id: 'club-a',
    name: 'Club A',
  })
  // The original booking remains an audit snapshot rather than being rewritten.
  expect(data.booking.coaches[0].coachingGroupId).toBe('club-a')
  const response = await request(
    `${valid}&clubId=club-b&service=COACH`,
    'ADMIN',
    true,
  )
  const book = XLSX.read(Buffer.from(await response.arrayBuffer()))
  const rows = XLSX.utils.sheet_to_json(
    book.Sheets['Detail transaksi'],
  ) as any[]
  expect(rows).toHaveLength(2)
  expect(rows.every((row) => row.Club === 'Club B')).toBe(true)
  expect(rows.reduce((sum, row) => sum + row['Hak club (100%)'], 0)).toBe(
    150000,
  )
  const old = await getServiceIncome(
    new Date('2026-11-01'),
    new Date('2026-11-30'),
    { clubId: 'club-a' },
  )
  expect(old.rows).toEqual([])
})

it('keeps recorded attribution for multiple memberships and treats an independent coach as unassigned', () => {
  const data = invoice()
  const clubs = new Map([
    [
      'staff-coach',
      [
        { id: 'club-a', name: 'Club A' },
        { id: 'club-b', name: 'Club B' },
      ],
    ],
  ])
  expect(build([data], { service: 'COACH' }, clubs).rows[0].clubId).toBe(
    'club-a',
  )
  expect(build([data], { service: 'COACH' }, clubs).summary.totalAmount).toBe(
    150000,
  )
  clubs.set('staff-coach', [])
  expect(
    build([data], { service: 'COACH', clubId: 'unassigned' }, clubs).rows[0],
  ).toMatchObject({ clubId: null, clubName: 'Tanpa Club' })
})

it('uses the current group for coach income recorded only in reschedule charges', async () => {
  const data: any = invoice()
  data.booking.coaches = []
  data.booking.ballboys = []
  data.payment = {
    meta: {
      source: 'ADMIN_COURT_RESCHEDULE',
      detailId: 'detail',
      courtBookingId: 'original',
      courtAmount: 0,
      services: [
        {
          serviceId: 'service',
          kind: 'COACH',
          amount: 50000,
          staffId: 'staff-coach',
          staffName: 'Petugas coach',
          clubId: 'club-a',
          clubName: 'Club A',
          startAt: '2026-11-10T12:00:00Z',
          endAt: '2026-11-10T13:00:00Z',
        },
      ],
    },
  }
  mocks.invoices.mockResolvedValue([data])
  mocks.coaches.mockResolvedValue([
    {
      id: 'staff-coach',
      coachType: 'PADEL_TENNIS',
      coachingGroups: [{ group: { id: 'club-b', name: 'Club B' } }],
    },
  ])
  const report = await getServiceIncome(
    new Date('2026-11-01'),
    new Date('2026-11-30'),
    { clubId: 'club-b', coachType: 'PADEL_TENNIS' },
  )
  expect(report.rows).toEqual([
    expect.objectContaining({
      clubId: 'club-b',
      clubName: 'Club B',
      amount: 50000,
      hours: 0,
    }),
  ])
  expect(mocks.coaches).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { id: { in: ['staff-coach'] }, role: 'COACH' },
    }),
  )
})
it('exports zero-price coach bookings for the selected club at zero income', async () => {
  mocks.invoices.mockResolvedValue([invoice(), zeroCoachInvoice()])
  const response = await request(
    `${valid}&clubId=club-b&service=COACH`,
    'ADMIN',
    true,
  )
  expect(response.status).toBe(200)
  const book = XLSX.read(Buffer.from(await response.arrayBuffer()))
  expect(XLSX.utils.sheet_to_json(book.Sheets['Detail transaksi'])).toEqual([
    expect.objectContaining({
      Club: 'Club B',
      Nama: 'Petugas free-coach',
      'Biaya jasa': 0,
      'Hak club (100%)': 0,
    }),
  ])
  expect(XLSX.utils.sheet_to_json(book.Sheets['Per club'])).toEqual([
    expect.objectContaining({
      Club: 'Club B',
      'Total hak': 0,
      Sesi: 1,
      Jam: 1,
    }),
  ])
})
it.each(['ADMIN', 'SUPER_ADMIN', 'ADMIN_VIEWER'])(
  'allows %s to read financial report',
  async (role) => {
    expect((await request(valid, role)).status).toBe(200)
  },
)
it('rejects unauthenticated access and unrelated staff roles', async () => {
  expect((await request(valid)).status).toBe(401)
  expect((await request(valid, 'COACH')).status).toBe(403)
  expect(mocks.invoices).not.toHaveBeenCalled()
})
it('rejects reversed, invalid and unbounded date ranges', async () => {
  for (const query of [
    '',
    'startDate=no&endDate=no',
    'startDate=2026-11-06T00:00:00Z&endDate=2026-11-05T00:00:00Z',
    'startDate=2020-01-01T00:00:00Z&endDate=2026-11-05T00:00:00Z',
  ])
    expect((await request(query, 'ADMIN')).status).toBe(422)
  expect(mocks.invoices).not.toHaveBeenCalled()
})
it('exports an Excel workbook that matches the selected club and service filters', async () => {
  const response = await request(
    `${valid}&clubId=unassigned&service=BALLBOY`,
    'ADMIN',
    true,
  )
  expect(response.status).toBe(200)
  expect(response.headers.get('Content-Type')).toContain('spreadsheetml')
  const book = XLSX.read(Buffer.from(await response.arrayBuffer()))
  const rows = XLSX.utils.sheet_to_json(
    book.Sheets['Detail transaksi'],
  ) as Record<string, unknown>[]
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    Jenis: 'BALLBOY',
    Club: 'Tanpa Club',
    'Hak club (100%)': 50000,
  })
})

it.each(['COACH', 'BALLBOY', 'BOTH'])(
  'excludes cancelled %s from every report total while preserving active services',
  (kind) => {
    const data = invoice()
    if (kind !== 'BALLBOY') data.booking.coaches[0].status = 'CANCELLED'
    if (kind !== 'COACH') data.booking.ballboys[0].status = 'CANCELLED'
    const report = build([data])
    const expected = kind === 'COACH' ? 50000 : kind === 'BALLBOY' ? 150000 : 0
    expect(report.summary.totalAmount).toBe(expected)
    expect(report.rows.reduce((total, row) => total + row.amount, 0)).toBe(
      expected,
    )
    expect(report.staff.reduce((total, row) => total + row.amount, 0)).toBe(
      expected,
    )
    expect(
      report.clubs.reduce((total, row) => total + row.totalAmount, 0),
    ).toBe(expected)
    expect(report.summary.sessions).toBe(kind === 'BOTH' ? 0 : 1)
  },
)
it.each(['COACH', 'BALLBOY'])(
  'excludes a cancelled %s on a separate paid service invoice',
  (kind) => {
    const data = invoice()
    data.booking.totalPrice = kind === 'COACH' ? 150000 : 50000
    data.processingFee = 0
    data.total = data.booking.totalPrice
    if (kind === 'COACH') {
      data.booking.ballboys = []
      data.booking.coaches[0].status = 'CANCELLED'
    } else {
      data.booking.coaches = []
      data.booking.ballboys[0].status = 'CANCELLED'
    }
    const report = build([data])
    expect(data.status).toBe('PAID')
    expect(data.booking.status).toBe('CONFIRMED')
    expect(report.summary).toMatchObject({
      totalAmount: 0,
      coachAmount: 0,
      ballboyAmount: 0,
      invoiceCount: 0,
      sessions: 0,
    })
    expect(report.rows).toEqual([])
    expect(report.staff).toEqual([])
    expect(report.clubs).toEqual([])
  },
)
it('omits cancelled services from the exported details and summary even when invoices remain paid', async () => {
  const data = invoice()
  data.booking.coaches[0].status = 'CANCELLED'
  data.booking.ballboys[0].status = 'CANCELLED'
  mocks.invoices.mockResolvedValue([data])
  const response = await request(valid, 'ADMIN', true)
  expect(response.status).toBe(200)
  const book = XLSX.read(Buffer.from(await response.arrayBuffer()))
  expect(XLSX.utils.sheet_to_json(book.Sheets['Detail transaksi'])).toEqual([])
  expect(XLSX.utils.sheet_to_json(book.Sheets['Per petugas'])).toEqual([])
  expect(XLSX.utils.sheet_to_json(book.Sheets['Ringkasan'])).toEqual([
    expect.objectContaining({
      'Hak coach': 0,
      'Hak ballboy': 0,
      'Total hak club': 0,
    }),
  ])
})

it('shows settled coaches at zero without reallocating their promo share', () => {
  const data = invoice()
  data.total = 365000
  data.booking.totalPrice = 360000
  data.booking.promoDiscountAmount = 40000
  data.booking.coaches.push(item('coach-b', 100000, 'club-b'))
  const before = build([data])
  data.booking.coaches[0] = {
    ...data.booking.coaches[0],
    isClubSettled: true,
  } as any
  const after = build([data])
  expect(after.rows.map((row) => row.id)).toContain('COACH:coach')
  expect(after.clubs.map((row) => row.id)).toContain('club-a')
  expect(after.staff.map((row) => row.name)).toContain('Petugas coach')
  expect(after.summary.totalAmount).toBe(
    before.summary.totalAmount -
      before.rows.find((row) => row.id === 'COACH:coach')!.amount,
  )
  for (const row of after.rows)
    expect(row.amount).toBe(
      row.isClubSettled ? 0 : before.rows.find((r) => r.id === row.id)!.amount,
    )
  data.booking.coaches[0] = {
    ...data.booking.coaches[0],
    isClubSettled: false,
  } as any
  expect(build([data]).summary).toEqual(before.summary)
})
it('exports settled coaches at zero with Lunas status', async () => {
  const data = invoice()
  data.booking.coaches[0] = {
    ...data.booking.coaches[0],
    isClubSettled: true,
  } as any
  mocks.invoices.mockResolvedValue([data])
  const report = await getServiceIncome(
    new Date('2026-11-01'),
    new Date('2026-11-30'),
    { service: 'COACH' },
  )
  expect(report.rows).toEqual([
    expect.objectContaining({
      isClubSettled: true,
      servicePrice: 0,
      amount: 0,
    }),
  ])
  expect(report.summary.totalAmount).toBe(0)
  const response = await request(`${valid}&service=COACH`, 'ADMIN', true)
  expect(response.status).toBe(200)
  const book = XLSX.read(Buffer.from(await response.arrayBuffer()))
  expect(XLSX.utils.sheet_to_json(book.Sheets['Detail transaksi'])).toEqual([
    expect.objectContaining({
      'Status coach': 'Lunas',
      'Biaya jasa': 0,
      'Hak club (100%)': 0,
    }),
  ])
})

it.each([
  { inHouseUsage: { id: 'usage' } },
  { inHouseUsage: null, bookingCoachType: { name: 'Coaching In-house' } },
])(
  'keeps in-house fees out of club payables without changing the club share: %j',
  (source) => {
    const data = invoice()
    data.booking.coaches.push({
      ...item('inhouse', 100000),
      ...source,
    } as any)
    data.booking.totalPrice += 100000
    data.total += 100000
    const report = build([data])
    expect(report.summary.coachAmount).toBe(150000)
    expect(report.summary.ballboyAmount).toBe(50000)
    expect(report.rows.some((row) => row.staffName === 'Petugas inhouse')).toBe(
      false,
    )
  },
)

it('keeps a newly booked zero-price settled coach visible as Lunas without adding any income', () => {
  const data = invoice()
  data.booking.coaches[0] = {
    ...data.booking.coaches[0],
    price: 0,
    isClubSettled: true,
  } as any
  const report = build([data], { service: 'COACH' })
  expect(report.rows).toEqual([
    expect.objectContaining({
      isClubSettled: true,
      servicePrice: 0,
      discount: 0,
      amount: 0,
    }),
  ])
  expect(report.summary.coachAmount).toBe(0)
  expect(report.summary.totalAmount).toBe(0)
})

const usage = () => ({
  id: 'usage-1',
  minutes: 60,
  participants: 2,
  coachAmount: 200000,
  extraAmount: 100000,
  wallet: {
    staffId: 'inhouse-coach',
    staff: { name: 'Coach In-house', coachType: 'PADEL' },
    user: { name: 'Pemakai Paket' },
    packageName: 'Paket 10 jam',
  },
  bookingCoach: {
    bookingId: 'session-booking',
    slot: item('slot', 0).slot,
    booking: { invoice: { id: 'session-invoice', number: 'INV-SESSION' } },
  },
})
it('reports in-house usage separately by session date without adding package allocations to club income', async () => {
  mocks.usages.mockResolvedValue([usage()])
  const report = await getServiceIncome(
    new Date('2026-11-09T17:00:00Z'),
    new Date('2026-11-10T16:59:59.999Z'),
  )
  expect(report.summary.totalAmount).toBe(200000)
  expect(report.inHouse).toMatchObject({
    sessions: 1,
    hours: 1,
    coachAmount: 200000,
    extraAmount: 100000,
  })
  expect(report.inHouse.rows[0]).toMatchObject({
    customerName: 'Pemakai Paket',
    staffName: 'Coach In-house',
    startAt: '2026-11-10 12:00:00',
  })
  expect(report.options.staff).toContainEqual({
    id: 'inhouse-coach',
    name: 'Coach In-house',
  })
  expect(mocks.usages).toHaveBeenCalledWith(
    expect.objectContaining({
      where: {
        restoredAt: null,
        wallet: { deletedAt: null, invoice: { is: { status: 'PAID' } } },
        bookingCoach: {
          status: 'CONFIRMED',
          booking: {
            status: 'CONFIRMED',
            purpose: { in: ['REGULAR', 'EVENT'] },
          },
          slot: {
            startAt: {
              gte: new Date('2026-11-10T00:00:00Z'),
              lte: new Date('2026-11-10T23:59:59.999Z'),
            },
          },
        },
      },
    }),
  )
})
it.each([
  [{ service: 'BALLBOY' }, 0],
  [{ clubId: 'unassigned' }, 0],
  [{ staffId: 'other' }, 0],
  [{ service: 'INHOUSE', staffId: 'inhouse-coach' }, 1],
  [{ service: 'COACH' }, 1],
] as const)(
  'filters in-house usage consistently: %j',
  async (filters, sessions) => {
    mocks.usages.mockResolvedValue([usage()])
    const report = await getServiceIncome(
      new Date('2026-11-01'),
      new Date('2026-11-30'),
      filters,
    )
    expect(report.inHouse.sessions).toBe(sessions)
    if ('service' in filters && filters.service === 'INHOUSE')
      expect(report.summary.totalAmount).toBe(0)
  },
)
it('exports in-house customers and usage without treating package allocation as club revenue', async () => {
  mocks.usages.mockResolvedValue([usage()])
  const response = await request(`${valid}&service=INHOUSE`, 'ADMIN', true)
  expect(response.status).toBe(200)
  const book = XLSX.read(Buffer.from(await response.arrayBuffer()))
  expect(XLSX.utils.sheet_to_json(book.Sheets['Pemakaian in-house'])).toEqual([
    expect.objectContaining({
      Pelanggan: 'Pemakai Paket',
      Coach: 'Coach In-house',
      Jam: 1,
      'Nilai jasa / alokasi coach': 200000,
    }),
  ])
  expect(XLSX.utils.sheet_to_json(book.Sheets['Detail transaksi'])).toEqual([])
})

it('includes paid hourly in-house customers without a package and avoids duplicating package sessions', async () => {
  mocks.hourly.mockResolvedValue([
    {
      id: 'hourly',
      bookingId: 'hourly-booking',
      price: 300000,
      description: 'In-house satuan; 2 peserta',
      slot: {
        ...item('hourly', 0).slot,
        staffId: 'hourly-coach',
        staff: { id: 'hourly-coach', name: 'Coach Satuan' },
      },
      booking: {
        user: { name: 'Pelanggan Satuan' },
        invoice: { id: 'hourly-invoice', number: 'INV-HOURLY' },
      },
    },
  ])
  const report = await getServiceIncome(
    new Date('2026-11-01'),
    new Date('2026-11-30'),
    { service: 'INHOUSE' },
  )
  expect(report.inHouse).toMatchObject({
    sessions: 1,
    hours: 1,
    coachAmount: 300000,
    extraAmount: 0,
  })
  expect(report.inHouse.rows[0]).toMatchObject({
    customerName: 'Pelanggan Satuan',
    packageName: 'Satuan',
    participants: 2,
    extraAmount: null,
  })
  expect(report.summary.totalAmount).toBe(0)
  expect(mocks.hourly).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        inHouseUsage: { is: null },
        status: 'CONFIRMED',
        bookingCoachType: { name: 'Coaching In-house' },
        booking: {
          status: 'CONFIRMED',
          purpose: { in: ['REGULAR', 'EVENT'] },
          invoice: { is: { status: 'PAID' } },
        },
      }),
    }),
  )
})

it.each(['PADEL', 'TENNIS', 'PADEL_TENNIS'] as const)(
  'filters exact coach types without mixing dual-sport coaches into %s',
  (coachType) => {
    const data = invoice()
    data.booking.coaches = ['PADEL', 'TENNIS', 'PADEL_TENNIS'].map((type) => {
      const coach = item(type, type === 'PADEL_TENNIS' ? 0 : 50000)
      coach.slot.staff.coachType = type
      return coach
    })
    data.booking.ballboys = []
    const report = build([data], { coachType })
    expect(report.rows.map((row) => row.id)).toEqual([`COACH:${coachType}`])
    expect(report.summary.sessions).toBe(1)
    expect(report.summary.totalAmount).toBe(
      coachType === 'PADEL_TENNIS' ? 0 : 50000,
    )
  },
)
it.each(['PADEL', 'TENNIS', 'PADEL_TENNIS'] as const)(
  'applies %s to in-house package and hourly sessions',
  async (coachType) => {
    mocks.usages.mockResolvedValue(
      ['PADEL', 'TENNIS', 'PADEL_TENNIS'].map((type) => {
        const row = usage()
        row.id = type
        row.wallet.staff.coachType = type
        return row
      }),
    )
    mocks.hourly.mockResolvedValue(
      ['PADEL', 'TENNIS', 'PADEL_TENNIS'].map((type) => ({
        id: type,
        bookingId: 'booking',
        price: 100000,
        description: null,
        slot: {
          ...item(type, 0).slot,
          staffId: type,
          staff: { id: type, name: type, coachType: type },
        },
        booking: {
          user: { name: 'Customer' },
          invoice: { id: 'invoice', number: 'INV-1' },
        },
      })),
    )
    const report = await getServiceIncome(
      new Date('2026-11-01'),
      new Date('2026-11-30'),
      { coachType },
    )
    expect(report.inHouse.rows.map((row) => row.id).sort()).toEqual(
      [`HOURLY:${coachType}`, coachType].sort(),
    )
  },
)
it('exports only the selected dual-sport coach type', async () => {
  const data = invoice()
  data.booking.coaches[0].slot.staff.coachType = 'PADEL_TENNIS'
  data.booking.coaches.push(item('padel', 50000))
  const tennis = item('tennis', 50000)
  tennis.slot.staff.coachType = 'TENNIS'
  data.booking.coaches.push(tennis)
  mocks.invoices.mockResolvedValue([data])
  const response = await request(
    `${valid}&coachType=PADEL_TENNIS&service=COACH`,
    'ADMIN',
    true,
  )
  expect(response.status).toBe(200)
  const book = XLSX.read(Buffer.from(await response.arrayBuffer()))
  expect(XLSX.utils.sheet_to_json(book.Sheets['Detail transaksi'])).toEqual([
    expect.objectContaining({ Nama: 'Petugas coach' }),
  ])
})
