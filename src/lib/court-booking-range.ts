import dayjs, { clubWallDateString } from '@/lib/club-time'
import {
  bookingWindowEnd,
  courtWindowMonths,
} from '@/lib/rolling-booking-window'

export function courtBookingRange(
  courts: {
    bookingWindowMonths: number | null
    adminBookingWindowMonths?: number | null
    slot: { startAt: Date }[]
  }[],
  now = new Date(),
  role?: string | null,
) {
  const startDate = dayjs(now).format('YYYY-MM-DD')
  const endDate = courts.reduce((latest, court) => {
    const months = courtWindowMonths(court, role)
    const date = months
      ? clubWallDateString(bookingWindowEnd(months, now))
      : court.slot[0]
        ? clubWallDateString(court.slot[0].startAt)
        : startDate
    return date > latest ? date : latest
  }, startDate)
  return {
    startDate,
    endDate,
    months: Math.max(0, ...courts.map((c) => courtWindowMonths(c, role) ?? 0)),
  }
}
