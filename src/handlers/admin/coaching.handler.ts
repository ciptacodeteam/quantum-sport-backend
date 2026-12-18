import { findCoachingCourt } from '@/lib/coaching-court'
import { isInHouseService } from '@/lib/inhouse-coaching'
import {
  coachingHistorySelect,
  canDeleteCoachingProfile,
} from '@/services/coaching-profile-lifecycle.service'
import { setCoachClubSettlement } from '@/services/coach-club-settlement.service'
import { validateCoachGroups } from '@/services/coaching-group.service'
import {
  bookingDateRangeFields,
  validBookingDateRange,
  bookingDateRangeError,
  playingDateRange,
} from '@/lib/booking-date-filter'
import { previewCoachCancellation } from '@/services/coach-cancellation.service'
import { randomUUID } from 'node:crypto'
import {
  availableCoachReplacements,
  replaceBookedCoach,
} from '@/services/coach-replacement.service'
import { factory } from '@/lib/create-app'
import { db } from '@/lib/prisma'
import { ok } from '@/lib/response'
import { BadRequestException } from '@/exceptions'
import { validateHook } from '@/helpers/validate-hook'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { hashPassword } from '@/lib/password'
import { formatPhone } from '@/lib/utils'
import { assertCourtSportAtBranch } from '@/lib/court-branch-policy'
import {
  coachingProfileSchema,
  coachingScheduleSchema,
  rollingCoachingScheduleSchema,
} from '@/lib/coaching-policy'
import {
  coachingAvailability,
  coachingSchedule,
  coachingSelect,
  getCoachingPerson,
  saveCoachingSchedule,
  saveRollingCoachingSchedule,
  attachCoachingService,
} from '@/services/coaching.service'
import { formatClubWallClock, toClubWallDate } from '@/lib/club-time'

const wallDatetime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}$/)
  .refine((v) => {
    const parsed = toClubWallDate(v)
    return (
      Number.isFinite(+parsed) &&
      parsed.toISOString().slice(0, 19) === v.replace(' ', 'T')
    )
  }, 'Waktu tidak valid.')
const params = z.object({ id: z.string().min(1) })
const dateRange = z
  .object({
    fromDate: coachingScheduleSchema.shape.fromDate.optional(),
    toDate: coachingScheduleSchema.shape.toDate.optional(),
  })
  .refine(
    (v) =>
      (!v.fromDate && !v.toDate) ||
      (!!v.fromDate &&
        !!v.toDate &&
        +toClubWallDate(v.toDate) >= +toClubWallDate(v.fromDate) &&
        +toClubWallDate(v.toDate) - +toClubWallDate(v.fromDate) <=
          366 * 86400000),
    'Periode maksimal 366 hari.',
  )
