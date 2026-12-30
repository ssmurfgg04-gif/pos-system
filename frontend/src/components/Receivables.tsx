// v1.15 receivables: who owes and for how long (debt ageing), a customer
// statement to print, and an M-Pesa prompt to settle a tab from here.
import { useEffect, useState } from 'react'
import { api, AgeingReport, CustomerStatement, OpenTab, Order } from '../lib/api'
import { errText } from '../lib/errors'
import { daysAgoLocal, todayLocal } from '../lib/katime'
import { formatMoney } from '../lib/money'
import { fmtDate } from '../lib/when'
import { printStatement } from '../lib/statement'
import { useBranding } from '../stores/branding'
import { useAuth } from '../stores/auth'
import { toast } from '../stores/toasts'
import { BellRing } from 'lucide-react'
import { Button, Card, DateField, Field, Input, Spinner, Table } from './ui'

export function DebtAgeingCard({ onStatement, onRemind, onReminderSettings }: {
  onStatement: (customerId: number, name: string) => void
  /** given only when this person may text customers */
  onRemind?: (customerId: number) => void
  onReminderSettings?: () => void
}) {
  const [rep, setRep] = useState<AgeingReport | null>(null)
  useEffect(() => {
    api.get<AgeingReport>('/api/v1/receivables/ageing').then(setRep).catch(() => setRep(null))
  }, [])
  if (!rep || rep.customers.length === 0) return null
  const t = rep.totals
  return (
    <Card title="Who owes, and for how long" sub="Oldest debt first. Payments clear the oldest charge first." pad={false}
      actions={onReminderSettings && <Button size="sm" onClick={onReminderSettings}><BellRing size={15} aria-hidden />Payment reminders</Button>}>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 px-4 py-3">
        <Bucket label="0 to 30 days" cents={t.current} />
        <Bucket label="31 to 60 days" cents={t.d31to60} />
        <Bucket label="61 to 90 days" cents={t.d61to90} warn />
        <Bucket label="Over 90 days" cents={t.over90} danger />
      </div>
      <Table head={['Customer', 'Owes', '0-30', '31-60', '61-90', '90+', 'Oldest', '']}>
        {rep.customers.slice(0, 25).map((c) => (
          <tr key={c.customerId}>
            <td className="px-3 py-2 text-sm font-semibold text-ink">{c.name}<p className="text-xs text-ink-subtle font-normal">{c.phone}{c.lastReminderAt && <span className="block">Reminded {fmtDate(c.lastReminderAt)}</span>}</p></td>
            <td className="px-3 py-2 text-sm font-bold text-danger-text">{formatMoney(c.balanceCents)}</td>
            <td className="px-3 py-2 text-xs text-ink-muted">{c.buckets.current ? formatMoney(c.buckets.current) : '-'}</td>
            <td className="px-3 py-2 text-xs text-ink-muted">{c.buckets.d31to60 ? formatMoney(c.buckets.d31to60) : '-'}</td>
            <td className="px-3 py-2 text-xs text-pending-text">{c.buckets.d61to90 ? formatMoney(c.buckets.d61to90) : '-'}</td>
            <td className="px-3 py-2 text-xs text-danger-text font-bold">{c.buckets.over90 ? formatMoney(c.buckets.over90) : '-'}</td>
            <td className="px-3 py-2 text-xs text-ink-muted">{c.oldestDays} days</td>
            <td className="px-3 py-2 text-right whitespace-nowrap">
              {onRemind && <Button size="sm" variant="secondary" onClick={() => onRemind(c.customerId)}>Send reminder</Button>}
              <Button size="sm" variant="ghost" onClick={() => onStatement(c.customerId, c.name)}>Statement</Button>
            </td>
          </tr>
        ))}
      </Table>
    </Card>
  )
}

function Bucket({ label, cents, warn, danger }: { label: string; cents: number; warn?: boolean; danger?: boolean }) {
  const cls = danger && cents > 0 ? 'text-danger-text' : warn && cents > 0 ? 'text-pending-text' : 'text-ink'
  return (
    <div className="rounded-input bg-surface-muted px-3 py-2">
      <p className="text-xs text-ink-subtle">{label}</p>
      <p className={`text-base font-bold ${cls}`}>{formatMoney(cents)}</p>
    </div>
  )
}

// Local (EAT) calendar days: toISOString() is UTC and showed yesterday
// between midnight and 03:00.
const today = () => todayLocal()
const daysAgo = (n: number) => daysAgoLocal(n)

/** Unpaid tab sales with an M-Pesa prompt button each. Used in the
 *  statement and in the customer's Take payment window. */
