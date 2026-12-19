import { createRouter } from '@/lib/create-app'
import { db } from '@/lib/prisma'
import { ok } from '@/lib/response'
import { activityPath } from '@/lib/activity-log'
import { requireAdmin } from '@/middlewares/auth'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'

const pageSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .max(240)
      .regex(/^\/[a-zA-Z0-9/_-]*$/),
    event: z.enum(['PAGE_VIEW', 'CLICK']).default('PAGE_VIEW'),
    target: z.string().trim().max(100).optional(),
  })
  .strict()
const listSchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(50),
    page: z.coerce.number().int().min(1).max(100000).default(1),
    source: z.enum(['ADMIN', 'WEB', 'SYSTEM']).optional(),
    event: z.enum(['ACTION', 'PAGE_VIEW', 'CLICK']).optional(),
  })
  .strict()

export const activityPageRoute = createRouter().post(
  '/activity-events',
  zValidator('json', pageSchema),
  async (c) => {
    const { path, event, target } = c.req.valid('json')
    if (path === '/admin' || path.startsWith('/admin/'))
      return c.json({ success: false }, 400)
    const user = c.get('user')
    const requested = c.req.header('X-Branch-ID')
    const branch = requested
      ? await db.branch.findFirst({
          where: { id: requested, isActive: true },
          select: { id: true },
        })
      : null
    await db.activityLog.create({
      data: {
        branchId: branch?.id ?? null,
        actorType: user ? 'CUSTOMER' : 'ANONYMOUS',
        actorId: user?.id ?? null,
        source: 'WEB',
        event,
        path: activityPath(path),
        target: event === 'CLICK' ? target : undefined,
      },
    })
    return c.json(ok({ recorded: true }))
  },
)

export const adminActivityRoute = createRouter()
  .post('/activity-events', zValidator('json', pageSchema), async (c) => {
    const { path, event, target } = c.req.valid('json')
    if (path !== '/admin' && !path.startsWith('/admin/'))
      return c.json({ success: false }, 400)
    const admin = c.get('admin')!
    await db.activityLog.create({
      data: {
        branchId: c.get('branchId') ?? null,
        actorType: 'STAFF',
        actorId: admin.id,
        source: 'ADMIN',
        event,
        path: activityPath(path),
        target: event === 'CLICK' ? target : undefined,
      },
    })
    return c.json(ok({ recorded: true }))
  })
  .get(
    '/activity-logs',
    requireAdmin,
    zValidator('query', listSchema),
    async (c) => {
      const { page, limit, source, event } = c.req.valid('query')
      const branchId = c.get('branchId')
      const where = {
        ...(branchId ? { branchId } : {}),
        ...(source ? { source } : {}),
        ...(event ? { event } : {}),
      }
      const [items, total] = await Promise.all([
        db.activityLog.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (page - 1) * limit,
          take: limit,
        }),
        db.activityLog.count({ where }),
      ])
      const staffIds = items
        .filter((item) => item.actorType === 'STAFF' && item.actorId)
        .map((item) => item.actorId!)
      const userIds = items
        .filter((item) => item.actorType === 'CUSTOMER' && item.actorId)
        .map((item) => item.actorId!)
      const [staff, users] = await Promise.all([
        db.staff.findMany({
          where: { id: { in: staffIds } },
          select: { id: true, name: true },
        }),
        db.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true },
        }),
      ])
      const names = new Map<string, string | null>([
        ...staff.map(
          (a) => [`STAFF:${a.id}`, a.name] as [string, string | null],
        ),
        ...users.map(
          (a) => [`CUSTOMER:${a.id}`, a.name] as [string, string | null],
        ),
      ])
      return c.json(
        ok({
          items: items.map((item) => ({
            ...item,
            actorName: names.get(`${item.actorType}:${item.actorId}`) ?? null,
          })),
          total,
          page,
          limit,
        }),
      )
    },
  )
