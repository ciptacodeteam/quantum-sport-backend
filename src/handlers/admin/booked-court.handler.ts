import { membershipAtPurchase } from '@/lib/membership-purchase'
import {
  managementInHouseRate,
  managementCourtRate,
} from '@/lib/management-pricing'
import { readRescheduleCharge } from '@/lib/reschedule-charge'
import { recordRescheduleCharge } from '@/services/reschedule-charge.service'
import {
  getCourtCoachBundleDiscount,
  getInHouseCourtHourlyPrice,
} from '@/services/booking-bundle-discount.service'
import { appendRescheduleAudit } from '@/lib/booking-reschedule-audit'
import { clubWallTime } from '@/lib/club-time'
import { rescheduleCourtServices } from '@/services/reschedule-court-services.service'
import { cancelCourtBookingServices } from '@/services/court-service-cancellation.service'
import { getTariffPeriods } from '@/services/tariff-policy.service'
import { lockCustomerWallet } from '@/services/membership-renewal.service'
import { rollingBookingWindowWhere } from '@/lib/rolling-booking-window'
import { canRescheduleAt } from '@/lib/reschedule-policy'
import { isSlotAllowedForMembershipType } from '@/lib/membership-hours'
import { assertCourtSportAtBranch } from '@/lib/court-branch-policy'
import { validateHook } from '@/helpers/validate-hook'
import { factory } from '@/lib/create-app'
import { db } from '@/lib/prisma'
import buildFindManyOptions from '@/lib/query'
import { ok } from '@/lib/response'
import {
  IdSchema,
  idSchema,
  SearchQuerySchema,
  searchQuerySchema,
} from '@/lib/validation'
import { zValidator } from '@hono/zod-validator'
import { BookingStatus, PaymentStatus, SlotType } from '@prisma/client'
import status from 'http-status'
import dayjs from 'dayjs'
import { z } from 'zod'
import { BadRequestException, NotFoundException } from '@/exceptions'
import { restoreMembershipSessionsForCancelledBooking } from '@/services/membership-booking.service'

// GET /admin/booked-courts
// Get all booked courts with comprehensive booking information
const bookedCourtsQuerySchema = searchQuerySchema.extend({
  source: z
    .enum(['cashier', 'online'])
    .optional()
    .describe('Filter by booking source: cashier or online'),
})

