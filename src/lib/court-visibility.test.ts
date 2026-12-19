import { expect, it } from 'vitest'
import { branchWhere, scopeRelations } from './branch-scope'
const customer = {
  branchId: 'cemara',
  isAdmin: false,
  isSuperAdmin: false,
  restrictPrivateCourts: true,
}
const admin = { ...customer, isAdmin: true }
const superAdmin = {
  ...admin,
  isSuperAdmin: true,
  restrictPrivateCourts: false,
}

it.each([customer, admin])(
  'filters private courts, slots and related bookings for customers and regular admins',
  (context) => {
    expect(branchWhere('Court', context)).toEqual({
      branchId: 'cemara',
      isPublic: true,
    })
    expect(branchWhere('Slot', context)).toEqual({
      branchId: 'cemara',
      OR: [{ courtId: null }, { court: { is: { isPublic: true } } }],
    })
    expect(branchWhere('BookingDetail', context)).toEqual({
      booking: { branchId: 'cemara' },
      court: { is: { isPublic: true } },
    })
    expect(branchWhere('Booking', context)).toMatchObject({
      branchId: 'cemara',
      NOT: expect.arrayContaining([
        { details: { some: { court: { is: { isPublic: false } } } } },
      ]),
    })
  },
)
it('does not apply the visibility restriction to super admins', () => {
  expect(branchWhere('Court', superAdmin)).toEqual({ branchId: 'cemara' })
  expect(branchWhere('Slot', superAdmin)).toEqual({ branchId: 'cemara' })
})
it('keeps booking status for public slots even when the booking also has private courts', () => {
  const args: any = {
    include: {
      bookingDetails: {
        where: { booking: { status: { not: 'CANCELLED' } } },
        select: { booking: { select: { status: true } } },
      },
    },
  }
  scopeRelations('Slot', args, { ...customer, created: new Map() })
  const detail = args.include.bookingDetails
  expect(detail.where.AND).toContainEqual({
    booking: { branchId: 'cemara' }, court: { is: { isPublic: true } },
  })
  expect(detail.select.booking.where).toBeUndefined()
})
