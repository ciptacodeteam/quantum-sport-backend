import { beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ create: vi.fn() }))
vi.mock('@/lib/prisma', () => ({
  db: { activityLog: { create: mocks.create } },
}))
import {
  activityMutationLogger,
  activityPath,
  isActivityMutation,
} from './activity-log'
import { Hono } from 'hono'

beforeEach(() => vi.clearAllMocks())
it('records staff actions with their result and selected branch without request bodies', async () => {
  const values: Record<string, unknown> = {
    admin: { id: 'staff' },
    branchId: 'cemara',
    activityDetails: { previousPrice: 0, newPrice: 45000, staffId: 'ballboy' },
  }
  const c = {
    req: { method: 'PATCH', path: '/admin/coaching/slots/slot1' },
    res: { status: 200 },
    get: (key: string) => values[key],
    var: { logger: { error: vi.fn() } },
  }
  await activityMutationLogger(c as never, async () => {})
  expect(mocks.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      actorType: 'STAFF',
      actorId: 'staff',
      branchId: 'cemara',
      source: 'ADMIN',
      status: 200,
      details: values.activityDetails,
    }),
  })
})
it('does not recursively log page events, refreshes, or read-only requests', () => {
  expect(isActivityMutation('POST', '/activity-events')).toBe(false)
  expect(isActivityMutation('POST', '/admin/activity-events')).toBe(false)
  expect(isActivityMutation('POST', '/auth/refresh-token')).toBe(false)
  expect(isActivityMutation('GET', '/admin/activity-logs')).toBe(false)
})
it('records unsuccessful server responses', async () => {
  const app = new Hono()
  app.use('*', async (c, next) => { (c as any).set('logger', { error: vi.fn() }); await next() })
  app.use('*', activityMutationLogger as never)
  app.post('/checkout', () => { throw new Error('failed') })
  app.onError((_error, c) => c.json({ error: 'failed' }, 400))
  expect((await app.request('/checkout', { method: 'POST' })).status).toBe(400)
  expect(mocks.create).toHaveBeenCalledWith({ data: expect.objectContaining({ status: 400, path: '/checkout' }) })
})
it('never keeps unsafe path characters and does not interrupt a request if storage fails', async () => {
  expect(activityPath('/checkout?token=secret')).toBe('/checkout')
  mocks.create.mockRejectedValue(new Error('database unavailable'))
  const logger = { error: vi.fn() }
  const c = {
    req: { method: 'POST', path: '/checkout' },
    res: { status: 201 },
    get: () => null,
    var: { logger },
  }
  await expect(
    activityMutationLogger(c as never, async () => {}),
  ).resolves.toBeUndefined()
  expect(logger.error).toHaveBeenCalled()
})
