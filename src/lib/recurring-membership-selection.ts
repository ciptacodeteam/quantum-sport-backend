import { compareMembershipPurchases } from './membership-debt-settlement'

type Pack = {
  id: string
  createdAt: Date
  startDate: Date
  endDate: Date
  remainingSessions: number
  isExpired: boolean
  isSuspended: boolean
  invoice: { status: string; paidAt?: Date | null } | null
}

/** Existing routines retain their original wallet for debt when no usable quota remains. */
export function selectRecurringMembership<T extends Pack>(
  packs: T[],
  sourceId: string,
  now: Date,
  isAllowed: (pack: T) => boolean,
): T | null {
  const eligible = packs
    .filter(
      (pack) =>
        pack.invoice?.status === 'PAID' &&
        !pack.isSuspended &&
        pack.startDate <= now,
    )
    .sort(compareMembershipPurchases)
  return (
    eligible.find(
      (pack) =>
        isAllowed(pack) &&
        pack.remainingSessions > 0 &&
        ((!pack.isExpired && pack.endDate > now) || pack.id === sourceId),
    ) ??
    eligible.find((pack) => pack.id === sourceId) ??
    null
  )
}