export const getAllBookedCourtsHandler = factory.createHandlers(
  zValidator('query', bookedCourtsQuerySchema, validateHook),
  async (c) => {
    try {
      const query = c.req.valid('query') as any
      const queryOptions = buildFindManyOptions(query, {
        defaultOrderBy: { createdAt: 'desc' },
        searchableFields: [],
      })

      // Add source filter if provided
      let where = queryOptions.where || {}
      if (query.source) {
        if (query.source === 'cashier') {
          where = { ...where, booking: { cashierId: { not: null } } }
        } else if (query.source === 'online') {
          where = { ...where, booking: { cashierId: null } }
        }
      }

      // Fetch all booking details with court information
      const bookingDetails = await db.bookingDetail.findMany({
        ...queryOptions,
        where,
        include: {
          booking: {
            include: {
              user: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                  phone: true,
                  image: true,
                },
              },
              invoice: {
                select: {
                  id: true,
                  number: true,
                  status: true,
                  total: true,
                  subtotal: true,
                  processingFee: true,
                  paidAt: true,
                },
              },
              coaches: {
                include: {
                  slot: {
                    select: {
                      startAt: true,
                      endAt: true,
                      staff: {
                        select: {
                          id: true,
                          name: true,
                        },
                      },
                    },
                  },
                  bookingCoachType: {
                    select: {
                      id: true,
                      name: true,
                    },
                  },
                },
              },
              ballboys: {
                include: {
                  slot: {
                    select: {
                      startAt: true,
                      endAt: true,
                      staff: {
                        select: {
                          id: true,
                          name: true,
                        },
                      },
                    },
                  },
                },
              },
              inventories: {
                include: {
                  inventory: {
                    select: {
                      id: true,
                      name: true,
                    },
                  },
                },
              },
            },
          },
          court: {
            select: {
              id: true,
              name: true,
              description: true,
              image: true,
              isActive: true,
            },
          },
          slot: {
            select: {
              id: true,
              startAt: true,
              endAt: true,
              price: true,
              isAvailable: true,
            },
          },
        },
      })

      // Transform the data for better readability
      const bookedCourts = bookingDetails.map((detail) => ({
        bookingDetailId: detail.id,
        court: {
          id: detail.court?.id || null,
          name: detail.court?.name || 'Unknown Court',
          description: detail.court?.description,
          image: detail.court?.image,
          isActive: detail.court?.isActive,
        },
        slot: {
          id: detail.slot.id,
          startAt: detail.slot.startAt,
          endAt: detail.slot.endAt,
          date: dayjs(detail.slot.startAt).format('YYYY-MM-DD'),
          startTime: dayjs(detail.slot.startAt).format('HH:mm'),
          endTime: dayjs(detail.slot.endAt).format('HH:mm'),
          duration: dayjs(detail.slot.endAt).diff(
            dayjs(detail.slot.startAt),
            'hour',
            true,
          ),
          price: detail.slot.price,
          isAvailable: detail.slot.isAvailable,
        },
        booking: {
          id: detail.booking.id,
          status: detail.booking.status,
          totalPrice: detail.booking.totalPrice,
          processingFee: detail.booking.processingFee,
          createdAt: detail.booking.createdAt,
          updatedAt: detail.booking.updatedAt,
          holdExpiresAt: detail.booking.holdExpiresAt,
          cancelledAt: detail.booking.cancelledAt,
          cancellationReason: detail.booking.cancellationReason,
        },
        customer: detail.booking.user
          ? {
              id: detail.booking.user.id,
              name: detail.booking.user.name,
              email: detail.booking.user.email,
              phone: detail.booking.user.phone,
              image: detail.booking.user.image,
            }
          : null,
        invoice: detail.booking.invoice
          ? {
              id: detail.booking.invoice.id,
              number: detail.booking.invoice.number,
              status: detail.booking.invoice.status,
              total: detail.booking.invoice.total,
              subtotal: detail.booking.invoice.subtotal,
              processingFee: detail.booking.invoice.processingFee,
              paidAt: detail.booking.invoice.paidAt,
            }
          : null,
        coaches: detail.booking.coaches.map((coach) => ({
          staffId: coach.slot.staff?.id,
          staffName: coach.slot.staff?.name,
          coachType: coach.bookingCoachType.name,
          startAt: coach.slot.startAt,
          endAt: coach.slot.endAt,
        })),
        ballboys: detail.booking.ballboys.map((ballboy) => ({
          staffId: ballboy.slot.staff?.id,
          staffName: ballboy.slot.staff?.name,
          startAt: ballboy.slot.startAt,
          endAt: ballboy.slot.endAt,
        })),
        inventories: detail.booking.inventories.map((inv) => ({
          id: inv.inventory.id,
          name: inv.inventory.name,
          quantity: inv.quantity,
          price: inv.price,
        })),
        price: detail.price,
        createdAt: detail.createdAt,
        updatedAt: detail.updatedAt,
      }))

      return c.json(ok(bookedCourts), status.OK)
    } catch (error) {
      c.var.logger.fatal(`Error in getAllBookedCourtsHandler: ${error}`)
      throw error
    }
  },
)

