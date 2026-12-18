import adminInHouseCoachingRoute from './routes/admin/inhouse-coaching.route'
import adminCoachingGroupRoute from './routes/admin/coaching-group.route'
import adminCoachingRoute from './routes/admin/coaching.route'
import branchRoute from './routes/branch.route'
import adminTariffPeriodRoute from './routes/admin/tariff-period.route'
import adminBranchRoute from './routes/admin/branch.route'
import { branchMiddleware } from './middlewares/branch'
import dayjs from 'dayjs'
import 'dayjs/locale/id.js' // Added  extension to fix module resolution in ES modules
import duration from 'dayjs/plugin/duration.js'
import isSameOrBefore from 'dayjs/plugin/isSameOrBefore.js'
import timezone from 'dayjs/plugin/timezone.js'
import utc from 'dayjs/plugin/utc.js'

import { serveStatic } from '@hono/node-server/serve-static'
import { JAKARTA_TZ } from './config'
import createApp from './lib/create-app'
import adminAnalyticsRoute from './routes/admin/analytics.route'
import adminMembershipMembersRoute from './routes/admin/membership-members.route'
import adminAuthRoute from './routes/admin/auth.route'
import adminBallboyRoute from './routes/admin/ballboy.route'
import adminBallboyCostRoute from './routes/admin/ballboy-cost.route'
import adminBannerRoute from './routes/admin/banner.route'
import adminPartnershipRoute from './routes/admin/partnership.route'
import adminBookedCourtRoute from './routes/admin/booked-court.route'
import adminBookedCoachRoute from './routes/admin/booked-coach.route'
import adminBookedBallboyRoute from './routes/admin/booked-ballboy.route'
import adminBookedInventoryRoute from './routes/admin/booked-inventory.route'
import adminBookingRoute from './routes/admin/booking.route'
import adminClassRoute from './routes/admin/class.route'
import adminClassBookingRoute from './routes/admin/class-booking.route'
import adminCoachCostRoute from './routes/admin/coach-cost.route'
import adminCoachRoute from './routes/admin/coach.route'
import adminCoachScheduleRoute from './routes/admin/coach-schedule.route'
import adminCoachTypeRoute from './routes/admin/coach-type.route'
import adminCourtCostRoute from './routes/admin/court-cost.route'
import adminCourtRoute from './routes/admin/court.route'
import adminHomeRoute from './routes/admin/home.route'
import adminInventoryRoute from './routes/admin/inventory.route'
import adminMembershipRoute from './routes/admin/membership.route'
import adminMembershipTransactionRoute from './routes/admin/membership-transaction.route'
import adminPaymentMethodRoute from './routes/admin/payment-method.route'
import adminStaffRoute from './routes/admin/staff.route'
import adminStaffCostRoute from './routes/admin/staff-cost.route'
import adminUserRoute from './routes/admin/user.route'
import adminCheckoutRoute from './routes/admin/checkout.route'
import adminInvoiceRoute from './routes/admin/invoice.route'
import authRoute from './routes/auth.route'
import bannerRoute from './routes/banner.route'
import partnershipRoute from './routes/partnership.route'
import checkoutRoute from './routes/checkout.route'
import classRoute from './routes/class.route'
import courtRoute from './routes/court.route'
import healthRoute from './routes/health.route'
import homeRoute from './routes/home.route'
import coachRoute from './routes/coach.route'
import inventoryRoute from './routes/inventory.route'
import invoiceRoute from './routes/invoice.route'
import phoneVerificationRoute from './routes/phone.route'
import verificationRoute from './routes/verification.route'
import paymentMethodRoute from './routes/payment-method.route'
import membershipRoute from './routes/membership.route'
import xenditWebhookRoute from './routes/xendit-webhook.route'
import xenditTestRoute from './routes/xendit-test.route'
import midtransRoute from './routes/midtrans.route'
import ballboyRoute from './routes/ballboy.route'
import passwordResetRoute from './routes/password-reset.route'
import notificationRoute from './routes/notification.route'
import adminNotificationRoute from './routes/admin/notification.route'
import creditCardRoute from './routes/credit-card.route'
import adminPromoCodeRoute from './routes/admin/promo-code.route'
import { activityPageRoute, adminActivityRoute } from './routes/activity.route'

