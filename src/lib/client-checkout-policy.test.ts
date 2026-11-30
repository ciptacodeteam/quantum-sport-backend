import { expect, it } from 'vitest'
import { assertClientCheckoutAddOnsAllowed } from './client-checkout-policy'
it('allows court-only selections and empty legacy add-on arrays', () => {
  expect(() => assertClientCheckoutAddOnsAllowed({})).not.toThrow()
  expect(() =>
    assertClientCheckoutAddOnsAllowed({
      inventories: [],
      coachSlots: [],
      ballboySlots: [],
    }),
  ).not.toThrow()
})
it.each(['coachSlots', 'inventories'])(
  'rejects %s in customer promo or checkout selections',
  (key) => {
    expect(() =>
      assertClientCheckoutAddOnsAllowed({ [key]: ['selected-item'] }),
    ).toThrow('Coach dan perlengkapan hanya dapat dipesan melalui admin.')
  },
)

it('allows customers to purchase ballboy slots independently', () => {
  expect(() =>
    assertClientCheckoutAddOnsAllowed({ ballboySlots: ['ballboy-slot'] }),
  ).not.toThrow()
})

it('rejects in-house selections at customer checkout and promo endpoints', async () => {
  const { checkoutSchema, extendedCheckoutSchema, applyPromoCodeSchema } =
    await import('./validation')
  for (const schema of [
    checkoutSchema,
    extendedCheckoutSchema,
    applyPromoCodeSchema,
  ]) {
    expect(
      schema.safeParse({
        paymentMethodId: 'cash',
        promoCode: 'PROMO',
        inHouseSelections: [{ planId: 'single' }],
      }).success,
    ).toBe(false)
  }
})

it('requires an explicit opt-in to spend customer quota in both checkout schemas', async () => {
  const { checkoutSchema, extendedCheckoutSchema } =
    await import('./validation')
  for (const schema of [checkoutSchema, extendedCheckoutSchema]) {
    expect(schema.parse({ paymentMethodId: 'online' }).useMembership).toBe(
      false,
    )
    expect(
      schema.parse({ paymentMethodId: 'online', useMembership: true })
        .useMembership,
    ).toBe(true)
  }
})
it('rejects customer attempts to create weekly bookings, including direct handler payloads', async () => {
  const { checkoutSchema, extendedCheckoutSchema, applyPromoCodeSchema } =
    await import('./validation')
  const recurringBooking = {
    mode: 'ROLLING',
    weekdays: [1],
    sourceSlotIds: ['slot'],
  }
  for (const schema of [
    checkoutSchema,
    extendedCheckoutSchema,
    applyPromoCodeSchema,
  ]) {
    expect(
      schema.safeParse({
        paymentMethodId: 'online',
        promoCode: 'PROMO',
        recurringBooking,
      }).success,
    ).toBe(false)
  }
  expect(() => assertClientCheckoutAddOnsAllowed({ recurringBooking })).toThrow(
    'hanya dapat dibuat melalui admin',
  )
})
