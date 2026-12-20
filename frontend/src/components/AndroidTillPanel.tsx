// Settings → System on the Android app: till mode, LAN serving, start on
// boot, Bluetooth receipt printer, battery help, logs. Renders nothing
// outside the APK.

import { useEffect, useState } from 'react'
import { LedgerTill, isAndroidApp, oemBatteryTips, type TillState } from '../lib/androidTill'
import { askConfirm } from '../stores/dialogs'

export function AndroidTillPanel() {
  const [st, setSt] = useState<TillState | null>(null)
  const [printers, setPrinters] = useState<{ name: string; address: string }[] | null>(null)
  const [msg, setMsg] = useState('')
  useEffect(() => {
    if (isAndroidApp()) LedgerTill.getState().then(setSt).catch(() => {})
  }, [])
  if (!isAndroidApp() || !st) return null
  const standalone = st.mode === 'standalone'
  const row = 'flex items-center justify-between gap-3 py-2 border-b border-line text-[13px]'
  const b = 'px-3 min-h-10 rounded-input border-2 border-line-strong font-bold text-[12.5px]'

  return (
    <div className="px-4 pb-4 sm:px-5 space-y-1">
      <h3 className="font-black text-ink pt-2">This phone</h3>
      <div className={row}>
        <span>{standalone ? 'This phone is the till' : 'Connected to a till on the WiFi'}</span>
        <button className={b} type="button" onClick={async () => {
          if (!(await askConfirm(standalone
            ? { title: 'Use a till on the WiFi?', body: 'This phone will connect to a till on the WiFi. Sales already on this phone stay on it.', confirmLabel: 'Switch' }
            : { title: 'Make this phone the till?', body: 'This phone will run the till itself.', confirmLabel: 'Make it the till' }))) return
          await LedgerTill.setMode({ mode: standalone ? 'terminal' : 'standalone' })
          localStorage.removeItem('ledgerpos_server_url')
          window.location.reload()
        }}>Change</button>
      </div>
      {standalone && (
        <>
          <label className={row}>
            <span>Let other devices on the WiFi use this till<br /><span className="text-ink-muted text-[12px]">Off by default. Restarts the till.</span></span>
            <input type="checkbox" checked={st.lan} onChange={async (e) => { setSt(await LedgerTill.setOptions({ lan: e.target.checked })); await LedgerTill.restart() }} />
          </label>
          <label className={row}>
            <span>Start the till when the phone turns on</span>
            <input type="checkbox" checked={st.startOnBoot} onChange={async (e) => setSt(await LedgerTill.setOptions({ startOnBoot: e.target.checked }))} />
          </label>
          <div className={row}>
            <span>Bluetooth receipt printer<br /><span className="text-ink-muted text-[12px]">{st.btPrinter ? `${st.btPrinter} — set Printer target to ${st.bridgeTarget}` : 'Pair it in Android Bluetooth settings first'}</span></span>
            <button className={b} type="button" onClick={async () => {
              try { const r = await LedgerTill.listPairedPrinters(); setPrinters(r.devices); if (!r.enabled) setMsg('Turn Bluetooth on first.') } catch (e) { setMsg(String(e)) }
            }}>Choose</button>
          </div>
          {printers && printers.map((p) => (
            <button key={p.address} type="button" className="block w-full text-left py-2 text-[13px] underline" onClick={async () => {
              setSt(await LedgerTill.setOptions({ btPrinter: p.address }))
              setPrinters(null)
              setMsg(`Printer saved. In Printer settings set the target to ${st.bridgeTarget}, save, then Test print.`)
              await LedgerTill.restart()
            }}>{p.name || p.address} ({p.address})</button>
          ))}
          <div className={row}>
            <span>Battery: {st.batteryOptimized ? 'Android may stop the till' : 'allowed to run in background'}</span>
            <button className={b} type="button" onClick={() => LedgerTill.requestIgnoreBatteryOptimizations()}>Fix</button>
          </div>
          <details className="py-2 text-[12.5px] text-ink-muted">
            <summary className="cursor-pointer font-bold text-ink">Till keeps closing? Steps for {st.manufacturer}</summary>
            <ol className="list-decimal pl-5 space-y-1 pt-1">{oemBatteryTips(st.manufacturer).map((t) => <li key={t}>{t}</li>)}</ol>
            <button className="underline pt-1" type="button" onClick={() => LedgerTill.openAppSettings()}>Open app settings</button>
          </details>
          <div className={row}>
            <span>Till logs</span>
            <button className={b} type="button" onClick={() => LedgerTill.shareLogs()}>Send logs</button>
          </div>
        </>
      )}
      {msg && <p role="status" className="text-[12.5px] text-ink pt-2">{msg}</p>}
    </div>
  )
}
