import { Hono } from 'hono'
import { beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ convert: vi.fn(), pay: vi.fn() }))
vi.mock('@/services/membership-to-regular.service', () => ({
  convertMembershipToRegular: mocks.convert,
  recordCorrectionPayment: mocks.pay,
}))
import { correctionPaymentHandler, convertMembershipToRegularHandler } from './membership-to-regular.handler'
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
  app.post('/bookings/:id/correction-payment', ...correctionPaymentHandler)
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

it('validates permission, amount and actual receipt time before recording money', async () => {
  const request = (role: string, amount: number, paidAt = '2020-01-01T04:00:00Z') =>
    app(role).request('/bookings/b/correction-payment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount, paidAt, paymentMethodId: 'cash' }),
    })
  expect((await request('CASHIER', 150000)).status).toBe(403)
  expect((await request('SUPER_ADMIN', 0)).ok).toBe(false)
  expect((await request('SUPER_ADMIN', 1, '2099-01-01T00:00:00Z')).ok).toBe(false)
  expect(mocks.pay).not.toHaveBeenCalled()
  expect((await request('SUPER_ADMIN', 150000)).ok).toBe(true)
  expect(mocks.pay).toHaveBeenCalledWith('b', 'actor', {
    amount: 150000, paidAt: new Date('2020-01-01T04:00:00Z'), paymentMethodId: 'cash',
  })
})
