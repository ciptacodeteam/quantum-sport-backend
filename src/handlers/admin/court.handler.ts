import { rollingBookingWindowWhere } from '@/lib/rolling-booking-window'
import {
  ensureRollingCourtSchedules,
  saveRollingCourtSlotRule,
} from '@/services/rolling-court-schedule.service'
import { branchContext } from '@/lib/branch-context'
import {
  supportedCourtWhere,
  assertCourtSportAtBranch,
} from '@/lib/court-branch-policy'
import { DATETIME_FORMAT } from '@/constants'
import { COURT_SUBDIR } from '@/config'
import { BadRequestException, NotFoundException } from '@/exceptions'
import { validateHook } from '@/helpers/validate-hook'
import { factory } from '@/lib/create-app'
import { db } from '@/lib/prisma'
import buildFindManyOptions from '@/lib/query'
import { ok } from '@/lib/response'
import {
  AvailableCourtSlotsQuerySchema,
  availableCourtSlotsQuerySchema,
  BulkUpdateCourtSlotPricingSchema,
  bulkUpdateCourtSlotPricingSchema,
  bulkDisableCourtSlotsSchema,
  CreateCourtSchema,
  createCourtSchema,
  IdSchema,
  idSchema,
  searchQuerySchema,
  SearchQuerySchema,
  UpdateCourtSchema,
  updateCourtSchema,
  UpdateCourtSlotAvailabilitySchema,
  updateCourtSlotAvailabilitySchema,
  UpdateSlotPricingSchema,
  updateSlotPricingSchema,
} from '@/lib/validation'
import { getCourtSlotStatus } from '@/services/court-slot-status'
import { bulkDisableCourtSlots } from '@/services/bulk-disable-court-slots.service'
import { deleteFile, getFileUrl, uploadFile } from '@/services/upload.service'
import {
  bulkUpdateCourtSlotPricing,
  updateSlotPricing,
} from '@/services/costing.service'
import { zValidator } from '@hono/zod-validator'
import status from 'http-status'
import { BookingStatus, SlotType } from '@prisma/client'
import dayjs, {
  clubWallDayEnd,
  clubWallDayStart,
  clubWallDateString,
  clubWallTime,
  formatClubWallClock,
} from '@/lib/club-time'
import z from 'zod'

export const getAllCourtHandler = factory.createHandlers(
  zValidator(
    'query',
    searchQuerySchema.extend({
      courtSport: z.enum(['PADEL', 'TENNIS'] as const).optional(),
    }),
    validateHook,
  ),
  async (c) => {
    try {
      const query = c.req.valid('query') as SearchQuerySchema & {
        courtSport?: 'PADEL' | 'TENNIS'
      }
      const queryOptions = buildFindManyOptions(query, {
        defaultOrderBy: { createdAt: 'desc' },
        searchableFields: ['name', 'description'],
      })

      const items = await db.court.findMany({
        ...queryOptions,
        where: {
          ...supportedCourtWhere,
          ...(query.courtSport ? { sport: query.courtSport } : {}),
          ...queryOptions.where,
        },
      })

      for (const item of items) {
        if (item.image) {
          const imageUrl = await getFileUrl(item.image)
          item.image = imageUrl
        }
      }

      return c.json(ok(items), status.OK)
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

      const item = await db.court.findUnique({
        where: { id },
        include: {
          bookingDetail: true,
          costSchedules: true,
          slot: true,
        },
      })

      if (!item) {
        throw new NotFoundException('Court item not found')
      }

      if (item.image) {
        item.image = await getFileUrl(item.image)
      }

      return c.json(ok(item), status.OK)
    } catch (error) {
      c.var.logger.fatal(`Error in getCourtHandler: ${error}`)
      throw error
    }
  },
)

export const createCourtHandler = factory.createHandlers(
  zValidator('form', createCourtSchema, validateHook),
  async (c) => {
    try {
      const body = c.req.valid('form') as CreateCourtSchema
      const { name, description, image, isActive, sport } = body
      assertCourtSportAtBranch(sport, branchContext.getStore()?.branchId)

      let imageUrl: string | undefined

      if (image) {
        const uploaded = await uploadFile(image, {
          subdir: COURT_SUBDIR,
        })
        imageUrl = uploaded.relativePath
      }

      const newItem = await db.court.create({
        data: {
          name,
          description,
          image: imageUrl,
          sport,
          isActive: isActive ?? false,
        },
      })

      if (newItem.image) {
        newItem.image = await getFileUrl(newItem.image)
      }

      return c.json(ok(newItem), status.CREATED)
    } catch (error) {
      c.var.logger.fatal(`Error in createCourt: ${error}`)
      throw error
    }
  },
)

