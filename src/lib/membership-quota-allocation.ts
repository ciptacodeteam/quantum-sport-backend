export type QuotaSlot = {
  id: string
  minutes: number
  membershipUserIds: string[]
}
export type QuotaWallet = { id: string; remainingSessions: number }
export type QuotaAllocation = {
  slotId: string
  membershipUserId: string
  minutes: number
  sessions: number
}

/** Residual paths can move a flexible package to another slot, preserving restricted-hour quota. */
export function allocateMembershipQuota(
  slots: QuotaSlot[],
  wallets: QuotaWallet[],
): QuotaAllocation[] {
  let selected = slots
    .filter((slot) => slot.minutes > 0)
    .sort((a, b) => a.id.localeCompare(b.id))
  while (selected.length) {
    const sink = wallets.length + selected.length + 1
    const capacity = Array.from(
      { length: sink + 1 },
      () => Array(sink + 1).fill(0) as number[],
    )
    wallets.forEach((wallet, w) => {
      capacity[0]![w + 1] = Math.max(
        0,
        Math.floor(wallet.remainingSessions * 60),
      )
      selected.forEach((slot, s) => {
        if (slot.membershipUserIds.includes(wallet.id))
          capacity[w + 1]![wallets.length + s + 1] = slot.minutes
      })
    })
    selected.forEach((slot, s) => {
      capacity[wallets.length + s + 1]![sink] = slot.minutes
    })
    const residual = capacity.map((row) => [...row])
    while (true) {
      const parent = Array(sink + 1).fill(-1) as number[]
      parent[0] = 0
      const queue = [0]
      for (let q = 0; q < queue.length && parent[sink] === -1; q++) {
        const from = queue[q]!
        for (let to = 1; to <= sink; to++)
          if (parent[to] === -1 && residual[from]![to]! > 0) {
            parent[to] = from
            queue.push(to)
          }
      }
      if (parent[sink] === -1) break
      let amount = Infinity
      for (let to = sink; to; to = parent[to]!)
        amount = Math.min(amount, residual[parent[to]!]![to]!)
      for (let to = sink; to; to = parent[to]!) {
        residual[parent[to]!]![to]! -= amount
        residual[to]![parent[to]!]! += amount
      }
    }
    const incomplete = selected.findIndex(
      (_, s) => residual[wallets.length + s + 1]![sink]! > 0,
    )
    if (incomplete !== -1) {
      selected = selected.filter((_, s) => s !== incomplete)
      continue
    }
    const allocations: QuotaAllocation[] = []
    wallets.forEach((wallet, w) => {
      let usedMinutes = 0
      selected.forEach((slot, s) => {
        const minutes =
          capacity[w + 1]![wallets.length + s + 1]! -
          residual[w + 1]![wallets.length + s + 1]!
        if (minutes <= 0) return
        const sessions =
          Math.ceil((usedMinutes + minutes) / 60) - Math.ceil(usedMinutes / 60)
        usedMinutes += minutes
        allocations.push({
          slotId: slot.id,
          membershipUserId: wallet.id,
          minutes,
          sessions,
        })
      })
    })
    return allocations
  }
  return []
}
