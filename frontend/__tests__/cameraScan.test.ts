// Item 13 (v1.15): camera barcode scanning on phone tills.
import { describe, expect, it } from 'vitest'
import { cameraErrorText, cameraScanSupported, createScanGate, pickFormats } from '../src/lib/cameraScan'

const fakeWin = (over: Record<string, unknown> = {}) => ({
  isSecureContext: true,
  navigator: { mediaDevices: { getUserMedia: () => Promise.resolve({}) } },
  BarcodeDetector: function BarcodeDetector() {},
  ...over,
})

describe('camera scanning shows only where it can work', () => {
  it('needs a secure page, a camera and a barcode detector', () => {
    expect(cameraScanSupported(fakeWin())).toBe(true)
    expect(cameraScanSupported(fakeWin({ isSecureContext: false }))).toBe(false) // http on the shop Wi-Fi
    expect(cameraScanSupported(fakeWin({ BarcodeDetector: undefined }))).toBe(false) // iPhone, most desktops
    expect(cameraScanSupported(fakeWin({ navigator: {} }))).toBe(false)
    expect(cameraScanSupported(undefined)).toBe(false)
  })
  it('asks only for formats the device reads, and falls back to all', async () => {
    const C: any = function () {}
    C.getSupportedFormats = async () => ['qr_code', 'ean_13', 'aztec']
    expect(await pickFormats(C)).toEqual(['ean_13', 'qr_code'])
    const D: any = function () {}
    D.getSupportedFormats = async () => { throw new Error('x') }
    expect((await pickFormats(D)).length).toBeGreaterThan(4)
  })
})

describe('one item in view adds once', () => {
  it('holds back repeats of the same code, lets a new code through', () => {
    let t = 0
    const gate = createScanGate(1500, () => t)
    expect(gate(' 5012345678900 ')).toBe('5012345678900')
    t = 200; expect(gate('5012345678900')).toBe('')
    t = 1400; expect(gate('5012345678900')).toBe('') // still in view
    t = 1600; expect(gate('4006381333931')).toBe('4006381333931')
    t = 3500; expect(gate('5012345678900')).toBe('5012345678900') // scanned again on purpose
    expect(gate('ab')).toBe('')
  })
  it('explains a refused camera in plain words', () => {
    expect(cameraErrorText({ name: 'NotAllowedError' })).toMatch(/permission/)
    expect(cameraErrorText({ name: 'NotFoundError' })).toMatch(/no camera/)
    expect(cameraErrorText(new Error('x'))).toMatch(/could not start/)
  })
})
