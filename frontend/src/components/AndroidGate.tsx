// AndroidGate — the phone-till front door. Mounted before everything else
// in the APK: first launch asks "This phone is the till" vs "Connect to a
// till on this WiFi"; in standalone mode it waits for the bundled Go till
// (TillService) to answer its health check, shows a clear error with
// "Send logs" if it cannot start, and offers battery-killer help once.
// Outside the APK it renders nothing.

import { useEffect, useRef, useState, type ReactElement } from 'react'
import { Smartphone, Wifi, AlertTriangle, RotateCw, Send, BatteryWarning } from 'lucide-react'
import { serverUrl, setServerUrl } from '../lib/api'
import { LedgerTill, isAndroidApp, oemBatteryTips, installAndroidShareShim, type TillState } from '../lib/androidTill'

const BATTERY_ASKED = 'ledgerpos_battery_asked'

const shell = 'min-h-screen bg-shell flex items-center justify-center p-6'
const card = 'w-full max-w-md space-y-4 bg-surface border-2 border-line rounded-card p-6 shadow-card'
const btn = 'w-full min-h-12 rounded-input font-black inline-flex items-center justify-center gap-2'

export function useAndroidGate(): ReactElement | null {
  const [st, setSt] = useState<TillState | null>(null)
  const [batteryDone, setBatteryDone] = useState(() => {
    try { return localStorage.getItem(BATTERY_ASKED) === '1' } catch { return true }
  })
  const wasBlocked = useRef(false)
  const app = isAndroidApp()

  useEffect(() => {
    if (!app) return
    installAndroidShareShim()
    let alive = true
    let timer = 0
    const poll = async () => {
      try {
        const s = await LedgerTill.getState()
        if (!alive) return
        setSt(s)
        if (s.mode === 'standalone' && s.state === 'ready') {
          if (s.url && serverUrl() !== s.url) {
            setServerUrl(s.url) // api.ts reads the base at load → reload once
            window.location.reload()
            return
          }
          if (wasBlocked.current) { window.location.reload(); return }
          return // ready: stop polling
        }
        if (s.mode === 'standalone') wasBlocked.current = true
        if (s.mode !== 'terminal') timer = window.setTimeout(poll, 500)
      } catch {
        if (alive) timer = window.setTimeout(poll, 1000)
      }
    }
    poll()
    return () => { alive = false; window.clearTimeout(timer) }
  }, [app])

  if (!app) return null
  if (!st) return <Starting text="Opening LedgerPOS…" />

  if (st.mode === 'unset') {
    return <ModeChooser onPick={async (mode) => { setSt(await LedgerTill.setMode({ mode })); if (mode === 'terminal') window.location.reload() }} />
  }
  if (st.mode !== 'standalone') return null

  if (st.state === 'failed' || (st.state === 'crashed' && st.restarts >= 3)) return <TillError st={st} />
  if (st.state !== 'ready') {
    return <Starting text={st.restarts > 0 ? `Restarting the till (attempt ${st.restarts})…` : 'Starting the till on this phone…'} sub="The first start can take up to a minute on older phones." />
  }
  if (st.batteryOptimized && !batteryDone) {
    return <BatteryHelp manufacturer={st.manufacturer} onDone={() => { try { localStorage.setItem(BATTERY_ASKED, '1') } catch { /* noop */ } setBatteryDone(true) }} />
  }
  return null
}

function Starting({ text, sub }: { text: string; sub?: string }) {
  return (
    <div className={shell} role="status" aria-live="polite">
      <div className="text-center space-y-3">
        <div className="mx-auto w-10 h-10 border-4 border-line border-t-brand rounded-full animate-spin" aria-hidden />
        <p className="font-black text-ink">{text}</p>
        {sub && <p className="text-[12.5px] text-ink-muted max-w-xs">{sub}</p>}
      </div>
    </div>
  )
}

function ModeChooser({ onPick }: { onPick: (m: 'standalone' | 'terminal') => void }) {
  return (
    <div className={shell}>
      <div className={card}>
        <h1 className="font-black text-ink text-lg">How will you use this phone?</h1>
        <button type="button" onClick={() => onPick('standalone')} className={`${btn} bg-brand text-brand-ink flex-col py-3`}>
          <span className="inline-flex items-center gap-2"><Smartphone size={18} aria-hidden /> This phone is the till</span>
          <span className="text-[12px] font-semibold opacity-90">Sell, keep stock and work offline right here. Syncs with your other tills.</span>
        </button>
        <button type="button" onClick={() => onPick('terminal')} className={`${btn} border-2 border-line-strong text-ink flex-col py-3`}>
          <span className="inline-flex items-center gap-2"><Wifi size={18} aria-hidden /> Connect to a till on this WiFi</span>
          <span className="text-[12px] font-semibold text-ink-muted">A computer in the shop already runs LedgerPOS.</span>
        </button>
        <p className="text-[12px] text-ink-muted">You can change this later in Settings → System.</p>
      </div>
    </div>
  )
}

function TillError({ st }: { st: TillState }) {
  return (
    <div className={shell}>
      <div className={card}>
        <div role="alert" className="flex items-start gap-2 bg-pending-bg border border-pending-text/30 rounded-input p-3 text-[13px] text-pending-text font-semibold">
          <AlertTriangle size={16} className="shrink-0 mt-0.5" aria-hidden />
          <span>The till could not start on this phone. Your sales data is safe on the phone.</span>
        </div>
        {st.error && <p className="text-[12px] text-ink-muted break-words font-mono">{st.error}</p>}
        <button type="button" onClick={() => LedgerTill.start()} className={`${btn} bg-brand text-brand-ink`}>
          <RotateCw size={16} aria-hidden /> Try again
        </button>
        <button type="button" onClick={() => LedgerTill.shareLogs()} className={`${btn} border-2 border-line-strong text-ink`}>
          <Send size={16} aria-hidden /> Send logs to support
        </button>
        <p className="text-[12px] text-ink-muted">Phone: {st.manufacturer} ({st.abi}). Restarting the phone often helps.</p>
      </div>
    </div>
  )
}

export function BatteryHelp({ manufacturer, onDone }: { manufacturer: string; onDone: () => void }) {
  return (
    <div className={shell}>
      <div className={card}>
        <div className="flex items-center gap-2">
          <BatteryWarning size={20} className="text-brand" aria-hidden />
          <h1 className="font-black text-ink text-lg">Keep the till running</h1>
        </div>
        <p className="text-[13px] text-ink">
          Android may close LedgerPOS to save battery. Then sales stop syncing and the till takes time to reopen. Allow it to run in the background:
        </p>
        <button type="button" onClick={async () => { await LedgerTill.requestIgnoreBatteryOptimizations(); onDone() }} className={`${btn} bg-brand text-brand-ink`}>
          Allow background running
        </button>
        <ol className="list-decimal pl-5 space-y-1 text-[12.5px] text-ink-muted">
          {oemBatteryTips(manufacturer).map((t) => <li key={t}>{t}</li>)}
        </ol>
        <button type="button" onClick={onDone} className="w-full text-[12px] text-ink-muted underline">Later</button>
      </div>
    </div>
  )
}
