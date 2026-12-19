import type { MiddlewareHandler } from 'hono'
import { BadRequestException, ForbiddenException } from '@/exceptions'
import { db } from '@/lib/prisma'
import { withBranchContext } from '@/lib/branch-context'

const publicBranchPaths = [
  '/courts',
  '/coaches',
  '/ballboys',
  '/inventories',
  '/classes',
  '/partnerships',
  '/checkout',
]
const sharedCustomerPaths = ['/memberships/my', '/memberships/my/tracking']
export const branchMiddleware: MiddlewareHandler = async (c, next) => {
  const path = c.req.path
  const isAdmin = path.startsWith('/admin/')
  const authPath = path.startsWith('/admin/auth/')
  if (authPath || path === '/branches' || path.startsWith('/branches/'))
    return next()
  let requested = c.req.header('X-Branch-ID')
  // Snap client-config: branch optional (Value Pack uses ?kind=value_pack / no header).
  if (path === '/midtrans/client-config') {
    if (requested && requested !== 'all') {
      const branch = await db.branch.findFirst({
        where: { id: requested, isActive: true },
      })
      if (!branch)
        throw new BadRequestException(
          'Cabang tidak aktif atau tidak ditemukan.',
        )
      c.set('branchId', branch.id)
      return withBranchContext(
        { branchId: branch.id, isAdmin: false, isSuperAdmin: false },
        next,
      )
    }
    c.set('branchId', null)
    return next()
  }
  if (isAdmin) {
    const admin = c.get('admin')
    if (!admin?.id) return next() // Authentication middleware handles this case.
    const staff = await db.staff.findUnique({
      where: { id: admin.id },
      select: { role: true, branchId: true, isActive: true },
    })
    if (!staff?.isActive) throw new ForbiddenException('Akun staf tidak aktif.')
    const isSuperAdmin = staff.role === 'SUPER_ADMIN'
    const scheduleView =
      c.req.method === 'GET' &&
      (path === '/admin/bookings/schedule' ||
        (path === '/admin/courts' && c.req.query('view') === 'schedule'))
    // Cashiers can book private courts without gaining court management access.
    const cashierBooking =
      staff.role === 'CASHIER' &&
      !!staff.branchId &&
      (c.req.method === 'GET' ||
        (c.req.method === 'POST' &&
          /^\/admin\/(checkout|bookings\/internal)\/?$/.test(path)))
    // Banner content and coaching group catalogs are shared across locations.
    if (
      path === '/admin/banners' ||
      path.startsWith('/admin/banners/') ||
      path === '/admin/coaching-groups' ||
      path.startsWith('/admin/coaching-groups/')
    )
      return withBranchContext(
        { branchId: null, isAdmin: true, isSuperAdmin, staffId: admin.id },
        next,
      )
    if (!isSuperAdmin && requested && requested !== staff.branchId)
      throw new ForbiddenException(
        'Akun Anda hanya dapat mengakses cabang yang ditugaskan.',
      )
    const branchId = isSuperAdmin
      ? requested && requested !== 'all'
        ? requested
        : null
      : staff.branchId
    if (branchId) {
      const branch = await db.branch.findFirst({
        where: { id: branchId },
      })
      if (!branch) throw new ForbiddenException('Cabang tidak ditemukan.')
    }
    c.set('branchId', branchId)
    return withBranchContext(
      {
        branchId,
        isAdmin: true,
        isSuperAdmin,
        restrictPrivateCourts: !isSuperAdmin && !cashierBooking && !scheduleView,
        membershipMode:
          path.startsWith('/admin/membership-transactions') ||
          path.startsWith('/admin/analytics')
            ? 'sales'
            : 'wallet',
        staffId: admin.id,
        staffRole: staff.role,
      },
      next,
    )
  }
  if (
    !publicBranchPaths.some(
      (prefix) => path === prefix || path.startsWith(`${prefix}/`),
    ) ||
    sharedCustomerPaths.includes(path)
  )
    return next()
  // Cancel-session is protected by invoice ownership and must work after changing branch.
  if (path === '/checkout/cancel-session') return next()
  if (!requested) {
    const active = await db.branch.findMany({
      where: { isActive: true },
      select: { id: true },
    })
    if (active.length === 1) requested = active[0].id
  }
  if (!requested || requested === 'all')
    throw new BadRequestException('Pilih cabang terlebih dahulu.')
  const branch = await db.branch.findFirst({
    where: { id: requested, isActive: true },
  })
  if (!branch)
    throw new BadRequestException('Cabang tidak aktif atau tidak ditemukan.')
  c.set('branchId', branch.id)
  return withBranchContext(
    {
      branchId: branch.id,
      isAdmin: false,
      isSuperAdmin: false,
      restrictPrivateCourts: true,
    },
    next,
  )
}
