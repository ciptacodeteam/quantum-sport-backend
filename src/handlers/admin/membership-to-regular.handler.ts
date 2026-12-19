import { z } from 'zod'
import { zValidator } from '@hono/zod-validator'
import { validateHook } from '@/helpers/validate-hook'
import { factory } from '@/lib/create-app'
import { ok } from '@/lib/response'
import { requireAnyAdminRole } from '@/middlewares/auth'
import { db } from '@/lib/prisma'
import {
  recordCorrectionPayment,
  convertMembershipToRegular,
} from '@/services/membership-to-regular.service'

export const convertMembershipToRegularHandler = factory.createHandlers(
  requireAnyAdminRole(['SUPER_ADMIN']),
  zValidator('param', z.object({ id: z.string().min(1) }), validateHook),
  async (c) =>
    c.json(
      ok(
        await convertMembershipToRegular(
          c.req.valid('param').id,
          c.get('admin')!.id,
        ),
      ),
    ),
)

export const correctionPaymentHandler = factory.createHandlers(
  requireAnyAdminRole(['SUPER_ADMIN']),
  zValidator('param', z.object({ id: z.string().min(1) }), validateHook),
  zValidator(
    'json',
    z
      .object({
        amount: z.number().int().positive().max(2147483647),
        paidAt: z
          .string()
          .datetime()
          .transform((value) => new Date(value))
          .refine(
            (date) => date <= new Date(),
            'Tanggal pembayaran tidak boleh di masa depan.',
          ),
        paymentMethodId: z.string().trim().min(1),
      })
      .strict(),
    validateHook,
  ),
  async (c) =>
    c.json(
      ok(
        await recordCorrectionPayment(
          c.req.valid('param').id,
          c.get('admin')!.id,
          c.req.valid('json'),
        ),
      ),
    ),
)

export const correctionReceiptHandler = factory.createHandlers(
  requireAnyAdminRole(['SUPER_ADMIN']),
  async (c) =>
    c.json(
      ok(
        await db.invoice.findFirst({
          where: {
            booking: { serviceForBookingId: c.req.param('id') },
            payment: {
              externalRef: 'membership-correction:' + c.req.param('id'),
            },
          },
          select: {
            id: true,
            number: true,
            total: true,
            paidAt: true,
            status: true,
            payment: { select: { method: { select: { name: true } } } },
          },
        }),
      ),
    ),
)