export const updateCourtHandler = factory.createHandlers(
  zValidator('param', idSchema, validateHook),
  zValidator('form', updateCourtSchema, validateHook),
  async (c) => {
    try {
      const { id } = c.req.valid('param') as IdSchema
      const body = c.req.valid('form') as UpdateCourtSchema
      const { name, description, image, isActive, sport } = body

      const existingItem = await db.court.findUnique({
        where: { id },
      })

      if (!existingItem) {
        throw new NotFoundException('Court item not found')
      }

      assertCourtSportAtBranch(
        sport ?? existingItem.sport,
        existingItem.branchId,
      )

      let imageUrl = existingItem.image

      if (image) {
        if (existingItem.image) {
          const deleted = await deleteFile(existingItem.image)
          if (deleted) {
            c.var.logger.info(
              `Old image deleted for court ID: ${existingItem.id}`,
            )
          } else {
            c.var.logger.warn(
              `Failed to delete old image for court ID: ${existingItem.id}`,
            )
          }
        }

        const uploaded = await uploadFile(image, {
          subdir: COURT_SUBDIR,
        })
        imageUrl = uploaded.relativePath
      }

      const updatedItem = await db.court.update({
        where: { id },
        data: {
          name: name ?? existingItem.name,
          description: description ?? existingItem.description,
          image: imageUrl,
          sport: sport ?? existingItem.sport,
          isActive: Boolean(
            isActive !== undefined ? isActive : existingItem.isActive,
          ),
        },
      })

      updatedItem.image = await getFileUrl(imageUrl)

      return c.json(ok(updatedItem), status.OK)
    } catch (error) {
      c.var.logger.fatal(`Error in updateCourtHandler: ${error}`)
      throw error
    }
  },
)