export const listCoachingHandler = factory.createHandlers(async (c) => {
  const items = await db.staff.findMany({
    where: { role: { in: ['COACH', 'BALLBOY'] } },
    select: { ...coachingSelect, _count: { select: coachingHistorySelect } },
    orderBy: [{ role: 'asc' }, { name: 'asc' }],
  })
  return c.json(
    ok(
      items.map(({ _count, ...person }) => ({
        ...person,
        canDelete: canDeleteCoachingProfile(_count),
      })),
    ),
  )
})
export const getCoachingHandler = factory.createHandlers(
  zValidator('param', params, validateHook),
  async (c) => c.json(ok(await getCoachingPerson(db, c.req.valid('param').id))),
)
export const createCoachingHandler = factory.createHandlers(
  zValidator('json', coachingProfileSchema, validateHook),
  async (c) => {
    const input = c.req.valid('json'),
      branchId = c.get('branchId')
    if (!branchId)
      throw new BadRequestException(
        'Pilih satu cabang sebelum menambahkan layanan.',
      )
    if (input.kind === 'COACH')
      assertCourtSportAtBranch(
        input.coachType === 'PADEL_TENNIS'
          ? 'TENNIS'
          : (input.coachType ?? 'PADEL'),
        branchId,
      )
    await validateCoachGroups(
      db,
      input.groupIds,
      branchId,
      input.kind,
      input.coachType,
    )
    const staff = await db.staff.create({
      data: {
        branchId,
        name: input.name,
        role: input.kind,
        coachType: input.kind === 'BALLBOY' ? 'PADEL_TENNIS' : input.coachType,
        coachProfile: input.coachProfile,
        phone: input.phone ? await formatPhone(input.phone) : null,
        isActive: input.isActive,
        adminServiceOnly: true,
        isInHouseCoach: input.isInHouseCoach ?? false,
        coachingGroups: {
          create: (input.groupIds ?? []).map((groupId) => ({ groupId })),
        },
        email: `service-${randomUUID()}@internal.invalid`,
        password: await hashPassword(randomUUID()),
      },
      select: coachingSelect,
    })
    return c.json(ok(staff), 201)
  },
)
export const updateCoachingHandler = factory.createHandlers(
  zValidator('param', params, validateHook),
  zValidator('json', coachingProfileSchema, validateHook),
  async (c) => {
    const { id } = c.req.valid('param'),
      input = c.req.valid('json')
    const result = await db.$transaction(async (tx) => {
      await getCoachingPerson(tx, id)
      await tx.$queryRaw`SELECT id FROM staff WHERE id = ${id} FOR UPDATE`
      const existing = await getCoachingPerson(tx, id)
      if (existing.role !== input.kind)
        throw new BadRequestException('Jenis layanan tidak dapat diganti.')
      const nextSport =
        input.kind === 'BALLBOY'
          ? 'PADEL_TENNIS'
          : (input.coachType ?? existing.coachType ?? 'PADEL')
      if (input.kind === 'COACH')
        assertCourtSportAtBranch(
          nextSport === 'PADEL_TENNIS' ? 'TENNIS' : nextSport,
          existing.branchId,
        )
      const currentSport =
        existing.coachType ?? (input.kind === 'BALLBOY' ? 'TENNIS' : null)
      // Adding a sport preserves compatibility with every existing booking.
      const expandsSports =
        nextSport === 'PADEL_TENNIS' &&
        (currentSport === 'PADEL' || currentSport === 'TENNIS')
      if (
        input.kind === 'COACH' &&
        currentSport !== nextSport &&
        !expandsSports
      ) {
        const where = {
          slot: { staffId: id },
          status: { not: 'CANCELLED' as const },
          booking: { status: { not: 'CANCELLED' as const } },
        }
        const booked = await tx.bookingCoach.count({ where })
        if (booked)
          throw new BadRequestException(
            'Olahraga tidak dapat diganti setelah layanan mempunyai booking. Nonaktifkan profil dan buat profil baru.',
          )
      }
      await validateCoachGroups(
        tx,
        input.groupIds,
        existing.branchId,
        input.kind,
        input.coachType,
      )
      // Delete through the standalone delegate: Prisma nested deleteMany only
      // accepts scalar predicates, while the branch client adds a staff relation.
      if (input.groupIds !== undefined)
        await tx.coachingGroupCoach.deleteMany({ where: { staffId: id } })
      return tx.staff.update({
        where: { id },
        data: {
          ...(input.groupIds
            ? {
                coachingGroups: {
                  create: input.groupIds.map((groupId) => ({ groupId })),
                },
              }
            : {}),
          ...(input.isInHouseCoach !== undefined
            ? { isInHouseCoach: input.isInHouseCoach }
            : {}),
          name: input.name,
          phone: input.phone ? await formatPhone(input.phone) : null,
          coachType: nextSport,
          coachProfile: input.coachProfile,
          isActive: input.isActive,
        },
        select: coachingSelect,
      })
    })
    return c.json(ok(result))
  },
)
export const getCoachingScheduleHandler = factory.createHandlers(
  zValidator('param', params, validateHook),
  zValidator('query', dateRange, validateHook),
  async (c) => {
    const q = c.req.valid('query')
    return c.json(
      ok(await coachingSchedule(c.req.valid('param').id, q.fromDate, q.toDate)),
    )
  },
)
export const saveCoachingScheduleHandler = factory.createHandlers(
  zValidator('param', params, validateHook),
  zValidator(
    'json',
    z.union([rollingCoachingScheduleSchema, coachingScheduleSchema]),
    validateHook,
  ),
  async (c) => {
    const id = c.req.valid('param').id
    const input = c.req.valid('json')
    const result =
      'followCourtWindow' in input
        ? await saveRollingCoachingSchedule(id, input)
        : await saveCoachingSchedule(id, input)
    return c.json(ok(result))
  },
)

