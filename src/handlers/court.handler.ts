import { courtBookingRange } from '@/lib/court-booking-range'
import { rollingBookingWindowWhere } from '@/lib/rolling-booking-window'
import { ensureRollingCourtSchedules } from '@/services/rolling-court-schedule.service'
import {
  supportedCourtWhere,
  assertCourtSportAtBranch,
} from '@/lib/court-branch-policy'
import { getCourtSlotStatus } from '@/services/court-slot-status'
import { DATETIME_FORMAT } from '@/constants'
import { NotFoundException } from '@/exceptions'
import { validateHook } from '@/helpers/validate-hook'
import { factory } from '@/lib/create-app'
import { db } from '@/lib/prisma'
import buildFindManyOptions from '@/lib/query'
import { ok } from '@/lib/response'
import {
  availableCourtSlotsQuerySchema,
  AvailableCourtSlotsQuerySchema,
  idSchema,
  IdSchema,
  searchQuerySchema,
  SearchQuerySchema,
} from '@/lib/validation'
import { getFileUrl } from '@/services/upload.service'
import { zValidator } from '@hono/zod-validator'
import { BookingStatus, SlotType } from '@prisma/client'
import dayjs, {
  clubWallDayEnd,
  clubWallDayStart,
  formatClubWallClock,
  toClubWallDate,
} from '@/lib/club-time'
import status from 'http-status'
import z from 'zod'

export const getAllCourtHandler = factory.createHandlers(
  zValidator(
    'query',
    searchQuerySchema
      .extend({
        startAt: z
          .string()
          .refine((val) => dayjs(val).isValid(), {
            message: 'Invalid datetime format for startAt',
          })
          .optional(),
        endAt: z
          .string()
          .refine((val) => dayjs(val).isValid(), {
            message: 'Invalid datetime format for endAt',
          })
          .optional(),
        courtSport: z.enum(['PADEL', 'TENNIS'] as const).optional(),
      })
      .refine(
        (vals) =>
          (!vals.startAt && !vals.endAt) ||
          (vals.startAt !== undefined && vals.endAt !== undefined),
        { message: 'Both startAt and endAt must be provided together' },
      ),
    validateHook,
  ),
  async (c) => {
    try {
      await ensureRollingCourtSchedules(undefined, new Date(), {
        includeServices: false,
      })
      const query = c.req.valid('query') as SearchQuerySchema & {
        startAt?: string
        endAt?: string
        courtSport?: 'PADEL' | 'TENNIS'
      }
      const queryOptions = buildFindManyOptions(query, {
        defaultOrderBy: { createdAt: 'desc' },
        searchableFields: ['name', 'description'],
      })

      // Build where clause for available slots
      const slotWhere: any = {
        ...rollingBookingWindowWhere(),
        type: SlotType.COURT,
        isAvailable: true,
        bookingDetails: {
          none: {
            booking: {
              status: {
                not: BookingStatus.CANCELLED,
              },
            },
          },
        }, // Slot has no active bookings
      }

      // Add date range filter if provided
      if (query.startAt && query.endAt) {
        const startAt = clubWallDayStart(query.startAt)
        const endAt = clubWallDayEnd(query.endAt)

        slotWhere.AND = [
          {
            startAt: {
              gte: startAt,
            },
          },
          {
            startAt: {
              lte: endAt,
            },
          },
        ]
      } else {
        // If no date filter, ensure AND is an array for the bookingDetails check
        slotWhere.AND = slotWhere.AND || []
      }

      // Find courts that have at least one available, unbooked slot
      const courts = await db.court.findMany({
        ...queryOptions,
        where: {
          isActive: true,
          ...supportedCourtWhere,
          ...(query.courtSport ? { sport: query.courtSport } : {}),
          slot: {
            some: slotWhere,
          },
          ...queryOptions.where,
        },
      })

      for (const court of courts) {
        if (court.image) {
          const imageUrl = await getFileUrl(court.image)
          court.image = imageUrl
        }
      }

      return c.json(ok(courts), status.OK)
    } catch (error) {
      c.var.logger.fatal(`Error in getCourtItemsHandler: ${error}`)
      throw error
    }
  },
)

