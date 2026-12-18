import { db } from '@/lib/prisma'
import type { MiddlewareHandler } from 'hono'
import type { AppEnv } from '@/types'

export const isActivityMutation = (method: string, path: string) =>
  ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) &&
  path !== '/activity-events' &&
  path !== '/admin/activity-events' &&
  !path.includes('/refresh-token')

// Paths never include query strings, request bodies, tokens, or payment details.
export function activityPath(path: string) {
  const clean =
    path
      .split(/[?#]/, 1)[0]
      .slice(0, 240)
      .replace(/[^a-zA-Z0-9/_-]/g, '') || '/'
  const sensitive = clean.match(
    /^(.*\/(?:password-reset|reset-password|verification|verify-email|verify-phone))(?:\/.*)?$/i,
  )
  return sensitive ? sensitive[1] : clean
}

export const activityMutationLogger: MiddlewareHandler<AppEnv> = async (
  c,
  next,
) => {
  await next()
  const path = c.req.path
  if (!isActivityMutation(c.req.method, path)) return
  const integration = path.startsWith('/webhooks/')
  const admin = path.startsWith('/admin/') ? c.get('admin') : null
  const user = !path.startsWith('/admin/') ? c.get('user') : null
  try {
    await db.activityLog.create({
      data: {
        branchId: c.get('branchId') ?? null,
        actorType: integration
          ? 'INTEGRATION'
          : admin
            ? 'STAFF'
            : user
              ? 'CUSTOMER'
              : 'ANONYMOUS',
        actorId: admin?.id ?? user?.id ?? null,
        source: integration
          ? 'SYSTEM'
          : path.startsWith('/admin/')
            ? 'ADMIN'
            : 'WEB',
        event: 'ACTION',
        method: c.req.method,
        path: activityPath(path),
        status: c.res.status,
        ...(c.get('activityDetails')
          ? { details: c.get('activityDetails') }
          : {}),
      },
    })
  } catch (error) {
    c.var.logger.error({ err: error }, 'Activity log could not be saved')
  }
}
