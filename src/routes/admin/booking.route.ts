import { requireAnyAdminRole } from '@/middlewares/auth'
import {
  previewRecurringBookingHandler,
  listRecurringBookingsHandler,
  stopRecurringBookingHandler,
} from '@/handlers/admin/recurring-booking.handler'
import { createRouter } from '@/lib/create-app'
import {
  approveBookingTransactionHandler,
  exportBookingTransactionsToExcelHandler,
  exportBookingsHandler,
  getAllBookingTransactionsHandler,
  getCourtBookingTableHandler,
  getAllBookingScheduleHandler,
  getBookingTransactionDetailHandler,
  rejectBookingTransactionHandler,
  getOngoingBookingScheduleHandler,
} from '@/handlers/admin/booking.handler'
import { cancelBookingHandler } from '@/handlers/admin/booked-court.handler'
import { createInternalCourtBookingHandler } from '@/handlers/admin/internal-court-booking.handler'
import {
  convertMembershipToRegularHandler,
  correctionPaymentHandler,
  correctionReceiptHandler,
} from '@/handlers/admin/membership-to-regular.handler'
import { updateBookingDescriptionHandler } from '@/handlers/admin/booking-description.handler'

const adminBookingRoute = createRouter()
  .basePath('/bookings')
  .post('/internal', ...createInternalCourtBookingHandler)
  .get('/', ...getAllBookingTransactionsHandler)
  .get('/table', ...getCourtBookingTableHandler)
  .get('/schedule', ...getAllBookingScheduleHandler)
  .get('/ongoing-schedule', ...getOngoingBookingScheduleHandler)
  .get('/export', ...exportBookingsHandler)
  .get('/export/excel', ...exportBookingTransactionsToExcelHandler)
  .post('/recurring/preview', ...previewRecurringBookingHandler)
  .get('/recurring', ...listRecurringBookingsHandler)
  .put(
    '/recurring/:id/stop',
    requireAnyAdminRole(['ADMIN']),
    ...stopRecurringBookingHandler,
  )
  .get('/:id', ...getBookingTransactionDetailHandler)
  .post('/:id/membership-to-regular', ...convertMembershipToRegularHandler)
  .get('/:id/correction-payment', ...correctionReceiptHandler)
  .post('/:id/correction-payment', ...correctionPaymentHandler)
  .put('/:id/description', ...updateBookingDescriptionHandler)
  .put('/:id/approve', ...approveBookingTransactionHandler)
  .put('/:id/cancel', requireAnyAdminRole(['ADMIN']), ...cancelBookingHandler)
  .put(
    '/:id/reject',
    requireAnyAdminRole(['ADMIN']),
    ...rejectBookingTransactionHandler,
  )

export default adminBookingRoute
