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
