import { getCourtBookingWindowHandler } from '@/handlers/court.handler'
import {
  bulkDisableCourtSlotsHandler,
  bulkUpdateCourtSlotPricingHandler,
  createCourtHandler,
  deleteCourtHandler,
  getAvailableCourtSlotsHandler,
  getAllCourtHandler,
  getCostHandler,
  getCourtHandler,
  updateCourtHandler,
  updateCourtSlotAvailabilityHandler,
  updateSlotPricingHandler,
} from '@/handlers/admin/court.handler'
import { createRouter } from '@/lib/create-app'
import { requireAnyAdminRole } from '@/middlewares/auth'
import { db } from '@/lib/prisma'
import { ok } from '@/lib/response'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'

const adminCourtRoute = createRouter()
  .basePath('/courts')
  .get('/', ...getAllCourtHandler)
  .get('/booking-window', ...getCourtBookingWindowHandler)
  .get('/slots', ...getAvailableCourtSlotsHandler)
  .get('/:id', ...getCourtHandler)
  .get('/:id/costing', ...getCostHandler)
  .patch(
    '/:id/visibility',
    requireAnyAdminRole(['SUPER_ADMIN']),
    zValidator('json', z.object({ isPublic: z.boolean() }).strict()),
    async (c) => {
      const court = await db.court.updateMany({
        where: { id: c.req.param('id') },
        data: { isPublic: c.req.valid('json').isPublic },
      })
      if (!court.count)
        return c.json(
          { success: false, message: 'Lapangan tidak ditemukan.' },
          404,
        )
      return c.json(ok({ isPublic: c.req.valid('json').isPublic }))
    },
  )
  .put('/:id/slots/bulk-pricing', ...bulkUpdateCourtSlotPricingHandler)
  .put('/:id/slots/bulk-disable', ...bulkDisableCourtSlotsHandler)
  .put('/:id', ...updateCourtHandler)
  .put('/slots/:id/pricing', ...updateSlotPricingHandler)
  .post('/', ...createCourtHandler)
  .delete('/:id', ...deleteCourtHandler)
  .put('/slots/:id/availability', ...updateCourtSlotAvailabilityHandler)

export default adminCourtRoute
