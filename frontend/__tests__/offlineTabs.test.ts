// @vitest-environment jsdom
// v1.15 wider offline cover: offline tab sales, the customer roster,
// parking with no internet and the sale fingerprint (demo parity).
import { beforeEach, describe, expect, it } from 'vitest'
import { offlineTabCap, offlineTabProblem, rememberOfflineTabCap, rosterSearch, saveRoster } from '../src/offline/tabs'
import { holdLocally, isLocalHeld, isNetworkError, localHeldSales, pushLocalHeld, removeLocalHeld } from '../src/offline/held'
import { demoRequest, resetDemo } from '../src/demo/backend'
import type { Customer } from '../src/lib/api'

type Any = Record<string, any>

const cust = (id: number, name: string, phone: string, active = true): Customer => ({
  id, name, phone, creditLimitCents: 0, loyaltyPoints: 5, balanceCents: 100, active, createdAt: '', updatedAt: '',
})

beforeEach(() => {
  localStorage.clear()
})

describe('offline tab limit', () => {
  it('lets a customer add up to the limit, counting what is already waiting', () => {
    expect(offlineTabProblem(200000, 0, 150000)).toBeNull()
    expect(offlineTabProblem(200000, 150000, 50000)).toBeNull()
    expect(offlineTabProblem(200000, 150000, 60000)).toMatch(/can add up to/)
    expect(offlineTabProblem(200000, 200000, 100)).toMatch(/reached the offline tab limit/)
    expect(offlineTabProblem(0, 0, 100)).toMatch(/needs the internet/)
  })
  it('remembers the limit for a till that starts offline', () => {
    expect(offlineTabCap()).toBe(0)
    rememberOfflineTabCap(150000)
    expect(offlineTabCap()).toBe(150000)
    rememberOfflineTabCap(undefined)
    expect(offlineTabCap()).toBe(150000)
  })
  it('keeps a roster of active customers with only what the till needs', () => {
    saveRoster([cust(1, 'Mama Wanjiku', '0712345678'), cust(2, 'Old Shop', '0700000000', false), cust(3, 'Otieno', '0722111222')])
    expect(rosterSearch('').map((c) => c.id)).toEqual([1, 3])
    expect(rosterSearch('wanj').map((c) => c.id)).toEqual([1])
    expect(rosterSearch('0722').map((c) => c.id)).toEqual([3])
    expect(rosterSearch('12').length).toBe(0) // two digits are too few to match a phone
    expect(rosterSearch('')[0].loyaltyPoints).toBe(0)
  })
})

describe('parking with no internet', () => {
  const body = (name: string) => ({ refName: name, cart: { items: [{ productId: 1, qtyMilli: 2000 }], paymentMethod: 'cash' as const } })
  it('keeps the sale on this till and sends it once the server answers', async () => {
    holdLocally(body('Table 4'), 'cash1')
    holdLocally(body('Table 5'), 'cash1')
    const list = localHeldSales()
    expect(list.map((h) => h.refName)).toEqual(['Table 4', 'Table 5'])
    expect(list.every((h) => isLocalHeld(h.id))).toBe(true)
    const sent: string[] = []
    let up = false
    const post = async (b: { refName: string }) => {
      if (!up) throw new TypeError('Failed to fetch')
      sent.push(b.refName)
    }
    expect(await pushLocalHeld(post)).toBe(0)
    expect(localHeldSales()).toHaveLength(2)
    up = true
    expect(await pushLocalHeld(post)).toBe(2)
    expect(sent).toEqual(['Table 4', 'Table 5'])
    expect(localHeldSales()).toHaveLength(0)
  })
  it('discards one parked sale', () => {
    holdLocally(body('A'))
    holdLocally(body('B'))
    removeLocalHeld(localHeldSales()[0].id)
    expect(localHeldSales().map((h) => h.refName)).toEqual(['B'])
  })
  it('tells a network failure from a refusal', () => {
    expect(isNetworkError(new TypeError('Failed to fetch'))).toBe(true)
    expect(isNetworkError({ status: 0, message: 'x' })).toBe(true)
    expect(isNetworkError({ status: 403, message: 'permission' })).toBe(false)
  })
})

describe('demo backend: offline tabs and the fingerprint', () => {
  async function asAdmin() {
    resetDemo()
    const res = await demoRequest<{ token: string }>('POST', '/api/v1/auth/login', { username: 'admin', password: '0000' })
    localStorage.setItem('pos_token', res.token)
  }
  it('refuses a live sale under a used id with a different basket, records a replay as its own sale', async () => {
    await asAdmin()
    const products = await demoRequest<Any[]>('GET', '/api/v1/products')
    const p = products.find((x) => x.trackStock && !x.allowFraction && x.stockQtyMilli >= 5000)!
    const first = await demoRequest<Any>('POST', '/api/v1/orders/checkout', { items: [{ productId: p.id, qtyMilli: 1000 }], paymentMethod: 'cash', clientUuid: 'fp-a' })
    const again = await demoRequest<Any>('POST', '/api/v1/orders/checkout', { items: [{ productId: p.id, qtyMilli: 1000 }], paymentMethod: 'cash', clientUuid: 'fp-a' })
    expect(again.id).toBe(first.id)
    await expect(demoRequest<Any>('POST', '/api/v1/orders/checkout', { items: [{ productId: p.id, qtyMilli: 2000 }], paymentMethod: 'cash', clientUuid: 'fp-a' }))
      .rejects.toMatchObject({ status: 409 })
    const other = { items: [{ productId: p.id, qtyMilli: 2000 }], paymentMethod: 'cash', clientUuid: 'fp-a', offlineCapturedAt: new Date().toISOString() }
    const res = await demoRequest<Any[]>('POST', '/api/v1/sync', { transactions: [other] })
    expect(res[0]).toMatchObject({ clientUuid: 'fp-a', needsReview: true })
    expect(res[0].orderId).not.toBe(first.id)
    const res2 = await demoRequest<Any[]>('POST', '/api/v1/sync', { transactions: [other] })
    expect(res2[0].orderId).toBe(res[0].orderId)
  })
  it('records offline tab sales and flags those over the limit', async () => {
    await asAdmin()
    const cfg = await demoRequest<Any>('GET', '/api/v1/payments/config')
    expect(cfg.offlineTabCapCents).toBe(200000)
    const products = await demoRequest<Any[]>('GET', '/api/v1/products')
    const p = products.find((x) => x.trackStock && !x.allowFraction && x.stockQtyMilli >= 10000 && x.priceCents > 0 && x.priceCents <= 150000)!
    const customers = await demoRequest<Any[]>('GET', '/api/v1/customers')
    const c = customers.find((x) => x.active)!
    const tab = (uuid: string, qty: number) => ({
      items: [{ productId: p.id, qtyMilli: qty }], paymentMethod: 'account', customerId: c.id, clientUuid: uuid,
      offlineCapturedAt: new Date().toISOString(),
    })
    const [ok] = await demoRequest<Any[]>('POST', '/api/v1/sync', { transactions: [tab('t-1', 1000)] })
    expect(ok.error).toBeUndefined()
    expect(ok.needsReview).toBeFalsy()
    await demoRequest<Any>('PUT', '/api/v1/settings', { values: { offline_tab_cap_cents: '0' } })
    expect((await demoRequest<Any>('GET', '/api/v1/payments/config')).offlineTabCapCents).toBe(0)
    const [off] = await demoRequest<Any[]>('POST', '/api/v1/sync', { transactions: [tab('t-2', 1000)] })
    expect(off).toMatchObject({ needsReview: true })
    expect(off.reviewNote).toMatch(/offline tabs are turned off/)
  })
})