export const toggleCoachingSlotHandler = factory.createHandlers(
  zValidator('param', params, validateHook),
  zValidator(
    'json',
    z
      .object({
        isAvailable: z.boolean().optional(),
        price: z.number().int().min(0).max(2147483647).optional(),
      })
      .strict()
      .refine(
        (v) => v.isAvailable !== undefined || v.price !== undefined,
        'Pilih perubahan slot.',
      ),
    validateHook,
  ),
  async (c) => {
    const { id } = c.req.valid('param'),
      { isAvailable, price } = c.req.valid('json')
    const result = await db.$transaction(async (tx) => {
      const slot = await tx.slot.findFirst({
        where: { id, type: { in: ['COACH', 'BALLBOY'] } },
      })
      if (!slot?.staffId)
        throw new BadRequestException('Slot layanan tidak ditemukan.')
      await getCoachingPerson(tx, slot.staffId)
      await tx.$queryRaw`SELECT id FROM staff WHERE id = ${slot.staffId} FOR UPDATE`
      const lockedSlot = await tx.slot.findFirst({
        where: { id, staffId: slot.staffId },
      })
      if (!lockedSlot)
        throw new BadRequestException('Slot layanan tidak ditemukan.')
      const occupied = await tx.slot.count({
        where: {
          id,
          OR: [
            {
              bookingCoaches: {
                some: {
                  status: { not: 'CANCELLED' },
                  booking: { status: { not: 'CANCELLED' } },
                },
              },
            },
            {
              bookingBallboys: {
                some: {
                  status: { not: 'CANCELLED' },
                  booking: { status: { not: 'CANCELLED' } },
                },
              },
            },
          ],
        },
      })
      if (occupied)
        throw new BadRequestException(
          'Slot yang dibooking tidak dapat diubah. Batalkan pemesanan layanan terlebih dahulu.',
        )
      const updated = await tx.slot.update({
        where: { id },
        data: { isAvailable, price },
      })
      return { updated, previousPrice: lockedSlot.price, staffId: slot.staffId }
    })
    if (price !== undefined && result.previousPrice !== price) {
      c.set('activityDetails', {
        previousPrice: result.previousPrice,
        newPrice: price,
        staffId: result.staffId,
      })
    }
    return c.json(
      ok({
        id: result.updated.id,
        isAvailable: result.updated.isAvailable,
        price: result.updated.price,
      }),
    )
  },
)
export const availableCoachingHandler = factory.createHandlers(
  zValidator('param', params, validateHook),
  zValidator(
    'query',
    z.object({ startAt: wallDatetime, endAt: wallDatetime }).strict(),
    validateHook,
  ),
  async (c) => {
    const q = c.req.valid('query')
    return c.json(
      ok(
        await coachingAvailability(c.req.valid('param').id, q.startAt, q.endAt),
      ),
    )
  },
)
export const attachCoachingHandler = factory.createHandlers(
  zValidator('param', params, validateHook),
  zValidator(
    'json',
    z
      .object({
        slotId: z.string().min(1).optional(),
        slotIds: z.array(z.string().min(1)).min(1).max(2).optional(),
        manualPayment: z
          .object({
            method: z
              .enum(['EDC', 'QRIS_STATIC', 'BANK_TRANSFER_MANUAL'])
              .optional(),
            received: z.literal(true),
          })
          .strict()
          .optional(),
        coachingGroupId: z.string().min(1).optional(),
        paymentMethodId: z.string().min(1),
      })
      .strict()
      .refine((v) => !!v.slotId !== !!v.slotIds, 'Pilih layanan.'),
    validateHook,
  ),
  async (c) => {
    const q = c.req.valid('json')
    return c.json(
      ok(
        await attachCoachingService(
          c.req.valid('param').id,
          q.slotIds ?? q.slotId!,
          c.get('admin')!.id,
          q.paymentMethodId,
          new Date(),
          q.manualPayment,
          q.coachingGroupId,
        ),
      ),
      201,
    )
  },
)
export const listCoachingBookingsHandler = factory.createHandlers(
  zValidator(
    'query',
    z
      .object({
        kind: z.enum(['COACH', 'BALLBOY']),
        coachingGroupId: z.string().min(1).optional(),
        ...bookingDateRangeFields,
      })
      .refine(validBookingDateRange, bookingDateRangeError),
    validateHook,
  ),
  async (c) => {
    const include = {
      slot: { include: { staff: { select: coachingSelect } } },
      courtSlot: {
        include: { court: { select: { name: true, sport: true } } },
      },
      booking: {
        include: {
          details: {
            select: {
              slot: {
                select: {
                  startAt: true,
                  endAt: true,
                  court: { select: { name: true } },
                },
              },
            },
          },
          user: { select: { name: true, phone: true } },
          cashier: { select: { id: true, name: true } },
          invoice: {
            select: {
              id: true,
              number: true,
              status: true,
              total: true,
              dueDate: true,
              payment: { select: { method: { select: { name: true } } } },
            },
          },
        },
      },
    }
    const query = c.req.valid('query')
    const kind = query.kind
    const range = playingDateRange(query)
    const where = range ? { slot: { startAt: range } } : {}
    const items =
      kind === 'COACH'
        ? await db.bookingCoach.findMany({
            include: {
              ...include,
              bookingCoachType: true,
              inHouseUsage: { select: { id: true } },
            },
            where: {
              ...where,
              ...(query.coachingGroupId
                ? { coachingGroupId: query.coachingGroupId }
                : {}),
            },
            orderBy: { createdAt: 'desc' },
            take: 500,
          })
        : await db.bookingBallboy.findMany({
            include,
            where,
            orderBy: { createdAt: 'desc' },
            take: 500,
          })
    return c.json(
      ok(
        items.map((item) => ({
          id: item.id,
          bookingId: item.bookingId,
          isInHouse: 'inHouseUsage' in item && isInHouseService(item),
          createdAt: item.createdAt,
          ...('isClubSettled' in item
            ? {
                isClubSettled: item.isClubSettled,
                clubSettlementUpdatedAt:
                  'clubSettlementUpdatedAt' in item
                    ? item.clubSettlementUpdatedAt
                    : null,
                clubSettlementUpdatedById:
                  'clubSettlementUpdatedById' in item
                    ? item.clubSettlementUpdatedById
                    : null,
              }
            : {}),
          cashier: item.booking.cashier,
          holdExpiresAt: item.booking.holdExpiresAt,
          name: item.slot.staff?.name ?? '-',
          coachingGroupId:
            'coachingGroupId' in item ? item.coachingGroupId : null,
          coachingGroupName:
            'coachingGroupName' in item ? item.coachingGroupName : null,
          customer: item.booking.user?.name ?? 'Tanpa pelanggan',
          phone: item.booking.user?.phone ?? '',
          startAt: formatClubWallClock(item.slot.startAt),
          endAt: formatClubWallClock(item.slot.endAt),
          court:
            item.courtSlot?.court?.name ??
            findCoachingCourt(
              item.slot,
              (item.booking.details ?? [])
                .map((detail) => detail.slot)
                .filter((slot) => slot.court !== null),
            )?.court?.name ??
            '-',
          price: item.price,
          status:
            item.status === 'CANCELLED' ? 'CANCELLED' : item.booking.status,
          invoice: item.booking.invoice,
        })),
      ),
    )
  },
)