export const getCourtHandler = factory.createHandlers(
  zValidator('param', idSchema, validateHook),
  async (c) => {
    try {
      const { id } = c.req.valid('param') as IdSchema

      const court = await db.court.findUnique({
        where: { id, isActive: true },
      })

      if (court) assertCourtSportAtBranch(court.sport, court.branchId)
      if (!court) {
        throw new NotFoundException('Court not found')
      }

      if (court.image) {
        const imageUrl = await getFileUrl(court.image)
        court.image = imageUrl
      }

      return c.json(ok(court), status.OK)
    } catch (error) {
      c.var.logger.fatal(`Error in getCourtHandler: ${error}`)
      throw error
    }
  },
)

export const getCourtSlotsHandler = factory.createHandlers(
  zValidator('param', idSchema, validateHook),
  zValidator('query', availableCourtSlotsQuerySchema, validateHook),
  async (c) => {
    try {
      const { id: courtId } = c.req.valid('param') as IdSchema
      await ensureRollingCourtSchedules(courtId, new Date(), {
        includeServices: false,
      })
      const query = c.req.valid('query') as AvailableCourtSlotsQuerySchema

      // Verify court exists
      const court = await db.court.findUnique({
        where: { id: courtId, isActive: true },
      })

      if (court) assertCourtSportAtBranch(court.sport, court.branchId)
      if (!court) {
        throw new NotFoundException('Court not found')
      }

      // Build where clause
      const where: any = {
        ...rollingBookingWindowWhere(),
        type: SlotType.COURT,
        courtId,
        isAvailable: true,
        bookingDetails: {
          none: {
            booking: {
              status: {
                not: BookingStatus.CANCELLED,
              },
            },
          },
        }, // Slot has no active bookings
      }

      // Add date range filter if provided
      if (query.startAt && query.endAt) {
        const startAt = toClubWallDate(query.startAt)
        const endAt = toClubWallDate(query.endAt)

        // Find slots that overlap with the requested time range
        // A slot overlaps if: slot.startAt < query.endAt AND slot.endAt > query.startAt
        where.AND = [
          {
            startAt: {
              lt: endAt,
            },
          },
          {
            endAt: {
              gt: startAt,
            },
          },
        ]
      }

      // Query slots
      const slots = await db.slot.findMany({
        where,
        orderBy: {
          startAt: 'asc',
        },
      })

      // Format datetime fields
      const formattedSlots = slots.map((slot) => ({
        ...slot,
        normalPrice: slot.price,
        discountPrice: slot.discountPrice,
        startAt: formatClubWallClock(slot.startAt, DATETIME_FORMAT),
        endAt: formatClubWallClock(slot.endAt, DATETIME_FORMAT),
        createdAt: dayjs(slot.createdAt).format(DATETIME_FORMAT),
        updatedAt: dayjs(slot.updatedAt).format(DATETIME_FORMAT),
      }))

      return c.json(ok(formattedSlots), status.OK)
    } catch (error) {
      c.var.logger.fatal(`Error in getCourtSlotsHandler: ${error}`)
      throw error
    }
  },
)

