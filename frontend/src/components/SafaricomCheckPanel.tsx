// SafaricomCheckPanel — "check typed M-Pesa codes with Safaricom" (v1.15).
//
// When a cashier types an M-Pesa code by hand, LedgerPOS normally learns
// whether it was real only when the owner imports the next M-Pesa statement.
// A shop with its own Daraja app (Transaction Status API) can save its keys
// here; each typed code is then checked with Safaricom within minutes, and a
// code Safaricom has never seen is flagged on the sale. The keys are kept in
// LedgerPOS Cloud, never on this till, and the check never blocks a sale.

import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { Button, Field, Input, Select, Spinner, StatusPill } from './ui'
import { toast } from '../stores/toasts'
import { ShieldCheck } from 'lucide-react'

export interface SafaricomCheck {
  linked: boolean
  enabled: boolean
  environment: 'production' | 'sandbox'
  shortcode: string
  identifierType: 2 | 4
  initiator: string
  hasKeys: boolean
  hasCredential: boolean
  waiting: number
  lastProblem: string
}

/** Plain words for the check's state. Exported for tests. */
export function describeSafaricomCheck(c: SafaricomCheck): { tone: 'paid' | 'pending' | 'info' | 'danger'; label: string; detail: string } {
  if (!c.linked) {
    return { tone: 'info', label: 'Needs LedgerPOS online', detail: 'Connect the shop to LedgerPOS online first. Your Safaricom keys are kept safe online, not on this till.' }
  }
  if (!c.enabled) {
    return { tone: 'info', label: 'Off', detail: 'Typed M-Pesa codes are checked when you import an M-Pesa statement.' }
  }
  if (c.lastProblem) {
    return { tone: 'danger', label: 'On, last check failed', detail: c.lastProblem }
  }
  const sandbox = c.environment === 'sandbox' ? ' (Safaricom test system)' : ''
  return {
    tone: 'paid',
    label: c.waiting > 0 ? `On, ${c.waiting} waiting` : 'On',
    detail: `Typed codes are checked with Safaricom for ${c.shortcode}${sandbox} within a few minutes of the sale.`,
  }
}

export function SafaricomCheckPanel() {
  const [c, setC] = useState<SafaricomCheck | null>(null)
  const [busy, setBusy] = useState(false)
  const [env, setEnv] = useState<'production' | 'sandbox'>('production')
  const [short, setShort] = useState('')
  const [idType, setIdType] = useState<2 | 4>(4)
  const [initiator, setInitiator] = useState('')
  const [key, setKey] = useState('')
  const [secret, setSecret] = useState('')
  const [cred, setCred] = useState('')

  const fill = (r: SafaricomCheck) => {
    setC(r)
    setEnv(r.environment === 'sandbox' ? 'sandbox' : 'production')
    setShort(r.shortcode || '')
    setIdType(r.identifierType === 2 ? 2 : 4)
    setInitiator(r.initiator || '')
    setKey('')
    setSecret('')
    setCred('')
  }
  useEffect(() => {
    api.get<SafaricomCheck>('/api/v1/payments/code-check').then(fill, (e: any) => toast.error('Could not load the Safaricom check', e?.message))
  }, [])

  const save = async (enabled: boolean) => {
    setBusy(true)
    try {
      const body: Record<string, unknown> = { enabled, environment: env, shortcode: short, identifierType: idType, initiator: initiator.trim() }
      if (key.trim()) body.consumerKey = key.trim()
      if (secret.trim()) body.consumerSecret = secret.trim()
      if (cred.trim()) body.securityCredential = cred.trim()
      const r = await api.put<SafaricomCheck>('/api/v1/payments/code-check', body)
      fill(r)
      toast.success(enabled ? 'Safaricom check saved' : 'Safaricom check turned off', describeSafaricomCheck(r).label)
    } catch (e: any) {
      toast.error('Not saved', e?.message)
    } finally {
      setBusy(false)
    }
  }

  if (!c) return <div className="sm:col-span-2 py-4 flex justify-center"><Spinner /></div>
  const d = describeSafaricomCheck(c)
  const digits = (v: string) => v.replace(/\D/g, '').slice(0, 10)
  return (
    <div className="sm:col-span-2 border border-line rounded-input p-3" data-testid="safaricom-check">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold text-ink-muted inline-flex items-center gap-1.5">
          <ShieldCheck size={14} strokeWidth={2.25} aria-hidden />Check typed M-Pesa codes with Safaricom
        </p>
        <StatusPill status={d.tone} label={d.label} />
      </div>
      <p className="text-sm text-ink-muted mt-1.5">{d.detail}</p>
      {c.linked && (
        <>
          <p className="text-xs text-ink-subtle mt-2">
            This uses your own Safaricom M-Pesa account (Safaricom calls it Daraja). In Daraja, make an app that can
            check payments (Transaction Status), and make a user for it on your M-Pesa business account. The check never stops a sale. It only shows codes that do not match.
          </p>
          <div className="grid sm:grid-cols-2 gap-3 mt-3">
            <Field label="Till or paybill number" hint="The number these keys belong to">
              <Input value={short} onChange={(e) => setShort(digits(e.target.value))} inputMode="numeric" />
            </Field>
            <Field label="Number type">
              <Select value={String(idType)} onChange={(e) => setIdType(e.target.value === '2' ? 2 : 4)}>
                <option value="4">Paybill number</option>
                <option value="2">Till number (Buy Goods)</option>
              </Select>
            </Field>
            <Field label="Initiator name" hint="The user name you made for this on your M-Pesa business account">
              <Input value={initiator} onChange={(e) => setInitiator(e.target.value.slice(0, 60))} autoComplete="off" />
            </Field>
            <Field label="Safaricom system">
              <Select value={env} onChange={(e) => setEnv(e.target.value === 'sandbox' ? 'sandbox' : 'production')}>
                <option value="production">Live</option>
                <option value="sandbox">Test (sandbox)</option>
              </Select>
            </Field>
            <Field label="Consumer key" hint={c.hasKeys ? 'Saved. Leave blank to keep it.' : 'From your app on Daraja (Safaricom)'}>
              <Input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value.slice(0, 200))} />
            </Field>
            <Field label="Consumer secret" hint={c.hasKeys ? 'Saved. Leave blank to keep it.' : 'From your app on Daraja (Safaricom)'}>
              <Input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value.slice(0, 200))} />
            </Field>
            <Field label="Security credential" hint={c.hasCredential ? 'Saved. Leave blank to keep it.' : 'The locked password Daraja makes for you from the user password'}>
              <Input type="password" autoComplete="off" value={cred} onChange={(e) => setCred(e.target.value.slice(0, 2000))} />
            </Field>
          </div>
          <div className="flex flex-wrap justify-end gap-2 mt-3">
            {c.enabled && <Button variant="ghost" onClick={() => save(false)} disabled={busy}>Turn off</Button>}
            <Button onClick={() => save(true)} disabled={busy}>{busy ? <Spinner className="border-t-brand-ink" /> : null}Save Safaricom check</Button>
          </div>
        </>
      )}
    </div>
  )
}
