// PrinterPanel — Settings → Printer (v1.17).
//
// Before: one box asking for an address like tcp://192.168.1.200:9100,
// with a Linux example that Windows refused, and USB printers installed
// in Windows could not be used at all. Now the owner presses Find
// printers, sees every printer this till can reach in plain words (USB
// printers installed in Windows, Bluetooth and cable ports, network
// printers on the shop WiFi), tries one with Test, and picks it with Use
// this. Typing an address stays, folded away, for the rare odd setup.

import { useEffect, useState } from 'react'
import { Bluetooth, Cable, CircleCheck, Network, Printer, RefreshCw, Usb } from 'lucide-react'
import { api } from '../lib/api'
import { errText } from '../lib/errors'
import { fmtDateTime } from '../lib/when'
import { toast } from '../stores/toasts'
import { Button, Field, Input, Select, Spinner } from './ui'

export interface FoundPrinter {
  target: string
  name: string
  how: 'usb' | 'network' | 'port'
  detail: string
  receipt: boolean
  bluetooth?: boolean
}

export interface PrinterSummary {
  target: string
  name: string
  ready: boolean
  borrowed: boolean
  lastStatus: string
  lastAt: string
  lastError: string
  lastOrderNumber: string
  waiting: number
}

const BAUDS = ['9600', '19200', '38400', '57600', '115200']

function isPort(target: string) {
  return /^serial:\/\//.test(target) || /^file:\/\/COM/i.test(target)
}

function withBaud(target: string, baud: string) {
  const m = /^serial:\/\/([^?]+)/.exec(target) || /^file:\/\/(COM\d+)$/i.exec(target)
  return m ? `serial://${m[1].toUpperCase()}?baud=${baud}` : target
}

function baudOf(target: string) {
  return /baud=(\d+)/.exec(target)?.[1] || '9600'
}

function HowIcon({ p }: { p: FoundPrinter }) {
  if (p.bluetooth) return <Bluetooth size={18} aria-hidden />
  if (p.how === 'network') return <Network size={18} aria-hidden />
  if (p.how === 'port') return <Cable size={18} aria-hidden />
  return <Usb size={18} aria-hidden />
}

