import { describe, expect, it } from 'vitest'
import { taxFromInclusive, taxFromExclusive, redeemValueCents } from './money'

// GOLDEN FIXTURES — cross-language contract with internal/money/tax_test.go
// (the Go canonical helper). Both tables MUST stay identical (same inputs,
// same expected cents). Kenya default 16% VAT; fixtures include classic
// rounding edges (.5 boundaries, repeating fractions, zero, tiny, large).
// NOTE: this suite runs in the Node demo (jsdom) and in the browser demo
// build — Math.round on positive halves behaves identically in both.
describe('VAT golden fixtures (must match internal/money/tax_test.go)', () => {
  const rows: [number, number, number, number][] = [
    // [amount, percent, inclusiveTax, exclusiveTax]
    [0, 16, 0, 0],
    [1, 16, 0, 0],
    [10000, 16, 1379, 1600], // KES 100.00
    [11600, 16, 1600, 1856], // the canonical KES 116 sale
    [100000, 16, 13793, 16000], // KES 1,000.00
    [99999, 16, 13793, 16000], // rounding down on the inclusive side
    [999999, 16, 137931, 160000],
    [625, 16, 86, 100], // .5 boundary behavior
    [3125, 16, 431, 500],
    [5, 16, 1, 1],
    [500000, 0, 0, 0], // zero-rate
    [12345, 8, 914, 988], // 8% reduced rate
    [50000, 18, 7627, 9000], // 18%
    [100000, 16.5, 14163, 16500], // fractional percent
  ]
  it.each(rows)('taxFromInclusive(%d, %v) = %d / taxFromExclusive = %d', (amount, pct, inc, exc) => {
    expect(taxFromInclusive(amount, pct)).toBe(inc)
    expect(taxFromExclusive(amount, pct)).toBe(exc)
  })
})

describe('loyalty redemption mirrors services.Checkout (M7)', () => {
  it('uses the shop point value, not a hardcoded 100 cents', () => {
    expect(redeemValueCents(10, 100000, 500, 50)).toBe(5000)
  })
  it('caps at the shop max percent and trims to whole points', () => {
    // total 10,000 cents, 30% cap = 3,000; points worth 700 → 4 whole points = 2,800
    expect(redeemValueCents(100, 10000, 700, 30)).toBe(2800)
  })
  it('falls back to server defaults for bad settings', () => {
    expect(redeemValueCents(10, 100000, -1, 200)).toBe(1000)
    expect(redeemValueCents(0, 100000, 100, 50)).toBe(0)
  })
})

describe('quickCashAmounts (v1.16)', () => {
  it('offers the exact amount then notes above the total, never below it', async () => {
    const { quickCashAmounts } = await import('./money')
    expect(quickCashAmounts(155000)).toEqual([155000, 160000, 200000, 500000, 1000000])
    for (const t of [155000, 70000, 1234567, 100000]) {
      const q = quickCashAmounts(t)
      expect(q[0]).toBe(t)
      expect(q.slice(1).every((v) => v > t)).toBe(true)
    }
    expect(quickCashAmounts(100000)).toEqual([100000, 110000, 120000, 150000, 200000])
  })
})
