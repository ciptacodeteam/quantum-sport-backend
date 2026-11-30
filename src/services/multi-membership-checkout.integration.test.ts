import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { db } from '@/lib/prisma'
import { createRouter } from '@/lib/create-app'
import { checkoutHandler } from '@/handlers/checkout.handler'
import { withBranchContext } from '@/lib/branch-context'
import { log } from '@/lib/logger'
import { snapshotMembership } from '@/lib/membership-purchase'
import { cancelHoldBookingAndReleaseResources } from './booking-cancel.service'
import { chargeDueRecurringMembershipSessions } from './recurring-membership-usage.service'
import { getMembershipTracking } from './membership-tracking.service'

const run =
  process.env.RUN_MULTI_MEMBERSHIP_DB_TESTS === '1' ? describe : describe.skip
run('multi-wallet customer checkout against PostgreSQL', () => {
  const prefix = `multi-pack-${randomUUID()}`
  const branchId = `${prefix}-branch`,
    userId = `${prefix}-user`,
    courtId = `${prefix}-court`
  const wallets = [`${prefix}-old`, `${prefix}-new`]
  const slotId = `${prefix}-slot`
  let bookingId: string
  const asBranch = <T>(fn: () => T) =>
    withBranchContext({ branchId, isAdmin: true, isSuperAdmin: true }, fn)
  beforeAll(async () => {
    await db.branch.create({
      data: { id: branchId, name: prefix, address: 'Test' },
    })
    await db.user.create({ data: { id: userId, name: prefix, phone: prefix } })
    await db.court.create({ data: { id: courtId, branchId, name: prefix } })
    const product = await db.membership.create({
      data: {
        id: `${prefix}-product`,
        name: prefix,
        price: 100,
        sessions: 10,
        duration: 3650,
        type: 'ALL_HOUR',
        sport: 'PADEL',
      },
    })
    for (const [index, id] of wallets.entries()) {
      await db.membershipUser.create({
        data: {
          ...snapshotMembership(product),
          id,
          userId,
          membershipId: product.id,
          startDate: new Date('2020-01-01'),
          endDate: new Date('2045-01-01'),
          remainingSessions: index + 1,
          remainingDuration: 3650,
        },
      })
      await db.invoice.create({
        data: {
          id: `${id}-invoice`,
          number: `${id}-invoice`,
          branchId,
          userId,
          membershipUserId: id,
          subtotal: 100,
          total: 100,
          status: 'PAID',
          dueDate: new Date(),
          paidAt: new Date(),
        },
      })
    }
    await db.slot.create({
      data: {
        id: slotId,
        branchId,
        courtId,
        type: 'COURT',
        startAt: new Date('2040-01-01T08:00:00Z'),
        endAt: new Date('2040-01-01T11:00:00Z'),
        price: 600000,
        isAvailable: true,
      },
    })
  })
  afterAll(async () => {
    await db.membershipSessionDebit.deleteMany({ where: { branchId } })
    await db.notification.deleteMany({ where: { branchId } })
    await db.invoice.deleteMany({ where: { branchId } })
    await db.booking.deleteMany({ where: { branchId } })
    await db.slot.deleteMany({ where: { branchId } })
    await db.membershipUser.deleteMany({ where: { userId } })
    await db.membership.deleteMany({ where: { id: `${prefix}-product` } })
    await db.court.deleteMany({ where: { id: courtId } })
    await db.user.deleteMany({ where: { id: userId } })
    await db.branch.deleteMany({ where: { id: branchId } })
    await db.$disconnect()
  })
  async function checkout(body: object) {
    const app = createRouter()
    app.use('*', async (c, next) => {
      c.set('user', { id: userId, role: 'CUSTOMER' } as any)
      c.set('logger', log as any)
      await asBranch(next)
    })
    app.post('/checkout', ...checkoutHandler)
    return app.request('/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  }
  it('never auto-debits an ordinary package owner, even if a past confirmed booking retains a wallet ID', async () => {
    const ordinary = await db.booking.create({
      data: {
        branchId,
        userId,
        status: 'CONFIRMED',
        membershipUserId: wallets[0],
        membershipSessionsUsed: 0,
      },
    })
    const slot = await db.slot.create({
      data: {
        branchId,
        courtId,
        type: 'COURT',
        startAt: new Date('2020-01-01T08:00:00Z'),
        endAt: new Date('2020-01-01T09:00:00Z'),
        isAvailable: false,
        price: 100,
      },
    })
    const detail = await db.bookingDetail.create({
      data: { bookingId: ordinary.id, courtId, slotId: slot.id, price: 100 },
    })
    await chargeDueRecurringMembershipSessions()
    expect(
      await db.membershipSessionDebit.count({ where: { detailId: detail.id } }),
    ).toBe(0)
    const remaining = await db.membershipUser.findMany({
      where: { id: { in: wallets } },
      orderBy: { remainingSessions: 'asc' },
    })
    expect(remaining.map((pack) => pack.remainingSessions)).toEqual([1, 2])
  })
  it('consumes 1 + 2 sessions for one slot and tracks usage separately without duplication', async () => {
    const response = await checkout({
      courtSlots: [slotId],
      membershipCourtSlotIds: [slotId],
      membershipUserIds: wallets,
      useMembership: true,
    })
    const body = (await response.json()) as any
    expect(response.status, JSON.stringify(body)).toBe(200)
    bookingId = body.data.bookingId
    expect(body.data.totalPrice ?? body.data.total).toBe(0)
    const debits = await db.membershipSessionDebit.findMany({
      where: { detail: { bookingId } },
      orderBy: { membershipUserId: 'desc' },
    })
    expect(debits).toHaveLength(2)
    expect(debits.reduce((sum, row) => sum + row.sessions, 0)).toBe(3)
    const remaining = await db.membershipUser.findMany({
      where: { id: { in: wallets } },
    })
    expect(remaining.every((pack) => pack.remainingSessions === 0)).toBe(true)
    const tracking = await getMembershipTracking(userId)
    expect(tracking.packages.map((pack) => pack.usedHours).sort()).toEqual([
      1, 2,
    ])
  })
  it('refunds both actual funding wallets exactly once through the shared cancellation service', async () => {
    await db.booking.update({
      where: { id: bookingId },
      data: { status: 'HOLD' },
    })
    const cancel = () =>
      asBranch(() =>
        db.$transaction((tx) =>
          cancelHoldBookingAndReleaseResources(tx, {
            bookingId,
            reason: 'Test hold expiry',
          }),
        ),
      )
    expect(await cancel()).toEqual({ cancelled: true })
    expect(await cancel()).toEqual({ cancelled: false })
    const remaining = await db.membershipUser.findMany({
      where: { id: { in: wallets } },
      orderBy: { remainingSessions: 'asc' },
    })
    expect(remaining.map((pack) => pack.remainingSessions)).toEqual([1, 2])
  })
  it('rebuilds an existing multi-package HOLD without losing quota or leaving old ledger rows', async () => {
    const held = await db.booking.create({
      data: {
        branchId,
        userId,
        status: 'HOLD',
        membershipUserId: wallets[0],
        membershipSessionsUsed: 3,
      },
    })
    const detail = await db.bookingDetail.create({
      data: {
        bookingId: held.id,
        slotId,
        courtId,
        price: 600000,
        discountPrice: 0,
      },
    })
    for (const [index, id] of wallets.entries()) {
      await db.membershipUser.update({
        where: { id },
        data: { remainingSessions: 0, isExpired: true },
      })
      await db.membershipSessionDebit.create({
        data: {
          branchId,
          detailId: detail.id,
          membershipUserId: id,
          sessions: index + 1,
        },
      })
    }
    const response = await checkout({
      bookingId: held.id,
      courtSlots: [slotId],
      membershipCourtSlotIds: [slotId],
      membershipUserIds: wallets,
      useMembership: true,
    })
    const body = (await response.json()) as any
    expect(response.status, JSON.stringify(body)).toBe(200)
    expect(
      await db.membershipSessionDebit.count({ where: { detailId: detail.id } }),
    ).toBe(0)
    const debits = await db.membershipSessionDebit.findMany({
      where: { detail: { bookingId: held.id } },
    })
    expect(debits).toHaveLength(2)
    expect(debits.reduce((sum, row) => sum + row.sessions, 0)).toBe(3)
    expect(
      (
        await db.membershipUser.findMany({ where: { id: { in: wallets } } })
      ).every((pack) => pack.remainingSessions === 0),
    ).toBe(true)
  })
})