export function PrinterPanel({
  values,
  set,
  saveKeys,
}: {
  values: Record<string, string>
  set: (k: string, v: string) => void
  saveKeys: (kv: Record<string, string>) => Promise<boolean>
}) {
  const [summary, setSummary] = useState<PrinterSummary | null>(null)
  const [found, setFound] = useState<FoundPrinter[] | null>(null)
  const [finding, setFinding] = useState(false)
  const [testing, setTesting] = useState('')
  const [kicking, setKicking] = useState(false)
  const current = values.printer_target ?? ''

  const loadSummary = () => api.get<PrinterSummary>('/api/v1/printer/status').then(setSummary).catch(() => setSummary(null))
  useEffect(() => { void loadSummary() }, [current])

  const find = async () => {
    setFinding(true)
    try {
      const r = await api.get<{ printers: FoundPrinter[] }>('/api/v1/printers/find')
      setFound(r.printers ?? [])
    } catch (e) {
      toast.error("Couldn't look for printers", errText(e))
      setFound([])
    } finally {
      setFinding(false)
    }
  }

  const test = async (target?: string) => {
    const key = target ?? 'current'
    setTesting(key)
    try {
      await api.post('/api/v1/settings/test-print', target ? { target } : {})
      toast.success('Test page sent', 'If it printed, this printer works.')
    } catch (e) {
      toast.error("The test page didn't print", errText(e))
    } finally {
      setTesting('')
      void loadSummary()
    }
  }

  const use = async (p: FoundPrinter) => {
    if (await saveKeys({ printer_target: p.target })) {
      toast.success('Receipt printer chosen', p.name)
      void loadSummary()
    }
  }

  const kick = async () => {
    setKicking(true)
    try {
      await api.post('/api/v1/printer/kick')
      toast.success('Cash drawer opened')
    } catch (e) {
      toast.error("The cash drawer didn't open", errText(e))
    } finally {
      setKicking(false)
    }
  }

  const lastLine = () => {
    if (!summary?.ready) return null
    if (summary.waiting > 0) return { ok: true, text: `${summary.waiting} receipt${summary.waiting === 1 ? '' : 's'} waiting to print.` }
    if (!summary.lastStatus) return { ok: true, text: 'No receipts printed yet.' }
    if (summary.lastStatus === 'printed') return { ok: true, text: `Last receipt printed ${fmtDateTime(summary.lastAt)}.` }
    return { ok: false, text: `Last receipt (${summary.lastOrderNumber}) didn't print. ${summary.lastError}` }
  }
  const last = lastLine()

  return (
    <div className="px-4 pb-4 sm:px-5 space-y-4">
      <section className="rounded-input border border-line bg-surface-muted p-4 space-y-3" aria-label="Receipt printer">
        <div className="flex items-start gap-3">
          <span className={`mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full ${summary?.ready ? 'bg-paid-bg text-paid-text' : 'bg-surface border border-line text-ink-muted'}`} aria-hidden>
            <Printer size={18} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-semibold text-ink-muted">Receipt printer</p>
            <p className="text-lg font-semibold text-ink break-words" data-testid="printer-name">
              {summary?.ready ? summary.name : !current ? 'No printer chosen yet' : summary ? summary.name : 'Checking…'}
            </p>
            {summary?.borrowed && <p className="text-sm text-ink-muted">This shop uses the till's main printer.</p>}
            {last && (
              <p className={`text-sm mt-1 ${last.ok ? 'text-ink-muted' : 'text-danger-text font-semibold'}`} role="status">{last.text}</p>
            )}
            {!current && !summary?.ready && (
              <p className="text-sm text-ink-muted mt-1">Press Find printers, then pick yours. Without a printer, receipts go on WhatsApp or the print window.</p>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" onClick={() => void find()} disabled={finding}>
            {finding ? <Spinner className="border-t-brand-ink" /> : <RefreshCw size={15} strokeWidth={2.5} aria-hidden />}
            {finding ? 'Looking for printers…' : 'Find printers'}
          </Button>
          <Button variant="secondary" onClick={() => void test()} disabled={!summary?.ready || !!testing}>
            <Printer size={15} strokeWidth={2.5} aria-hidden />
            {testing === 'current' ? 'Printing…' : 'Print a test page'}
          </Button>
          <Button variant="secondary" onClick={() => void kick()} disabled={!summary?.ready || kicking}>
            {kicking ? 'Opening…' : 'Open the cash drawer'}
          </Button>
        </div>
      </section>

      {found !== null && (
        <section aria-label="Printers found" className="space-y-2">
          <h3 className="text-sm font-semibold text-ink">
            {finding ? 'Looking…' : found.length === 0 ? 'No printers found' : `${found.length} printer${found.length === 1 ? '' : 's'} found`}
          </h3>
          {!finding && found.length === 0 && (
            <p className="text-sm text-ink-muted">
              Check the printer is switched on and plugged in, or on the same WiFi as this till. A USB printer needs its
              Windows driver installed first (it comes on the printer's CD or the maker's website). Then press Find printers again.
            </p>
          )}
          <ul className="divide-y divide-line rounded-input border border-line bg-surface">
            {found.map((p) => {
              const chosen = p.target === current
              return (
                <li key={p.target} className="flex flex-wrap items-center gap-3 px-3 py-2.5" data-testid="found-printer">
                  <span className="text-ink-muted"><HowIcon p={p} /></span>
                  <div className="min-w-0 flex-1">
                    <p className="font-semibold text-ink break-words">
                      {p.name}
                      {p.receipt && !chosen && <span className="ml-2 rounded-full bg-paid-bg px-2 py-0.5 text-xs font-semibold text-paid-text">Receipt printer</span>}
                    </p>
                    <p className="text-sm text-ink-muted">{p.detail}</p>
                  </div>
                  <Button size="sm" variant="secondary" disabled={!!testing} onClick={() => void test(p.target)}>
                    {testing === p.target ? 'Printing…' : 'Test'}
                  </Button>
                  {chosen ? (
                    <span className="inline-flex items-center gap-1 text-sm font-semibold text-paid-text"><CircleCheck size={16} aria-hidden /> In use</span>
                  ) : (
                    <Button size="sm" variant="primary" onClick={() => void use(p)}>Use this</Button>
                  )}
                </li>
              )
            })}
          </ul>
        </section>
      )}

      <div className="grid sm:grid-cols-2 gap-3">
        <Field label="Paper width">
          <Select value={values.printer_width ?? '80'} onChange={(e) => set('printer_width', e.target.value)}>
            <option value="80">80 mm (wide roll)</option>
            <option value="58">58 mm (narrow roll)</option>
          </Select>
        </Field>
        {isPort(current) && (
          <Field label="Port speed" hint="9600 suits most printers. Change it only if the test page prints strange letters.">
            <Select value={baudOf(current)} onChange={(e) => set('printer_target', withBaud(current, e.target.value))}>
              {BAUDS.map((b) => <option key={b} value={b}>{b}</option>)}
            </Select>
          </Field>
        )}
        <Field label="KRA QR code" hint="If the QR prints blank or as garbage, switch this">
          <Select value={values.printer_qr_mode ?? 'image'} onChange={(e) => set('printer_qr_mode', e.target.value)}>
            <option value="image">As a picture (works on any printer)</option>
            <option value="native">Printer's own QR (sharper, newer printers)</option>
          </Select>
        </Field>
      </div>

      <div className="space-y-1">
        {([
          ['auto_print_receipts', 'Print a receipt after every sale'],
          ['drawer_on_cash', 'Open the cash drawer when a sale takes cash'],
          ['receipt_logo', 'Print the shop logo on receipts (when a logo is uploaded)'],
          ['printer_auto_find', 'If the network printer gets a new address, find it again by itself'],
        ] as const).map(([key, label]) => (
          <label key={key} className="flex items-center gap-2 min-h-11 text-sm font-semibold text-ink">
            <input
              type="checkbox"
              checked={(values[key] ?? 'true') === 'true'}
              onChange={(e) => set(key, String(e.target.checked))}
              className="w-5 h-5 accent-brand"
            />
            {label}
          </label>
        ))}
      </div>

      <details className="rounded-input border border-line px-3 py-2">
        <summary className="min-h-9 flex items-center text-sm font-semibold text-ink cursor-pointer">Type the printer address yourself</summary>
        <div className="pt-2 pb-1 space-y-2">
          <p className="text-sm text-ink-muted">
            Only needed when Find printers can't see it. For a network printer type its address, like 192.168.1.200.
            Then press Save changes.
          </p>
          <Field label="Printer address">
            <div className="flex gap-2">
              <Input value={current} onChange={(e) => set('printer_target', e.target.value)} placeholder="192.168.1.200" />
              <Button variant="secondary" onClick={() => void test(current.trim())} disabled={!current.trim() || !!testing} title="Prints a test page on the address typed here, before saving">
                {testing === current.trim() && current.trim() ? 'Printing…' : 'Test this address'}
              </Button>
            </div>
          </Field>
        </div>
      </details>
    </div>
  )
}
