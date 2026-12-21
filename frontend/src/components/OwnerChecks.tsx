// v1.17.2 — Settings → Team "Owner checks" row. The cloud lets only the
// shop owner add staff, remove tills or change where payments go, once the
// shop has an owner login online. This row says whether that login is set
// and lets an owner-level user set it with their own sign-in password.

import { useEffect, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import { api } from '../lib/api'
import { errText } from '../lib/errors'
import { fmtDateTime } from '../lib/when'
import { toast } from '../stores/toasts'
import { Button, Field, Input, Spinner, StatusPill } from './ui'

export interface OwnerChecksState {
  linked: boolean
  on: boolean
  username: string
  setAt?: string | null
  canSet: boolean
}

export function OwnerChecksRow() {
  const [st, setSt] = useState<OwnerChecksState | null>(null)
  const [loadError, setLoadError] = useState('')
  const [open, setOpen] = useState(false)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [formError, setFormError] = useState('')

  const load = async () => {
    try {
      const r = await api.get<OwnerChecksState>('/api/v1/team-sync/owner-checks')
      setSt(r)
      setLoadError('')
    } catch (e) {
      setLoadError(errText(e, 'Could not check owner checks right now.'))
    }
  }
  useEffect(() => { load() }, [])

  const save = async () => {
    if (!password) return
    setBusy(true)
    setFormError('')
    try {
      const r = await api.post<OwnerChecksState>('/api/v1/team-sync/owner-checks', { password })
      setSt(r)
      setOpen(false)
      setPassword('')
      toast.success('Owner checks are on', 'Only the owner can now add staff, remove tills or change where payments go.')
    } catch (e) {
      setFormError(errText(e, 'Could not turn on owner checks. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  if (!st) {
    if (!loadError) return null
    return (
      <div data-testid="owner-checks">
        <p className="text-sm font-semibold text-ink-muted mb-1.5">Owner checks</p>
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs text-ink-muted">{loadError}</p>
          <Button size="sm" variant="secondary" onClick={load}>Try again</Button>
        </div>
      </div>
    )
  }
  if (!st.linked) return null

  return (
    <div data-testid="owner-checks">
      <p className="text-sm font-semibold text-ink-muted mb-1.5">Owner checks</p>
      <div className="rounded-input border border-line p-3 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <ShieldCheck size={16} strokeWidth={2.5} aria-hidden className={st.on ? 'text-paid-text' : 'text-pending-text'} />
          <StatusPill status={st.on ? 'paid' : 'pending'} label={st.on ? 'On' : 'Off'} />
        </div>
        {st.on ? (
          <p className="text-sm text-ink" data-testid="owner-checks-text">
            Owner checks are on (owner login: <span className="font-semibold">{st.username}</span>).
            {st.setAt ? <span className="text-ink-muted"> Set {fmtDateTime(st.setAt)}.</span> : null}
          </p>
        ) : (
          <p className="text-sm text-ink" data-testid="owner-checks-text">
            Owner checks are off. Turn them on so only you can add staff, remove tills or change where payments go.
          </p>
        )}
        {!st.canSet && !st.on && (
          <p className="text-xs text-ink-muted">Ask the shop owner to turn them on.</p>
        )}
        {st.canSet && !open && (
          <Button size="sm" variant={st.on ? 'secondary' : 'primary'} onClick={() => { setOpen(true); setFormError('') }}>
            {st.on ? 'Use my new password for owner checks' : 'Turn on owner checks'}
          </Button>
        )}
        {st.canSet && open && (
          <form
            className="space-y-2"
            onSubmit={(e) => { e.preventDefault(); save() }}
          >
            <Field label="Your password" hint="The password you use to sign in to this till. It becomes the owner login.">
              <Input
                autoFocus
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>
            {formError && <p role="alert" className="text-sm font-semibold text-danger-text">{formError}</p>}
            <div className="flex gap-2">
              <Button type="submit" size="sm" variant="primary" disabled={busy || !password}>
                {busy ? <Spinner className="border-t-brand-ink" /> : null}
                {st.on ? 'Save' : 'Turn on'}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => { setOpen(false); setPassword(''); setFormError('') }}>Cancel</Button>
            </div>
          </form>
        )}
      </div>
    </div>
  )
}
