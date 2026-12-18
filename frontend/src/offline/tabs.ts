// tabs.ts — v1.15 offline tab (pay later) sales and the customer roster.
//
// While the till is offline, a regular can still take goods on their tab,
// up to a small limit per customer (the shop's offline_tab_cap_cents,
// KES 2,000 by default). The limit counts every tab sale for that
// customer still waiting in this till's offline queue. The server records
// whatever arrives and flags anything over the limit for the owner.
//
// To pick the customer with no internet the till keeps a copy of the
// customer list from the last time it was online (names, phones and what
// they owe; nothing else).

import type { Customer } from '../lib/api'
import { formatMoney } from '../lib/money'

const ROSTER_KEY = 'pos-customer-roster'
const CAP_KEY = 'pos-offline-tab-cap'
const ROSTER_MAX = 1000

export function saveRoster(list: Customer[]): void {
  try {
    const keep = list
      .filter((c) => c && c.active !== false)
      .slice(0, ROSTER_MAX)
      .map((c) => ({
        id: c.id, name: c.name, phone: c.phone || '', creditLimitCents: c.creditLimitCents || 0,
        loyaltyPoints: 0, balanceCents: c.balanceCents || 0, priceTier: c.priceTier, active: true,
        createdAt: '', updatedAt: '',
      }))
    localStorage.setItem(ROSTER_KEY, JSON.stringify(keep))
  } catch {
    /* storage full: offline tabs just show no names */
  }
}

/** Customers from the saved roster whose name or phone matches q (all when q is empty). */
export function rosterSearch(q: string): Customer[] {
  let list: Customer[] = []
  try {
    list = JSON.parse(localStorage.getItem(ROSTER_KEY) || '[]') as Customer[]
  } catch {
    list = []
  }
  const needle = q.trim().toLowerCase()
  if (!needle) return list
  const digits = needle.replace(/\D/g, '')
  return list.filter((c) =>
    c.name.toLowerCase().includes(needle) || (digits.length >= 3 && (c.phone || '').replace(/\D/g, '').includes(digits)),
  )
}

/** Remember the shop's offline tab limit so a till that starts offline still knows it. */
export function rememberOfflineTabCap(cents: number | undefined): void {
  if (cents === undefined || !Number.isFinite(cents)) return
  try {
    localStorage.setItem(CAP_KEY, String(Math.max(0, Math.round(cents))))
  } catch {
    /* ignore */
  }
}

export function offlineTabCap(): number {
  try {
    const v = localStorage.getItem(CAP_KEY)
    return v === null ? 0 : Math.max(0, Number(v) || 0)
  } catch {
    return 0
  }
}

/**
 * Why this offline tab sale can't be saved, or null when it can.
 * capCents 0 means offline tabs are off.
 */
export function offlineTabProblem(capCents: number, owedOfflineCents: number, saleCents: number): string | null {
  if (capCents <= 0) return 'Pay later needs the internet at this shop. Take cash or M-Pesa.'
  const left = capCents - owedOfflineCents
  if (saleCents > left) {
    return left > 0
      ? `Offline, this customer can add up to ${formatMoney(left)} more to their tab.`
      : 'This customer has reached the offline tab limit. Take cash or M-Pesa.'
  }
  return null
}