// GET /admin/booked-courts/:id
// Get detailed information about a specific booked court
export const getBookedCourtDetailHandler = factory.createHandlers(
  zValidator('param', idSchema, validateHook),
  async (c) => {
    try {
      const { id } = c.req.valid('param') as IdSchema

      const bookingDetail = await db.bookingDetail.findUnique({
        where: { id },
        include: {
          booking: {
            include: {
              user: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                  phone: true,
                  image: true,
                  emailVerified: true,
                  phoneVerified: true,
                  banned: true,
                  banReason: true,
                  banExpires: true,
                },
              },
              invoice: {
                include: {
                  payment: {
                    include: {
                      method: {
                        select: {
                          id: true,
                          name: true,
                          logo: true,
                          fees: true,
                          percentage: true,
                        },
                      },
                    },
                  },
                },
              },
              coaches: {
                include: {
                  slot: {
                    select: {
                      id: true,
                      startAt: true,
                      endAt: true,
                      price: true,
                      staff: {
                        select: {
                          id: true,
                          name: true,
                          email: true,
                          phone: true,
                          image: true,
                          role: true,
                        },
                      },
                    },
                  },
                  bookingCoachType: {
                    select: {
                      id: true,
                      name: true,
                      description: true,
                    },
                  },
                },
              },
              ballboys: {
                include: {
                  slot: {
                    select: {
                      id: true,
                      startAt: true,
                      endAt: true,
                      price: true,
                      staff: {
                        select: {
                          id: true,
                          name: true,
                          email: true,
                          phone: true,
                          image: true,
                        },
                      },
                    },
                  },
                },
              },
              inventories: {
                include: {
                  inventory: {
                    select: {
                      id: true,
                      name: true,
                      description: true,
                      quantity: true,
                      price: true,
                    },
                  },
                },
              },
              details: {
                include: {
                  court: true,
                  slot: true,
                },
              },
            },
          },
          court: true,
          slot: true,
        },
      })

      if (!bookingDetail) {
        return c.json(ok(null, 'Booked court not found'), status.NOT_FOUND)
      }

      const detailedBookedCourt = {
        bookingDetailId: bookingDetail.id,
        court: bookingDetail.court,
        slot: {
          ...bookingDetail.slot,
          date: dayjs(bookingDetail.slot.startAt).format('YYYY-MM-DD'),
          startTime: dayjs(bookingDetail.slot.startAt).format('HH:mm'),
          endTime: dayjs(bookingDetail.slot.endAt).format('HH:mm'),
          duration: dayjs(bookingDetail.slot.endAt).diff(
            dayjs(bookingDetail.slot.startAt),
            'hour',
            true,
          ),
          dayName: dayjs(bookingDetail.slot.startAt).format('dddd'),
        },
        booking: {
          id: bookingDetail.booking.id,
          status: bookingDetail.booking.status,
          totalPrice: bookingDetail.booking.totalPrice,
          processingFee: bookingDetail.booking.processingFee,
          createdAt: bookingDetail.booking.createdAt,
          updatedAt: bookingDetail.booking.updatedAt,
          holdExpiresAt: bookingDetail.booking.holdExpiresAt,
          cancelledAt: bookingDetail.booking.cancelledAt,
          cancellationReason: bookingDetail.booking.cancellationReason,
          allCourtSlots: bookingDetail.booking.details.map((d) => ({
            court: d.court,
            slot: {
              ...d.slot,
              date: dayjs(d.slot.startAt).format('YYYY-MM-DD'),
              startTime: dayjs(d.slot.startAt).format('HH:mm'),
              endTime: dayjs(d.slot.endAt).format('HH:mm'),
            },
            price: d.price,
          })),
        },
        customer: bookingDetail.booking.user,
        invoice: bookingDetail.booking.invoice,
        coaches: bookingDetail.booking.coaches.map((coach) => ({
          id: coach.id,
          staff: coach.slot.staff,
          coachType: coach.bookingCoachType,
          slot: {
            ...coach.slot,
            date: dayjs(coach.slot.startAt).format('YYYY-MM-DD'),
            startTime: dayjs(coach.slot.startAt).format('HH:mm'),
            endTime: dayjs(coach.slot.endAt).format('HH:mm'),
          },
          price: coach.price,
        })),
        ballboys: bookingDetail.booking.ballboys.map((ballboy) => ({
          id: ballboy.id,
          staff: ballboy.slot.staff,
          slot: {
            ...ballboy.slot,
            date: dayjs(ballboy.slot.startAt).format('YYYY-MM-DD'),
            startTime: dayjs(ballboy.slot.startAt).format('HH:mm'),
            endTime: dayjs(ballboy.slot.endAt).format('HH:mm'),
          },
          price: ballboy.price,
        })),
        inventories: bookingDetail.booking.inventories.map((inv) => ({
          id: inv.id,
          inventory: inv.inventory,
          quantity: inv.quantity,
          price: inv.price,
        })),
        price: bookingDetail.price,
        createdAt: bookingDetail.createdAt,
        updatedAt: bookingDetail.updatedAt,
      }

      return c.json(ok(detailedBookedCourt), status.OK)
    } catch (error) {
      c.var.logger.fatal(`Error in getBookedCourtDetailHandler: ${error}`)
      throw error
    }
  },
)

