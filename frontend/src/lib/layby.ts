// v1.15 lay-by helpers shared by the till, the Lay-by page and the demo.

/** The smallest deposit: pct percent of the total, rounded up to the cent. */
export function laybyMinDeposit(totalCents: number, pct: number): number {
  if (!(totalCents > 0)) return 0
  const p = Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : 20
  return Math.ceil((totalCents * p) / 100)
}

/** Why the cart can't go on lay-by as it is, or '' when it can. */
export function laybyCartProblem(lines: { unitId?: number; giftCard?: boolean; name: string }[], discountCents: number): string {
  if (lines.length === 0) return 'Add the items first.'
  if (discountCents > 0) return 'A lay-by keeps the shelf price. Take the discount off first.'
  const pack = lines.find((l) => (l.unitId ?? 0) > 0)
  if (pack) return `${pack.name} is a pack line. Sell lay-by items in single units.`
  return ''
}
