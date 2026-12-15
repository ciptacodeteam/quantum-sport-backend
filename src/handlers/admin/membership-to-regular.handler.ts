import { z } from 'zod'
import { zValidator } from '@hono/zod-validator'
import { validateHook } from '@/helpers/validate-hook'
import { factory } from '@/lib/create-app'
import { ok } from '@/lib/response'
import { requireAnyAdminRole } from '@/middlewares/auth'
import { convertMembershipToRegular } from '@/services/membership-to-regular.service'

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