// GET /admin/booked-courts/summary
// Get summary statistics of all booked courts
export const getBookedCourtsSummaryHandler = factory.createHandlers(
  async (c) => {
    try {
      // Get total counts
      const totalBookedCourts = await db.bookingDetail.count()

      const bookingsByStatus = await db.booking.groupBy({
        by: ['status'],
        _count: {
          id: true,
        },
      })

      // Get court usage statistics
      const courtUsage = await db.bookingDetail.groupBy({
        by: ['courtId'],
        _count: {
          id: true,
        },
        orderBy: {
          _count: {
            id: 'desc',
          },
        },
        take: 10,
      })

      // Fetch court details for top 10
      const courtIds = courtUsage
        .map((u) => u.courtId)
        .filter(Boolean) as string[]
      const courts = await db.court.findMany({
        where: {
          id: {
            in: courtIds,
          },
        },
        select: {
          id: true,
          name: true,
          image: true,
        },
      })

      const topCourts = courtUsage.map((usage) => {
        const court = courts.find((c) => c.id === usage.courtId)
        return {
          courtId: usage.courtId,
          courtName: court?.name || 'Unknown Court',
          courtImage: court?.image,
          bookingCount: usage._count.id,
        }
      })

      // Get recent bookings (last 10)
      const recentBookings = await db.bookingDetail.findMany({
        take: 10,
        orderBy: {
          createdAt: 'desc',
        },
        include: {
          court: {
            select: {
              id: true,
              name: true,
            },
          },
          slot: {
            select: {
              startAt: true,
              endAt: true,
            },
          },
          booking: {
            select: {
              status: true,
              activityName: true,
              user: {
                select: {
                  name: true,
                },
              },
            },
          },
        },
      })

      // Get booking status breakdown
      const statusBreakdown = bookingsByStatus.reduce(
        (acc, item) => {
          acc[item.status] = item._count.id
          return acc
        },
        {} as Record<string, number>,
      )

      // Calculate total revenue from confirmed bookings
      const confirmedBookings = await db.booking.findMany({
        where: {
          status: BookingStatus.CONFIRMED,
        },
        select: {
          totalPrice: true,
          processingFee: true,
        },
      })

      const totalRevenue = confirmedBookings.reduce(
        (sum, booking) => sum + booking.totalPrice + booking.processingFee,
        0,
      )

      // Get upcoming bookings (future slots)
      const upcomingBookings = await db.bookingDetail.count({
        where: {
          slot: {
            startAt: {
              gte: new Date(),
            },
          },
          booking: {
            status: {
              in: [BookingStatus.CONFIRMED, BookingStatus.HOLD],
            },
          },
        },
      })

      // Get past bookings
      const pastBookings = await db.bookingDetail.count({
        where: {
          slot: {
            endAt: {
              lt: new Date(),
            },
          },
          booking: {
            status: BookingStatus.CONFIRMED,
          },
        },
      })

      return c.json(
        ok({
          overview: {
            totalBookedCourts,
            upcomingBookings,
            pastBookings,
            totalRevenue,
          },
          statusBreakdown,
          topCourts,
          recentBookings: recentBookings.map((booking) => ({
            id: booking.id,
            courtName: booking.court?.name || 'Unknown Court',
            customerName:
              booking.booking.user?.name ??
              booking.booking.activityName ??
              'Tanpa pelanggan',
            date: dayjs(booking.slot.startAt).format('YYYY-MM-DD'),
            startTime: dayjs(booking.slot.startAt).format('HH:mm'),
            endTime: dayjs(booking.slot.endAt).format('HH:mm'),
            status: booking.booking.status,
            createdAt: booking.createdAt,
          })),
        }),
        status.OK,
      )
    } catch (error) {
      c.var.logger.fatal(`Error in getBookedCourtsSummaryHandler: ${error}`)
      throw error
    }
  },
)

// GET /admin/booked-courts/by-court/:courtId
// Get all bookings for a specific court
export const getBookingsByCourtHandler = factory.createHandlers(
  zValidator('param', idSchema, validateHook),
  zValidator('query', searchQuerySchema, validateHook),
  async (c) => {
    try {
      const { id: courtId } = c.req.valid('param') as IdSchema
      const query = c.req.valid('query') as SearchQuerySchema
      const queryOptions = buildFindManyOptions(query, {
        defaultOrderBy: { createdAt: 'desc' },
        searchableFields: [],
      })

      const court = await db.court.findUnique({
        where: { id: courtId },
        select: {
          id: true,
          name: true,
          description: true,
          image: true,
          isActive: true,
        },
      })

      if (!court) {
        return c.json(ok(null, 'Court not found'), status.NOT_FOUND)
      }

      const bookings = await db.bookingDetail.findMany({
        ...queryOptions,
        where: {
          courtId,
        },
        include: {
          slot: true,
          booking: {
            include: {
              user: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                  phone: true,
                },
              },
              invoice: {
                select: {
                  number: true,
                  status: true,
                  total: true,
                },
              },
            },
          },
        },
      })

      return c.json(
        ok({
          court,
          bookings: bookings.map((booking) => ({
            id: booking.id,
            slot: {
              ...booking.slot,
              date: dayjs(booking.slot.startAt).format('YYYY-MM-DD'),
              startTime: dayjs(booking.slot.startAt).format('HH:mm'),
              endTime: dayjs(booking.slot.endAt).format('HH:mm'),
              dayName: dayjs(booking.slot.startAt).format('dddd'),
            },
            booking: {
              id: booking.booking.id,
              status: booking.booking.status,
              totalPrice: booking.booking.totalPrice,
              createdAt: booking.booking.createdAt,
            },
            customer: booking.booking.user,
            invoice: booking.booking.invoice,
            price: booking.price,
            createdAt: booking.createdAt,
          })),
          totalBookings: bookings.length,
        }),
        status.OK,
      )
    } catch (error) {
      c.var.logger.fatal(`Error in getBookingsByCourtHandler: ${error}`)
      throw error
    }
  },
)

// Schema for cancel booking request
const cancelBookingSchema = z.object({
  reason: z.string().min(1, 'Cancellation reason is required').optional(),
})

type CancelBookingSchema = z.infer<typeof cancelBookingSchema>

