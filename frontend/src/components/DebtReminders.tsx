// SMS reminders to customers who owe the shop: the Send reminder window
// for one customer, and the owner's screen for the message and automatic
// reminders. Shapes mirror internal/services/debtreminders.go.
//
// Nothing is sent from here without a press on Send, or the owner turning
// automatic reminders on after seeing who would get a message.

import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { errText } from '../lib/errors'
import { formatMoney } from '../lib/money'
import { fmtDateTime } from '../lib/when'
import { useAuth } from '../stores/auth'
import { askConfirm } from '../stores/dialogs'
import { toast } from '../stores/toasts'
import { Button, Field, Input, Modal, Spinner, StatusPill, Table, Textarea } from './ui'
import { Send, Settings2 } from 'lucide-react'

export interface CustomerReminder {
  customerId: number
  name: string
  phone: string
  phoneOk: boolean
  balanceCents: number
  oldestDays: number
  message: string
  parts: number
  lastAt: string
  off: boolean
  providerSet: boolean
  quietNow: boolean
  quietStart: string
  quietEnd: string
}

export interface DebtReminderConfig { message: string; afterDays: number; everyDays: number; maxTimes: number }
export interface DebtReminderPreview {
  body: string
  parts: number
  due: { customerId: number; name: string; phone: string; balanceCents: number; oldestDays: number }[]
  dueCount: number
  noPhone: number
}
export interface DebtReminderSetup {
  config: DebtReminderConfig
  defaultMessage: string
  auto: 'off' | 'here' | 'elsewhere'
  autoNote: string
  providerSet: boolean
  quietNow: boolean
  quietStart: string
  quietEnd: string
  preview: DebtReminderPreview
  recent: {
    id: number; customerId: number; name: string; phone: string; amountCents: number
    kind: 'manual' | 'auto'; status: 'sending' | 'sent' | 'failed' | 'unknown'; error: string; by: string; at: string
  }[]
}

const MAX = 480
const days = (n: number) => (n === 1 ? '1 day' : `${n} days`)
const smsCount = (n: number) => (n === 1 ? '1 SMS' : `${n} SMS`)

/** Send one customer a reminder: see the message, change it, press Send. */
export function ReminderModal({ customerId, onClose, onSent, onSetup }: {
  customerId: number
  onClose: () => void
  onSent: () => void
  onSetup: () => void
}) {
  const [r, setR] = useState<CustomerReminder | null>(null)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    api.get<CustomerReminder>(`/api/v1/customers/${customerId}/reminder`)
      .then((x) => { setR(x); setText(x.message) })
      .catch((e) => setError(errText(e, 'Could not open the reminder.')))
  }, [customerId])

  const send = async () => {
    setBusy(true)
    setError('')
    try {
      await api.post(`/api/v1/customers/${customerId}/reminder`, { message: text.trim() })
      toast.success('Reminder sent', `${r?.name}, ${r?.phone}`)
      onSent()
    } catch (e) {
      setError(errText(e, 'Could not send the reminder.'))
    } finally {
      setBusy(false)
    }
  }
  const stop = !r ? '' : r.balanceCents <= 0 ? `${r.name} owes nothing now.`
    : !r.phoneOk ? `Save a Kenyan mobile number for ${r.name} first.`
    : r.quietNow ? `It's quiet hours now (${r.quietStart} to ${r.quietEnd}). You can send after ${r.quietEnd}.` : ''

  return (
    <Modal open onClose={onClose} title={r ? `Remind ${r.name}` : 'Send a reminder'}
      footer={<>
        <Button onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={busy || !r || !r.providerSet || !!stop || !text.trim()} onClick={send}>
          <Send size={15} aria-hidden />Send SMS
        </Button>
      </>}>
      {!r ? (error ? <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p> : <div className="py-8 flex justify-center"><Spinner /></div>) : (
        <div className="space-y-3">
          <p className="text-sm text-ink-muted">
            Owes <span className="font-bold text-danger-text tabular">{formatMoney(r.balanceCents)}</span>
            {r.oldestDays > 0 && <>, the oldest part for {days(r.oldestDays)}</>}. {r.phone || 'No phone number saved.'}
          </p>
          <p className="text-sm text-ink-muted" data-testid="last-reminder">
            {r.lastAt ? `Last reminder: ${fmtDateTime(r.lastAt)}` : 'No reminder sent yet.'}
          </p>
          <Field label="Message" hint="You can change the words for this customer.">
            <Textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={MAX} rows={5} />
          </Field>
          {r.off && <p className="text-sm text-pending-text font-semibold">{r.name} is marked "no automatic reminders". You can still send this one.</p>}
          {stop && <p className="text-sm text-pending-text font-semibold">{stop}</p>}
          {!r.providerSet && (
            <div className="flex flex-wrap items-center gap-2 text-sm text-pending-text font-semibold">
              <span>This till can't send SMS yet.</span>
              <Button size="sm" onClick={onSetup}>Set up SMS</Button>
            </div>
          )}
          {error && <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p>}
        </div>
      )}
    </Modal>
  )
}

