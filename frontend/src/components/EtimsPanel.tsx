import { VAT_CHOICES } from '../lib/vat'
// EtimsPanel — v1.10 Settings → eTIMS. Connect the shop's KRA eTIMS OSCU
// device (through LedgerPOS Cloud), pick the defaults every product falls
// back to, and watch the send queue. Sales are signed in the background;
// checkout never waits on KRA.
import { useEffect, useState } from 'react'
import { api, EtimsClass, EtimsStatus, KraReadiness } from '../lib/api'
import { Button, Field, Input, Select, Spinner, StatusPill } from './ui'
import { toast } from '../stores/toasts'
import { ReceiptText, RotateCcw, Search } from 'lucide-react'
import { EtimsNotices } from './EtimsPurchases'
import { errText, plainError } from '../lib/errors'

// v1.17: the same plain VAT words as the product form and Settings.
export const TAX_TYPES: { code: string; label: string }[] = VAT_CHOICES.map((c) => ({ code: c.code, label: c.label }))

export function EtimsPanel({ kraPin }: { kraPin?: string }) {
  const [st, setSt] = useState<EtimsStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [form, setForm] = useState({ env: 'sandbox', tin: kraPin || '', bhfId: '00', dvcSrlNo: '', lastInvcNo: '' })
  const [err, setErr] = useState('')

  const load = async () => {
    try {
      setSt(await api.get<EtimsStatus>('/api/v1/etims/status'))
    } catch (e: any) {
      setErr(errText(e, 'Could not load eTIMS status'))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { void load() }, [])

  const connect = async () => {
    setBusy(true)
    setErr('')
    try {
      await api.post('/api/v1/etims/connect', { ...form, lastInvcNo: Number(form.lastInvcNo) || 0 })
      toast.success('Connected to KRA eTIMS', 'New sales will be signed by KRA.')
      await load()
    } catch (e: any) {
      setErr(errText(e, 'KRA did not accept these details'))
    } finally {
      setBusy(false)
    }
  }

  if (loading) return <div className="py-8 flex justify-center"><Spinner /></div>
  const d = st?.device
  const connected = !!d?.connected && st?.enabled

  return (
    <div className="space-y-5 max-w-2xl">
      <div className="flex gap-3 items-start">
        <span className="w-10 h-10 rounded-input bg-brand-soft text-brand flex items-center justify-center shrink-0" aria-hidden>
          <ReceiptText size={18} strokeWidth={2.25} />
        </span>
        <div>
          <h3 className="font-semibold text-ink">KRA eTIMS (tax receipts)</h3>
          <p className="text-sm text-ink-muted">
            Every paid sale is sent to KRA by itself, and its receipt becomes a <b>TAX INVOICE</b> with KRA's
            number, signature and QR code. Returns are sent to KRA too. Selling never waits for KRA.
            If the internet is down, sales wait and go when it is back.
          </p>
        </div>
      </div>

      {st?.readiness && <Readiness r={st.readiness} />}

      {st?.branchWarning && (
        <div role="alert" className="rounded-input border border-danger-text/30 bg-danger-bg p-3 text-sm text-ink space-y-2">
          <p><b>These tills may be at more than one branch.</b> {st.branchWarning}</p>
          <Button size="sm" variant="secondary" disabled={busy} onClick={async () => {
            setBusy(true)
            try {
              setSt(await api.post<EtimsStatus>('/api/v1/etims/branch-warning/dismiss', {}))
            } catch (e: any) {
              toast.error('Could not dismiss', e?.message)
            } finally {
              setBusy(false)
            }
          }}>They are one branch</Button>
        </div>
      )}

      {!connected ? (
        <section className="rounded-card border border-line p-4 space-y-3">
          <p className="text-sm text-ink">
            First sign up for eTIMS on KRA's eTIMS website (etims.kra.go.ke) and choose the <b>online</b> option
            (KRA calls it OSCU). KRA then shows a device serial number for the shop. Type it below with your KRA PIN.
            If KRA gave you test details, use <b>Test</b> first.
          </p>
          <div className="grid sm:grid-cols-2 gap-3">
            <Field label="KRA system">
              <Select value={form.env} onChange={(e) => setForm({ ...form, env: e.target.value })}>
                <option value="sandbox">Test</option>
                <option value="production">Live</option>
              </Select>
            </Field>
            <Field label="Business KRA PIN">
              <Input value={form.tin} onChange={(e) => setForm({ ...form, tin: e.target.value.toUpperCase() })} placeholder="P051234567X" className="font-mono" />
            </Field>
            <Field label="Branch ID" hint="00 for the head office">
              <Input value={form.bhfId} onChange={(e) => setForm({ ...form, bhfId: e.target.value.replace(/\D/g, '').slice(0, 2) })} inputMode="numeric" />
            </Field>
            <Field label="Device serial number" hint="The serial number KRA shows for the shop on the eTIMS website">
              <Input value={form.dvcSrlNo} onChange={(e) => setForm({ ...form, dvcSrlNo: e.target.value.trim() })} className="font-mono" />
            </Field>
            <Field label="Last invoice number used (optional)" hint="Only if this KRA sign-up already sent receipts from another system">
              <Input value={form.lastInvcNo} onChange={(e) => setForm({ ...form, lastInvcNo: e.target.value.replace(/\D/g, '') })} inputMode="numeric" />
            </Field>
          </div>
          {(err || st?.cloudError) && <p role="alert" className="text-sm font-semibold text-danger-text">{err || st?.cloudError}</p>}
          <Button onClick={connect} disabled={busy || !form.tin || !form.dvcSrlNo}>
            {busy ? <Spinner className="border-t-brand-ink" /> : null}Connect to KRA
          </Button>
        </section>
      ) : (
        <>
          <section className="rounded-card border border-paid-text/30 bg-paid-bg p-4 space-y-1 text-sm">
            <div className="flex items-center gap-2">
              <StatusPill status="paid" label={d?.env === 'production' ? 'Connected · Live' : 'Connected · Test'} />
              <span className="font-semibold text-ink">{d?.tradeName || d?.tin}</span>
            </div>
            <p className="text-ink">
              This till reports its sales to KRA as <b>branch {d?.bhfId}{d?.branchName ? ` (${d.branchName})` : ''}</b>, like every till in this team.
            </p>
            <p className="text-ink-muted">
              PIN {d?.tin} · KRA number {d?.sdcId || '-'} · next receipt no. {d?.nextInvoiceNo}
            </p>
            <p className="text-ink-muted">
              A till at another branch needs its own team (Settings → Team) and its own eTIMS connection.
            </p>
          </section>

          <Defaults st={st!} onSaved={setSt} />

          <section className="rounded-card border border-line p-4 space-y-2">
            <h4 className="font-semibold text-ink">Sending to KRA</h4>
            <div className="grid grid-cols-3 gap-3 text-center">
              <Count label="Signed by KRA" n={st!.signed} tone="text-paid-text" />
              <Count label="Waiting" n={st!.pending} tone="text-pending-text" />
              <Count label="Need attention" n={st!.failed} tone={st!.failed ? 'text-danger-text' : 'text-ink'} />
            </div>
            {st!.failed > 0 && (
              <div role="alert" className="rounded-input border border-danger-text/30 bg-danger-bg p-2.5 text-xs text-ink">
                <b>KRA said:</b> {plainError(st!.lastError)}
                <p className="mt-1 text-ink-muted">Fix the cause (often a missing item class or a wrong tax type), then send again.</p>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" onClick={async () => {
                const r = await api.post<{ requeued: number }>('/api/v1/etims/retry', {})
                toast.info('Sending again', `${r.requeued} receipt(s) will be sent again`)
                setTimeout(load, 2500)
              }}>
                <RotateCcw size={14} strokeWidth={2.5} aria-hidden /> Send again now
              </Button>
              <Button size="sm" variant="ghost" onClick={async () => {
                setSt(await api.post<EtimsStatus>('/api/v1/etims/disable', {}))
                toast.info('eTIMS paused', 'New sales will not be sent to KRA until you connect again.')
              }}>
                Pause eTIMS
              </Button>
            </div>
          </section>
          <EtimsNotices />
        </>
      )}
    </div>
  )
}

function Count({ label, n, tone }: { label: string; n: number; tone: string }) {
  return (
    <div className="rounded-input border border-line bg-surface-muted p-2">
      <p className={`text-xl font-bold tabular ${tone}`}>{n}</p>
      <p className="text-xs font-semibold text-ink-muted">{label}</p>
    </div>
  )
}

function Defaults({ st, onSaved }: { st: EtimsStatus; onSaved: (s: EtimsStatus) => void }) {
  const [tax, setTax] = useState(st.defaultTax || 'B')
  const [cls, setCls] = useState(st.device?.defaultClsCd || '')
  const [busy, setBusy] = useState(false)
  const save = async (next: { defaultTax?: string; defaultClsCd?: string }) => {
    setBusy(true)
    try {
      onSaved(await api.put<EtimsStatus>('/api/v1/etims/defaults', next))
      toast.success('Saved')
    } catch (e: any) {
      toast.error('Not saved', e?.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="rounded-card border border-line p-4 space-y-3">
      <h4 className="font-semibold text-ink">Defaults for your products</h4>
      <p className="text-xs text-ink-muted">You can change these for each product in Inventory. KRA needs both before it accepts an item.</p>
      <Field label="Tax type">
        <Select value={tax} disabled={busy} onChange={(e) => { setTax(e.target.value); void save({ defaultTax: e.target.value }) }}>
          {TAX_TYPES.map((t) => <option key={t.code} value={t.code}>{t.label}</option>)}
        </Select>
      </Field>
      <div>
        <span className="block text-sm font-semibold text-ink-muted mb-1">KRA item class</span>
        {cls && <p className="text-sm mb-1.5">Current: <b className="font-mono">{cls}</b></p>}
        <ClassPicker onPick={(c) => { setCls(c.code); void save({ defaultClsCd: c.code }) }} />
        {!cls && <p className="text-xs font-semibold text-pending-text mt-1">Pick one: KRA refuses items without a class.</p>}
      </div>
    </section>
  )
}

/** Search KRA's item classification list (cached in the cloud). */
export function ClassPicker({ onPick }: { onPick: (c: EtimsClass) => void }) {
  const [q, setQ] = useState('')
  const [list, setList] = useState<EtimsClass[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const search = async () => {
    setBusy(true)
    setErr('')
    try {
      setList(await api.get<EtimsClass[]>(`/api/v1/etims/classes?q=${encodeURIComponent(q)}`))
    } catch (e: any) {
      setErr(errText(e, 'Could not get the list from KRA'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div>
      <div className="flex gap-2">
        <Input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void search() } }} placeholder="e.g. clothing, beverages, 5020…" aria-label="Search KRA item classes" />
        <Button size="sm" variant="secondary" onClick={search} disabled={busy}>
          {busy ? <Spinner /> : <Search size={14} strokeWidth={2.5} aria-hidden />} Search
        </Button>
      </div>
      {err && <p className="text-xs text-danger-text mt-1">{err}</p>}
      {list && (
        <ul className="mt-2 max-h-56 overflow-y-auto rounded-input border border-line divide-y divide-line">
          {list.length === 0 && <li className="p-2 text-xs text-ink-muted">No match, try another word.</li>}
          {list.map((c) => (
            <li key={c.code}>
              <button type="button" onClick={() => { onPick(c); setList(null) }} className="w-full text-left p-2 hover:bg-surface-muted text-xs">
                <span className="font-mono font-semibold">{c.code}</span> · {c.name}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

// v1.17: a checklist in plain words, the next step marked (it used to be
// a score out of 100 with points per line).
export function Readiness({ r }: { r: KraReadiness }) {
  const next = r.checks.find((c) => !c.ok)
  const done = r.checks.filter((c) => c.ok).length
  return (
    <section className="rounded-card border border-line p-4 space-y-2" aria-label="KRA checklist">
      <p className="text-sm font-semibold text-ink">
        {next ? `KRA checklist: ${done} of ${r.checks.length} done` : 'KRA checklist: all done'}
      </p>
      <ol className="space-y-1.5 text-sm">
        {r.checks.map((c, i) => (
          <li key={c.key} className={`flex gap-2 rounded-input px-2 py-1 ${c === next ? 'bg-pending-bg' : ''}`}>
            <span aria-hidden className={`w-5 shrink-0 font-bold ${c.ok ? 'text-paid-text' : 'text-ink-muted'}`}>{c.ok ? '✓' : `${i + 1}.`}</span>
            <span>
              <b className="text-ink">{c.label}</b>
              {c === next && <span className="ml-2 text-xs font-semibold uppercase tracking-wide text-pending-text">Do this next</span>}
              <span className="block text-ink-muted">{c.detail}</span>
            </span>
          </li>
        ))}
      </ol>
    </section>
  )
}
