import { compareMembershipPurchases } from '@/lib/membership-debt-settlement'
import { membershipAtPurchase } from '@/lib/membership-purchase'
import { findCoachingCourt } from '@/lib/coaching-court'
import { inHouseSelectionSchema } from '@/lib/inhouse-coaching'
import {
  managementCourtRate,
  type ManagementCustomer,
} from '@/lib/management-pricing'
import { redeemInHouseSelections } from '@/services/inhouse-coaching.service'
import { priceCoachSessions } from '@/lib/coach-session-pricing'
import { assertCoachingSport } from '@/lib/coaching-policy'
import {
  coachingGroupMembershipSelect,
  resolveBookingCoachingGroup,
} from '@/services/coaching-group.service'
import { getTariffPeriods } from '@/services/tariff-policy.service'
import { courtBookingCutoff } from '@/lib/booking-time-policy'
import { lockCustomerWallet } from '@/services/membership-renewal.service'
import { recurringBookingInputSchema } from '@/lib/recurring-booking'
import { createRecurringBooking } from '@/services/recurring-booking.service'
import { bookableCourtWhere } from '@/lib/court-branch-policy'
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@/exceptions'
import { validateHook } from '@/helpers/validate-hook'
import { factory } from '@/lib/create-app'
import { isSlotAllowedForMembershipType } from '@/lib/membership-hours'
import { db } from '@/lib/prisma'
import { ok } from '@/lib/response'
import { generateInvoiceNumber, formatPhone } from '@/lib/utils'
import { assertCoachSlotsDoNotConflict } from '@/services/coach-booking-conflict.service'
import { getCourtCoachBundleDiscountByCourtSlot } from '@/services/booking-bundle-discount.service'
import { getInventoryAvailabilityMap } from '@/services/inventory-availability.service'
import { claimSlotsAtomically } from '@/services/slot-claim.service'
import { zValidator } from '@hono/zod-validator'
import {
  BookingStatus,
  CoachType,
  CourtSport,
  PaymentStatus,
  SlotType,
  UserSource,
} from '@prisma/client'
import type { Membership, MembershipUser } from '@prisma/client'
import dayjs from 'dayjs'
import status from 'http-status'
import { z } from 'zod'

const adminCheckoutSchema = z
  .object({
    purpose: z.literal('EVENT').optional(),
    activityName: z.string().trim().min(1).max(200).optional(),
    paymentMethodId: z.string().min(1).optional(),
    userId: z.string().optional(),
    name: z.string().min(1).optional(),
    phone: z.string().min(5).optional(),
    totalHours: z.number().positive(),
    expectedTotal: z.number().int().nonnegative().optional(),
    courtDiscountPerHour: z
      .number()
      .int()
      .min(0)
      .max(2147483647)
      .optional()
      .default(0),
    courtSlots: z.array(z.string()).optional(),
    coachSlots: z.array(z.string()).optional(),
    coachSettlements: z
      .array(
        z
          .object({ slotId: z.string().min(1), isSettled: z.boolean() })
          .strict(),
      )
      .max(100)
      .optional(),
    inHouseSelections: z
      .array(inHouseSelectionSchema)
      .min(1)
      .max(100)
      .optional(),
    coachGroups: z
      .array(
        z
          .object({
            slotId: z.string().min(1),
            coachingGroupId: z.string().min(1),
            participants: z.number().int().min(1).max(100).optional(),
          })
          .strict(),
      )
      .optional(),
    // Optional description for coach booking – e.g. names of up to 4 members
    coachDescription: z.string().max(500).optional(),
    adminNote: z.string().max(1000).optional(),
    recurringBooking: recurringBookingInputSchema.optional(),
    useMembership: z.boolean().optional().default(true),
    membershipUserId: z.string().min(1).optional(),
    ballboySlots: z
      .array(
        z.union([
          z.string(),
          z.object({
            slotId: z.string(),
            courtSlotId: z.string(),
          }),
        ]),
      )
      .optional(),
    inventories: z
      .array(
        z.object({
          inventoryId: z.string(),
          quantity: z.number().int().positive(),
          courtSlotId: z.string().optional(),
          startAt: z.coerce.date().optional(),
          endAt: z.coerce.date().optional(),
          courtSport: z.nativeEnum(CourtSport).optional(),
        }),
      )
      .optional(),
  })
  .refine(
    (data) => {
      // Must provide either userId or (name and phone)
      return !!data.userId || (!!data.name && !!data.phone)
    },
    {
      message:
        'Provide either userId or both name and phone for a new customer',
      path: ['userId'],
    },
  )

type AdminCheckoutSchema = z.infer<typeof adminCheckoutSchema>

function uniqueSlotIds(slotIds: string[] | undefined): string[] | undefined {
  return slotIds ? Array.from(new Set(slotIds)) : slotIds
}

type BallboySelectionInput = {
  slotId: string
  courtSlotId?: string
}

function normalizeBallboySelections(
  rawBallboySlots:
    | Array<string | { slotId: string; courtSlotId: string }>
    | undefined,
): BallboySelectionInput[] {
  if (!rawBallboySlots || rawBallboySlots.length === 0) {
    return []
  }

  const uniqueSelections = new Map<string, BallboySelectionInput>()

  for (const item of rawBallboySlots) {
    const slotId = typeof item === 'string' ? item : item.slotId
    const courtSlotId = typeof item === 'string' ? undefined : item.courtSlotId
    uniqueSelections.set(
      `${slotId}|${courtSlotId ?? ''}`,
      courtSlotId ? { slotId, courtSlotId } : { slotId },
    )
  }

  return Array.from(uniqueSelections.values())
}