export function TabPromptList({
  openTabs,
  initialPhone,
  onPaid,
}: {
  openTabs: OpenTab[]
  initialPhone?: string
  onPaid?: () => void | Promise<void>
}) {
  const [phone, setPhone] = useState(initialPhone ?? '')
  const [sending, setSending] = useState<number | null>(null)
  useEffect(() => { setPhone((p) => p || initialPhone || '') }, [initialPhone])

  const prompt = async (orderId: number) => {
    setSending(orderId)
    try {
      await api.post<Order>(`/api/v1/orders/${orderId}/settle-stk`, { phone })
      toast.info('M-Pesa request sent', 'Ask the customer to enter their M-Pesa PIN.')
      // Watch for up to two minutes; the callback settles the tab.
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 3000))
        const o = await api.get<Order>(`/api/v1/orders/${orderId}`)
        if (o.status === 'PAID') {
          toast.success('Tab paid', o.number)
          await onPaid?.()
          return
        }
        if (!o.payments?.some((p) => p.method === 'mpesa' && p.status === 'PENDING')) {
          toast.error('Not paid', 'The customer cancelled, or the request ran out of time. What they owe has not changed.')
          return
        }
      }
      toast.info('Still waiting', 'Check again in a minute.')
    } catch (e: any) {
      toast.error('Could not send the M-Pesa request', errText(e))
    } finally {
      setSending(null)
    }
  }

  if (openTabs.length === 0) {
    return <p className="text-sm text-ink-muted">Nothing unpaid to send an M-Pesa request for.</p>
  }
  return (
    <div className="space-y-2">
      <Field label="Customer's M-Pesa number">
        <Input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" placeholder="07XX XXX XXX" />
      </Field>
      {openTabs.map((t) => (
        <div key={t.orderId} className="flex items-center justify-between gap-2 text-sm">
          <span>{t.number}, {fmtDate(t.createdAt)}, <span className="font-bold tabular">{formatMoney(t.amountCents)}</span></span>
          <Button size="sm" variant="primary" disabled={sending !== null || !phone.trim()} onClick={() => prompt(t.orderId)}>
            {sending === t.orderId ? <Spinner className="border-t-brand-ink" /> : 'Send M-Pesa request'}
          </Button>
        </div>
      ))}
    </div>
  )
}

export function StatementView({ customerId, onChanged }: { customerId: number; onChanged?: () => void }) {
  const { can } = useAuth()
  const { branding } = useBranding()
  const [from, setFrom] = useState(daysAgo(30))
  const [to, setTo] = useState(today())
  const [st, setSt] = useState<CustomerStatement | null>(null)
  const [error, setError] = useState('')

  const load = async () => {
    setError('')
    try {
      const s = await api.get<CustomerStatement>(`/api/v1/customers/${customerId}/statement?from=${from}&to=${to}`)
      setSt(s)
    } catch (e: any) {
      setError(errText(e, 'Could not load the statement.'))
    }
  }
  useEffect(() => { load() }, [customerId, from, to])

  if (error) return <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p>
  if (!st) return <div className="py-8 flex justify-center"><Spinner /></div>
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 text-sm">
        <span className="font-semibold text-ink-muted">Dates</span>
        <span className="inline-flex items-center gap-0.5 px-1 min-h-11 border border-line-strong rounded-input">
          <DateField label="Statement from" value={from} max={to} onChange={(v) => v && setFrom(v)} />
          <span className="text-xs text-ink-subtle" aria-hidden>to</span>
          <DateField label="Statement to" value={to} min={from} onChange={(v) => v && setTo(v)} />
        </span>
      </div>
      <Table head={['Date', 'Details', 'Charged', 'Paid', 'Balance']}>
        <tr>
          <td className="px-3 py-2 text-xs text-ink-subtle">{fmtDate(st.from)}</td>
          <td className="px-3 py-2 text-xs">Balance brought forward</td>
          <td /><td />
          <td className="px-3 py-2 text-xs font-bold">{formatMoney(st.openingCents)}</td>
        </tr>
        {st.lines.map((l, i) => (
          <tr key={i}>
            <td className="px-3 py-2 text-xs text-ink-subtle">{fmtDate(l.at)}</td>
            <td className="px-3 py-2 text-xs">{l.description}</td>
            <td className="px-3 py-2 text-xs">{l.chargeCents ? formatMoney(l.chargeCents) : ''}</td>
            <td className="px-3 py-2 text-xs text-paid-text">{l.paidCents ? formatMoney(l.paidCents) : ''}</td>
            <td className="px-3 py-2 text-xs font-bold">{formatMoney(l.balanceCents)}</td>
          </tr>
        ))}
      </Table>
      <p className="text-sm font-bold text-ink">Balance due: {formatMoney(st.closingCents)}</p>
      <p className="text-xs text-ink-muted">
        By age: {formatMoney(st.ageing.current)} under 30 days, {formatMoney(st.ageing.d31to60)} 31 to 60,{' '}
        {formatMoney(st.ageing.d61to90)} 61 to 90, {formatMoney(st.ageing.over90)} over 90.
      </p>
      <div className="flex justify-end">
        <Button variant="secondary" size="sm" onClick={() => { if (!printStatement(st, branding.store_name || branding.app_name)) toast.error('Print blocked', 'Allow pop-ups for this site.') }}>
          Print or save as PDF
        </Button>
      </div>
      {can('pos.sell') && st.openTabs.length > 0 && (
        <div className="border-t border-line pt-3 space-y-2">
          <p className="text-sm font-semibold text-ink">Unpaid tab sales</p>
          <TabPromptList openTabs={st.openTabs} initialPhone={st.customer.phone || ''} onPaid={async () => { await load(); onChanged?.() }} />
        </div>
      )}
    </div>
  )
}
