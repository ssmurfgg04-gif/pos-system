// Connectivity heartbeat + queue flush. Pings /health every 10s (cheap,
// public); on reconnect — and once at startup when the queue is non-empty —
// replays the queued checkouts through /sync.
//
// No lost / no duplicated sales (H3):
//  - flush works in small batches, one bad payload can't block the rest;
//  - a sale the server RECORDED leaves the queue — when it was recorded
//    with a problem (stock below zero, M-Pesa code not confirmed) the owner
//    gets a "check this sale" note; the order itself carries the flag;
//  - a sale the server REFUSED for a business reason is never deleted: it
//    stays in the queue marked "needs attention" (shown on every screen)
//    until the owner sends it again or removes it on purpose;
//  - a per-item SERVER failure (5xx / malformed response) keeps the sale
//    queued with attempts+1 — retried on later flushes;
//  - a whole-request network failure keeps everything queued untouched.
// In demo mode the in-browser backend is always reachable; the
// 'pos-demo-offline' switch (lib/api demoOffline) simulates an outage.

import { api, demoForced, demoOffline } from '../lib/api'
import { create } from 'zustand'
import {
  drainQueue, removeFromQueue, markQueueAttempt, markNeedsAttention,
  QueuedCheckout,
} from './queue'
import { toast } from '../stores/toasts'

interface NetState {
  online: boolean
  /** sales waiting to send (includes the ones needing attention) */
  pending: number
  failed: number
  /** sales the server refused — kept for the owner to resolve */
  attention: number
  setOnline: (v: boolean) => void
  setPending: (n: number) => void
  setFailed: (n: number) => void
  refreshPending: () => Promise<void>
}

export const useNet = create<NetState>((set) => ({
  online: navigator.onLine,
  pending: 0,
  failed: 0,
  attention: 0,
  setOnline: (v) => set({ online: v }),
  setPending: (n) => set({ pending: n }),
  setFailed: (n) => set({ failed: n }),
  refreshPending: async () => {
    try {
      const all = await drainQueue()
      set({
        pending: all.length,
        failed: all.filter((q) => (q.attempts || 0) > 0 && !q.needsAttention).length,
        attention: all.filter((q) => q.needsAttention).length,
      })
    } catch {
      /* storage unavailable — queue is inert */
    }
  },
}))

let flushing = false
const FLUSH_BATCH = 10
const MAX_FLUSH_ATTEMPTS = 8

interface SyncResult {
  rejected?: boolean
  clientUuid: string
  orderId: number
  orderNumber?: string
  error?: string
  needsReview?: boolean
  reviewNote?: string
}

function flushOnce(queued: QueuedCheckout[]): Promise<SyncResult[]> {
  return api.post<SyncResult[]>('/api/v1/sync', {
    transactions: queued.map((q) => q.request),
  })
}

export interface FlushSummary {
  sent: number
  reviewed: number
  attention: number
  retry: number
}

export async function flushQueue(): Promise<FlushSummary> {
  const summary: FlushSummary = { sent: 0, reviewed: 0, attention: 0, retry: 0 }
  if (flushing) return summary
  flushing = true
  try {
    const all = await drainQueue()
    // Parked sales wait for the owner; the rest go now.
    const queued = all.filter((q) => !q.needsAttention)
    const parkedBefore = all.length - queued.length
    for (let i = 0; i < queued.length; i += FLUSH_BATCH) {
      const batch = queued.slice(i, i + FLUSH_BATCH)
      let results: SyncResult[]
      try {
        results = await flushOnce(batch)
      } catch {
        // Whole request failed — network/server down. Keep every sale
        // queued untouched; the next healthy heartbeat retries.
        break
      }
      for (const r of results) {
        if (!r.error && r.orderId) {
          await removeFromQueue(r.clientUuid)
          summary.sent++
          if (r.needsReview) {
            summary.reviewed++
            toast.info(`Sale ${r.orderNumber || ''} sent, please check it`.replace('  ', ' '), r.reviewNote || 'It is marked in Sales for the owner to check.')
          }
          continue
        }
        if (r.rejected === true || isBusinessRejection(r.error || '')) {
          // H3: the server refused it, but the customer already paid.
          // Keep it for the owner — never delete a sale automatically.
          await markNeedsAttention(r.clientUuid, r.error || 'refused')
          summary.attention++
        } else {
          await markQueueAttempt(r.clientUuid, r.error || 'no answer')
          summary.retry++
          const q = batch.find((b) => b.clientUuid === r.clientUuid)
          if (q && (q.attempts || 0) + 1 === MAX_FLUSH_ATTEMPTS) {
            toast.error(
              `A sale could not be sent after ${MAX_FLUSH_ATTEMPTS} tries`,
              'It is still saved on this device and will keep trying. Tell the owner.',
            )
          }
        }
      }
    }
    const attention = parkedBefore + summary.attention
    useNet.setState({
      pending: Math.max(0, all.length - summary.sent),
      failed: summary.retry,
      attention,
    })
    if (summary.attention > 0) {
      toast.error(
        `${summary.attention} sale${summary.attention > 1 ? 's' : ''} need${summary.attention > 1 ? '' : 's'} attention`,
        'They are saved. Tap the orange bar at the top to see them.',
      )
    }
    if (summary.sent > 0) {
      toast.success(`Sent ${summary.sent} offline sale${summary.sent > 1 ? 's' : ''}`)
    }
  } finally {
    flushing = false
  }
  return summary
}

// Legacy fallback for servers older than the `rejected` flag: match the
// EXACT sentinel texts the backend can produce (services/orders.go), never
// substrings like "invalid" — proxy pages and new error strings must stay
// transient so a sale is retried. (Either way nothing is deleted now.)
const BUSINESS_REJECTION_TEXTS = [
  'insufficient stock',
  'invalid state transition',
  'order already paid',
  'receipt code already recorded',
  'payment exceeds balance',
  'tab would exceed customer credit limit',
  'not enough store credit',
  'not enough loyalty points',
]
export function isBusinessRejection(err: string): boolean {
  const e = (err || '').toLowerCase()
  return BUSINESS_REJECTION_TEXTS.some((t) => e.includes(t))
}

let started = false

export function startHeartbeat() {
  if (started) return
  started = true
  if (demoForced()) {
    // Demo: the backend lives in the page; only the simulated outage
    // switch can take it "offline".
    const demoCheck = async () => {
      const was = useNet.getState().online
      const now = !demoOffline()
      useNet.getState().setOnline(now)
      if (now && (!was || useNet.getState().pending - useNet.getState().attention > 0)) await flushQueue()
    }
    useNet.getState().refreshPending()
    setInterval(demoCheck, 2000)
    demoCheck()
    return
  }
  useNet.getState().refreshPending()

  const check = async () => {
    try {
      const base = await import('../lib/api').then((m) => m.serverUrl()).catch(() => '')
      await fetch(`${base}/api/v1/health`, { cache: 'no-store' })
      const was = useNet.getState().online
      useNet.getState().setOnline(true)
      // Flush on reconnect AND at startup — a sale queued before an app
      // restart must not wait for a network flap to sync.
      const { pending, attention } = useNet.getState()
      if (!was || pending - attention > 0) {
        await flushQueue()
      }
    } catch {
      useNet.getState().setOnline(false)
    }
  }
  setInterval(check, 10000)
  window.addEventListener('online', check)
  window.addEventListener('offline', () => useNet.getState().setOnline(false))
  // Give the SPA a moment to mount, then clear anything left over.
  setTimeout(check, 1500)
  check()
}