function ballboyCoversCourtSlot(
  ballboySlot: { startAt: Date; endAt: Date },
  courtSlot: { startAt: Date; endAt: Date },
): boolean {
  return (
    dayjs(ballboySlot.startAt).valueOf() <=
      dayjs(courtSlot.startAt).valueOf() &&
    dayjs(ballboySlot.endAt).valueOf() >= dayjs(courtSlot.endAt).valueOf()
  )
}

function timeRangesOverlap(
  first: { startAt: Date; endAt: Date },
  second: { startAt: Date; endAt: Date },
): boolean {
  return (
    dayjs(first.startAt).valueOf() < dayjs(second.endAt).valueOf() &&
    dayjs(first.endAt).valueOf() > dayjs(second.startAt).valueOf()
  )
}

function validateBallboysForCourts(
  ballboySelections: BallboySelectionInput[],
  ballboySlots: Array<{
    id: string
    startAt: Date
    endAt: Date
    staff?: { coachType: string | null } | null
  }>,
  courtSlots: Array<{
    id: string
    startAt: Date
    endAt: Date
    court?: { sport: CourtSport } | null
  }>,
) {
  if (ballboySlots.length === 0) {
    return
  }

  if (
    new Set(ballboySelections.map((selection) => selection.slotId)).size !==
    ballboySelections.length
  )
    throw new BadRequestException(
      'One ballboy slot cannot be assigned to multiple court slots',
    )

  if (courtSlots.length === 0) {
    if (ballboySelections.some((selection) => selection.courtSlotId)) {
      throw new BadRequestException(
        'Ballboy selection must match a selected court booking slot',
      )
    }

    return
  }

  const ballboyCountByCourtSlot = new Map<string, number>()
  const ballboySlotById = new Map(ballboySlots.map((slot) => [slot.id, slot]))
  const courtSlotById = new Map(courtSlots.map((slot) => [slot.id, slot]))

  for (const selection of ballboySelections) {
    const ballboySlot = ballboySlotById.get(selection.slotId)

    if (!ballboySlot) {
      throw new BadRequestException(
        'One or more ballboy slots not found or unavailable',
      )
    }

    let matchingCourtSlots: typeof courtSlots = []

    if (selection.courtSlotId) {
      const selectedCourtSlot = courtSlotById.get(selection.courtSlotId)

      if (!selectedCourtSlot) {
        throw new BadRequestException(
          'Ballboy selection must match a selected court booking slot',
        )
      }

      if (!ballboyCoversCourtSlot(ballboySlot, selectedCourtSlot)) {
        throw new BadRequestException(
          'Ballboy slots must match selected court booking times',
        )
      }

      matchingCourtSlots = [selectedCourtSlot]
    } else {
      matchingCourtSlots = courtSlots.filter((courtSlot) =>
        ballboyCoversCourtSlot(ballboySlot, courtSlot),
      )
    }

    for (const court of matchingCourtSlots)
      assertCoachingSport(
        'BALLBOY',
        ballboySlot.staff?.coachType ?? null,
        court.court?.sport ?? 'PADEL',
      )

    if (matchingCourtSlots.length === 0) {
      throw new BadRequestException(
        'Ballboy slots must match selected court booking times',
      )
    }

    if (!selection.courtSlotId && matchingCourtSlots.length > 1) {
      throw new BadRequestException(
        'Ballboy selection must be linked to a specific court booking slot',
      )
    }

    for (const courtSlot of matchingCourtSlots) {
      ballboyCountByCourtSlot.set(
        courtSlot.id,
        (ballboyCountByCourtSlot.get(courtSlot.id) ?? 0) + 1,
      )
    }
  }

  for (const ballboyCount of ballboyCountByCourtSlot.values()) {
    if (ballboyCount > 1) {
      throw new BadRequestException(
        'Only one ballboy can be used per court booking slot',
      )
    }
  }
}

