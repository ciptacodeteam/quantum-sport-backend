import { Hono } from 'hono'
import { beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ convert: vi.fn() }))
vi.mock('@/services/membership-to-regular.service', () => ({
  convertMembershipToRegular: mocks.convert,
}))
import { convertMembershipToRegularHandler } from './membership-to-regular.handler'
function app(role?: string) {
  const app = new Hono<any>()
  app.use('*', async (c, next) => {
    if (role) c.set('admin', { id: 'actor', role })
    await next()
  })
  app.post(
    '/bookings/:id/membership-to-regular',
    ...convertMembershipToRegularHandler,
  )
  return app
}
beforeEach(() => {
  vi.clearAllMocks()
  mocks.convert.mockResolvedValue({ restoredSessions: 1 })
})
it('allows only super admin to perform the correction', async () => {
  expect(
    (
      await app('SUPER_ADMIN').request('/bookings/b/membership-to-regular', {
        method: 'POST',
      })
    ).status,
  ).toBe(200)
  expect(mocks.convert).toHaveBeenCalledWith('b', 'actor')
  for (const role of ['ADMIN', 'CASHIER', 'ADMIN_VIEWER']) {
    mocks.convert.mockClear()
    expect(
      (
        await app(role).request('/bookings/b/membership-to-regular', {
          method: 'POST',
        })
      ).status,
    ).toBe(403)
    expect(mocks.convert).not.toHaveBeenCalled()
  }
})
