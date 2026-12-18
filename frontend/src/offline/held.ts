// held.ts — v1.15 parking a sale with no internet.
//
// Parked sales live on the server so any till can resume them. When the
// server can't be reached the sale is parked on this till instead and
// sent to the server the next time the till is online. Until then it
// shows in the Parked drawer like any other (marked "on this till").

import type { HeldSale } from '../lib/api'

const KEY = 'pos-offline-held'

export interface LocalHoldBody {
  refName: string
  cart: {
    items: { productId: number; qtyMilli: number; unitPriceCents?: number; unitId?: number }[]
    paymentMethod: 'cash'
    customerName?: string
    note?: string
  }
}

interface LocalHold {
  localId: number
  body: LocalHoldBody
  createdAt: string
  createdByName: string
}

function all(): LocalHold[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '[]')
    return Array.isArray(v) ? (v as LocalHold[]) : []
  } catch {
    return []
  }
}

function save(list: LocalHold[]): void {
  localStorage.setItem(KEY, JSON.stringify(list))
}

/** True when the error means the server could not be reached at all. */
export function isNetworkError(err: unknown): boolean {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return true
  const e = err as { status?: number; message?: string } | null
  if (e && typeof e.status === 'number') return e.status === 0
  return /network|fetch|load failed|timed? ?out/i.test(String(e?.message ?? err))
}

/** Park a sale on this till. Throws only when the device storage is full. */
export function holdLocally(body: LocalHoldBody, createdByName = ''): void {
  const list = all()
  const localId = list.reduce((n, h) => Math.max(n, h.localId), 0) + 1
  list.push({ localId, body, createdAt: new Date().toISOString(), createdByName })
  save(list)
}

/** Sales parked on this till, shaped like server ones; ids are negative. */
export function localHeldSales(): HeldSale[] {
  return all().map((h) => ({
    id: -h.localId,
    refName: h.body.refName,
    items: h.body.cart.items,
    customerId: 0,
    customerName: h.body.cart.customerName || '',
    note: h.body.cart.note || '',
    deviceId: 'this-till',
    createdBy: 0,
    createdByName: h.createdByName,
    createdAt: h.createdAt,
  }))
}

export function isLocalHeld(id: number): boolean {
  return id < 0
}

export function removeLocalHeld(id: number): void {
  save(all().filter((h) => h.localId !== -id))
}

let pushing = false

/**
 * Send every sale parked on this till to the server. Each one leaves this
 * till only after the server took it. Returns how many were sent.
 */
export async function pushLocalHeld(post: (body: LocalHoldBody) => Promise<unknown>): Promise<number> {
  if (pushing) return 0
  pushing = true
  let sent = 0
  try {
    for (const h of all()) {
      try {
        await post(h.body)
      } catch {
        break // still offline, or the server refused: keep it here and try later
      }
      save(all().filter((x) => x.localId !== h.localId))
      sent++
    }
  } finally {
    pushing = false
  }
  return sent
}
