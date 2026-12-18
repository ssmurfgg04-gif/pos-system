import { describe, expect, it } from 'vitest'
import { kraDate } from './kraDate'

describe('kraDate', () => {
  it('reads KRA day and timestamp forms', () => {
    expect(kraDate('20261215')).toBe('15 Dec 2026')
    expect(kraDate('20261217090500')).toBe('17 Dec 2026, 09:05')
  })
  it('leaves anything else as it came', () => {
    expect(kraDate('')).toBe('')
    expect(kraDate('2026-12-15')).toBe('2026-12-15')
    expect(kraDate('20261315')).toBe('20261315')
    expect(kraDate(undefined)).toBe('')
  })
})
