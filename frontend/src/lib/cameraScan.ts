// Camera barcode scanning for phone tills (v1.15, item 13).
//
// Phone tills have no handheld scanner, so the till can read barcodes with
// the phone's own camera. It uses the browser's BarcodeDetector (built on
// the same Google barcode engine as ML Kit on Android, and present in the
// Android WebView the LedgerPOS app runs in) with getUserMedia, so no
// extra plugin ships. Where the detector is missing (most desktop
// browsers, iPhone) the button simply does not show.
//
// The flow follows medusa-pos-starter's scan screen (MIT): keep the camera
// open, add each new code, and ignore the same code for a moment so one
// item held in view is not added ten times.

/** Formats a shop meets: retail EAN/UPC, scale labels (EAN-13), and
 *  the Code 128 / QR codes some suppliers print. */
export const CAMERA_FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf', 'qr_code'] as const

type DetectorCtor = {
  new (opts?: { formats?: string[] }): { detect(src: CanvasImageSource): Promise<Array<{ rawValue: string }>> }
  getSupportedFormats?: () => Promise<string[]>
}

export function barcodeDetectorCtor(w: any = globalThis): DetectorCtor | null {
  const c = w?.BarcodeDetector
  return typeof c === 'function' ? (c as DetectorCtor) : null
}

/** True when this device can scan with its camera: a secure page (the
 *  app, localhost or https), a camera API and a barcode detector. */
export function cameraScanSupported(w: any = globalThis): boolean {
  return !!(w?.isSecureContext && w?.navigator?.mediaDevices?.getUserMedia && barcodeDetectorCtor(w))
}

/** The formats to ask for: ours, narrowed to what the device reads. */
export async function pickFormats(ctor: DetectorCtor): Promise<string[]> {
  try {
    const have = ctor.getSupportedFormats ? await ctor.getSupportedFormats() : []
    const both = CAMERA_FORMATS.filter((f) => have.includes(f))
    return both.length > 0 ? both : [...CAMERA_FORMATS]
  } catch {
    return [...CAMERA_FORMATS]
  }
}

/** Drops repeats: the same code within `gapMs` of its last sighting is
 *  ignored, so an item resting in view adds once. A different code always
 *  passes. Returns the cleaned code, or '' to ignore. */
export function createScanGate(gapMs = 1500, now: () => number = Date.now) {
  let last = ''
  let at = 0
  return (raw: string): string => {
    const code = String(raw ?? '').trim()
    if (code.length < 3 || code.length > 64) return ''
    const t = now()
    if (code === last && t - at < gapMs) {
      at = t // still in view: keep holding it back
      return ''
    }
    last = code
    at = t
    return code
  }
}

/** Plain words for a camera that would not open. */
export function cameraErrorText(e: unknown): string {
  const name = (e as { name?: string })?.name || ''
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Camera permission was refused. Allow the camera for LedgerPOS in the phone settings, then try again.'
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'This device has no camera LedgerPOS can use.'
  if (name === 'NotReadableError') return 'Another app is using the camera. Close it and try again.'
  return 'The camera could not start.'
}
