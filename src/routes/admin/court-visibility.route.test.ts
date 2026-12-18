import { beforeEach, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
const mocks = vi.hoisted(() => ({ update: vi.fn() }))
vi.mock('@/lib/prisma', () => ({ db: { court: { updateMany: mocks.update } } }))
import courtRoute from './court.route'
function app(role?: string) {
  const app = new Hono<any>()
  app.use('*', async (c, next) => {
    if (role) c.set('admin', { id: 'actor', role })
    await next()
  })
  app.route('/admin', courtRoute)
  return app
}
const request = (role?: string, body: unknown = { isPublic: false }) =>
  app(role).request('/admin/courts/court1/visibility', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
beforeEach(() => {
  mocks.update.mockReset().mockResolvedValue({ count: 1 })
})
it('lets only the super admin change visibility', async () => {
  for (const role of ['ADMIN', 'CASHIER', 'ADMIN_VIEWER'])
    expect((await request(role)).status).toBe(403)
  expect(mocks.update).not.toHaveBeenCalled()
  expect((await request('SUPER_ADMIN')).status).toBe(200)
  expect(mocks.update).toHaveBeenCalledWith({
    where: { id: 'court1' },
    data: { isPublic: false },
  })
})
it('rejects malformed visibility settings', async () => {
  expect((await request('SUPER_ADMIN', { isPublic: 'false' })).status).toBe(400)
  expect(mocks.update).not.toHaveBeenCalled()
})
