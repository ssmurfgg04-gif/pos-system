// Shifts — open with float, close counting the drawer, variance coloring,
// and the X/Z cash-session report (X = live totals for the open shift,
// Z = the frozen close-out with counted cash and signed-off variance).

import { useEffect, useState } from 'react'
import { t } from '../lib/i18n'
import { useNet } from '../offline/heartbeat'
import { api, Shift, ShiftReport } from '../lib/api'
import { useAuth } from '../stores/auth'
import { Button, Card, EmptyState, Field, Input, MoneyInput, Modal, Spinner, StatusPill, Table, Tabs, PageHeader } from '../components/ui'
import { useApproval } from '../components/ApprovalPrompt'
import { cleanCounts, Counts, countTotalCents, DENOMINATIONS } from '../lib/cashup'
import { centsToAmount, formatMoney } from '../lib/money'
import { toast } from '../stores/toasts'
import { onWsEvent } from '../ws/client'
import { Coins, FileText } from 'lucide-react'
import { fmtDate, fmtDateTime, fmtTime } from '../lib/when'
import { errText } from '../lib/errors'

export function Shifts() {
  const { user } = useAuth()
  const [tab, setTab] = useState<'mine' | 'all'>('mine')
  const [current, setCurrent] = useState<Shift | null>(null)
  const [history, setHistory] = useState<Shift[] | null>(null)
  const [closing, setClosing] = useState<Shift | null>(null)
  const [opening, setOpening] = useState(false)
  const [report, setReport] = useState<{ rep: ShiftReport | null; loading: boolean } | null>(null)

  const load = async () => {
    try {
      const mine = await api.get<Shift | null>('/api/v1/shifts/current')
      setCurrent(mine)
      const all = await api.get<Shift[]>('/api/v1/shifts')
      setHistory(all)
    } catch (e: any) {
      toast.error('Load failed', errText(e))
    }
  }
  useEffect(() => {
    load()
    return onWsEvent('SHIFT_UPDATED', () => load())
  }, [])

  const openReport = async (shiftId?: number) => {
    setReport({ rep: null, loading: true })
    try {
      const q = shiftId ? `?shift=${shiftId}` : ''
      const rep = await api.get<ShiftReport>(`/api/v1/shifts/report${q}`)
      setReport({ rep, loading: false })
    } catch (e: any) {
      setReport(null)
      toast.error('Report failed', errText(e))
    }
  }

  const shown = history ?? []

  return (
    <div className="space-y-4">
      <PageHeader title="Cash drawer shift"
        subtitle={current ? `Opened ${fmtTime(current.openedAt)}` : 'No open shift'}
        actions={
          <div className="flex items-center gap-2">
            {current && (
              <Button variant="ghost" size="sm" onClick={() => openReport()} title="Today so far">
                <FileText size={14} strokeWidth={2.5} aria-hidden /> {t('shift.todaySoFar')}
              </Button>
            )}
            {current ? (
              <Button variant="danger" size="sm" onClick={() => setClosing(current)}>{t('shift.closeDay')}</Button>
            ) : (
              <Button variant="primary" size="sm" onClick={() => setOpening(true)}>Open shift</Button>
            )}
          </div>
        }
      />
      <Card>
        {current ? (
          <div className="grid grid-cols-3 gap-3">
            <Stat label={t('shift.startCash')} value={formatMoney(current.openingFloatCents)} />
            <Stat label="Counted at close" value=", " />
            <Stat label="Short / over" value=", " />
          </div>
        ) : (
          <EmptyState
            icon={<Coins size={24} strokeWidth={2.25} />}
            title="Drawer is closed"
            body="Open a shift when you start taking cash, so the cash count at the end of the day works."
          />
        )}
      </Card>

      <Card title="History" pad={false} actions={
        <Tabs
          tabs={[
            { key: 'mine' as const, label: 'Mine' },
            { key: 'all' as const, label: 'Everyone' },
          ]}
          value={tab}
          onChange={setTab}
        />
      }>
        {!history ? (
          <div className="py-12 flex justify-center"><Spinner /></div>
        ) : (
          <Table head={['When', 'Who', 'Cash at start', 'Expected', 'Counted', 'Short / over', 'Status', 'Report']}>
            {(tab === 'mine' ? shown.filter((s) => s.userId === user?.id) : shown).map((s) => (
              <tr key={s.id}>
                <td className="px-3 py-2.5 text-sm text-ink-muted">
                  {fmtDate(s.openedAt)}
                  <span className="text-ink-subtle block text-xs">
                    {fmtTime(s.openedAt)}
                    {s.closedAt && ` → ${fmtTime(s.closedAt)}`}
                  </span>
                </td>
                <td className="px-3 py-2.5 text-sm font-semibold text-ink">{s.userName}</td>
                <td className="px-3 py-2.5 tabular text-ink-muted">{centsToAmount(s.openingFloatCents)}</td>
                <td className="px-3 py-2.5 tabular text-ink-muted">{s.closedAt ? centsToAmount(s.expectedCents) : '-'}</td>
                <td className="px-3 py-2.5 tabular text-ink-muted">{s.closedAt ? centsToAmount(s.countedCents) : '-'}</td>
                <td className="px-3 py-2.5">
                  {s.closedAt ? (
                    <span className={`font-bold tabular text-sm ${s.varianceCents === 0 ? 'text-paid-text' : Math.abs(s.varianceCents) > 10000 ? 'text-danger-text' : 'text-pending-text'}`}>
                      {s.varianceCents > 0 ? '+' : ''}{centsToAmount(s.varianceCents)}
                    </span>
                  ) : (
                    <span className="text-sm text-ink-subtle whitespace-nowrap">Not closed yet</span>
                  )}
                </td>
                <td className="px-3 py-2.5">
                  {s.closedAt ? <StatusPill status="void" label="Closed" /> : <StatusPill status="pending" label="Open" />}
                </td>
                <td className="px-3 py-2.5">
                  <button
                    onClick={() => openReport(s.id)}
                    className="text-sm font-semibold text-brand hover:underline whitespace-nowrap"
                    title={s.closedAt ? 'End-of-day report (Z report) for this shift' : 'Report for this shift so far (X report)'}
                  >
                    {s.closedAt ? 'Z report' : 'X report'}
                  </button>
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      {opening && (
        <OpenModal onClose={() => setOpening(false)} onDone={() => { setOpening(false); load() }} />
      )}
      {closing && (
        <CloseModal shift={closing} onClose={() => setClosing(null)} onDone={() => { setClosing(null); load() }} />
      )}
      {report && (
        <ShiftReportModal
          report={report.rep}
          loading={report.loading}
          onClose={() => setReport(null)}
        />
      )}
    </div>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-surface-muted border border-line rounded-input p-3 text-center">
      <p className="text-sm font-semibold text-ink-muted">{label}</p>
      <p className="font-bold text-ink tabular text-xl mt-0.5">{value}</p>
    </div>
  )
}

// ---- X/Z cash-session report (P6): sales by tender, drawer expectation,
// counted cash and variance. The title says X while the shift is open
// (nothing is final) and Z once it's closed (the signed-off close-out).
function ShiftReportModal({ report, loading, onClose }: { report: ShiftReport | null; loading: boolean; onClose: () => void }) {
  return (
    <Modal open onClose={onClose} title={report && !report.open ? t('shift.dayClosed') : t('shift.todaySoFar')} size="sm">
      {loading || !report ? (
        <div className="py-10 flex justify-center"><Spinner /></div>
      ) : (
        <div className="space-y-3 text-sm">
          <div className="flex items-center justify-between text-ink-muted">
            <span className="font-semibold">{report.shift.userName}</span>
            <span className="text-xs">
              {fmtDateTime(report.shift.openedAt)}
              {report.shift.closedAt && <> → {fmtTime(report.shift.closedAt)}</>}
            </span>
          </div>
          <div className="grid grid-cols-3 gap-2">
            <Stat label="Orders" value={String(report.ordersCount)} />
            <Stat label="Cancelled sales" value={String(report.voidsCount)} />
            <Stat label="Gross" value={formatMoney(report.grossCents)} />
          </div>
          <div className="border border-line rounded-input divide-y divide-line bg-surface">
            <Row2 label="Cash" value={formatMoney(report.cashCents)} />
            <Row2 label="M-Pesa" value={formatMoney(report.mpesaCents)} />
            <Row2 label="Card / Mobile" value={formatMoney(report.paystackCents)} />
            <Row2 label="Store credit" value={formatMoney(report.creditCents)} />
            {report.otherCents > 0 && <Row2 label="Other tenders" value={formatMoney(report.otherCents)} />}
          </div>
          <div className="border border-line rounded-input divide-y divide-line bg-surface-muted">
            <Row2 label={t('shift.startCash')} value={formatMoney(report.shift.openingFloatCents)} />
            {(report.tabCashCents ?? 0) > 0 && <Row2 label="Cash taken for tabs and lay-bys" value={formatMoney(report.tabCashCents ?? 0)} />}
            {(report.cashRefundsCents ?? 0) > 0 && <Row2 label="Cash refunded for returns" value={`-${formatMoney(report.cashRefundsCents ?? 0)}`} />}
            <Row2 label={report.open ? 'Cash that should be in the drawer now' : 'Cash that should be in the drawer'} value={formatMoney(report.expectedCashCents)} bold />
            {!report.open && <Row2 label="Counted" value={formatMoney(report.countedCents)} bold />}
            {!report.open && (
              <Row2
                label="Short / over"
                value={report.varianceCents === 0 ? t('shift.exact') : report.varianceCents < 0 ? t('shift.short', { amount: formatMoney(-report.varianceCents) }) : t('shift.over', { amount: formatMoney(report.varianceCents) })}
                bold
                tone={report.varianceCents === 0 ? 'paid' : Math.abs(report.varianceCents) > 10000 ? 'danger' : 'pending'}
              />
            )}
          </div>
          {report.open && (
            <p className="text-sm text-ink-subtle">
              Nothing is final yet. Count the cash when you close the day; the numbers are then saved.
            </p>
          )}
        </div>
      )}
    </Modal>
  )
}

function Row2({ label, value, bold, tone }: { label: string; value: string; bold?: boolean; tone?: 'paid' | 'danger' | 'pending' }) {
  const color = tone === 'paid' ? 'text-paid-text' : tone === 'danger' ? 'text-danger-text' : tone === 'pending' ? 'text-pending-text' : 'text-ink'
  return (
    <div className="flex justify-between px-3 py-1.5">
      <span className="text-ink-muted">{label}</span>
      <span className={`tabular ${bold ? 'font-bold' : 'font-semibold'} ${color}`}>{value}</span>
    </div>
  )
}

function OpenModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [float, setFloat] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const go = async () => {
    setBusy(true)
    setError('')
    try {
      await api.post('/api/v1/shifts/open', { openingFloatCents: float })
      toast.success('Shift opened', `Cash at start ${formatMoney(float)}`)
      onDone()
    } catch (e: any) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open onClose={onClose} title="Open shift" size="sm" footer={
      <>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" onClick={go} disabled={busy}>
          {busy ? <Spinner className="border-t-brand-ink" /> : 'Start with this cash'}
        </Button>
      </>
    }>
      <Field label={t('shift.startCash')} hint="Count the cash in the drawer before you start.">
        <MoneyInput value={float} onCents={setFloat} autoFocus />
      </Field>
      {error && <p role="alert" className="text-danger-text text-sm font-semibold mt-2">{error}</p>}
    </Modal>
  )
}

function CloseModal({ shift, onClose, onDone }: { shift: Shift; onClose: () => void; onDone: () => void }) {
  // v1.15: count the drawer note by note (the till adds it up); typing one
  // total is still there for a quick close.
  const [byNotes, setByNotes] = useState(true)
  const [counts, setCounts] = useState<Counts>({})
  const [counted, setCounted] = useState(0)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { run, prompt } = useApproval()
  const total = byNotes ? countTotalCents(counts) : counted

  const go = async () => {
    setBusy(true)
    setError('')
    try {
      const body = byNotes ? { counts: cleanCounts(counts), note } : { countedCents: counted, note }
      const closed = await run((a) => api.post<Shift>('/api/v1/shifts/close', { ...body, ...(a || {}) }))
      if (!closed) return
      const v = closed.varianceCents
      toast.success(t('shift.dayClosed'), v === 0 ? t('shift.exact') : v < 0 ? t('shift.short', { amount: centsToAmount(-v) }) : t('shift.over', { amount: centsToAmount(v) }))
      onDone()
    } catch (e: any) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open onClose={onClose} title={t('shift.closeDay')} size="sm" footer={
      <>
        <Button variant="ghost" onClick={onClose}>Keep open</Button>
        <Button variant="primary" onClick={go} disabled={busy}>
          {busy ? <Spinner className="border-t-brand-ink" /> : t('shift.closeDay')}
        </Button>
      </>
    }>
      {!useNet.getState().online && <p role="status" className="text-pending-text text-sm font-semibold mb-2">{t('shift.offlineWarn')}</p>}
      <p className="text-sm text-ink-muted mb-2">Started with {formatMoney(shift.openingFloatCents)}. We add the cash sales to know what should be there.</p>
      <Tabs
        value={byNotes ? 'notes' : 'total'}
        onChange={(v) => setByNotes(v === 'notes')}
        tabs={[{ key: 'notes' as const, label: 'Count notes and coins' }, { key: 'total' as const, label: 'Type the total' }]}
      />
      {byNotes ? (
        <div className="grid grid-cols-2 gap-x-3 gap-y-2 mt-3" aria-label="Notes and coins">
          {DENOMINATIONS.map((d) => (
            <label key={d.value} className="flex items-center gap-1.5 text-sm min-w-0">
              <span className="shrink-0 w-20 tabular text-ink whitespace-nowrap">KES {d.value.toLocaleString()}</span>
              <span aria-hidden className="shrink-0 text-ink-subtle">×</span>
              <Input
                aria-label={`How many ${d.value} shilling ${d.kind}s`}
                inputMode="numeric"
                className="min-w-0 flex-1"
                value={counts[String(d.value)] ? String(counts[String(d.value)]) : ''}
                onChange={(e) => setCounts({ ...counts, [String(d.value)]: Number(e.target.value.replace(/\D/g, '').slice(0, 6)) || 0 })}
              />
            </label>
          ))}
        </div>
      ) : (
        <Field label={t('shift.countNow')}>
          <MoneyInput value={counted} onCents={setCounted} autoFocus />
        </Field>
      )}
      <p className="mt-3 text-sm font-bold text-ink">Counted: <span className="tabular">{formatMoney(total)}</span></p>
      <Field label="Note (optional)" hint="Why the drawer is over or short, if you know.">
        <Input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />
      </Field>
      {error && <p role="alert" className="text-danger-text text-sm font-semibold mt-2">{error}</p>}
      {prompt}
    </Modal>
  )
}
