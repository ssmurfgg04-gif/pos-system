// Offline M-Pesa: the code check the till does before saving, and that a
// queued M-Pesa sale keeps its code (localStorage fallback path in jsdom).
// @vitest-environment jsdom
import { describe, it, expect } from 'vitest'
import { isMpesaCode, enqueue, drainQueue, markNeedsAttention, clearNeedsAttention } from './queue'
import { missingKeys } from '../lib/i18n'

describe('offline M-Pesa queue', () => {
  it('accepts only 10 letters/digits', () => {
    expect(isMpesaCode('sjk1abc2de')).toBe(true)
    expect(isMpesaCode('SJK1ABC2D')).toBe(false)
    expect(isMpesaCode('SJK1-ABC2D')).toBe(false)
  })
  it('stores the typed code with the sale and keeps parked sales', async () => {
    await enqueue({ clientUuid: 'x1', items: [{ productId: 1, qtyMilli: 1000 }], paymentMethod: 'mpesa', paymentMode: 'manual', mpesaReceipt: 'SJK1ABC2DE', offlineCapturedAt: '2026-12-07T08:00:00.000Z' })
    let q = (await drainQueue()).find((r) => r.clientUuid === 'x1')!
    expect(q.request.mpesaReceipt).toBe('SJK1ABC2DE')
    await markNeedsAttention('x1', 'refused')
    q = (await drainQueue()).find((r) => r.clientUuid === 'x1')!
    expect(q.needsAttention).toBe(true)
    await clearNeedsAttention('x1')
    q = (await drainQueue()).find((r) => r.clientUuid === 'x1')!
    expect(q.needsAttention).toBe(false)
  })
})

describe('i18n', () => {
  it('Swahili covers every cashier string', () => {
    expect(missingKeys('sw')).toEqual([])
  })
})
