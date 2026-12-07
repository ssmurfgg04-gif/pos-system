// H3 + offline M-Pesa: the till's queue never deletes a sale on its own.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const store: Record<string, any> = {}
vi.mock('./queue', () => ({
  drainQueue: vi.fn(async () => Object.values(store).sort((a: any, b: any) => a.queuedAt - b.queuedAt)),
  removeFromQueue: vi.fn(async (id: string) => { delete store[id] }),
  markQueueAttempt: vi.fn(async (id: string, e: string) => { store[id].attempts = (store[id].attempts || 0) + 1; store[id].lastError = e }),
  markNeedsAttention: vi.fn(async (id: string, e: string) => { store[id].needsAttention = true; store[id].lastError = e }),
}))
const post = vi.fn()
vi.mock('../lib/api', () => ({ api: { post: (...a: any[]) => post(...a) }, demoForced: () => false, demoOffline: () => false }))
vi.mock('../stores/toasts', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

import { flushQueue, useNet } from './heartbeat'

const sale = (id: string, extra: object = {}) => ({
  clientUuid: id, queuedAt: Date.now(),
  request: { clientUuid: id, items: [{ productId: 1, qtyMilli: 1000, unitPriceCents: 500 }], paymentMethod: 'cash', ...extra },
})

beforeEach(() => { for (const k of Object.keys(store)) delete store[k]; post.mockReset() })

describe('flushQueue (H3: no silent delete)', () => {
  it('keeps a refused sale as "needs attention" instead of deleting it', async () => {
    store.a = sale('a')
    post.mockResolvedValueOnce([{ clientUuid: 'a', orderId: 0, error: 'product 9: not found', rejected: true }])
    const r = await flushQueue()
    expect(store.a).toBeDefined()
    expect(store.a.needsAttention).toBe(true)
    expect(r.attention).toBe(1)
    expect(useNet.getState().attention).toBe(1)
  })

  it('does not resend parked sales until the owner asks', async () => {
    store.a = { ...sale('a'), needsAttention: true }
    store.b = sale('b')
    post.mockResolvedValueOnce([{ clientUuid: 'b', orderId: 7 }])
    await flushQueue()
    expect(post.mock.calls[0][1].transactions.map((t: any) => t.clientUuid)).toEqual(['b'])
    expect(store.a).toBeDefined()
    expect(store.b).toBeUndefined()
  })

  it('removes a sale the server recorded with a review flag', async () => {
    store.m = sale('m', { paymentMethod: 'mpesa', paymentMode: 'manual', mpesaReceipt: 'SJK1ABC2DE' })
    post.mockResolvedValueOnce([{ clientUuid: 'm', orderId: 3, needsReview: true, reviewNote: 'code already used' }])
    const r = await flushQueue()
    expect(store.m).toBeUndefined()
    expect(r.reviewed).toBe(1)
  })

  it('keeps everything when the request itself fails', async () => {
    store.a = sale('a')
    post.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await flushQueue()
    expect(store.a).toBeDefined()
    expect(store.a.needsAttention).toBeUndefined()
  })

  it('retries unknown errors without parking or deleting', async () => {
    store.a = sale('a')
    post.mockResolvedValueOnce([{ clientUuid: 'a', orderId: 0, error: '<html>502</html>' }])
    await flushQueue()
    expect(store.a.attempts).toBe(1)
    expect(store.a.needsAttention).toBeUndefined()
  })
})