export const adminCheckoutHandler = factory.createHandlers(
  zValidator('json', adminCheckoutSchema, validateHook),
  async (c) => {
    const {
      purpose,
      activityName,
      paymentMethodId,
      userId: inputUserId,
      name,
      phone,
      totalHours,
      courtDiscountPerHour,
      courtSlots: rawCourtSlots,
      coachSlots: rawCoachSlots,
      coachGroups,
      coachSettlements,
      coachDescription,
      adminNote,
      useMembership,
      membershipUserId,
      recurringBooking,
      ballboySlots: rawBallboySlots,
      inventories,
    } = c.req.valid('json') as AdminCheckoutSchema
    if (purpose === 'EVENT' && !activityName)
      throw new BadRequestException('Isi nama event terlebih dahulu.')
    if (purpose === 'EVENT' && recurringBooking)
      throw new BadRequestException('Booking rutin tidak tersedia untuk event.')
    const courtSlots = uniqueSlotIds(rawCourtSlots)
    const inHouseSelections = c.req.valid('json').inHouseSelections
    if (
      inHouseSelections?.length &&
      ((inHouseSelections.some((s) => 'walletId' in s) && !inputUserId) ||
        useMembership ||
        recurringBooking)
    )
      throw new BadRequestException(
        'Pilih customer dan nonaktifkan membership lapangan/booking rutin untuk memakai paket in-house.',
      )
    const coachSlots = uniqueSlotIds(rawCoachSlots)
    if (
      coachGroups &&
      (new Set(coachGroups.map((item) => item.slotId)).size !==
        coachGroups.length ||
        coachGroups.some((item) => !coachSlots?.includes(item.slotId)))
    )
      throw new BadRequestException(
        'Pilihan grup harus sesuai slot coach yang dipilih.',
      )
    if (
      coachSettlements &&
      (new Set(coachSettlements.map((item) => item.slotId)).size !==
        coachSettlements.length ||
        coachSettlements.some((item) => !coachSlots?.includes(item.slotId)))
    )
      throw new BadRequestException(
        'Status lunas harus sesuai slot coach yang dipilih.',
      )
    if (
      coachSettlements?.length &&
      !['ADMIN', 'SUPER_ADMIN', 'CASHIER'].includes(c.get('admin')?.role ?? '')
    )
      throw new ForbiddenException(
        'Hanya Admin, Super Admin, atau Cashier yang dapat mengubah status lunas coach ke Club.',
      )
    const ballboySelections = normalizeBallboySelections(rawBallboySlots)
    const ballboySlots = Array.from(
      new Set(ballboySelections.map((selection) => selection.slotId)),
    )

    // Get the admin (cashier) creating this booking
    const admin = c.get('admin')
    const cashierId = admin?.id || null

    // Ensure at least one item is provided
    const hasItems =
      (courtSlots && courtSlots.length > 0) ||
      (coachSlots && coachSlots.length > 0) ||
      (ballboySlots && ballboySlots.length > 0) ||
      (inventories && inventories.length > 0)
    if (!hasItems) {
      return c.json(
        {
          success: false,
          message: 'At least one slot or inventory must be provided',
          data: null,
        },
        status.BAD_REQUEST,
      )
    }

    try {
      const courtCutoff = courtBookingCutoff(new Date())
      const result = await db.$transaction(async (tx) => {
        // Resolve or create user
        let resolvedUserId = inputUserId
        let managementCustomer: ManagementCustomer | null = null
        if (!resolvedUserId) {
          const formattedPhone = await formatPhone(phone!)
          // Try find by phone
          const existingByPhone = await tx.user.findUnique({
            where: { phone: formattedPhone },
            select: { id: true },
          })
          if (existingByPhone) {
            resolvedUserId = existingByPhone.id
          } else {
            // Walk-ins activate via WhatsApp OTP before setting their password.
            const created = await tx.user.create({
              data: {
                name: name!,
                phone: formattedPhone,
                password: null,
                source: UserSource.WALK_IN,
              },
              select: { id: true },
            })
            resolvedUserId = created.id
          }
        } else {
          // Validate provided userId exists
          const user = await tx.user.findUnique({
            where: { id: resolvedUserId },
            select: {
              id: true,
              isManagement: true,
              managementValidFrom: true,
              managementValidUntil: true,
              managementCourtHourlyPrice: true,
              managementCoachHourlyPrice: true,
              managementExtraParticipantHourlyPrice: true,
              managementPadelHappyHourlyPrice: true,
              managementPadelPeakHourlyPrice: true,
              managementTennisHappyHourlyPrice: true,
              managementTennisPeakHourlyPrice: true,
            },
          })
          if (!user) {
            throw new NotFoundException('User not found')
          }
          managementCustomer = user
        }

        await lockCustomerWallet(tx, resolvedUserId!)
        let courtSportForMembership: CourtSport | null = null
        if (courtSlots && courtSlots.length > 0) {
          const courtSlotSports = await tx.slot.findMany({
            where: {
              id: { in: courtSlots },
              type: SlotType.COURT,
            },
            select: {
              court: {
                select: {
                  sport: true,
                },
              },
            },
          })
          const sports = Array.from(
            new Set(
              courtSlotSports.map((slot) => slot.court?.sport).filter(Boolean),
            ),
          ) as CourtSport[]

          if (sports.length > 1) {
            throw new BadRequestException(
              'Cannot use one membership for mixed padel and tennis court slots',
            )
          }

          courtSportForMembership = sports[0] ?? null
        }

        // Check for active membership BEFORE calculating prices
        // This determines if court costs should be excluded from totalPrice
        let activeMembership:
          | (MembershipUser & {
              membership: Membership
              invoice: { status: string; paidAt: Date | null } | null
            })
          | null = null
        let activeMembershipCandidates: Array<
          MembershipUser & {
            membership: Membership
            invoice: { status: string; paidAt: Date | null } | null
          }
        > = []
        if (
          (useMembership || recurringBooking) &&
          totalHours > 0 &&
          courtSportForMembership
        ) {
          const now = new Date()
          activeMembershipCandidates = await tx.membershipUser.findMany({
            where: {
              userId: resolvedUserId!,
              ...(!recurringBooking && membershipUserId
                ? { id: membershipUserId }
                : {}),
              invoice: { status: PaymentStatus.PAID },
              ...(!recurringBooking ? { isExpired: false } : {}),
              isSuspended: false,
              startDate: { lte: now }, // Membership must have started
              endDate: { gt: now }, // Membership must not have expired
              ...(!recurringBooking
                ? { remainingSessions: { gte: totalHours } }
                : {}),
              membership: {
                sport: courtSportForMembership,
              },
            },
            include: {
              membership: true,
              invoice: { select: { status: true, paidAt: true } },
            },
            orderBy: { endDate: 'asc' },
          })
        }

        // Create booking in CONFIRMED state (admin bypasses payment)
        const booking = await tx.booking.create({
          data: {
            userId: resolvedUserId!,
            ...(purpose === 'EVENT' ? { purpose, activityName } : {}),
            status: BookingStatus.CONFIRMED,
            totalPrice: 0,
            processingFee: 0,
            holdExpiresAt: null,
            adminNote: adminNote?.trim() || null,
            ...(cashierId && { cashierId }),
          },
        })

        let totalPrice = 0
        let courtNormalPrice = 0
        let courtDiscountPrice = 0
        let courtCostCoveredByMembership = 0 // Track court costs covered by membership
        const managementCourtSlotIds = new Set<string>()
        let selectedCourtSlots: Array<{
          id: string
          startAt: Date
          endAt: Date
          court?: { sport: CourtSport } | null
        }> = []
        let selectedCoachSlots: Array<{
          startAt: Date
          endAt: Date
        }> = []
        const bookedItems = {
          courtSlots: [] as string[],
          coachSlots: [] as string[],
          ballboySlots: [] as string[],
          inventories: [] as Array<{
            inventoryId: string
            quantity: number
            courtSlotId?: string
            slotId?: string
          }>,
        }

        // Courts
        if (courtSlots && courtSlots.length > 0) {
          const slotData = await tx.slot.findMany({
            where: {
              id: { in: courtSlots },
              type: SlotType.COURT,
              isAvailable: true,
              court: { is: bookableCourtWhere },
            },
            include: {
              court: {
                select: {
                  sport: true,
                },
              },
              bookingDetails: {
                where: {
                  booking: {
                    status: {
                      not: BookingStatus.CANCELLED,
                    },
                  },
                },
                select: { id: true },
                take: 1,
              },
            },
          })
          if (slotData.length !== courtSlots.length) {
            throw new BadRequestException(
              'One or more court slots not found or unavailable',
            )
          }
          if (
            slotData.some(
              (slot) => slot.startAt.getTime() <= courtCutoff.getTime(),
            )
          )
            throw new BadRequestException(
              'One or more court slots are past the 30-minute booking grace period',
            )
          selectedCourtSlots = slotData
          const membershipTariffRules = await getTariffPeriods(tx)
          if (recurringBooking)
            activeMembershipCandidates.sort(
              (a, b) =>
                Number(b.remainingSessions > 0) -
                  Number(a.remainingSessions > 0) ||
                compareMembershipPurchases(a, b),
            )
          activeMembership =
            activeMembershipCandidates.find((candidate) =>
              slotData.every(
                (slot) =>
                  candidate.membership.sport === slot.court?.sport &&
                  isSlotAllowedForMembershipType(
                    membershipAtPurchase(candidate).membership.type,
                    slot.startAt,
                    {
                      rules: membershipTariffRules,
                      branchId: slot.branchId,
                      sport: slot.court?.sport,
                      endAt: slot.endAt,
                    },
                  ),
              ),
            ) ?? null

          if (
            !recurringBooking &&
            useMembership &&
            membershipUserId &&
            !activeMembership
          )
            throw new BadRequestException(
              'Paket pilihan tidak tersedia, kuota tidak cukup, atau jam tidak sesuai paket.',
            )

          if (recurringBooking && !activeMembership)
            throw new BadRequestException(
              'Booking rutin hanya untuk pelanggan dengan membership yang sesuai dan sudah dibayar.',
            )

          // If the user's package does not match these slot hours, continue as a normal paid booking.
          for (const slot of slotData) {
            if (slot.bookingDetails.length > 0) {
              throw new BadRequestException(
                'One or more court slots are already booked',
              )
            }
          }

          await claimSlotsAtomically(tx, {
            slotIds: courtSlots,
            type: SlotType.COURT,
            startsAfter: courtCutoff,
            unavailableMessage:
              'One or more court slots not found or unavailable',
          })

          for (const slot of slotData) {
            const normalPrice = slot.price
            const regularPrice =
              slot.discountPrice && slot.discountPrice > 0
                ? slot.discountPrice
                : slot.price
            // In-house selections keep their own package/hourly pricing below.
            const managementRate =
              activeMembership ||
              inHouseSelections?.some(
                (choice) => choice.courtSlotId === slot.id,
              )
                ? null
                : managementCourtRate(
                    managementCustomer,
                    slot,
                    membershipTariffRules,
                  )
            const discountedPrice =
              managementRate != null
                ? Math.round(
                    managementRate *
                      Math.max(0, (+slot.endAt - +slot.startAt) / 3600000),
                  )
                : regularPrice
            if (managementRate != null) managementCourtSlotIds.add(slot.id)
            courtNormalPrice += normalPrice
            courtDiscountPrice += discountedPrice

            // If membership covers this booking, exclude court costs from totalPrice
            // but still track the original price
            if (activeMembership) {
              courtCostCoveredByMembership += normalPrice
              // Don't add to totalPrice - membership covers it
            } else {
              totalPrice += discountedPrice
            }

            await tx.bookingDetail.create({
              data: {
                bookingId: booking.id,
                slotId: slot.id,
                price: normalPrice,
                discountPrice: discountedPrice,
                courtId: slot.courtId || undefined,
              },
            })
            bookedItems.courtSlots.push(slot.id)
          }
        }

        // Coaches
        if (coachSlots && coachSlots.length > 0) {
          c.var.logger.info(
            `Processing ${coachSlots.length} coach slots: ${coachSlots.join(', ')}`,
          )
          const slotData = await tx.slot.findMany({
            where: {
              id: { in: coachSlots },
              type: SlotType.COACH,
              isAvailable: true,
            },
            include: {
              staff: {
                select: {
                  id: true,
                  coachingGroups: { select: coachingGroupMembershipSelect },
                  isInHouseCoach: true,
                  inHousePlans: {
                    where: { isActive: true },
                    select: { id: true },
                  },
                  coachType: true,
                },
              },
              bookingCoaches: {
                where: {
                  status: {
                    not: BookingStatus.CANCELLED,
                  },
                  booking: {
                    status: {
                      not: BookingStatus.CANCELLED,
                    },
                  },
                },
                select: { id: true },
                take: 1,
              },
            },
          })
          if (slotData.length !== coachSlots.length) {
            c.var.logger.warn(
              `Coach slots mismatch: requested ${coachSlots.length}, found ${slotData.length}. ` +
                `Requested IDs: ${coachSlots.join(', ')}. ` +
                `Found IDs: ${slotData.map((s) => s.id).join(', ')}`,
            )
            throw new BadRequestException(
              'One or more coach slots not found or unavailable',
            )
          }
          if (
            slotData.some(
              (slot) =>
                slot.staff?.isInHouseCoach || slot.staff?.inHousePlans?.length,
            )
          )
            throw new BadRequestException(
              'Coach in-house harus menggunakan paket customer. Pilih paket in-house atau beli paket satu jam terlebih dahulu.',
            )
          selectedCoachSlots = slotData
          if (courtSportForMembership) {
            const allowedCoachTypes: CoachType[] =
              courtSportForMembership === CourtSport.PADEL
                ? [CoachType.PADEL, CoachType.PADEL_TENNIS]
                : [CoachType.TENNIS, CoachType.PADEL_TENNIS]
            if (
              slotData.some(
                (slot) =>
                  !slot.staff?.coachType ||
                  !allowedCoachTypes.includes(slot.staff.coachType),
              )
            ) {
              throw new BadRequestException(
                'One or more coach slots do not match the selected court sport',
              )
            }
          }
          try {
            await assertCoachSlotsDoNotConflict(tx, slotData)
          } catch (error) {
            throw new BadRequestException(
              error instanceof Error
                ? error.message
                : 'Coach schedule conflicts with another booking',
            )
          }
          // Use a generic coach type; if none exists, create a default one.
          let defaultCoachType = await tx.bookingCoachType.findFirst({
            where: { name: { not: 'Coaching In-house' } },
          })
          if (!defaultCoachType) {
            defaultCoachType = await tx.bookingCoachType.create({
              data: {
                name: 'Default',
                description:
                  'Auto-created default coach type for admin checkout',
              },
            })
          }
          for (const slot of slotData) {
            if (slot.bookingCoaches.length > 0) {
              throw new BadRequestException(
                'One or more coach slots are already booked',
              )
            }
          }

          await claimSlotsAtomically(tx, {
            slotIds: coachSlots,
            type: SlotType.COACH,
            unavailableMessage:
              'One or more coach slots not found or unavailable',
          })

          const coachPrices = priceCoachSessions(
            slotData.map((slot) => {
              const groupSelection = coachGroups?.find(
                (item) => item.slotId === slot.id,
              )
              return {
                ...slot,
                isClubSettled:
                  coachSettlements?.find((item) => item.slotId === slot.id)
                    ?.isSettled === true,
                participants: groupSelection
                  ? (groupSelection.participants ?? 1)
                  : undefined,
              }
            }),
          )
          for (const slot of slotData) {
            const coachPrice = coachPrices.get(slot.id)!
            const group = await resolveBookingCoachingGroup(
              tx,
              {
                id: slot.staff?.id ?? slot.staffId!,
                coachingGroups: slot.staff?.coachingGroups,
              },
              slot.branchId,
              courtSportForMembership ? [courtSportForMembership] : [],
              coachGroups?.find((item) => item.slotId === slot.id)
                ?.coachingGroupId,
            )
            const participants = coachGroups?.find(
              (item) => item.slotId === slot.id,
            )?.participants
            totalPrice += coachPrice
            await tx.bookingCoach.create({
              data: {
                courtSlotId: findCoachingCourt(slot, selectedCourtSlots)?.id,
                ...group,
                bookingId: booking.id,
                slotId: slot.id,
                bookingCoachTypeId: defaultCoachType.id,
                ...(coachSettlements?.find((item) => item.slotId === slot.id)
                  ?.isSettled
                  ? {
                      isClubSettled: true,
                      clubSettlementUpdatedAt: new Date(),
                      clubSettlementUpdatedById: cashierId,
                    }
                  : {}),
                // Store names of members joining this coach session (if provided)
                description:
                  [
                    participants != null
                      ? `Jumlah member: ${participants}`
                      : null,
                    coachDescription?.trim(),
                  ]
                    .filter(Boolean)
                    .join('\n') || undefined,
                price: coachPrice,
              },
            })
            bookedItems.coachSlots.push(slot.id)
            c.var.logger.info(
              `Coach slot ${slot.id} booked successfully. Price: ${coachPrice}`,
            )
          }
          c.var.logger.info(
            `Total coach slots booked: ${bookedItems.coachSlots.length}. Total coach price: ${[...coachPrices.values()].reduce((sum, price) => sum + price, 0)}`,
          )
        }

        if (inHouseSelections?.length) {
          // Eligibility is read from the customer record, never from browser-supplied flags.
          const redemption = await redeemInHouseSelections(tx, {
            managementCustomer,
            selections: inHouseSelections,
            userId: resolvedUserId!,
            bookingId: booking.id,
            courtSlotIds: courtSlots ?? [],
            clubCoachSlots: selectedCoachSlots,
            tariffRules: inHouseSelections.some(
              (selection) => 'planId' in selection || 'staffId' in selection,
            )
              ? await getTariffPeriods(tx)
              : [],
          })
          totalPrice += redemption.extraAmount - redemption.coveredCourtAmount
          courtDiscountPrice -= redemption.courtPriceAdjustment
          bookedItems.coachSlots.push(
            ...inHouseSelections.map((item) => item.coachSlotId),
          )
        }

        if (
          !activeMembership &&
          selectedCourtSlots.length > 0 &&
          selectedCoachSlots.length > 0
        ) {
          const bundleDiscountByCourtSlot =
            getCourtCoachBundleDiscountByCourtSlot(
              selectedCourtSlots,
              selectedCoachSlots,
              await getTariffPeriods(tx),
            )

          for (const slot of selectedCourtSlots) {
            if (managementCourtSlotIds.has(slot.id)) continue
            const rawDiscount = bundleDiscountByCourtSlot.get(slot.id) ?? 0
            if (rawDiscount <= 0) continue

            const bookingDetail = await tx.bookingDetail.findFirst({
              where: { bookingId: booking.id, slotId: slot.id },
              select: { id: true, discountPrice: true },
            })
            if (!bookingDetail || bookingDetail.discountPrice <= 0) continue

            const discount = Math.min(rawDiscount, bookingDetail.discountPrice)
            await tx.bookingDetail.update({
              where: { id: bookingDetail.id },
              data: {
                discountPrice: {
                  decrement: discount,
                },
              },
            })
            totalPrice -= discount
            courtDiscountPrice -= discount
          }
        }

        if (courtDiscountPerHour > 0) {
          if (
            activeMembership ||
            recurringBooking ||
            inHouseSelections?.length ||
            !selectedCourtSlots.length
          )
            throw new BadRequestException(
              'Diskon per jam hanya untuk booking lapangan tanpa membership atau paket in-house.',
            )
          let appliedDiscount = 0
          for (const slot of selectedCourtSlots) {
            const detail = await tx.bookingDetail.findFirstOrThrow({
              where: { bookingId: booking.id, slotId: slot.id },
            })
            const discount = Math.min(
              detail.discountPrice,
              Math.round(
                courtDiscountPerHour *
                  Math.max(0, (+slot.endAt - +slot.startAt) / 3600000),
              ),
            )
            await tx.bookingDetail.update({
              where: { id: detail.id },
              data: { discountPrice: { decrement: discount } },
            })
            totalPrice -= discount
            courtDiscountPrice -= discount
            appliedDiscount += discount
          }
          if (appliedDiscount > 0)
            await tx.booking.update({
              where: { id: booking.id },
              data: { courtDiscountPerHour },
            })
        }

        // Ballboys
        if (ballboySlots && ballboySlots.length > 0) {
          const slotData = await tx.slot.findMany({
            where: {
              id: { in: ballboySlots },
              type: SlotType.BALLBOY,
              isAvailable: true,
            },
            include: {
              staff: { select: { coachType: true } },
              bookingBallboys: {
                where: {
                  status: {
                    not: BookingStatus.CANCELLED,
                  },
                },
                select: { id: true },
                take: 1,
              },
            },
          })
          if (slotData.length !== ballboySlots.length) {
            throw new BadRequestException(
              'One or more ballboy slots not found or unavailable',
            )
          }
          validateBallboysForCourts(
            ballboySelections,
            slotData,
            selectedCourtSlots,
          )
          const ballboySelectionBySlotId = new Map(
            ballboySelections.map((selection) => [
              selection.slotId,
              selection.courtSlotId,
            ]),
          )
          for (const slot of slotData) {
            if (slot.bookingBallboys.length > 0) {
              throw new BadRequestException(
                'One or more ballboy slots are already booked',
              )
            }
          }

          await claimSlotsAtomically(tx, {
            slotIds: ballboySlots,
            type: SlotType.BALLBOY,
            unavailableMessage:
              'One or more ballboy slots not found or unavailable',
          })

          for (const slot of slotData) {
            totalPrice += slot.price
            await tx.bookingBallboy.create({
              data: {
                bookingId: booking.id,
                slotId: slot.id,
                courtSlotId: ballboySelectionBySlotId.get(slot.id),
                price: slot.price,
              },
            })
            bookedItems.ballboySlots.push(slot.id)
          }
        }

        // Inventories
        if (inventories && inventories.length > 0) {
          const courtSlotById = new Map(
            selectedCourtSlots.map((slot) => [slot.id, slot]),
          )
          const processedInventorySelections: Array<{
            inventoryId: string
            quantity: number
            startAt?: Date
            endAt?: Date
          }> = []
          const overallInventoryRange =
            selectedCourtSlots.length > 0
              ? {
                  startAt: dayjs(
                    Math.min(
                      ...selectedCourtSlots.map((slot) =>
                        dayjs(slot.startAt).valueOf(),
                      ),
                    ),
                  ).toDate(),
                  endAt: dayjs(
                    Math.max(
                      ...selectedCourtSlots.map((slot) =>
                        dayjs(slot.endAt).valueOf(),
                      ),
                    ),
                  ).toDate(),
                }
              : null
          const inventoryAvailabilityByRange = new Map<
            string,
            Awaited<ReturnType<typeof getInventoryAvailabilityMap>>
          >()
          const getAvailabilityForRange = async (
            startAt?: Date,
            endAt?: Date,
            sport?: CourtSport,
          ) => {
            if (!startAt || !endAt) return null
            const courtSport = sport ?? courtSportForMembership ?? undefined
            const key = `${courtSport ?? 'ALL'}|${startAt.toISOString()}|${endAt.toISOString()}`
            if (!inventoryAvailabilityByRange.has(key)) {
              inventoryAvailabilityByRange.set(
                key,
                await getInventoryAvailabilityMap(tx, {
                  courtSport,
                  startAt: startAt.toISOString(),
                  endAt: endAt.toISOString(),
                }),
              )
            }
            return inventoryAvailabilityByRange.get(key) ?? null
          }
          for (const inv of inventories) {
            const courtSlot = inv.courtSlotId
              ? courtSlotById.get(inv.courtSlotId)
              : undefined
            if (inv.courtSlotId && !courtSlot) {
              throw new BadRequestException(
                'Inventory selection must match a selected court booking slot',
              )
            }
            if (!courtSlot && (!inv.startAt || !inv.endAt)) {
              throw new BadRequestException(
                'Inventory add-on without a court booking must include a start and end time',
              )
            }
            if (
              !courtSlot &&
              dayjs(inv.endAt).valueOf() <= dayjs(inv.startAt).valueOf()
            ) {
              throw new BadRequestException(
                'Inventory add-on end time must be after start time',
              )
            }
            const inventory = await tx.inventory.findUnique({
              where: { id: inv.inventoryId },
            })
            if (!inventory) {
              throw new NotFoundException(
                `Inventory ${inv.inventoryId} not found`,
              )
            }
            if (!inventory.isActive) {
              throw new BadRequestException(
                `Inventory ${inventory.name} is not active`,
              )
            }
            if (
              courtSportForMembership &&
              inventory.sport !== courtSportForMembership
            ) {
              throw new BadRequestException(
                `Inventory ${inventory.name} does not match the selected court sport`,
              )
            }
            if (
              !courtSlot &&
              inv.courtSport &&
              inventory.sport !== inv.courtSport
            ) {
              throw new BadRequestException(
                `Inventory ${inventory.name} does not match the selected equipment sport`,
              )
            }
            const selectionRange = courtSlot
              ? { startAt: courtSlot.startAt, endAt: courtSlot.endAt }
              : inv.startAt && inv.endAt
                ? { startAt: inv.startAt, endAt: inv.endAt }
                : overallInventoryRange
            const availableQuantity =
              (courtSlot
                ? await getAvailabilityForRange(
                    courtSlot.startAt,
                    courtSlot.endAt,
                  )
                : await getAvailabilityForRange(
                    selectionRange?.startAt,
                    selectionRange?.endAt,
                    inv.courtSport ?? inventory.sport,
                  )
              )?.get(inv.inventoryId)?.availableQuantity ?? inventory.quantity
            const overlappingRequestedQuantity = processedInventorySelections
              .filter((selection) => selection.inventoryId === inv.inventoryId)
              .reduce((total, selection) => {
                if (
                  !selectionRange ||
                  !selection.startAt ||
                  !selection.endAt ||
                  timeRangesOverlap(selectionRange, {
                    startAt: selection.startAt,
                    endAt: selection.endAt,
                  })
                ) {
                  return total + selection.quantity
                }

                return total
              }, 0)
            const remainingAvailableQuantity = Math.max(
              0,
              availableQuantity - overlappingRequestedQuantity,
            )
            if (remainingAvailableQuantity < inv.quantity) {
              throw new BadRequestException(
                `Insufficient quantity for ${inventory.name} at the selected booking time`,
              )
            }
            const inventoryPrice = inventory.price * inv.quantity
            totalPrice += inventoryPrice
            let inventorySlotId = inv.courtSlotId
            if (!inventorySlotId && selectionRange) {
              const inventorySlot = await tx.slot.create({
                data: {
                  type: 'INVENTORY' as any,
                  startAt: selectionRange.startAt,
                  endAt: selectionRange.endAt,
                  price: 0,
                  discountPrice: 0,
                  isAvailable: false,
                },
              })
              inventorySlotId = inventorySlot.id
            }
            await tx.bookingInventory.create({
              data: {
                bookingId: booking.id,
                inventoryId: inv.inventoryId,
                slotId: inventorySlotId,
                quantity: inv.quantity,
                price: inventory.price,
              },
            })
            processedInventorySelections.push({
              inventoryId: inv.inventoryId,
              quantity: inv.quantity,
              startAt: selectionRange?.startAt,
              endAt: selectionRange?.endAt,
            })
            bookedItems.inventories.push({
              inventoryId: inv.inventoryId,
              quantity: inv.quantity,
              courtSlotId: inv.courtSlotId,
              slotId: inventorySlotId,
            })
            // Decrement inventory stock
            await tx.inventory.update({
              where: { id: inv.inventoryId },
              data: {
                quantity: { decrement: inv.quantity },
              },
            })
          }
        }

        // Deduct totalHours from user's active membership sessions
        // (Membership was already checked earlier if it exists)
        if (activeMembership && totalHours > 0 && !recurringBooking) {
          const newRemainingSessions = Math.max(
            0,
            activeMembership.remainingSessions - totalHours,
          )

          await tx.membershipUser.update({
            where: { id: activeMembership.id },
            data: {
              remainingSessions: newRemainingSessions,
              // Mark as expired if no sessions left
              isExpired: newRemainingSessions === 0,
            },
          })

          // Log for tracking
          c.var.logger.info(
            `Deducted ${totalHours} hours from membership ${activeMembership.id}. ` +
              `Court cost covered: ${courtCostCoveredByMembership}. ` +
              `Remaining: ${newRemainingSessions} sessions`,
          )
        } else if (totalHours > 0 && !activeMembership) {
          // No active membership with available sessions
          c.var.logger.warn(
            `User ${resolvedUserId} has no active membership with available sessions for ${totalHours} hours`,
          )
        }

        // Reject stale browser quotes before recording any payment; the transaction
        // rolls back slot claims and quota debits as well.
        const expectedTotal = c.req.valid('json').expectedTotal
        if (expectedTotal !== undefined && expectedTotal !== totalPrice)
          throw new BadRequestException(
            'Total pembayaran berubah. Muat ulang harga dan periksa kembali ringkasan sebelum mengonfirmasi.',
          )

        // Update totals on booking
        // (totalPrice already excludes court costs if covered by membership)
        const processingFee = 0
        if (activeMembership) {
          courtNormalPrice = 0
          courtDiscountPrice = 0
        }
        await tx.booking.update({
          where: { id: booking.id },
          data: {
            totalPrice,
            processingFee,
            courtNormalPrice,
            courtDiscountPrice,
            membershipUserId: activeMembership?.id,
            membershipSessionsUsed:
              activeMembership && !recurringBooking ? totalHours : 0,
          },
        })

        if (totalPrice > 0 && !paymentMethodId)
          throw new BadRequestException(
            'Pilih metode pembayaran offline terlebih dahulu.',
          )
        let recordedPaymentId: string | undefined
        if (paymentMethodId) {
          await tx.$queryRaw`SELECT id FROM payment_methods WHERE id = ${paymentMethodId} FOR SHARE`
          const method = await tx.paymentMethod.findFirst({
            where: {
              id: paymentMethodId,
              isActive: true,
              OR: [
                { isOffline: true },
                {
                  channel: {
                    in: ['CASH', 'EDC', 'QRIS_STATIC', 'BANK_TRANSFER_MANUAL'],
                  },
                },
              ],
            },
          })
          if (!method)
            throw new BadRequestException(
              'Metode pembayaran offline tidak tersedia atau nonaktif. Pilih ulang metode khusus admin.',
            )
          if (totalPrice > 0) {
            const receivedAt = new Date()
            const payment = await tx.payment.create({
              data: {
                paymentMethodId: method.id,
                status: PaymentStatus.PAID,
                amount: totalPrice,
                fees: 0,
                paidAt: receivedAt,
                meta: {
                  source: 'ADMIN_COURT_BOOKING',
                  channel: method.channel ?? 'OFFLINE',
                  methodName: method.name,
                  receivedBy: cashierId,
                  receivedAt: receivedAt.toISOString(),
                },
              },
            })
            recordedPaymentId = payment.id
          }
        }

        // Generate invoice (marked as PAID immediately)
        const invoiceNumber = await generateInvoiceNumber()
        const invoice = await tx.invoice.create({
          data: {
            userId: resolvedUserId!,
            bookingId: booking.id,
            number: invoiceNumber,
            paymentId: recordedPaymentId,
            subtotal: totalPrice,
            processingFee,
            total: totalPrice + processingFee,
            status: PaymentStatus.PAID,
            dueDate: dayjs().add(5, 'minutes').toDate(),
            issuedAt: new Date(),
            paidAt: new Date(),
          },
        })

        if (recurringBooking)
          await createRecurringBooking(
            tx,
            recurringBooking,
            resolvedUserId!,
            booking.id,
            courtSlots ?? [],
            activeMembership?.id,
          )

        return {
          bookingId: booking.id,
          invoiceId: invoice.id,
          totalPrice,
          processingFee,
          totalHours,
          bookedItems,
        }
      })

      return c.json(
        ok(
          {
            bookingId: result.bookingId,
            invoiceId: result.invoiceId,
            totalPrice: result.totalPrice,
            processingFee: result.processingFee,
            totalHours: result.totalHours,
            status: BookingStatus.CONFIRMED,
            paymentStatus: PaymentStatus.PAID,
            bookedItems: result.bookedItems,
          },
          'Admin checkout successful (offline payment recorded)',
        ),
        status.OK,
      )
    } catch (error) {
      c.var.logger.fatal(`Error during admin checkout: ${error}`)
      throw error
    }
  },
)
