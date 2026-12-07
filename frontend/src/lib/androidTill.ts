// Android phone-till bridge (native TillPlugin, see
// android/app/src/main/java/app/ledgerpos/android/TillPlugin.java).
// Everything here is a no-op outside the APK.

import { Capacitor, registerPlugin } from '@capacitor/core'

export type TillMode = 'unset' | 'standalone' | 'terminal'
export type TillRunState = 'stopped' | 'starting' | 'ready' | 'crashed' | 'failed'

export interface TillState {
  mode: TillMode
  state: TillRunState
  error: string
  restarts: number
  url: string
  lan: boolean
  startOnBoot: boolean
  btPrinter: string | null
  bridgeTarget: string
  abi: string
  manufacturer: string
  batteryOptimized: boolean
}

export interface LedgerTillPlugin {
  getState(): Promise<TillState>
  setMode(o: { mode: 'standalone' | 'terminal' }): Promise<TillState>
  start(): Promise<void>
  restart(): Promise<void>
  setOptions(o: { lan?: boolean; startOnBoot?: boolean; btPrinter?: string | null }): Promise<TillState>
  shareLogs(): Promise<void>
  requestIgnoreBatteryOptimizations(): Promise<void>
  openAppSettings(): Promise<void>
  listPairedPrinters(): Promise<{ devices: { name: string; address: string }[]; enabled: boolean }>
  printBluetooth(o: { data: string; address?: string }): Promise<void>
  share(o: { text?: string; data?: string; mime?: string; filename?: string; phone?: string }): Promise<{ app: string }>
}

export const LedgerTill = registerPlugin<LedgerTillPlugin>('LedgerTill')

export function isAndroidApp(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
  } catch {
    return false
  }
}

/** OEM battery-killer guidance (dontkillmyapp.com-style), keyed by Build.MANUFACTURER. */
export function oemBatteryTips(manufacturer: string): string[] {
  const m = (manufacturer || '').toLowerCase()
  const common = [
    'Settings → Apps → LedgerPOS → Battery → choose "Unrestricted" (or "Don\'t optimise").',
    'Do not swipe LedgerPOS away from the recent-apps list; the notification "LedgerPOS till is running" must stay.',
  ]
  if (/tecno|infinix|itel|transsion/.test(m)) {
    return [
      'Phone Master app → Boost/Power saving → turn OFF auto-clean for LedgerPOS (add it to the whitelist).',
      'Settings → Apps → Auto-start (or "App launch") → allow LedgerPOS to auto-start and run in background.',
      'Settings → Battery → Power saving: keep it OFF during trading hours, or add LedgerPOS to "Apps not optimised".',
      'Recent apps: pull down on the LedgerPOS card to lock it.',
      ...common,
    ]
  }
  if (/samsung/.test(m)) {
    return [
      'Settings → Battery → Background usage limits → remove LedgerPOS from "Sleeping/Deep sleeping apps" and add it to "Never sleeping apps".',
      'Turn OFF "Put unused apps to sleep".',
      ...common,
    ]
  }
  if (/xiaomi|redmi|poco/.test(m)) {
    return ['Settings → Apps → LedgerPOS → Autostart ON; Battery saver → No restrictions.', 'Recent apps: long-press LedgerPOS → lock.', ...common]
  }
  if (/oppo|realme|vivo|oneplus/.test(m)) {
    return ['Settings → Battery → App battery management → LedgerPOS → allow background activity and auto-launch.', 'Recent apps: lock the LedgerPOS card.', ...common]
  }
  if (/huawei|honor/.test(m)) {
    return ['Settings → Battery → App launch → LedgerPOS → Manage manually: Auto-launch, Secondary launch and Run in background ON.', ...common]
  }
  return common
}

async function blobToBase64(b: Blob): Promise<string> {
  const buf = new Uint8Array(await b.arrayBuffer())
  let s = ''
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000))
  return btoa(s)
}

/**
 * Android System WebView has no Web Share API. Polyfill navigator.share /
 * canShare with native ACTION_SEND so the existing receipt-share flow
 * (receipt image → WhatsApp/any app) works unchanged.
 */
export function installAndroidShareShim(): void {
  if (!isAndroidApp() || typeof navigator === 'undefined') return
  const nav = navigator as Navigator & { share?: unknown; canShare?: unknown }
  if (typeof nav.share === 'function') return
  Object.defineProperty(nav, 'canShare', { configurable: true, value: () => true })
  Object.defineProperty(nav, 'share', {
    configurable: true,
    value: async (d: ShareData) => {
      const f = d.files && d.files[0]
      await LedgerTill.share({
        text: [d.text, d.url].filter(Boolean).join('\n'),
        data: f ? await blobToBase64(f) : undefined,
        mime: f?.type || undefined,
        filename: f?.name || undefined,
      })
    },
  })
}
