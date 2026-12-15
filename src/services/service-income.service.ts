import {
  readRescheduleCharge,
  rescheduleSourceSelect,
  rescheduleServiceState,
} from '@/lib/reschedule-charge'
import { isInHouseService, INHOUSE_COACH_TYPE } from '@/lib/inhouse-coaching'
import { db } from '@/lib/prisma'
import { formatClubWallClock, clubNowAsWallDate } from '@/lib/club-time'
import type { Prisma } from '@prisma/client'

export const serviceIncomeInclude = {
  payment: { select: { meta: true } },
  branch: { select: { name: true } },
  user: { select: { name: true } },
  booking: {
    include: {
      serviceForBooking: { select: rescheduleSourceSelect },
      coaches: {
        include: {
          bookingCoachType: true,
          inHouseUsage: true,
          slot: {
            include: {
              staff: { select: { id: true, name: true, coachType: true } },
            },
          },
        },
      },
      ballboys: {
        include: {
          slot: { include: { staff: { select: { id: true, name: true } } } },
        },
      },
    },
  },
} satisfies Prisma.InvoiceInclude

type IncomeInvoice = Prisma.InvoiceGetPayload<{
  include: typeof serviceIncomeInclude
}>
type CoachClub = { id: string; name: string }
type CurrentCoachClubs = Map<string, CoachClub[]>

function incomeCoachClub(
  staffId: string | null | undefined,
  recordedId: string | null,
  recordedName: string | null,
  currentClubs?: CurrentCoachClubs,
) {
  const groups = staffId ? currentClubs?.get(staffId) : undefined
  if (groups?.length === 1)
    return { clubId: groups[0].id, clubName: groups[0].name }
  if (groups?.length === 0) return { clubId: null, clubName: 'Tanpa Club' }
  // Multiple memberships do not identify a unique recipient. Keep the recorded
  // transaction attribution, using the current group name when still assigned.
  const matched = groups?.find((group) => group.id === recordedId)
  return {
    clubId:
      matched?.id ??
      recordedId ??
      (recordedName ? `archived:${recordedName}` : null),
    clubName: matched?.name ?? recordedName ?? 'Tanpa Club',
  }
}
export type ServiceIncomeFilters = {
  coachType?: 'PADEL' | 'TENNIS' | 'PADEL_TENNIS'
  clubId?: string
  staffId?: string
  service?: 'COACH' | 'BALLBOY' | 'INHOUSE'
}
export type ServiceIncomeRow = {
  coachType: string | null
  id: string
  invoiceId: string
  invoiceNumber: string
  bookingId: string
  customerName: string
  branchId: string
  branchName: string
  paidAt: Date
  service: 'COACH' | 'BALLBOY'
  staffId: string | null
  staffName: string
  clubId: string | null
  clubName: string
  startAt: string
  endAt: string
  hours: number
  isClubSettled: boolean
  description: string | null
  servicePrice: number
  discount: number
  amount: number
}

// Allocate only the actual payment excluding fees. Include the non-service
// remainder and cancelled lines in rounding, so neither discounts nor a cancelled
// coach's share are transferred to another club. All amounts remain whole rupiah.
export function allocateServicePayment(
  prices: number[],
  beforePromo: number,
  paid: number,
) {
  const total = Math.max(
    beforePromo,
    prices.reduce((sum, price) => sum + price, 0),
  )
  if (total <= 0) return prices.map(() => 0)
  const budget = Math.max(0, Math.min(paid, total))
  const buckets = [
    ...prices,
    total - prices.reduce((sum, price) => sum + price, 0),
  ]
  const shares = buckets.map((price, index) => ({
    index,
    value: Math.floor((price * budget) / total),
    fraction: (price * budget) % total,
  }))
  const remaining = budget - shares.reduce((sum, share) => sum + share.value, 0)
  const order = [...shares].sort(
    (a, b) => b.fraction - a.fraction || a.index - b.index,
  )
  for (let i = 0; i < remaining; i++) order[i].value++
  return shares.slice(0, prices.length).map((share) => share.value)
}