const LOG_PILL = {
  sent: { status: 'paid', label: 'Sent' },
  sending: { status: 'progress', label: 'Sending' },
  failed: { status: 'danger', label: 'Not sent' },
  unknown: { status: 'pending', label: 'Not sure' },
} as const

/** The owner's screen: the shop's message, automatic reminders, what went out. */
export function ReminderSettingsModal({ onClose, onSetup }: { onClose: () => void; onSetup: () => void }) {
  const { can } = useAuth()
  const owner = can('settings.money')
  const [s, setS] = useState<DebtReminderSetup | null>(null)
  const [cfg, setCfg] = useState<DebtReminderConfig | null>(null)
  const [auto, setAuto] = useState(false)
  const [prev, setPrev] = useState<DebtReminderPreview | null>(null)
  const [testPhone, setTestPhone] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const take = (x: DebtReminderSetup) => { setS(x); setCfg(x.config); setAuto(x.auto !== 'off'); setPrev(x.preview) }
  useEffect(() => {
    api.get<DebtReminderSetup>('/api/v1/debt-reminders').then(take).catch((e) => setError(errText(e, 'Could not open the reminders.')))
  }, [])
  useEffect(() => {
    if (!s || !cfg || cfg === s.config) return
    let live = true
    const t = setTimeout(() => {
      api.post<DebtReminderPreview>('/api/v1/debt-reminders/preview', cfg)
        .then((p) => { if (live) { setPrev(p); setError('') } })
        .catch((e) => { if (live) setError(errText(e)) })
    }, 350)
    return () => { live = false; clearTimeout(t) }
  }, [cfg, s])

  if (!s || !cfg) {
    return (
      <Modal open onClose={onClose} title="Payment reminders">
        {error ? <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p> : <div className="py-10 flex justify-center"><Spinner /></div>}
      </Modal>
    )
  }

  const num = (k: 'afterDays' | 'everyDays' | 'maxTimes') => (e: React.ChangeEvent<HTMLInputElement>) =>
    setCfg({ ...cfg, [k]: Math.floor(Number(e.target.value.replace(/\D/g, ''))) || 0 })

  const save = async (autoValue: boolean | undefined) => {
    setBusy(true)
    setError('')
    try {
      if (autoValue) {
        // Say exactly who gets a message before the switch goes on.
        const p = await api.post<DebtReminderPreview>('/api/v1/debt-reminders/preview', cfg)
        setPrev(p)
        const names = p.due.slice(0, 5).map((d) => d.name).join(', ')
        const more = p.dueCount > 5 ? ` and ${p.dueCount - 5} more` : ''
        const ok = await askConfirm({
          title: 'Send reminders automatically?',
          body: p.dueCount
            ? `${p.dueCount} customer(s) will get an SMS ${s.quietNow ? `after ${s.quietEnd}` : 'in the next few minutes'}: ${names}${more}. Later ones go out as their days are up.`
            : `Nobody is due yet. Each customer gets an SMS when they have owed for ${days(cfg.afterDays)}.`,
          confirmLabel: 'Turn on',
          cancelLabel: 'Not now',
        })
        if (!ok) return
      }
      take(await api.put<DebtReminderSetup>('/api/v1/debt-reminders', { ...cfg, ...(autoValue === undefined ? {} : { auto: autoValue }) }))
      toast.success('Saved', autoValue ? 'Reminders go out from this till. Keep it on during the day.' : autoValue === false ? 'Automatic reminders are off.' : undefined)
    } catch (e) {
      setError(errText(e, 'Could not save.'))
    } finally {
      setBusy(false)
    }
  }
  // Only a changed switch is sent, so saving the message on another till
  // doesn't move the sending to it.
  const wantAuto = auto === (s.auto !== 'off') ? undefined : auto

  const test = async () => {
    setBusy(true)
    setError('')
    try {
      await api.post('/api/v1/debt-reminders/test', { phone: testPhone, message: cfg.message })
      toast.success('Test sent', `Check ${testPhone}.`)
    } catch (e) {
      setError(errText(e, 'Could not send the test.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open onClose={onClose} title="Payment reminders" size="lg"
      footer={<>
        <Button onClick={onClose}>Close</Button>
        {owner && <Button variant="primary" disabled={busy} onClick={() => save(wantAuto)}>Save</Button>}
      </>}>
      <div className="space-y-4">
        {!s.providerSet && (
          <div className="flex flex-wrap items-center gap-2 text-sm text-pending-text font-semibold">
            <span>This till can't send SMS yet.</span>
            {can('settings.manage') && <Button size="sm" onClick={onSetup}><Settings2 size={15} aria-hidden />Set up SMS</Button>}
          </div>
        )}
        <fieldset disabled={!owner} className="space-y-3">
          <Field label="Message" hint="{name} = first name, {amount} = what they owe, {days} = how many days, {shop} = shop name, {phone} = shop phone. You can add how to pay, like your till number.">
            <Textarea value={cfg.message} onChange={(e) => setCfg({ ...cfg, message: e.target.value })} maxLength={MAX} rows={4} />
          </Field>
          {owner && cfg.message !== s.defaultMessage && (
            <Button size="sm" variant="ghost" onClick={() => setCfg({ ...cfg, message: s.defaultMessage })}>Go back to the ready-made message</Button>
          )}
          {prev && (
            <div className="bg-surface-muted rounded-input px-3 py-2.5 text-sm">
              <p className="text-xs text-ink-subtle">The customer reads ({smsCount(prev.parts)}):</p>
              <pre className="whitespace-pre-wrap text-sm text-ink font-sans" data-testid="reminder-preview">{prev.body}</pre>
            </div>
          )}
        </fieldset>

        <fieldset disabled={!owner} className="space-y-3 border-t border-line pt-3">
          <label className="flex items-start gap-2 text-sm font-semibold text-ink">
            <input type="checkbox" checked={auto} disabled={!owner || (!s.providerSet && !auto)} onChange={(e) => setAuto(e.target.checked)} className="w-5 h-5 mt-0.5" data-testid="reminders-auto" />
            <span>Send reminders automatically
              <span className="block text-xs font-normal text-ink-subtle">Off until you turn it on.{s.quietStart !== s.quietEnd && ` Nothing goes out from ${s.quietStart} to ${s.quietEnd}.`}</span>
            </span>
          </label>
          {s.auto === 'here' && !s.autoNote && <p className="text-sm text-paid-text font-semibold">On. This till sends the reminders, so keep it on during the day.</p>}
          {s.auto === 'here' && s.autoNote && <p role="status" className="text-sm text-pending-text font-semibold">On, but held up: {s.autoNote}.</p>}
          {s.auto === 'elsewhere' && (
            <div className="flex flex-wrap items-center gap-2 text-sm text-ink-muted">
              <span>On. Another till in your shop sends them.</span>
              {owner && s.providerSet && <Button size="sm" disabled={busy} onClick={() => save(true)}>Send from this till instead</Button>}
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Field label="Days to wait first"><Input inputMode="numeric" value={cfg.afterDays || ''} onChange={num('afterDays')} /></Field>
            <Field label="Days between messages"><Input inputMode="numeric" value={cfg.everyDays || ''} onChange={num('everyDays')} /></Field>
            <Field label="Most messages each"><Input inputMode="numeric" value={cfg.maxTimes || ''} onChange={num('maxTimes')} /></Field>
          </div>
          <p className="text-xs text-ink-subtle">When a customer pays something, their messages are counted from the start again.</p>
          {prev && (
            <div className="text-sm text-ink-muted" data-testid="reminder-due">
              <p className="font-semibold text-ink">{prev.dueCount ? `${prev.dueCount} customer(s) have owed that long` : 'Nobody has owed that long yet'}</p>
              {prev.due.length > 0 && (
                <p>{prev.due.map((d) => `${d.name} (${formatMoney(d.balanceCents)}, ${days(d.oldestDays)})`).join(', ')}{prev.dueCount > prev.due.length ? ` and ${prev.dueCount - prev.due.length} more` : ''}</p>
              )}
              {prev.noPhone > 0 && <p>{prev.noPhone} more can't get SMS: no Kenyan mobile number is saved.</p>}
            </div>
          )}
        </fieldset>

        {error && <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p>}

        {owner && s.providerSet && (
          <div className="flex flex-wrap items-end gap-2 border-t border-line pt-3">
            <div className="w-48"><Field label="Try it on your own phone"><Input value={testPhone} onChange={(e) => setTestPhone(e.target.value)} inputMode="tel" placeholder="07XX XXX XXX" /></Field></div>
            <Button disabled={busy || !testPhone.trim()} onClick={test}>Send a test</Button>
          </div>
        )}

        {s.recent.length > 0 && (
          <div className="border-t border-line pt-3">
            <p className="text-sm font-semibold text-ink mb-1">Reminders so far</p>
            <Table head={['When', 'Customer', 'Owed', '', 'Sent by']}>
              {s.recent.map((l) => (
                <tr key={l.id}>
                  <td className="px-3 py-2 text-xs text-ink-subtle">{fmtDateTime(l.at)}</td>
                  <td className="px-3 py-2 text-sm">{l.name || l.phone}</td>
                  <td className="px-3 py-2 text-sm tabular">{formatMoney(l.amountCents)}</td>
                  <td className="px-3 py-2"><StatusPill status={LOG_PILL[l.status].status} label={LOG_PILL[l.status].label} />{l.error && <span className="block text-xs text-danger-text">{l.error}</span>}</td>
                  <td className="px-3 py-2 text-xs text-ink-muted">{l.kind === 'auto' ? 'Automatic' : l.by}</td>
                </tr>
              ))}
            </Table>
          </div>
        )}
      </div>
    </Modal>
  )
}
