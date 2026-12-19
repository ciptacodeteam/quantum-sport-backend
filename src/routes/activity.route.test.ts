import { expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(0) }))
vi.mock('@/lib/prisma', () => ({ db: {
  activityLog: { findMany: mocks.findMany, count: mocks.count },
  staff: { findMany: vi.fn().mockResolvedValue([]) },
  user: { findMany: vi.fn().mockResolvedValue([]) },
} }))
vi.mock('@/lib/create-app', async () => {
  const { Hono } = await import('hono')
  return { createRouter: () => new Hono({ strict: false }) }
})
import { Hono } from 'hono'
import { adminActivityRoute } from './activity.route'
function app(role: string) {
  const server = new Hono()
  server.use('*', async (c, next) => { (c as any).set('admin', { id: 'actor', role }); (c as any).set('branchId', 'cemara'); await next() })
  server.route('/', adminActivityRoute)
  return server
}
it('limits the central log to admins', async () => {
  expect((await app('CASHIER').request('/activity-logs')).status).not.toBe(200)
  expect((await app('ADMIN_VIEWER').request('/activity-logs')).status).not.toBe(200)
  expect((await app('ADMIN').request('/activity-logs')).status).toBe(200)
  expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { branchId: 'cemara' } }))
})

it('paginates filtered activities with the requested page size', async () => {
  const server = app('ADMIN')
  const response = await server.request('/activity-logs?page=3&limit=20&source=WEB&event=CLICK')
  expect(await response.json()).toMatchObject({ data: { page: 3, limit: 20 } })
  expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: { branchId: 'cemara', source: 'WEB', event: 'CLICK' },
    skip: 40,
    take: 20,
  }))
  expect((await server.request('/activity-logs?limit=51')).status).toBe(400)
})
