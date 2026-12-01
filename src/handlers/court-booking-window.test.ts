import { beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ courts: vi.fn() }))
vi.mock('@/lib/prisma', () => ({ db: { court: { findMany: mocks.courts } } }))
vi.mock('@/lib/create-app', () => ({
  factory: { createHandlers: (...handlers: unknown[]) => handlers },
}))
vi.mock('@/services/rolling-court-schedule.service', () => ({
  ensureRollingCourtSchedules: vi.fn(),
}))
vi.mock('@/services/upload.service', () => ({ getFileUrl: vi.fn() }))
import { getCourtBookingWindowHandler } from './court.handler'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.courts.mockResolvedValue([
    { bookingWindowMonths: 1, adminBookingWindowMonths: 3, slot: [] },
  ])
})
it.each([
  ['/courts/booking-window', undefined, 1],
  ['/courts/booking-window', 'SUPER_ADMIN', 1],
  ['/admin/courts/booking-window', 'SUPER_ADMIN', 3],
  ['/admin/courts/booking-window', 'CASHIER', 3],
  ['/admin/courts/booking-window', 'ADMIN', 1],
])(
  'returns the correct calendar window for %s (%s)',
  async (path, role, months) => {
    const response = await (getCourtBookingWindowHandler.at(-1) as any)({
      req: { path, valid: () => ({ courtSport: 'PADEL' }) },
      get: () => ({ role }),
      json: (body: unknown) => body,
    })
    expect(response.data.months).toBe(months)
  },
)