const rescheduleCourtSchema = z.object({
  newSlotId: z.string().min(1, 'Target slot is required'),
  preview: z.boolean().optional(),
  expectedDifference: z.number().int().nonnegative().optional(),
  paymentMethodId: z.string().min(1).optional(),
})

type RescheduleCourtSchema = z.infer<typeof rescheduleCourtSchema>

// PUT /admin/booked-courts/:id/cancel
// Cancel a specific booking and update all related records
export const cancelBookingHandler = factory.createHandlers(
  zValidator('param', idSchema, validateHook),
  zValidator('json', cancelBookingSchema, validateHook),
  async (c) => {
    try {
      const { id: bookingId } = c.req.valid('param') as IdSchema
      const { reason } = c.req.valid('json') as CancelBookingSchema

      const result = await db.$transaction(async (tx) => {
        // Lock wallet before booking, matching renewal and the scheduled debit.
        const identity = await tx.booking.findUnique({
          where: { id: bookingId },
          select: { userId: true },
        })
        if (identity?.userId) await lockCustomerWallet(tx, identity.userId)
        await tx.$queryRaw`SELECT id FROM bookings WHERE id = ${bookingId} FOR UPDATE`
        // 1. Fetch the booking with all related data
        const booking = await tx.booking.findUnique({
          where: { id: bookingId },
          include: {
            details: {
              include: {
                slot: true,
              },
            },
            coaches: {
              include: {
                slot: true,
              },
            },
            ballboys: {
              include: {
                slot: true,
              },
            },
            inventories: {
              include: {
                inventory: true,
              },
            },
            invoice: {
              include: {
                payment: true,
              },
            },
          },
        })

        if (!booking) {
          throw new NotFoundException('Booking not found')
        }

        // 2. Check if booking can be cancelled
        if (booking.status === BookingStatus.CANCELLED) {
          throw new BadRequestException('Booking is already cancelled')
        }

        // Track counts for response
        const releasedCounts = {
          courtSlots: booking.details.length,
          coachSlots: booking.coaches.length,
          ballboySlots: booking.ballboys.length,
          inventories: booking.inventories.length,
          membershipSessions: 0,
        }

        // 3. Update booking status to CANCELLED
        const updatedBooking = await tx.booking.update({
          where: { id: bookingId },
          data: {
            status: BookingStatus.CANCELLED,
            cancelledAt: new Date(),
            cancellationReason: reason || 'Cancelled by admin',
          },
        })

        // 4. Release all court slots (make them available again)
        for (const detail of booking.details) {
          await tx.slot.update({
            where: { id: detail.slotId },
            data: {
              isAvailable: true,
            },
          })
        }

        const services = await cancelCourtBookingServices(
          tx,
          bookingId,
          booking.details.map((detail) => detail.slotId),
          reason || 'Cancelled by admin',
        )
        releasedCounts.coachSlots = services.coachSlots
        releasedCounts.ballboySlots = services.ballboySlots

        // 7. Restore inventory quantities
        for (const bookingInventory of booking.inventories.filter(
          (inventory) => !inventory.returnedAt,
        )) {
          await tx.inventory.update({
            where: { id: bookingInventory.inventoryId },
            data: {
              quantity: {
                increment: bookingInventory.quantity,
              },
            },
          })
          await tx.bookingInventory.update({
            where: { id: bookingInventory.id },
            data: { returnedAt: new Date() },
          })
        }

        releasedCounts.membershipSessions =
          await restoreMembershipSessionsForCancelledBooking(tx, booking)

        // 8. Update invoice status to CANCELLED
        if (booking.invoice) {
          await tx.invoice.update({
            where: { id: booking.invoice.id },
            data: {
              status: PaymentStatus.CANCELLED,
              cancelledAt: new Date(),
            },
          })

          // 9. Update payment status to CANCELLED (if exists)
          if (booking.invoice.payment) {
            await tx.payment.update({
              where: { id: booking.invoice.payment.id },
              data: {
                status: PaymentStatus.CANCELLED,
                cancelledAt: new Date(),
              },
            })
          }
        }

        return { updatedBooking, releasedCounts }
      })

      // Fetch the updated booking with all details for response
      const cancelledBooking = await db.booking.findUnique({
        where: { id: bookingId },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              phone: true,
            },
          },
          details: {
            include: {
              court: {
                select: {
                  id: true,
                  name: true,
                },
              },
              slot: {
                select: {
                  startAt: true,
                  endAt: true,
                  isAvailable: true,
                },
              },
            },
          },
          invoice: {
            select: {
              id: true,
              number: true,
              status: true,
              total: true,
            },
          },
        },
      })

      return c.json(
        ok(
          {
            booking: cancelledBooking,
            releasedSlots: {
              courtSlots: result.releasedCounts.courtSlots,
              coachSlots: result.releasedCounts.coachSlots,
              ballboySlots: result.releasedCounts.ballboySlots,
            },
            restoredInventories: result.releasedCounts.inventories,
            restoredMembershipSessions:
              result.releasedCounts.membershipSessions,
          },
          'Booking cancelled successfully. All related records have been updated.',
        ),
        status.OK,
      )
    } catch (error) {
      c.var.logger.fatal(`Error in cancelBookingHandler: ${error}`)
      throw error
    }
  },
)