export function buildServiceIncome(
  invoices: IncomeInvoice[],
  filters: ServiceIncomeFilters = {},
  currentCoachClubs?: CurrentCoachClubs,
  currentCoachTypes?: Map<string, string | null>,
) {
  const allRows: ServiceIncomeRow[] = []
  for (const invoice of invoices) {
    const booking = invoice.booking
    if (
      invoice.status !== 'PAID' ||
      !invoice.paidAt ||
      !booking ||
      booking.status !== 'CONFIRMED' ||
      !['REGULAR', 'EVENT'].includes(booking.purpose)
    )
      continue
    const charge = readRescheduleCharge(invoice.payment?.meta)
    if (charge) {
      for (const line of charge.services) {
        const state = rescheduleServiceState(booking, line.serviceId)
        if (
          line.amount <= 0 ||
          line.isInHouse ||
          state?.status === 'CANCELLED' ||
          booking.serviceForBooking?.status === 'CANCELLED'
        )
          continue
        allRows.push({
          id: `RESCHEDULE:${invoice.id}:${line.serviceId}`,
          invoiceId: invoice.id,
          invoiceNumber: invoice.number,
          bookingId: charge.courtBookingId,
          customerName: invoice.user.name,
          branchId: invoice.branchId,
          branchName: invoice.branch.name,
          paidAt: invoice.paidAt,
          service: line.kind,
          coachType:
            line.kind === 'BALLBOY'
              ? 'PADEL_TENNIS'
              : line.staffId
                ? (currentCoachTypes?.get(line.staffId) ?? null)
                : null,
          staffId: line.staffId,
          staffName: line.staffName,
          ...(line.kind === 'COACH'
            ? incomeCoachClub(
                line.staffId,
                line.clubId,
                line.clubName,
                currentCoachClubs,
              )
            : { clubId: line.clubId, clubName: line.clubName || 'Tanpa Club' }),
          startAt: formatClubWallClock(new Date(line.startAt)),
          endAt: formatClubWallClock(new Date(line.endAt)),
          hours: 0,
          isClubSettled: state?.isClubSettled === true,
          description: 'Selisih biaya reschedule (bukan sesi tambahan)',
          servicePrice: state?.isClubSettled ? 0 : line.amount,
          discount: 0,
          amount: state?.isClubSettled ? 0 : line.amount,
        })
      }
    }
    const services = [
      ...booking.coaches.map((item) => ({
        ...item,
        service: 'COACH' as const,
        clubId: item.coachingGroupId,
        clubName: item.coachingGroupName,
      })),
      ...booking.ballboys.map((item) => ({
        ...item,
        service: 'BALLBOY' as const,
        clubId: null,
        clubName: null,
      })),
    ].sort((a, b) => a.id.localeCompare(b.id))
    const prices = services.map((item) => Math.max(0, item.price))
    const amounts = allocateServicePayment(
      prices,
      booking.totalPrice + booking.promoDiscountAmount,
      Math.max(0, invoice.total - invoice.processingFee),
    )
    services.forEach((item, index) => {
      const settled = item.service === 'COACH' && item.isClubSettled === true
      // Zero-value coach bookings still belong in operational tracking and club
      // filters. Keep their actual zero allocation without creating club income.
      if (
        item.status !== 'CONFIRMED' ||
        (amounts[index] <= 0 && item.service !== 'COACH')
      )
        return
      if (
        item.service === 'COACH' &&
        'inHouseUsage' in item &&
        isInHouseService(item)
      )
        return
      // Keep settled prices in allocation so their share never moves to another club.
      // Settled sessions remain visible at zero without transferring historic payment shares.
      allRows.push({
        id: `${item.service}:${item.id}`,
        invoiceId: invoice.id,
        invoiceNumber: invoice.number,
        bookingId: booking.id,
        customerName: invoice.user.name,
        branchId: invoice.branchId,
        branchName: invoice.branch.name,
        paidAt: invoice.paidAt!,
        service: item.service,
        coachType:
          item.service === 'BALLBOY'
            ? 'PADEL_TENNIS'
            : (item.slot.staff?.coachType ?? null),
        staffId: item.slot.staff?.id ?? null,
        staffName:
          item.slot.staff?.name ??
          (item.service === 'COACH'
            ? 'Coach tidak tersedia'
            : 'Ballboy tidak tersedia'),
        ...(item.service === 'COACH'
          ? incomeCoachClub(
              item.slot.staff?.id,
              item.clubId,
              item.clubName,
              currentCoachClubs,
            )
          : { clubId: null, clubName: 'Tanpa Club' }),
        startAt: formatClubWallClock(item.slot.startAt),
        endAt: formatClubWallClock(item.slot.endAt),
        hours: Math.max(0, (+item.slot.endAt - +item.slot.startAt) / 3600000),
        isClubSettled: settled,
        description:
          'description' in item ? (item.description as string | null) : null,
        servicePrice: settled ? 0 : prices[index],
        discount: settled ? 0 : prices[index] - amounts[index],
        amount: settled ? 0 : amounts[index],
      })
    })
  }
  const rows = allRows.filter(
    (row) =>
      (!filters.coachType || row.coachType === filters.coachType) &&
      (!filters.clubId ||
        (filters.clubId === 'unassigned'
          ? !row.clubId
          : row.clubId === filters.clubId)) &&
      (!filters.staffId || row.staffId === filters.staffId) &&
      (!filters.service || row.service === filters.service),
  )
  const clubs = new Map<
    string,
    {
      id: string
      name: string
      coachAmount: number
      ballboyAmount: number
      totalAmount: number
      sessions: number
      hours: number
    }
  >()
  const staff = new Map<
    string,
    {
      id: string
      name: string
      service: 'COACH' | 'BALLBOY'
      clubName: string
      sessions: number
      hours: number
      amount: number
    }
  >()
  for (const row of rows) {
    const clubId = row.clubId ?? 'unassigned'
    const club = clubs.get(clubId) ?? {
      id: clubId,
      name: row.clubName,
      coachAmount: 0,
      ballboyAmount: 0,
      totalAmount: 0,
      sessions: 0,
      hours: 0,
    }
    club[row.service === 'COACH' ? 'coachAmount' : 'ballboyAmount'] +=
      row.amount
    club.totalAmount += row.amount
    if (row.hours > 0) club.sessions++
    club.hours += row.hours
    clubs.set(clubId, club)
    const staffKey = `${row.service}:${row.staffId ?? row.staffName}:${clubId}`
    const member = staff.get(staffKey) ?? {
      id: staffKey,
      name: row.staffName,
      service: row.service,
      clubName: row.clubName,
      sessions: 0,
      hours: 0,
      amount: 0,
    }
    if (row.hours > 0) member.sessions++
    member.hours += row.hours
    member.amount += row.amount
    staff.set(staffKey, member)
  }
  return {
    summary: {
      totalAmount: rows.reduce((sum, row) => sum + row.amount, 0),
      coachAmount: rows
        .filter((row) => row.service === 'COACH')
        .reduce((sum, row) => sum + row.amount, 0),
      ballboyAmount: rows
        .filter((row) => row.service === 'BALLBOY')
        .reduce((sum, row) => sum + row.amount, 0),
      unassignedAmount: rows
        .filter((row) => !row.clubId)
        .reduce((sum, row) => sum + row.amount, 0),
      invoiceCount: new Set(rows.map((row) => row.invoiceId)).size,
      sessions: rows.filter((row) => row.hours > 0).length,
      clubCount: [...clubs.keys()].filter((id) => id !== 'unassigned').length,
    },
    clubs: [...clubs.values()].sort(
      (a, b) => b.totalAmount - a.totalAmount || a.name.localeCompare(b.name),
    ),
    staff: [...staff.values()].sort(
      (a, b) => b.amount - a.amount || a.name.localeCompare(b.name),
    ),
    rows,
    options: {
      clubs: [
        ...new Map(
          allRows.map((row) => [
            row.clubId ?? 'unassigned',
            { id: row.clubId ?? 'unassigned', name: row.clubName },
          ]),
        ).values(),
      ].sort((a, b) => a.name.localeCompare(b.name)),
      staff: [
        ...new Map(
          allRows
            .filter((row) => row.staffId)
            .map((row) => [
              row.staffId!,
              { id: row.staffId!, name: row.staffName },
            ]),
        ).values(),
      ].sort((a, b) => a.name.localeCompare(b.name)),
    },
  }
}

