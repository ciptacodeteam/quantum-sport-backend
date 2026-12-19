import { beforeEach, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import type { AppEnv } from '@/types'
import { branchContext } from '@/lib/branch-context'
const mocks = vi.hoisted(() => ({
  staff: vi.fn(),
  branch: vi.fn(),
  branches: vi.fn(),
}))
vi.mock('@/lib/prisma', () => ({
  db: {
    staff: { findUnique: mocks.staff },
    branch: { findFirst: mocks.branch, findMany: mocks.branches },
  },
}))
import { branchMiddleware } from './branch'
const app = new Hono<AppEnv>()
app.use('*', async (c, next) => {
  c.set(
    'admin',
    c.req.path.startsWith('/admin')
      ? { id: 'staff', role: 'ADMIN', email: 'staff@test.invalid' }
      : null,
  )
  await next()
})
app.use('*', branchMiddleware)
app.all('*', (c) =>
  c.json({
    branchId: c.get('branchId'),
    restrictPrivateCourts: branchContext.getStore()?.restrictPrivateCourts,
    superAdmin: branchContext.getStore()?.isSuperAdmin ?? false,
    membershipMode: branchContext.getStore()?.membershipMode,
  }),
)
beforeEach(() => {
  vi.clearAllMocks()
  mocks.staff.mockResolvedValue({
    role: 'ADMIN',
    branchId: 'cemara',
    isActive: true,
  })
  mocks.branch.mockImplementation(async ({ where }) =>
    ['cemara', 's-parman'].includes(where.id)
      ? { id: where.id, isActive: true }
      : null,
  )
  mocks.branches.mockResolvedValue([{ id: 'cemara' }, { id: 's-parman' }])
})
it('shows all courts and bookings on the schedule while retaining branch and normal visibility restrictions', async () => {
  for (const role of ['ADMIN', 'ADMIN_VIEWER']) {
    mocks.staff.mockResolvedValue({ role, branchId: 'cemara', isActive: true })
    for (const path of ['/admin/bookings/schedule', '/admin/courts?view=schedule']) {
      expect(await (await app.request(path)).json()).toMatchObject({
        branchId: 'cemara', restrictPrivateCourts: false,
      })
      expect((await app.request(path, { headers: { 'X-Branch-ID': 's-parman' } })).status).toBe(403)
    }
    expect(await (await app.request('/admin/courts')).json()).toMatchObject({ restrictPrivateCourts: true })
    expect(await (await app.request('/admin/bookings/schedule', { method: 'POST' })).json()).toMatchObject({ restrictPrivateCourts: true })
  }
})
it('keeps the only active branch when an old client omits the header', async () => {
  mocks.branches.mockResolvedValue([{ id: 'cemara' }])
  expect(await (await app.request('/courts')).json()).toMatchObject({
    branchId: 'cemara',
  })
  expect(await (await app.request('/checkout')).json()).toMatchObject({
    branchId: 'cemara',
  })
})
it('requires an active branch for public booking and checkout', async () => {
  expect((await app.request('/courts')).status).toBe(400)
  expect(
    (await app.request('/courts', { headers: { 'X-Branch-ID': 'missing' } }))
      .status,
  ).toBe(400)
  const response = await app.request('/courts', {
    headers: { 'X-Branch-ID': 's-parman' },
  })
  expect(await response.json()).toMatchObject({ branchId: 's-parman' })
})
it('uses the database staff assignment and rejects headers for other branches', async () => {
  expect(
    (
      await app.request('/admin/courts', {
        headers: { 'X-Branch-ID': 's-parman' },
      })
    ).status,
  ).toBe(403)
  expect(
    (await app.request('/admin/courts', { headers: { 'X-Branch-ID': 'all' } }))
      .status,
  ).toBe(403)
  expect(await (await app.request('/admin/courts')).json()).toMatchObject({
    branchId: 'cemara',
    superAdmin: false,
  })
})
it('allows the actual super admin to select a branch or read combined data despite an old token role', async () => {
  mocks.staff.mockResolvedValue({
    role: 'SUPER_ADMIN',
    branchId: 'cemara',
    isActive: true,
  })
  expect(await (await app.request('/admin/courts')).json()).toMatchObject({
    branchId: null,
    superAdmin: true,
  })
  expect(
    await (
      await app.request('/admin/courts', {
        headers: { 'X-Branch-ID': 's-parman' },
      })
    ).json(),
  ).toMatchObject({ branchId: 's-parman', superAdmin: true })
})
it('lets admin scope an inactive branch while public clients cannot', async () => {
  mocks.branch.mockImplementation(async ({ where }) => {
    if (where.id !== 'closed') return null
    if (where.isActive === true) return null
    return { id: 'closed', isActive: false }
  })
  mocks.staff.mockResolvedValue({
    role: 'SUPER_ADMIN',
    branchId: 'cemara',
    isActive: true,
  })
  expect(
    await (
      await app.request('/admin/analytics/court-performance', {
        headers: { 'X-Branch-ID': 'closed' },
      })
    ).json(),
  ).toMatchObject({ branchId: 'closed', superAdmin: true })
  expect(
    (await app.request('/courts', { headers: { 'X-Branch-ID': 'closed' } }))
      .status,
  ).toBe(400)
})
it('keeps the entire customer Value Pack flow branch-independent', async () => {
  expect((await app.request('/memberships/my/tracking')).status).toBe(200)
  expect((await app.request('/memberships/my')).status).toBe(200)
  expect((await app.request('/memberships/my/active')).status).toBe(200)
  expect((await app.request('/invoices/INV-TEST')).status).toBe(200)
})
it('uses the selling branch for financial reports and membership transaction administration', async () => {
  expect(await (await app.request('/admin/analytics')).json()).toMatchObject({
    membershipMode: 'sales',
  })
  expect(
    await (await app.request('/admin/membership-transactions')).json(),
  ).toMatchObject({ membershipMode: 'sales' })
  expect(await (await app.request('/admin/checkout')).json()).toMatchObject({
    membershipMode: 'wallet',
  })
})
it('does not leak the selected branch across concurrent requests', async () => {
  const responses = await Promise.all(
    ['cemara', 's-parman'].map((id) =>
      app.request('/courts', { headers: { 'X-Branch-ID': id } }),
    ),
  )
  expect(await responses[0].json()).toMatchObject({ branchId: 'cemara' })
  expect(await responses[1].json()).toMatchObject({ branchId: 's-parman' })
  expect(branchContext.getStore()).toBeUndefined()
})
it('serves shared banners without a selected public branch', async () => {
  for (const path of ['/banners', '/banners/banner-id']) {
    expect((await app.request(path)).status).toBe(200)
    expect(
      (await app.request(path, { headers: { 'X-Branch-ID': 'missing' } }))
        .status,
    ).toBe(200)
  }
})
it('keeps admin banners global even when a branch header is present', async () => {
  for (const branch of ['cemara', 's-parman', 'all']) {
    const response = await app.request('/admin/banners', {
      method: 'POST',
      headers: { 'X-Branch-ID': branch },
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ superAdmin: false })
    expect(mocks.branch).not.toHaveBeenCalled()
  }
})
it.each([
  '/memberships',
  '/memberships/product',
  '/memberships/checkout',
  '/memberships/product/renewal-preview',
])(
  'does not require or inherit the selected booking branch for %s',
  async (path) => {
    expect((await app.request(path)).status).toBe(200)
    const response = await app.request(path, {
      headers: { 'X-Branch-ID': 'unrelated-old-branch' },
    })
    expect(response.status).toBe(200)
    expect(
      ((await response.json()) as { branchId?: string }).branchId,
    ).toBeUndefined()
    expect(mocks.branch).not.toHaveBeenCalled()
  },
)

it('lets cashiers see and book private courts only in their assigned branch', async () => {
  mocks.staff.mockResolvedValue({ role: 'CASHIER', branchId: 'cemara', isActive: true })
  for (const [path, method] of [
    ['/admin/courts', 'GET'],
    ['/admin/courts/slots', 'GET'],
    ['/admin/checkout', 'POST'],
    ['/admin/bookings/internal', 'POST'],
    ['/admin/bookings', 'GET'],
  ]) {
    expect(await (await app.request(path, { method })).json()).toMatchObject({
      branchId: 'cemara', superAdmin: false, restrictPrivateCourts: false,
    })
  }
  expect((await app.request('/admin/checkout', {
    method: 'POST', headers: { 'X-Branch-ID': 's-parman' },
  })).status).toBe(403)
  expect((await app.request('/admin/bookings/internal', {
    method: 'POST', headers: { 'X-Branch-ID': 's-parman' },
  })).status).toBe(403)
  expect(await (await app.request('/admin/bookings/unrelated', { method: 'POST' })).json())
    .toMatchObject({ restrictPrivateCourts: true })
  expect(await (await app.request('/admin/courts/id', { method: 'PUT' })).json())
    .toMatchObject({ restrictPrivateCourts: true })
})