dayjs.locale('id')
dayjs.extend(utc)
dayjs.extend(timezone)
dayjs.extend(duration)
dayjs.extend(isSameOrBefore)
dayjs.tz.setDefault(JAKARTA_TZ)

const app = createApp()

app.use('/storage/*', serveStatic({ root: './src' }))

// ADD NEW ROUTES HERE
const routes = [
  activityPageRoute,
  branchRoute,
  homeRoute,
  healthRoute,
  phoneVerificationRoute,
  verificationRoute,
  authRoute,
  bannerRoute,
  partnershipRoute,
  courtRoute,
  classRoute,
  membershipRoute,
  coachRoute,
  ballboyRoute,
  inventoryRoute,
  invoiceRoute,
  paymentMethodRoute,
  checkoutRoute,
  notificationRoute,
  creditCardRoute,
  xenditWebhookRoute,
  xenditTestRoute,
  midtransRoute,
  passwordResetRoute,
]

// ADD NEW ADMIN ROUTES HERE
const adminRoutes = [
  adminActivityRoute,
  adminInHouseCoachingRoute,
  adminCoachingRoute,
  adminCoachingGroupRoute,
  adminTariffPeriodRoute,
  adminBranchRoute,
  adminHomeRoute,
  adminAnalyticsRoute,
  adminMembershipMembersRoute,
  adminAuthRoute,
  adminInventoryRoute,
  adminStaffRoute,
  adminCourtRoute,
  adminCourtCostRoute,
  adminBallboyRoute,
  adminBallboyCostRoute,
  adminCoachCostRoute,
  adminCoachRoute,
  adminCoachScheduleRoute,
  adminStaffCostRoute,
  adminCoachTypeRoute,
  adminBannerRoute,
  adminPartnershipRoute,
  adminBookingRoute,
  adminBookedCourtRoute,
  adminBookedCoachRoute,
  adminBookedBallboyRoute,
  adminBookedInventoryRoute,
  adminClassRoute,
  adminClassBookingRoute,
  adminMembershipRoute,
  adminMembershipTransactionRoute,
  adminPaymentMethodRoute,
  adminUserRoute,
  adminCheckoutRoute,
  adminInvoiceRoute,
  adminNotificationRoute,
  adminPromoCodeRoute,
]

routes.forEach((route) => {
  app.route('/', route)
})

// Import admin middlewares
import { requireAdminAuth, blockAdminViewerWrites } from './middlewares/auth'

// Apply admin authentication and viewer write protection to all admin routes
// Exclude auth endpoints (login, register, refresh-token) from authentication requirement
app.use('/admin/*', async (c, next) => {
  const path = c.req.path

  // Skip authentication for public auth endpoints
  const publicAuthPaths = [
    '/admin/auth/login',
    '/admin/auth/register',
    '/admin/auth/refresh-token',
    '/admin/auth/check-account',
  ]

  if (publicAuthPaths.some((p) => path.startsWith(p))) {
    return next()
  }

  // Apply authentication and write protection for all other admin routes
  await requireAdminAuth(c, async () => {
    await blockAdminViewerWrites(c, async () => {
      if (path.startsWith('/admin/branches')) return next()
      await branchMiddleware(c, next)
    })
  })
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method)) {
    c.var.logger.info(
      {
        staffId: c.get('admin')?.id,
        branchId: c.get('branchId'),
        method: c.req.method,
        path,
        status: c.res.status,
      },
      'Admin branch operation',
    )
  }
})

adminRoutes.forEach((route) => {
  app.route('/admin', route)
})

export default app
