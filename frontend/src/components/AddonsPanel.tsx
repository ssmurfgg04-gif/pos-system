// AddonsPanel — v1.15 (item 15). Two owner tools:
//  1. Webhooks: tell an add-on (a pharmacy register, an accounting sync)
//     about sales and low stock. Every delivery is signed with a secret
//     shown once, and failed sends are retried.
//  2. Assistant tokens: let an AI assistant read this shop (stock,
//     products, sales) through the read-only /api/mcp endpoint.

import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { Button, Field, Input, Spinner, StatusPill } from './ui'
import { toast } from '../stores/toasts'
import { Bot, Copy, Plug, Trash2 } from 'lucide-react'
import { plainError } from '../lib/errors'

export interface Webhook {
  id: number
  url: string
  events: string[]
  active: boolean
  createdAt: string
  lastStatus: '' | 'ok' | 'failing'
  lastError: string
  lastAt: string
  pending: number
  secret?: string
}

export interface ApiToken {
  id: number
  name: string
  prefix: string
  createdBy: string
  createdAt: string
  lastUsedAt: string
  token?: string
}

export const WEBHOOK_EVENTS: { key: string; label: string }[] = [
  { key: 'sale.completed', label: 'A sale is paid' },
  { key: 'sale.voided', label: 'A sale is cancelled' },
  { key: 'sale.refunded', label: 'A return is made' },
  { key: 'stock.low', label: 'An item runs low' },
]

/** Plain words for a webhook's last result. Exported for tests. */
export function webhookState(w: Webhook): { tone: 'paid' | 'pending' | 'danger' | 'void'; label: string } {
  if (!w.active) return { tone: 'void', label: 'Paused' }
  if (w.lastStatus === 'failing') return { tone: 'danger', label: w.pending > 0 ? `Not reaching it, ${w.pending} waiting` : 'Not reaching it' }
  if (w.lastStatus === 'ok') return { tone: 'paid', label: 'Working' }
  return { tone: 'pending', label: 'Nothing sent yet' }
}

/** The assistant address for this till, as an add-on sees it. */
export function mcpAddress(origin: string): string {
  return origin.replace(/\/+$/, '') + '/api/mcp'
}

function copy(text: string, what: string) {
  navigator.clipboard?.writeText(text).then(
    () => toast.success('Copied', what),
    () => toast.error('Could not copy', 'Select it and copy by hand'),
  )
}