export const deleteCourtHandler = factory.createHandlers(
  zValidator('param', idSchema, validateHook),
  async (c) => {
    try {
      const { id } = c.req.valid('param') as IdSchema

      const existingItem = await db.court.findUnique({
        where: { id },
      })

      if (!existingItem) {
        throw new NotFoundException('Court item not found')
      }

      const isAlreadyBooked = await db.bookingDetail.findFirst({
        where: {
          courtId: id,
          booking: {
            status: {
              not: BookingStatus.CANCELLED,
            },
          },
        },
      })

      if (isAlreadyBooked) {
        throw new BadRequestException(
          'Cannot delete court with existing bookings',
        )
      }

      if (existingItem.image) {
        const deleted = await deleteFile(existingItem.image)
        if (deleted) {
          c.var.logger.info(`Image deleted for court ID: ${existingItem.id}`)
        } else {
          c.var.logger.warn(
            `Failed to delete image for court ID: ${existingItem.id}`,
          )
        }
      }

      await db.court.delete({
        where: { id },
      })

      return c.json(ok(null, 'Court item deleted successfully'), status.OK)
    } catch (error) {
      c.var.logger.fatal(`Error in deleteCourtHandler: ${error}`)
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
        ...rollingBookingWindowWhere(new Date(), c.get('admin')?.role),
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
          court: {
            select: {
              id: true,
              name: true,
              image: true,
              description: true,
              sport: true,
              branchId: true,
              isActive: true,
              rollingPricing: true,
            },
          },
          bookingDetails: {
            where: { booking: { status: { not: BookingStatus.CANCELLED } } },
            select: { booking: { select: { status: true } } },
          },
        },
      })

      // Drop stale slots whose wall hour is configured as closed on the court
      const openSlots = slots.filter((slot) => {
        const closedHours = (
          slot.court?.rollingPricing as { closedHours?: number[] } | null
        )?.closedHours
        if (!closedHours?.length) return true
        return !closedHours.includes(clubWallTime(slot.startAt).hour())
      })

      const images = [
        ...new Set(
          openSlots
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
      // Retain closed-hour filtering above, but don't repeat potentially large
      // pricing rules for every hour in the booking response.
      const courtSummaries = new Map(
        openSlots.flatMap((slot) => {
          if (!slot.court) return []
          const court = slot.court
          return [
            [
              court.id,
              {
                id: court.id,
                name: court.name,
                description: court.description,
                sport: court.sport,
                branchId: court.branchId,
                isActive: court.isActive,
                image: court.image ? imageUrls.get(court.image)! : court.image,
              },
            ] as const,
          ]
        }),
      )

      const formattedSlots = openSlots.map(({ bookingDetails, ...slot }) => ({
        ...slot,
        court: slot.court ? courtSummaries.get(slot.court.id)! : null,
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

export const getCostHandler = factory.createHandlers(
  zValidator('param', idSchema, validateHook),
  async (c) => {
    try {
      await ensureRollingCourtSchedules(c.req.valid('param').id, new Date(), {
        includeServices: false,
      })
      const { id } = c.req.valid('param') as IdSchema

      if (!(await db.court.findUnique({ where: { id } })))
        throw new NotFoundException('Court not found')
      const slots = await db.slot.findMany({
        where: { courtId: id },
        orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
        select: {
          id: true,
          courtId: true,
          startAt: true,
          endAt: true,
          price: true,
          discountPrice: true,
          isAvailable: true,
          scheduleClosed: true,
          createdAt: true,
          updatedAt: true,
        },
      })
      // Slot timestamps contain Jakarta wall components. Group by that same
      // calendar date; converting them from UTC would move evening slots to tomorrow.
      const groups = new Map<
        string,
        {
          date: string
          slots: Array<
            Omit<(typeof slots)[number], 'startAt' | 'endAt'> & {
              startAt: string
              endAt: string
            }
          >
        }
      >()
      for (const slot of slots) {
        const date = clubWallDateString(slot.startAt)
        if (!groups.has(date))
          groups.set(date, { date: `${date}T00:00:00.000Z`, slots: [] })
        groups.get(date)!.slots.push({
          ...slot,
          startAt: formatClubWallClock(slot.startAt, 'YYYY-MM-DDTHH:mm:ss.SSS'),
          endAt: formatClubWallClock(slot.endAt, 'YYYY-MM-DDTHH:mm:ss.SSS'),
          isAvailable: slot.isAvailable && !slot.scheduleClosed,
        })
      }
      const courtCostSlot = [...groups.values()].sort((a, b) =>
        b.date.localeCompare(a.date),
      )

      return c.json(ok(courtCostSlot), status.OK)
    } catch (error) {
      c.var.logger.fatal(`Error in getCostHandler: ${error}`)
      throw error
    }
  },
)

export const updateCourtSlotAvailabilityHandler = factory.createHandlers(
  zValidator('param', idSchema, validateHook),
  zValidator('json', updateCourtSlotAvailabilitySchema, validateHook),
  async (c) => {
    try {
      const { id } = c.req.valid('param') as IdSchema
      const { isAvailable } = c.req.valid(
        'json',
      ) as UpdateCourtSlotAvailabilitySchema

      // Check if slot exists and is a court slot
      const slot = await db.slot.findUnique({
        where: { id },
        include: {
          bookingDetails: {
            where: {
              booking: {
                status: {
                  not: BookingStatus.CANCELLED,
                },
              },
            },
          },
        },
      })

      if (!slot) {
        throw new NotFoundException('Court slot not found')
      }

      if (slot.type !== SlotType.COURT) {
        throw new BadRequestException('Slot is not a court slot')
      }

      if (isAvailable && slot.scheduleClosed) {
        throw new BadRequestException(
          'Slot ditutup oleh aturan jadwal. Ubah hari atau jam pada pengaturan jadwal otomatis.',
        )
      }

      // Active bookings must never be released via the manual availability toggle.
      if (slot.bookingDetails.length > 0) {
        throw new BadRequestException(
          'Cannot change availability of court slot with active bookings',
        )
      }

      const updatedSlot = await db.$transaction(async (tx) => {
        const changed = await tx.slot.updateMany({
          where: {
            id,
            isAvailable: slot.isAvailable,
            ...(isAvailable ? { scheduleClosed: false } : {}),
            bookingDetails: {
              none: { booking: { status: { not: BookingStatus.CANCELLED } } },
            },
          },
          data: { isAvailable },
        })
        if (changed.count !== 1)
          throw new BadRequestException(
            'Status slot sudah berubah. Muat ulang jadwal terlebih dahulu.',
          )
        return tx.slot.findUniqueOrThrow({
          where: { id },
          include: { court: true },
        })
      })

      // Transform court image if exists
      if (updatedSlot.court?.image) {
        updatedSlot.court.image = await getFileUrl(updatedSlot.court.image)
      }

      const formattedSlot = {
        ...updatedSlot,
        startAt: formatClubWallClock(updatedSlot.startAt, DATETIME_FORMAT),
        endAt: formatClubWallClock(updatedSlot.endAt, DATETIME_FORMAT),
        createdAt: dayjs(updatedSlot.createdAt).format(DATETIME_FORMAT),
        updatedAt: dayjs(updatedSlot.updatedAt).format(DATETIME_FORMAT),
      }

      return c.json(
        ok(
          formattedSlot,
          `Court slot ${isAvailable ? 'enabled' : 'disabled'} successfully`,
        ),
        status.OK,
      )
    } catch (error) {
      c.var.logger.fatal(
        `Error in updateCourtSlotAvailabilityHandler: ${error}`,
      )
      throw error
    }
  },
)

export const updateSlotPricingHandler = factory.createHandlers(
  zValidator('param', idSchema, validateHook),
  zValidator('json', updateSlotPricingSchema, validateHook),
  async (c) => {
    try {
      const { id } = c.req.valid('param') as IdSchema
      const { price, discountPrice = 0 } = c.req.valid(
        'json',
      ) as UpdateSlotPricingSchema

      // Verify slot exists
      const slot = await db.slot.findUnique({
        where: { id },
      })

      if (!slot) {
        throw new NotFoundException('Slot not found')
      }

      if (slot.type !== SlotType.COURT) {
        throw new BadRequestException('Slot is not a court slot')
      }

      const updated = await updateSlotPricing({
        slotId: id,
        price,
        discountPrice,
      })

      if (!updated) {
        throw new BadRequestException(
          'Failed to update slot pricing (slot may have active bookings)',
        )
      }

      const updatedSlot = await db.slot.findUnique({
        where: { id },
        include: {
          court: true,
        },
      })

      const formattedSlot = {
        ...updatedSlot,
        startAt: formatClubWallClock(updatedSlot?.startAt, DATETIME_FORMAT),
        endAt: formatClubWallClock(updatedSlot?.endAt, DATETIME_FORMAT),
        createdAt: dayjs(updatedSlot?.createdAt).format(DATETIME_FORMAT),
        updatedAt: dayjs(updatedSlot?.updatedAt).format(DATETIME_FORMAT),
      }

      return c.json(
        ok(formattedSlot, 'Slot pricing updated successfully'),
        status.OK,
      )
    } catch (error) {
      c.var.logger.fatal(`Error in updateSlotPricingHandler: ${error}`)
      throw error
    }
  },
)

export const bulkDisableCourtSlotsHandler = factory.createHandlers(
  zValidator('param', idSchema, validateHook),
  zValidator('json', bulkDisableCourtSlotsSchema, validateHook),
  async (c) => {
    const { id: courtId } = c.req.valid('param')
    const court = await db.court.findUnique({
      where: { id: courtId },
      select: { id: true },
    })
    if (!court) throw new NotFoundException('Court item not found')
    const payload = c.req.valid('json')
    const result = payload.followRollingWindow
      ? await saveRollingCourtSlotRule(courtId, {
          kind: 'disable',
          fromDate: dayjs().format('YYYY-MM-DD'),
          days: payload.days,
          startHour: payload.startHour,
          endHour: payload.endHour,
        })
      : await bulkDisableCourtSlots({
          courtId,
          ...payload,
        })
    return c.json(ok(result, 'Court slots disabled successfully'), status.OK)
  },
)

export const bulkUpdateCourtSlotPricingHandler = factory.createHandlers(
  zValidator('param', idSchema, validateHook),
  zValidator('json', bulkUpdateCourtSlotPricingSchema, validateHook),
  async (c) => {
    try {
      const { id: courtId } = c.req.valid('param') as IdSchema
      const payload = c.req.valid('json') as BulkUpdateCourtSlotPricingSchema

      const court = await db.court.findUnique({
        where: { id: courtId },
        select: { id: true },
      })

      if (!court) {
        throw new NotFoundException('Court item not found')
      }

      const result = payload.followRollingWindow
        ? await saveRollingCourtSlotRule(courtId, {
            kind: 'pricing',
            fromDate: dayjs().format('YYYY-MM-DD'),
            days: payload.days,
            startHour: payload.startHour,
            endHour: payload.endHour,
            price: payload.price,
            discountPrice: payload.discountPrice ?? 0,
          })
        : await bulkUpdateCourtSlotPricing({
            courtId,
            ...payload,
          })

      return c.json(
        ok(result, 'Bulk court slot pricing updated successfully'),
        status.OK,
      )
    } catch (error) {
      c.var.logger.fatal(`Error in bulkUpdateCourtSlotPricingHandler: ${error}`)
      throw error
    }
  },
)
