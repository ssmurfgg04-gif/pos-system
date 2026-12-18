// v1.15 cash-up: Kenya's notes and coins in shillings, largest first. The
// server adds the same count up again (services.CountDrawer), so this is
// only for the running total on screen.
export const DENOMINATIONS: { value: number; kind: 'note' | 'coin' }[] = [
  { value: 1000, kind: 'note' }, { value: 500, kind: 'note' }, { value: 200, kind: 'note' },
  { value: 100, kind: 'note' }, { value: 50, kind: 'note' },
  { value: 40, kind: 'coin' }, { value: 20, kind: 'coin' }, { value: 10, kind: 'coin' },
  { value: 5, kind: 'coin' }, { value: 1, kind: 'coin' },
]

export type Counts = Record<string, number>

/** Total in cents for a count keyed by shillings ("1000": 3). */
export function countTotalCents(counts: Counts): number {
  let total = 0
  for (const d of DENOMINATIONS) {
    const n = Math.max(0, Math.floor(Number(counts[String(d.value)]) || 0))
    total += d.value * 100 * n
  }
  return total
}

/** Only the denominations actually counted, for the request body. */
export function cleanCounts(counts: Counts): Counts {
  const out: Counts = {}
  for (const d of DENOMINATIONS) {
    const n = Math.max(0, Math.floor(Number(counts[String(d.value)]) || 0))
    if (n > 0) out[String(d.value)] = n
  }
  return out
}