export const getAvailableCourtSlotsHandler = factory.createHandlers(
  zValidator('query', availableCourtSlotsQuerySchema, validateHook),
  async (c) => {
    try {
      await ensureRollingCourtSchedules(undefined, new Date(), {
        includeServices: false,
      })
      const query = c.req.valid('query') as AvailableCourtSlotsQuerySchema & {
        courtId?: string
        courtSport?: 'PADEL' | 'TENNIS'
      }

      const where: any = {
        ...rollingBookingWindowWhere(),
        type: SlotType.COURT,
        isAvailable: true,
        bookingDetails: {
          none: {
            booking: {
              status: {
                not: BookingStatus.CANCELLED,
              },
            },
          },
        },
        court: {
          is: {
            isActive: true,
            ...supportedCourtWhere,
            ...(query.courtSport ? { sport: query.courtSport } : {}),
          },
        },
      }

      if (query.includeUnavailable === 'true') {
        delete where.isAvailable
        delete where.bookingDetails
      }

      if (query.courtId) {
        where.courtId = query.courtId
      }

      if (query.startAt && query.endAt) {
        const startAt = clubWallDayStart(query.startAt)
        const endAt = clubWallDayEnd(query.endAt)

        where.AND = [
          {
            startAt: {
              lt: endAt,
            },
          },
          {
            endAt: {
              gt: startAt,
            },
          },
        ]
      }

      const slots = await db.slot.findMany({
        where,
        orderBy: {
          startAt: 'asc',
        },
        include: {
          // Avoid repeating private rolling pricing/rules JSON for every hour.
          court: {
            select: {
              id: true,
              name: true,
              image: true,
              description: true,
              sport: true,
            },
          },
          bookingDetails: {
            where: { booking: { status: { not: BookingStatus.CANCELLED } } },
            select: { booking: { select: { status: true } } },
          },
        },
      })

      const images = [
        ...new Set(
          slots
            .map((slot) => slot.court?.image)
            .filter((image): image is string => !!image),
        ),
      ]
      const imageUrls = new Map(
        await Promise.all(
          images.map(
            async (image) => [image, await getFileUrl(image)] as const,
          ),
        ),
      )

      const formattedSlots = slots.map(({ bookingDetails, ...slot }) => ({
        ...slot,
        court: slot.court
          ? {
              ...slot.court,
              image: slot.court.image
                ? imageUrls.get(slot.court.image)!
                : slot.court.image,
            }
          : null,
        availabilityStatus: getCourtSlotStatus(
          slot.isAvailable,
          bookingDetails.map((detail) => detail.booking.status),
        ),
        isAvailable: slot.isAvailable && bookingDetails.length === 0,
        normalPrice: slot.price,
        discountPrice: slot.discountPrice,
        startAt: formatClubWallClock(slot.startAt, DATETIME_FORMAT),
        endAt: formatClubWallClock(slot.endAt, DATETIME_FORMAT),
        createdAt: dayjs(slot.createdAt).format(DATETIME_FORMAT),
        updatedAt: dayjs(slot.updatedAt).format(DATETIME_FORMAT),
      }))

      return c.json(ok(formattedSlots), status.OK)
    } catch (error) {
      c.var.logger.fatal(`Error in getAvailableCourtSlotsHandler: ${error}`)
      throw error
    }
  },
)

export const getCourtBookingWindowHandler = factory.createHandlers(
  zValidator(
    'query',
    z.object({ courtSport: z.enum(['PADEL', 'TENNIS']).optional() }),
    validateHook,
  ),
  async (c) => {
    const { courtSport } = c.req.valid('query')
    const courts = await db.court.findMany({
      where: {
        isActive: true,
        ...supportedCourtWhere,
        ...(courtSport ? { sport: courtSport } : {}),
      },
      select: {
        bookingWindowMonths: true,
        adminBookingWindowMonths: true,
        slot: {
          where: {
            type: 'COURT',
            scheduleClosed: false,
            startAt: { gte: clubWallDayStart(dayjs().format('YYYY-MM-DD')) },
          },
          orderBy: { startAt: 'desc' },
          take: 1,
          select: { startAt: true },
        },
      },
    })
    return c.json(
      ok(
        courtBookingRange(
          courts,
          new Date(),
          c.req.path.startsWith('/admin/') ? c.get('admin')?.role : undefined,
        ),
      ),
      status.OK,
    )
  },
)
