// Item 12 (v1.15): M-Pesa prompts through a shop's own Tuma account.
// The cloud functions are Deno, but the shared Tuma module is plain
// TypeScript, so its rules are tested here. The fixture file is the same
// one the Go sweep test reads, so both sides agree on the envelope.
import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearTumaTokens, parseTumaPush, tumaAmount, tumaPhone, tumaStkPush, tumaToDaraja,
} from '../../supabase/functions/_shared/tuma'
import fixtures from '../../supabase/functions/_shared/tuma_fixtures.json'

describe('Tuma callback becomes the Daraja envelope the till already reads', () => {
  for (const f of fixtures as Array<{ name: string; tuma: unknown; daraja: any }>) {
    it(f.name, () => {
      const ev = tumaToDaraja(f.tuma)
      expect(ev).not.toBeNull()
      expect(ev!.envelope).toEqual(f.daraja)
      expect(ev!.checkoutRequestId).toBe(f.daraja.Body.stkCallback.CheckoutRequestID)
    })
  }
  it('ignores a body with no checkout id', () => {
    expect(tumaToDaraja({ result_code: 0, status: 'completed' })).toBeNull()
    expect(tumaToDaraja('nope')).toBeNull()
  })
})

describe('Tuma request rules', () => {
  it('normalises Kenyan phone numbers', () => {
    expect(tumaPhone('0712 345 678')).toBe('254712345678')
    expect(tumaPhone('+254 112 345 678')).toBe('254112345678')
    expect(tumaPhone('712345678')).toBe('254712345678')
    expect(tumaPhone('0812345678')).toBe('')
    expect(tumaPhone('')).toBe('')
  })
  it('only asks for whole shillings', () => {
    expect(tumaAmount(116000)).toBe(1160)
    expect(tumaAmount(116050)).toBe(0)
    expect(tumaAmount(0)).toBe(0)
    expect(tumaAmount(-100)).toBe(0)
  })
  it('reads the push answer', () => {
    const ok = parseTumaPush(200, { success: true, data: { merchant_request_id: 'm', checkout_request_id: 'ws_CO_1', customer_message: 'Sent' } })
    expect(ok).toEqual({ ok: true, merchantRequestId: 'm', checkoutRequestId: 'ws_CO_1', customerMessage: 'Sent' })
    expect(parseTumaPush(200, { success: true, data: {} }).ok).toBe(false)
    expect(parseTumaPush(422, { success: false, message: 'Invalid phone' })).toEqual({ ok: false, error: 'Invalid phone' })
  })
})

describe('Tuma sign-in and push', () => {
  beforeEach(() => clearTumaTokens())
  const opts = { base: 'https://tuma.test', email: 'shop@example.co.ke', apiKey: 'k1', phone: '0712345678', cents: 116000, callbackUrl: 'https://cb.test/x', description: 'Mama Pima' }
  const reply = (status: number, body: unknown) => ({ status, ok: status < 300, json: async () => body }) as any

  it('signs in once and reuses the token', async () => {
    const calls: Array<{ url: string; body: any; auth?: string }> = []
    const f = async (url: string, init: any) => {
      calls.push({ url, body: JSON.parse(init.body), auth: init.headers?.Authorization })
      if (url.endsWith('/auth/token')) return reply(200, { success: true, data: { token: 'T1' } })
      return reply(200, { success: true, data: { merchant_request_id: 'm', checkout_request_id: 'ws_CO_A' } })
    }
    const a = await tumaStkPush(f as any, opts)
    const b = await tumaStkPush(f as any, opts)
    expect(a.ok && b.ok).toBe(true)
    expect(calls.filter((c) => c.url.endsWith('/auth/token'))).toHaveLength(1)
    const push = calls.find((c) => c.url.endsWith('/payment/stk-push'))!
    expect(push.auth).toBe('Bearer T1')
    expect(push.body).toMatchObject({ amount: 1160, phone: '254712345678', callback_url: 'https://cb.test/x' })
    expect(calls[0].body).toEqual({ email: 'shop@example.co.ke', api_key: 'k1' })
  })

  it('signs in again once when the token has expired', async () => {
    let tokens = 0
    let pushes = 0
    const f = async (url: string) => {
      if (url.endsWith('/auth/token')) return reply(200, { success: true, data: { token: 'T' + ++tokens } })
      pushes++
      return pushes === 1 ? reply(401, { success: false }) : reply(200, { success: true, data: { checkout_request_id: 'ws_CO_B' } })
    }
    const r = await tumaStkPush(f as any, opts)
    expect(r.ok).toBe(true)
    expect(tokens).toBe(2)
  })

  it('refuses bad input without calling Tuma', async () => {
    let called = false
    const f = async () => { called = true; return reply(200, {}) }
    expect((await tumaStkPush(f as any, { ...opts, phone: '123' })).ok).toBe(false)
    expect((await tumaStkPush(f as any, { ...opts, cents: 116050 })).ok).toBe(false)
    expect((await tumaStkPush(f as any, { ...opts, apiKey: '' })).ok).toBe(false)
    expect(called).toBe(false)
  })

  it('reports a failed sign-in plainly', async () => {
    const f = async () => reply(401, { success: false, message: 'bad key' })
    const r = await tumaStkPush(f as any, opts)
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/sign-in failed/) })
  })
})