export const availableCoachReplacementsHandler = factory.createHandlers(
  zValidator('param', params, validateHook),
  async (c) =>
    c.json(ok(await availableCoachReplacements(c.req.valid('param').id))),
)
export const replaceBookedCoachHandler = factory.createHandlers(
  zValidator('param', params, validateHook),
  zValidator(
    'json',
    z
      .object({
        slotId: z.string().min(1),
        coachingGroupId: z.string().min(1).optional(),
        expectedSlotId: z.string().min(1),
        reason: z.string().trim().max(500).optional(),
      })
      .strict(),
    validateHook,
  ),
  async (c) =>
    c.json(
      ok(
        await replaceBookedCoach(
          c.req.valid('param').id,
          c.req.valid('json'),
          c.get('admin')!.id,
        ),
      ),
    ),
)

export const previewCoachCancellationHandler = factory.createHandlers(
  zValidator('param', params, validateHook),
  async (c) =>
    c.json(ok(await previewCoachCancellation(c.req.valid('param').id))),
)

export const setCoachClubSettlementHandler = factory.createHandlers(
  zValidator('param', params, validateHook),
  zValidator(
    'json',
    z
      .object({
        isSettled: z.boolean(),
        expectedIsSettled: z.boolean(),
      })
      .strict(),
    validateHook,
  ),
  async (c) =>
    c.json(
      ok(
        await setCoachClubSettlement(
          c.req.valid('param').id,
          c.req.valid('json'),
          c.get('admin')!.id,
        ),
      ),
    ),
)
