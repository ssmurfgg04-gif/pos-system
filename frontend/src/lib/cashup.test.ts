import { describe, expect, it } from 'vitest'
import { cleanCounts, countTotalCents } from './cashup'

describe('cash-up count', () => {
  it('adds notes and coins in cents', () => {
    expect(countTotalCents({ '1000': 3, '50': 2, '1': 7 })).toBe(310_700)
  })
  it('ignores blanks, negatives and fractions', () => {
    expect(countTotalCents({ '1000': -2, '500': 1.9, '20': Number.NaN })).toBe(50_000)
  })
  it('keeps only counted denominations', () => {
    expect(cleanCounts({ '1000': 0, '200': 4, '7': 3 })).toEqual({ '200': 4 })
  })
})