export async function getServiceIncome(
  startDate: Date,
  endDate: Date,
  filters: ServiceIncomeFilters = {},
) {
  // Package payments remain income at sale time. Usage is a separate operational
  // report by session date, including sessions paid from an older package.
  const usages = await db.inHouseUsage.findMany({
    where: {
      restoredAt: null,
      wallet: { deletedAt: null, invoice: { is: { status: 'PAID' } } },
      bookingCoach: {
        status: 'CONFIRMED',
        booking: { status: 'CONFIRMED', purpose: { in: ['REGULAR', 'EVENT'] } },
        slot: {
          startAt: {
            gte: clubNowAsWallDate(startDate),
            lte: clubNowAsWallDate(endDate),
          },
        },
      },
    },
    include: {
      wallet: {
        include: {
          user: { select: { name: true } },
          staff: { select: { id: true, name: true, coachType: true } },
        },
      },
      bookingCoach: {
        include: {
          slot: true,
          booking: {
            include: { invoice: { select: { id: true, number: true } } },
          },
        },
      },
    },
    orderBy: [{ bookingCoach: { slot: { startAt: 'desc' } } }, { id: 'desc' }],
  })
  const hourly = await db.bookingCoach.findMany({
    where: {
      status: 'CONFIRMED',
      inHouseUsage: { is: null },
      bookingCoachType: { name: INHOUSE_COACH_TYPE },
      booking: {
        status: 'CONFIRMED',
        purpose: { in: ['REGULAR', 'EVENT'] },
        invoice: { is: { status: 'PAID' } },
      },
      slot: {
        startAt: {
          gte: clubNowAsWallDate(startDate),
          lte: clubNowAsWallDate(endDate),
        },
      },
    },
    include: {
      slot: {
        include: {
          staff: { select: { id: true, name: true, coachType: true } },
        },
      },
      booking: {
        include: {
          user: { select: { name: true } },
          invoice: {
            select: {
              id: true,
              number: true,
              user: { select: { name: true } },
            },
          },
        },
      },
    },
    orderBy: [{ slot: { startAt: 'desc' } }, { id: 'desc' }],
  })
  const inHouseRows = [
    ...usages
      .filter(
        (usage) =>
          (!filters.service ||
            filters.service === 'COACH' ||
            filters.service === 'INHOUSE') &&
          !filters.clubId &&
          (!filters.coachType ||
            usage.wallet.staff.coachType === filters.coachType) &&
          (!filters.staffId || usage.wallet.staffId === filters.staffId),
      )
      .map((usage) => ({
        id: usage.id,
        bookingId: usage.bookingCoach.bookingId,
        invoiceId: usage.bookingCoach.booking.invoice?.id ?? null,
        invoiceNumber: usage.bookingCoach.booking.invoice?.number ?? null,
        customerName: usage.wallet.user.name,
        staffId: usage.wallet.staffId,
        staffName: usage.wallet.staff.name,
        packageName: usage.wallet.packageName,
        startAt: formatClubWallClock(usage.bookingCoach.slot.startAt),
        endAt: formatClubWallClock(usage.bookingCoach.slot.endAt),
        hours: usage.minutes / 60,
        participants: usage.participants,
        coachAmount: usage.coachAmount,
        extraAmount: usage.extraAmount as number | null,
      })),
    ...hourly
      .filter(
        (item) =>
          (!filters.service ||
            filters.service === 'COACH' ||
            filters.service === 'INHOUSE') &&
          !filters.clubId &&
          (!filters.coachType ||
            item.slot.staff?.coachType === filters.coachType) &&
          (!filters.staffId || item.slot.staffId === filters.staffId),
      )
      .map((item) => ({
        id: `HOURLY:${item.id}`,
        bookingId: item.bookingId,
        invoiceId: item.booking.invoice?.id ?? null,
        invoiceNumber: item.booking.invoice?.number ?? null,
        customerName:
          item.booking.user?.name ??
          item.booking.invoice?.user.name ??
          'Pelanggan',
        staffId: item.slot.staffId ?? '',
        staffName: item.slot.staff?.name ?? 'Coach tidak tersedia',
        packageName: 'Satuan',
        startAt: formatClubWallClock(item.slot.startAt),
        endAt: formatClubWallClock(item.slot.endAt),
        hours: Math.max(0, (+item.slot.endAt - +item.slot.startAt) / 3600000),
        participants: item.description?.match(/(\d+) peserta/)
          ? Number(item.description.match(/(\d+) peserta/)![1])
          : null,
        coachAmount: item.price,
        extraAmount: null,
      })),
  ].sort(
    (a, b) => b.startAt.localeCompare(a.startAt) || a.id.localeCompare(b.id),
  )
  const invoices = await db.invoice.findMany({
    where: {
      status: 'PAID',
      paidAt: { gte: startDate, lte: endDate },
      booking: {
        is: {
          status: 'CONFIRMED',
          purpose: { in: ['REGULAR', 'EVENT'] },
          OR: [
            { coaches: { some: {} } },
            { ballboys: { some: {} } },
            { serviceForBookingId: { not: null } },
          ],
        },
      },
    },
    include: serviceIncomeInclude,
    orderBy: [{ paidAt: 'desc' }, { id: 'desc' }],
  })
  // Resolve live memberships once for the whole report, including coach IDs
  // stored only in reschedule charges. Booking/payment snapshots stay intact.
  const coachIds = [
    ...new Set(
      invoices.flatMap((invoice) => [
        ...(invoice.booking?.coaches ?? []).flatMap((coach) =>
          coach.slot.staff?.id ? [coach.slot.staff.id] : [],
        ),
        ...(
          readRescheduleCharge(invoice.payment?.meta)?.services ?? []
        ).flatMap((line) =>
          line.kind === 'COACH' && line.staffId ? [line.staffId] : [],
        ),
      ]),
    ),
  ]
  const currentCoaches = coachIds.length
    ? await db.staff.findMany({
        where: { id: { in: coachIds }, role: 'COACH' },
        select: {
          id: true,
          coachType: true,
          coachingGroups: {
            select: { group: { select: { id: true, name: true } } },
          },
        },
      })
    : []
  const currentClubs = new Map(
    currentCoaches.map((coach) => [
      coach.id,
      coach.coachingGroups.map((membership) => membership.group),
    ]),
  )
  const currentTypes = new Map(
    currentCoaches.map((coach) => [coach.id, coach.coachType ?? null]),
  )
  const report = buildServiceIncome(
    invoices,
    filters,
    currentClubs,
    currentTypes,
  )
  report.options.staff = [
    ...new Map(
      [
        ...report.options.staff,
        ...usages.map((usage) => ({
          id: usage.wallet.staffId,
          name: usage.wallet.staff.name,
        })),
        ...hourly
          .filter((item) => item.slot.staff)
          .map((item) => ({
            id: item.slot.staff!.id,
            name: item.slot.staff!.name,
          })),
      ].map((staff) => [staff.id, staff]),
    ).values(),
  ].sort((a, b) => a.name.localeCompare(b.name))
  return {
    ...report,
    inHouse: {
      sessions: inHouseRows.length,
      hours: inHouseRows.reduce((sum, row) => sum + row.hours, 0),
      coachAmount: inHouseRows.reduce((sum, row) => sum + row.coachAmount, 0),
      extraAmount: inHouseRows.reduce(
        (sum, row) => sum + (row.extraAmount ?? 0),
        0,
      ),
      rows: inHouseRows,
    },
    dateRange: { startDate, endDate },
  }
}