// PUT /admin/booked-courts/:id/reschedule
// Allow admin to move a court booking to a different slot
export const rescheduleCourtBookingHandler = factory.createHandlers(
  zValidator('param', idSchema, validateHook),
  zValidator('json', rescheduleCourtSchema, validateHook),
  async (c) => {
    try {
      const { id: bookingDetailId } = c.req.valid('param') as IdSchema
      const { newSlotId, preview, expectedDifference, paymentMethodId } =
        c.req.valid('json') as RescheduleCourtSchema

      const result = await db.$transaction(
        async (tx) => {
          const bookingDetail = await tx.bookingDetail.findUnique({
            where: { id: bookingDetailId },
            include: {
              membershipDebits: {
                where: { reversedAt: null },
                include: { membershipUser: { include: { membership: true } } },
              },
              slot: { include: { court: true } },
              court: true,
              booking: {
                include: {
                  invoice: true,
                  user: true,
                  membershipUser: { include: { membership: true } },
                  coaches: {
                    include: {
                      slot: true,
                    },
                  },
                },
              },
            },
          })

          if (!bookingDetail) {
            throw new NotFoundException('Booked court not found')
          }

          const isInternalBooking =
            bookingDetail.booking.purpose === 'COACH_TRAINING' ||
            (bookingDetail.booking.purpose === 'EVENT' &&
              !bookingDetail.booking.invoice)

          if (bookingDetail.booking.status !== BookingStatus.CONFIRMED) {
            throw new BadRequestException(
              'Hanya booking terkonfirmasi yang dapat dijadwalkan ulang.',
            )
          }
          if (
            bookingDetail.booking.invoice &&
            bookingDetail.booking.invoice.status !== PaymentStatus.PAID
          ) {
            throw new BadRequestException(
              'Pembayaran harus lunas sebelum reschedule.',
            )
          }
          if (
            !canRescheduleAt(
              bookingDetail.slot.startAt,
              new Date(),
              c.get('admin')?.role,
            )
          ) {
            throw new BadRequestException(
              c.get('admin')?.role === 'SUPER_ADMIN'
                ? 'Reschedule ditutup 30 menit setelah jadwal asal dimulai.'
                : 'Reschedule maksimal H-2 (minimal 48 jam sebelum jadwal asal).',
            )
          }

          if (bookingDetail.slotId === newSlotId) {
            throw new BadRequestException(
              'Selected slot is the same as the current booking',
            )
          }

          const newSlot = await tx.slot.findUnique({
            where: { id: newSlotId },
            include: {
              court: true,
            },
          })

          if (!newSlot || newSlot.type !== SlotType.COURT) {
            throw new NotFoundException('Target court slot not found')
          }

          assertCourtSportAtBranch(
            newSlot.court?.sport,
            newSlot.court?.branchId,
          )
          if (newSlot.court?.isActive === false)
            throw new BadRequestException('Lapangan tujuan tidak aktif.')

          const sourceSport =
            bookingDetail.court?.sport ?? bookingDetail.slot.court?.sport
          if (
            !sourceSport ||
            !newSlot.court?.sport ||
            sourceSport !== newSlot.court.sport
          ) {
            throw new BadRequestException(
              'Reschedule hanya diperbolehkan ke lapangan dengan jenis olahraga yang sama (padel ke padel, tenis ke tenis)',
            )
          }

          if (newSlot.court?.branchId !== bookingDetail.booking.branchId) {
            throw new BadRequestException(
              'Reschedule hanya diperbolehkan dalam cabang yang sama.',
            )
          }
          if (
            newSlot.endAt.getTime() - newSlot.startAt.getTime() !==
            bookingDetail.slot.endAt.getTime() -
              bookingDetail.slot.startAt.getTime()
          ) {
            throw new BadRequestException(
              'Durasi jadwal pengganti harus sama dengan jadwal asal.',
            )
          }
          const usesMembership =
            !!bookingDetail.booking.membershipUserId &&
            (bookingDetail.booking.courtDiscountPrice === 0 ||
              bookingDetail.discountPrice === 0)
          const membershipTariffRules = usesMembership
            ? await getTariffPeriods(tx)
            : []
          const fundingPacks = bookingDetail.membershipDebits?.length
            ? bookingDetail.membershipDebits.map(
                (debit) => debit.membershipUser,
              )
            : bookingDetail.booking.membershipUser
              ? [bookingDetail.booking.membershipUser]
              : []
          if (
            usesMembership &&
            (!fundingPacks.length ||
              fundingPacks.some(
                (pack) =>
                  !isSlotAllowedForMembershipType(
                    membershipAtPurchase(pack).membership.type,
                    newSlot.startAt,
                    {
                      rules: membershipTariffRules,
                      branchId: newSlot.branchId,
                      sport: newSlot.court?.sport,
                      endAt: newSlot.endAt,
                    },
                  ),
              ))
          )
            throw new BadRequestException(
              'Jam pengganti tidak sesuai ketentuan membership.',
            )
          if (!newSlot.isAvailable) {
            throw new BadRequestException(
              'Selected slot is no longer available',
            )
          }

          if (!newSlot.courtId) {
            throw new BadRequestException(
              'Selected slot must be associated with a court',
            )
          }

          if (newSlot.startAt.getTime() <= Date.now()) {
            throw new BadRequestException(
              'Selected slot time has already passed',
            )
          }

          await tx.$queryRaw`SELECT id FROM bookings WHERE id = ${bookingDetail.booking.id} FOR UPDATE`
          const priorBookings = await tx.booking.findMany({
            where: {
              serviceForBookingId: bookingDetail.booking.id,
              invoice: { is: { status: 'PAID' } },
            },
            include: { invoice: { include: { payment: true } } },
          })
          const previousCharges = priorBookings
            .map((booking) =>
              readRescheduleCharge(booking.invoice?.payment?.meta),
            )
            .filter((charge): charge is NonNullable<typeof charge> => !!charge)
          const rules = await getTariffPeriods(tx)
          const managementRate = managementInHouseRate(
            bookingDetail.booking.user,
            newSlot.startAt,
          )
          const managementBookingCourtRate = managementCourtRate(
            bookingDetail.booking.user,
            { ...newSlot, branchId: bookingDetail.booking.branchId },
            rules,
          )
          const serviceQuote = await rescheduleCourtServices(
            tx,
            bookingDetail.booking.id,
            bookingDetail.slot,
            newSlot,
            bookingDetail.booking.branchId,
            {
              preview: true,
              previousCharges,
              targetInHouseCoachPrice: managementRate?.coach ?? undefined,
            },
          )
          const oldCashPrice =
            (bookingDetail.discountPrice ?? bookingDetail.price) +
            previousCharges
              .filter((charge) => charge.detailId === bookingDetailId)
              .reduce((sum, charge) => sum + charge.courtAmount, 0)
          const baseTarget =
            newSlot.discountPrice && newSlot.discountPrice > 0
              ? newSlot.discountPrice
              : newSlot.price
          let targetCourtPrice = baseTarget
          if (serviceQuote.hasPrepaidInHouse) targetCourtPrice = oldCashPrice
          else if (serviceQuote.hasInHouseCoach)
            targetCourtPrice =
              managementRate?.court ??
              getInHouseCourtHourlyPrice(
                { ...newSlot, branchId: bookingDetail.booking.branchId },
                rules,
              ) ??
              baseTarget
          else if (managementBookingCourtRate != null)
            targetCourtPrice = Math.round(
              (managementBookingCourtRate *
                (+newSlot.endAt - +newSlot.startAt)) /
                3600000,
            )
          else if (serviceQuote.hasClubCoach)
            targetCourtPrice = Math.max(
              0,
              baseTarget -
                getCourtCoachBundleDiscount(
                  { ...newSlot, branchId: bookingDetail.booking.branchId },
                  rules,
                ),
            )
          const courtDifference =
            isInternalBooking || usesMembership
              ? 0
              : Math.max(0, targetCourtPrice - oldCashPrice)
          const charge = {
            courtName: newSlot.court.name,
            startAt: newSlot.startAt.toISOString(),
            endAt: newSlot.endAt.toISOString(),
            source: 'ADMIN_COURT_RESCHEDULE' as const,
            detailId: bookingDetailId,
            courtBookingId: bookingDetail.booking.id,
            courtAmount: courtDifference,
            services: isInternalBooking ? [] : serviceQuote.chargeLines,
          }
          const serviceDifference = charge.services.reduce(
            (sum, line) => sum + line.amount,
            0,
          )
          const priceDifference = courtDifference + serviceDifference
          const pricing = {
            courtDifference,
            serviceDifference,
            priceDifference,
            previousCourtPrice: oldCashPrice,
            targetCourtPrice,
            retainedCourtPrice: Math.max(oldCashPrice, targetCourtPrice),
          }
          if (preview)
            return {
              updatedDetail: bookingDetail,
              updatedBooking: bookingDetail.booking,
              previousSlot: bookingDetail.slot,
              ...pricing,
              additionalInvoiceId: null,
            }
          if (priceDifference > 0 && expectedDifference == null)
            throw new BadRequestException(
              'Periksa dan konfirmasi selisih biaya reschedule terlebih dahulu.',
            )
          if (
            expectedDifference != null &&
            expectedDifference !== priceDifference
          )
            throw new BadRequestException(
              'Selisih biaya berubah. Muat ulang perhitungan sebelum melanjutkan.',
            )
          const additionalInvoice = await recordRescheduleCharge(tx, charge, {
            branchId: bookingDetail.booking.branchId,
            userId:
              bookingDetail.booking.userId ??
              bookingDetail.booking.invoice?.userId ??
              null,
            actorId: c.get('admin')!.id,
            paymentMethodId,
          })
          const movedServices = await rescheduleCourtServices(
            tx,
            bookingDetail.booking.id,
            bookingDetail.slot,
            newSlot,
            bookingDetail.booking.branchId,
            { previousCharges },
          )

          // Claim before releasing the original slot. Concurrent attempts cannot both win.
          const claimed = await tx.slot.updateMany({
            where: {
              id: newSlot.id,
              ...rollingBookingWindowWhere(new Date(), c.get('admin')?.role),
              type: SlotType.COURT,
              isAvailable: true,
              bookingDetails: {
                none: { booking: { status: { not: BookingStatus.CANCELLED } } },
              },
            },
            data: { isAvailable: false },
          })
          if (claimed.count !== 1) {
            throw new BadRequestException(
              'Jadwal pengganti baru saja dipesan. Silakan pilih jadwal lain.',
            )
          }
          await tx.slot.update({
            where: { id: bookingDetail.slotId },
            data: { isAvailable: true },
          })

          const updatedDetail = await tx.bookingDetail.update({
            where: { id: bookingDetailId },
            data: {
              slotId: newSlot.id,
              // Original paid charges stay immutable; extra payments have their own receipt.
              price: bookingDetail.price,
              courtId: newSlot.courtId,
            },
            include: {
              slot: true,
              court: true,
            },
          })

          const audit = {
            at: new Date().toISOString(),
            actorId: c.get('admin')?.id ?? 'admin',
            bookingId: bookingDetail.booking.id,
            from: {
              court:
                bookingDetail.court?.name ??
                bookingDetail.slot.court?.name ??
                'Lapangan',
              startAt: clubWallTime(bookingDetail.slot.startAt).format(),
              endAt: clubWallTime(bookingDetail.slot.endAt).format(),
            },
            to: {
              court: newSlot.court?.name ?? 'Lapangan',
              startAt: clubWallTime(newSlot.startAt).format(),
              endAt: clubWallTime(newSlot.endAt).format(),
            },
          }
          for (const affectedId of [
            ...new Set([
              bookingDetail.booking.id,
              ...movedServices.bookingIds,
              ...(additionalInvoice?.bookingId
                ? [additionalInvoice.bookingId]
                : []),
            ]),
          ].sort()) {
            const previous = await tx.booking.findUnique({
              where: { id: affectedId },
              select: { adminNote: true },
            })
            await tx.booking.update({
              where: { id: affectedId },
              data: {
                adminNote: appendRescheduleAudit(previous?.adminNote, audit),
              },
            })
          }

          const updatedBooking = bookingDetail.booking

          return {
            updatedDetail,
            updatedBooking,
            previousSlot: bookingDetail.slot,
            ...pricing,
            additionalInvoiceId: additionalInvoice?.id ?? null,
          }
        },
        { isolationLevel: 'Serializable' },
      )

      return c.json(
        ok(
          {
            bookingDetail: {
              id: result.updatedDetail.id,
              price: result.updatedDetail.price,
              slot: result.updatedDetail.slot,
              court: result.updatedDetail.court,
            },
            updatedBooking: {
              id: result.updatedBooking.id,
              totalPrice: result.updatedBooking.totalPrice,
            },
            previousSlot: result.previousSlot,
            priceDifference: result.priceDifference,
            courtDifference: result.courtDifference,
            serviceDifference: result.serviceDifference,
            previousCourtPrice: result.previousCourtPrice,
            targetCourtPrice: result.targetCourtPrice,
            retainedCourtPrice: result.retainedCourtPrice,
            additionalInvoiceId: result.additionalInvoiceId,
          },
          'Court booking rescheduled successfully.',
        ),
        status.OK,
      )
    } catch (error) {
      c.var.logger.fatal(`Error in rescheduleCourtBookingHandler: ${error}`)
      throw error
    }
  },
)
