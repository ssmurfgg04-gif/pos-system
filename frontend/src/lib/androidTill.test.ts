import { describe, expect, it } from 'vitest'
import { isAndroidApp, oemBatteryTips } from './androidTill'

describe('androidTill', () => {
  it('is not the Android app in tests/browsers', () => {
    expect(isAndroidApp()).toBe(false)
  })
  it('gives Transsion-specific battery tips (Tecno/Infinix/itel)', () => {
    for (const m of ['TECNO', 'Infinix', 'itel']) {
      expect(oemBatteryTips(m).join(' ')).toMatch(/Phone Master/)
    }
  })
  it('gives Samsung tips and a generic fallback', () => {
    expect(oemBatteryTips('samsung').join(' ')).toMatch(/Never sleeping/)
    expect(oemBatteryTips('Nokia').length).toBeGreaterThan(0)
  })
})
