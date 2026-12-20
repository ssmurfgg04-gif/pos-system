// v1.15 supervisor sign-off. When the till answers a request with
// needsApproval (a cash-up over the variance limit, a discount over this
// role's cap), this box lets a supervisor pick their name and type their
// own PIN on the same till; the request is then sent again with it.
import { useEffect, useRef, useState } from 'react'
import { ApiError, api, Approval, Approver } from '../lib/api'
import { Button, Field, Input, Modal, Select, Spinner } from './ui'
import { errText } from '../lib/errors'

export function needsApproval(e: unknown): { reason: string; permission: string } | null {
  if (e instanceof ApiError && e.status === 403 && e.body?.needsApproval) {
    return { reason: String(e.body.error || e.message), permission: String(e.body.permission || '') }
  }
  return null
}

type Ask = { reason: string; permission: string; resolve: (a: Approval | null) => void }

/**
 * useApproval: `run(send)` calls send() once; if the till asks for a
 * supervisor, it shows the PIN box and calls send(approval) again. A wrong
 * PIN shows the till's message and lets them try again.
 */
export function useApproval() {
  const [ask, setAsk] = useState<Ask | null>(null)

  async function run<T>(send: (a?: Approval) => Promise<T>): Promise<T | null> {
    let approval: Approval | undefined
    for (;;) {
      try {
        return await send(approval)
      } catch (e) {
        const need = needsApproval(e)
        if (!need) throw e
        const got = await new Promise<Approval | null>((resolve) => setAsk({ ...need, resolve }))
        setAsk(null)
        if (!got) return null
        approval = got
      }
    }
  }

  const prompt = ask ? <ApprovalPrompt reason={ask.reason} permission={ask.permission} onDone={ask.resolve} /> : null
  return { run, prompt }
}

export function ApprovalPrompt({ reason, permission, onDone }: { reason: string; permission: string; onDone: (a: Approval | null) => void }) {
  const [people, setPeople] = useState<Approver[] | null>(null)
  const [who, setWho] = useState(0)
  const [pin, setPin] = useState('')
  const [err, setErr] = useState('')
  const pinRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let live = true
    api.get<Approver[]>(`/api/v1/approvers?perm=${encodeURIComponent(permission)}`)
      .then((list) => {
        if (!live) return
        setPeople(list)
        if (list.length === 1) setWho(list[0].id)
      })
      .catch((e: any) => live && setErr(errText(e, 'Could not load supervisors')))
    return () => { live = false }
  }, [permission])

  const ok = () => {
    if (!who) return setErr('Pick who is approving.')
    if (!/^\d{4}$/.test(pin)) return setErr('Type the 4-digit PIN.')
    onDone({ approverId: who, approverPin: pin })
  }

  return (
    <Modal open onClose={() => onDone(null)} title="Supervisor sign-off" size="sm" footer={
      <>
        <Button variant="ghost" onClick={() => onDone(null)}>Cancel</Button>
        <Button variant="primary" onClick={ok}>Approve</Button>
      </>
    }>
      <p className="text-sm text-ink mb-3">{reason}</p>
      {people === null ? <Spinner /> : people.length === 0 ? (
        <p role="alert" className="text-sm font-semibold text-danger-text">
          Nobody with a PIN on this till can approve this. The owner can give a role this permission in Users → Roles.
        </p>
      ) : (
        <div className="space-y-3">
          <Field label="Who is approving">
            <Select value={who || ''} onChange={(e) => { setWho(Number(e.target.value)); pinRef.current?.focus() }}>
              <option value="">Pick a name</option>
              {people.map((p) => <option key={p.id} value={p.id}>{p.fullName} ({p.roleName})</option>)}
            </Select>
          </Field>
          <Field label="Their PIN">
            <Input ref={pinRef} type="password" inputMode="numeric" autoComplete="off" maxLength={4} value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
              onKeyDown={(e) => { if (e.key === 'Enter') ok() }} />
          </Field>
        </div>
      )}
      {err && <p role="alert" className="text-danger-text text-sm font-semibold mt-2">{err}</p>}
    </Modal>
  )
}
