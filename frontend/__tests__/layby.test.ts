// @vitest-environment jsdom
// v1.15 lay-by: the till helpers and the demo backend's whole flow.
import { beforeEach, describe, expect, it } from 'vitest'
import { laybyCartProblem, laybyMinDeposit } from '../src/lib/layby'
import { demoRequest, resetDemo } from '../src/demo/backend'
import type { Layby, Product } from '../src/lib/api'

type Any = Record<string, any>

describe('lay-by helpers', () => {
  it('rounds the minimum deposit up and falls back to 20%', () => {
    expect(laybyMinDeposit(100000, 20)).toBe(20000)
    expect(laybyMinDeposit(99999, 20)).toBe(20000)
    expect(laybyMinDeposit(100000, 0)).toBe(0)
    expect(laybyMinDeposit(100000, NaN)).toBe(20000)
    expect(laybyMinDeposit(100000, 150)).toBe(20000)
    expect(laybyMinDeposit(0, 20)).toBe(0)
  })
  it('says why a cart cannot go on lay-by', () => {
    expect(laybyCartProblem([], 0)).toMatch(/Add the items/)
    expect(laybyCartProblem([{ name: 'Soda' }], 500)).toMatch(/discount/)
    expect(laybyCartProblem([{ name: 'Crate', unitId: 3 }], 0)).toMatch(/pack line/)
    expect(laybyCartProblem([{ name: 'Soda' }], 0)).toBe('')
  })
})

describe('demo lay-by', () => {
  let prod: Product
  let customerId: number

  beforeEach(async () => {
    resetDemo()
    localStorage.clear()
    const res = await demoRequest<{ token: string }>('POST', '/api/v1/auth/login', { username: 'admin', password: '0000' })
    localStorage.setItem('pos_token', res.token)
    const products = await demoRequest<Product[]>('GET', '/api/v1/products')
    prod = products.find((p: Any) => p.active && p.trackStock && !p.trackBatches && !p.isGiftCard && !p.allowFraction && p.stockQtyMilli >= 2000)!
    expect(prod).toBeTruthy()
    const customers = await demoRequest<Any[]>('GET', '/api/v1/customers')
    customerId = (customers.find((c) => c.active) || customers[0]).id
  })

  const stockOf = async (id: number) =>
    (await demoRequest<Product[]>('GET', '/api/v1/products')).find((p) => p.id === id)!.stockQtyMilli

  it('holds goods on a deposit and sells them on the last payment', async () => {
    expect((await demoRequest<Any>('GET', '/api/v1/layby-config')).minDepositPct).toBe(20)
    const before = await stockOf(prod.id)
    const items = [{ productId: prod.id, qtyMilli: 2000 }]
    await expect(demoRequest('POST', '/api/v1/laybys', { customerId, items, depositCents: 1 })).rejects.toThrow(/at least/)
    await expect(demoRequest('POST', '/api/v1/laybys', { items, depositCents: prod.priceCents })).rejects.toThrow(/customer/)

    const l = await demoRequest<Layby>('POST', '/api/v1/laybys', { customerId, items, depositCents: prod.priceCents, method: 'cash' })
    expect(l.number).toMatch(/^LB\d{5}$/)
    expect(l.status).toBe('OPEN')
    expect(l.paidCents).toBe(prod.priceCents)
    expect(l.balanceCents).toBe(l.totalCents - prod.priceCents)
    expect(await stockOf(prod.id)).toBe(before - 2000)

    // A lay-by price can't be used from the till.
    await expect(demoRequest('POST', '/api/v1/orders/checkout', { items, paymentMethod: 'layby' })).rejects.toThrow(/Lay-by screen/)
    await expect(demoRequest('POST', `/api/v1/laybys/${l.id}/complete`)).rejects.toThrow(/still owes/)
    await expect(demoRequest('POST', `/api/v1/laybys/${l.id}/payments`, { amountCents: l.balanceCents + 1 })).rejects.toThrow(/more than/)
    await expect(demoRequest('POST', `/api/v1/laybys/${l.id}/payments`, { amountCents: 100, method: 'mpesa', reference: 'bad' })).rejects.toThrow(/10 letters/)

    const done = await demoRequest<Layby>('POST', `/api/v1/laybys/${l.id}/payments`, { amountCents: l.balanceCents, method: 'mpesa', reference: 'QAB1234567' })
    expect(done.status).toBe('COMPLETED')
    expect(done.completeError).toBeUndefined()
    expect(done.orderNumber).not.toBe('')
    expect(done.items[0].heldMilli).toBe(0)
    // The stock left once: held at the deposit, sold at the end.
    expect(await stockOf(prod.id)).toBe(before - 2000)
    const order = await demoRequest<Any>('GET', `/api/v1/orders/${done.orderId}`)
    expect(order.status).toBe('PAID')
    expect(order.payments[0].method).toBe('layby')
    expect(order.totalCents).toBe(l.totalCents)
    // The same M-Pesa code can't be used twice.
    const l2 = await demoRequest<Layby>('POST', '/api/v1/laybys', { customerId, items: [{ productId: prod.id, qtyMilli: 1000 }], depositCents: Math.ceil(prod.priceCents / 2) })
    await expect(demoRequest('POST', `/api/v1/laybys/${l2.id}/payments`, { amountCents: 100, method: 'mpesa', reference: 'QAB1234567' })).rejects.toThrow(/already used/)
    await expect(demoRequest('POST', `/api/v1/laybys/${l.id}/payments`, { amountCents: 100 })).rejects.toThrow(/already collected/)
  })

  it('puts the goods back when a lay-by is cancelled', async () => {
    const before = await stockOf(prod.id)
    const l = await demoRequest<Layby>('POST', '/api/v1/laybys', { customerId, items: [{ productId: prod.id, qtyMilli: 1000 }], depositCents: Math.ceil(prod.priceCents / 2) })
    expect(await stockOf(prod.id)).toBe(before - 1000)
    await expect(demoRequest('POST', `/api/v1/laybys/${l.id}/cancel`, { refundCents: 0 })).rejects.toThrow(/reason/)
    await expect(demoRequest('POST', `/api/v1/laybys/${l.id}/cancel`, { reason: 'Changed mind', refundCents: l.paidCents + 1 })).rejects.toThrow(/refund/)
    const c = await demoRequest<Layby>('POST', `/api/v1/laybys/${l.id}/cancel`, { reason: 'Changed mind', refundCents: l.paidCents - 100 })
    expect(c.status).toBe('CANCELLED')
    expect(c.keptCents).toBe(100)
    expect(await stockOf(prod.id)).toBe(before)
    expect((await demoRequest<Layby[]>('GET', '/api/v1/laybys?status=CANCELLED')).map((x) => x.id)).toContain(l.id)
    expect(await demoRequest<Layby[]>('GET', '/api/v1/laybys?status=OPEN')).toHaveLength(0)
  })

  it('checks the deposit setting', async () => {
    await expect(demoRequest('PUT', '/api/v1/settings', { values: { layby_min_deposit_pct: '150' } })).rejects.toThrow(/0 to 99/)
    await demoRequest('PUT', '/api/v1/settings', { values: { layby_min_deposit_pct: '0' } })
    expect((await demoRequest<Any>('GET', '/api/v1/layby-config')).minDepositPct).toBe(0)
  })
})
