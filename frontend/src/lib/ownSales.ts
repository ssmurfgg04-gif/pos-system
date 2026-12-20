// Sales this screen just completed (v1.16). The "Order … paid" notice is
// for sales finished on another till; this screen already says "Sale
// complete" for its own, and showing both stacked two toasts per sale.
const recent = new Map<string, number>()

export function markOwnSale(number: string | undefined): void {
  if (!number) return
  const now = Date.now()
  recent.set(number, now)
  for (const [k, t] of recent) if (now - t > 10 * 60_000) recent.delete(k)
}

export function isOwnSale(number: string | undefined): boolean {
  return !!number && recent.has(number)
}