export function AddonsPanel() {
  const [hooks, setHooks] = useState<Webhook[] | null>(null)
  const [tokens, setTokens] = useState<ApiToken[] | null>(null)
  const [url, setUrl] = useState('')
  const [events, setEvents] = useState<string[]>(['sale.completed'])
  const [tokenName, setTokenName] = useState('')
  const [shown, setShown] = useState<{ title: string; value: string } | null>(null)
  const [busy, setBusy] = useState(false)

  const load = async () => {
    try {
      const [h, t] = await Promise.all([
        api.get<Webhook[]>('/api/v1/webhooks'),
        api.get<ApiToken[]>('/api/v1/api-tokens'),
      ])
      setHooks(h)
      setTokens(t)
    } catch (e: any) {
      toast.error('Could not load add-ons', e?.message)
    }
  }
  useEffect(() => { load() }, [])

  const run = async (fn: () => Promise<void>) => {
    setBusy(true)
    try {
      await fn()
      await load()
    } catch (e: any) {
      toast.error('Not done', e?.message)
    } finally {
      setBusy(false)
    }
  }

  const addHook = () => run(async () => {
    const w = await api.post<Webhook>('/api/v1/webhooks', { url: url.trim(), events })
    setUrl('')
    if (w.secret) setShown({ title: 'Signing secret for ' + w.url, value: w.secret })
  })
  const newSecret = (w: Webhook) => run(async () => {
    const r = await api.post<Webhook>(`/api/v1/webhooks/${w.id}/secret`, {})
    if (r.secret) setShown({ title: 'New signing secret for ' + w.url, value: r.secret })
  })
  const toggle = (w: Webhook) => run(async () => { await api.put(`/api/v1/webhooks/${w.id}`, { active: !w.active }) })
  const test = (w: Webhook) => run(async () => {
    await api.post(`/api/v1/webhooks/${w.id}/test`, {})
    toast.success('Test on its way', 'It goes out within a few seconds')
  })
  const removeHook = (w: Webhook) => run(async () => { await api.del(`/api/v1/webhooks/${w.id}`) })
  const addToken = () => run(async () => {
    const t = await api.post<ApiToken>('/api/v1/api-tokens', { name: tokenName.trim() })
    setTokenName('')
    if (t.token) setShown({ title: 'Assistant key: ' + t.name, value: t.token })
  })
  const revoke = (t: ApiToken) => run(async () => { await api.del(`/api/v1/api-tokens/${t.id}`) })

  if (!hooks || !tokens) {
    return <div className="py-6 flex justify-center"><Spinner /></div>
  }
  const flip = (k: string) => setEvents((cur) => (cur.includes(k) ? cur.filter((x) => x !== k) : [...cur, k]))
  return (
    <div className="space-y-5">
      {shown && (
        <div className="border border-brand rounded-input p-3 bg-surface-muted" role="alert">
          <p className="text-sm font-semibold text-ink">{shown.title}</p>
          <p className="text-xs text-ink-muted mt-0.5">Copy it now. LedgerPOS shows it only this once.</p>
          <div className="flex gap-2 mt-2 items-center">
            <code className="flex-1 min-w-0 truncate text-xs bg-surface px-2 py-1.5 rounded border border-line" data-testid="shown-secret">{shown.value}</code>
            <Button size="sm" onClick={() => copy(shown.value, 'Paste it into the add-on or assistant')}><Copy size={13} aria-hidden />Copy</Button>
            <Button size="sm" variant="ghost" onClick={() => setShown(null)}>Done</Button>
          </div>
        </div>
      )}

      <section>
        <p className="text-sm font-semibold text-ink-muted inline-flex items-center gap-1.5"><Plug size={14} aria-hidden />Send shop news to other apps (add-ons)</p>
        <p className="text-sm text-ink-muted mt-1">
          When something happens in the shop, LedgerPOS tells the add-on at its web address. It uses a secret so the add-on knows it is really you, and tries again if the add-on is off. Sales never wait for it.
        </p>
        <div className="mt-3 space-y-2">
          {hooks.length === 0 && <p className="text-sm text-ink-subtle">No add-ons yet.</p>}
          {hooks.map((w) => {
            const st = webhookState(w)
            return (
              <div key={w.id} className="border border-line rounded-input p-2.5">
                <div className="flex flex-wrap items-center gap-2 justify-between">
                  <span className="text-sm font-semibold text-ink break-all">{w.url}</span>
                  <StatusPill status={st.tone} label={st.label} />
                </div>
                <p className="text-xs text-ink-muted mt-1">
                  {w.events.map((e) => WEBHOOK_EVENTS.find((x) => x.key === e)?.label || e).join(', ')}
                  {w.lastStatus === 'failing' && w.lastError ? `. Last try: ${plainError(w.lastError)}` : ''}
                </p>
                <div className="flex flex-wrap gap-1.5 mt-2">
                  <Button size="sm" variant="ghost" onClick={() => test(w)} disabled={busy || !w.active}>Send a test</Button>
                  <Button size="sm" variant="ghost" onClick={() => toggle(w)} disabled={busy}>{w.active ? 'Pause' : 'Turn on'}</Button>
                  <Button size="sm" variant="ghost" onClick={() => newSecret(w)} disabled={busy}>New secret</Button>
                  <Button size="sm" variant="danger" onClick={() => removeHook(w)} disabled={busy} aria-label={`Remove ${w.url}`}><Trash2 size={13} aria-hidden /></Button>
                </div>
              </div>
            )
          })}
        </div>
        <div className="grid gap-2 mt-3">
          <Field label="Add-on address" hint="https://… , or http:// for an add-on on the shop's own network">
            <Input value={url} onChange={(e) => setUrl(e.target.value.slice(0, 500))} placeholder="https://addon.example.com/ledgerpos" />
          </Field>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {WEBHOOK_EVENTS.map((ev) => (
              <label key={ev.key} className="flex items-center gap-1.5 text-sm cursor-pointer">
                <input type="checkbox" checked={events.includes(ev.key)} onChange={() => flip(ev.key)} />{ev.label}
              </label>
            ))}
          </div>
          <div><Button size="sm" onClick={addHook} disabled={busy || !url.trim() || events.length === 0}>Add an add-on</Button></div>
        </div>
      </section>

      <section className="border-t border-line pt-4">
        <p className="text-sm font-semibold text-ink-muted inline-flex items-center gap-1.5"><Bot size={14} aria-hidden />AI assistant access</p>
        <p className="text-sm text-ink-muted mt-1">
          An AI assistant you connect (such as Claude) can read this shop: items running low, products, sales and totals. It cannot sell, or change stock, prices or settings. Every question it asks is saved in the shop's history.
        </p>
        <p className="text-sm mt-2">
          Address: <code className="text-xs bg-surface-muted px-1.5 py-0.5 rounded">{mcpAddress(window.location.origin)}</code>
        </p>
        <div className="mt-3 space-y-1.5">
          {tokens.length === 0 && <p className="text-sm text-ink-subtle">No assistant keys yet.</p>}
          {tokens.map((t) => (
            <div key={t.id} className="flex flex-wrap items-center justify-between gap-2 border border-line rounded-input px-2.5 py-2">
              <span className="text-sm">
                <strong className="text-ink">{t.name}</strong>{' '}
                <span className="text-ink-muted">{t.prefix}…, {t.lastUsedAt ? 'used ' + t.lastUsedAt.slice(0, 10) : 'not used yet'}</span>
              </span>
              <Button size="sm" variant="danger" onClick={() => revoke(t)} disabled={busy}>Remove</Button>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap gap-2 mt-3 items-end">
          <Field label="Key name" hint="Where you will use it, like Claude on my laptop">
            <Input value={tokenName} onChange={(e) => setTokenName(e.target.value.slice(0, 40))} />
          </Field>
          <Button size="sm" onClick={addToken} disabled={busy || !tokenName.trim()}>Make a key</Button>
        </div>
      </section>
    </div>
  )
}
