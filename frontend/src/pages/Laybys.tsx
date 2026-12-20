// Lay-by (v1.15) — goods set aside for a customer who pays in parts.
// Open one from the till's cart (the Lay-by button); this page takes the
// instalments, finishes the sale when the last one is in, and cancels.

import { useEffect, useRef, useState } from 'react'
import { api, Layby, LaybyStatus } from '../lib/api'
import { useAuth } from '../stores/auth'
import { formatMoney } from '../lib/money'
import { fmtQty } from '../lib/qty'
import { fmtDateTime } from '../lib/when'
import { toast } from '../stores/toasts'
import { Button, Card, EmptyState, Field, Input, Modal, MoneyInput, Select, Spinner, StatusPill, Table, PageHeader, Tabs } from '../components/ui'
import { PackageCheck } from 'lucide-react'
import { errText } from '../lib/errors'
import { ApiError } from '../lib/api'

// v1.17: every deposit and instalment prints a slip by itself (when the
// shop prints receipts); this reprints one.
async function printLaybySlip(paymentId: number) {
  try {
    await api.post(`/api/v1/laybys/payments/${paymentId}/print`)
    toast.success('Sent to the receipt printer', 'Payment slip')
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) toast.error('No receipt printer on this till', 'Set one up in Settings, Printer and scale.')
    else toast.error("The slip didn't print", errText(e))
  }
}

const FILTERS: { key: '' | LaybyStatus; label: string }[] = [
  { key: 'OPEN', label: 'Open' },
  { key: 'COMPLETED', label: 'Collected' },
  { key: 'CANCELLED', label: 'Cancelled' },
  { key: '', label: 'All' },
]

function pill(l: Layby) {
  if (l.status === 'COMPLETED') return <StatusPill status="paid" label="Collected" />
  if (l.status === 'CANCELLED') return <StatusPill status="void" label="Cancelled" />
  if (l.overdue) return <StatusPill status="danger" label="Overdue" />
  return <StatusPill status="pending" label="Open" />
}

export function Laybys() {
  const { user } = useAuth()
  const canCancel = user?.permissions.includes('pos.void') ?? false
  const [status, setStatus] = useState<'' | LaybyStatus>('OPEN')
  const [rows, setRows] = useState<Layby[] | null>(null)
  const [error, setError] = useState('')
  const [detail, setDetail] = useState<Layby | null>(null)
  const seq = useRef(0)

  const load = async (st: '' | LaybyStatus) => {
    const n = ++seq.current
    try {
      const out = await api.get<Layby[]>(`/api/v1/laybys${st ? `?status=${st}` : ''}`)
      if (n === seq.current) {
        setRows(out)
        setError('')
      }
    } catch (e: any) {
      if (n === seq.current) setError(errText(e, 'Could not load lay-bys'))
    }
  }
  useEffect(() => { load(status) }, [status])

  const open = async (id: number) => {
    try {
      setDetail(await api.get<Layby>(`/api/v1/laybys/${id}`))
    } catch (e: any) {
      toast.error('Could not open the lay-by', e?.message)
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Lay-by"
        subtitle="Goods set aside for customers paying in parts. Open one from the till with the Lay-by button."
      />
      <div className="flex">
        <Tabs compact tabs={FILTERS} value={status} onChange={setStatus} />
      </div>
      {error && <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p>}
      {rows === null ? (
        <Spinner />
      ) : rows.length === 0 ? (
        <EmptyState icon={<PackageCheck size={28} />} title="No lay-bys here" body="Add items to the cart on the till and tap Lay-by." />
      ) : (
        <Card pad={false} className="overflow-hidden">
          <Table head={['Number', 'Customer', 'Total', 'Paid', 'Owed', 'Pay by', 'Status']}>
            {rows.map((l) => (
              <tr key={l.id} className="border-t border-line hover:bg-surface-2 cursor-pointer" onClick={() => open(l.id)}>
                <td className="px-3 py-2 font-semibold tabular">{l.number}</td>
                <td className="px-3 py-2">{l.customerName}</td>
                <td className="px-3 py-2 tabular">{formatMoney(l.totalCents)}</td>
                <td className="px-3 py-2 tabular">{formatMoney(l.paidCents)}</td>
                <td className="px-3 py-2 tabular font-semibold">{l.status === 'OPEN' ? formatMoney(l.balanceCents) : '-'}</td>
                <td className="px-3 py-2 text-xs text-ink-muted tabular">{l.dueDate || '-'}</td>
                <td className="px-3 py-2">{pill(l)}</td>
              </tr>
            ))}
          </Table>
        </Card>
      )}
      {detail && (
        <LaybyDetail
          layby={detail}
          canCancel={canCancel}
          canMpesaCode={user?.permissions.includes('payments.manual') ?? false}
          onChanged={(l) => { setDetail(l); load(status) }}
          onClose={() => setDetail(null)}
        />
      )}
    </div>
  )
}

function LaybyDetail({
  layby: l, canCancel, canMpesaCode, onChanged, onClose,
}: {
  layby: Layby
  canCancel: boolean
  canMpesaCode: boolean
  onChanged: (l: Layby) => void
  onClose: () => void
}) {
  const [amount, setAmount] = useState(l.balanceCents)
  const [method, setMethod] = useState<'cash' | 'mpesa'>('cash')
  const [reference, setReference] = useState('')
  const [cancelling, setCancelling] = useState(false)
  const [reason, setReason] = useState('')
  const [refund, setRefund] = useState(l.paidCents)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    setAmount(l.balanceCents)
    setRefund(l.paidCents)
  }, [l.id, l.balanceCents, l.paidCents])

  const run = async (path: string, body: object, done: (x: Layby) => void) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const out = await api.post<Layby>(`/api/v1/laybys/${l.id}/${path}`, body)
      done(out)
      onChanged(out)
    } catch (e: any) {
      setError(errText(e, 'That did not work'))
    } finally {
      setBusy(false)
    }
  }

  const pay = () => {
    if (amount <= 0 || amount > l.balanceCents) return setError(`Take between ${formatMoney(1)} and ${formatMoney(l.balanceCents)}.`)
    if (method === 'mpesa' && !/^[A-Za-z0-9]{10}$/.test(reference.trim())) return setError('Type the 10-character M-Pesa code.')
    run('payments', { amountCents: amount, method, reference: method === 'mpesa' ? reference.trim().toUpperCase() : '' }, (x) => {
      setReference('')
      if (x.status === 'COMPLETED') toast.success(`Paid in full, sale ${x.orderNumber}`, 'Hand over the goods and the receipt.')
      else if (x.completeError) toast.error('Paid in full, but the sale did not go through', x.completeError)
      else toast.success(`${formatMoney(amount)} taken`, `${formatMoney(x.balanceCents)} still owed`)
    })
  }

  return (
    <Modal open onClose={onClose} title={`Lay-by ${l.number}`} size="md" footer={<Button variant="ghost" onClick={onClose}>Close</Button>}>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-semibold text-ink">{l.customerName}</span>
          {pill(l)}
          {l.dueDate && <span className="text-ink-muted">pay by {l.dueDate}</span>}
          {l.orderNumber && <span className="text-ink-muted">sale {l.orderNumber}</span>}
        </div>
        {l.note && <p className="text-sm text-ink-muted">{l.note}</p>}
        <div className="grid grid-cols-3 gap-2 text-center">
          <div><div className="text-xs text-ink-muted">Total</div><div className="font-bold tabular">{formatMoney(l.totalCents)}</div></div>
          <div><div className="text-xs text-ink-muted">Paid</div><div className="font-bold tabular">{formatMoney(l.paidCents)}</div></div>
          <div><div className="text-xs text-ink-muted">Owed</div><div className="font-bold tabular">{formatMoney(l.balanceCents)}</div></div>
        </div>
        <div>
          <h3 className="text-sm font-semibold text-ink mb-1">Items set aside</h3>
          {l.items.map((it) => (
            <div key={it.id} className="flex justify-between text-sm">
              <span>{fmtQty(it.qtyMilli)} × {it.name}</span>
              <span className="tabular">{formatMoney(it.lineTotalCents)}</span>
            </div>
          ))}
        </div>
        <div>
          <h3 className="text-sm font-semibold text-ink mb-1">Payments</h3>
          {l.payments.map((pm) => (
            <div key={pm.id} className="flex items-center justify-between gap-2 text-sm">
              <span className="text-ink-muted flex-1">{fmtDateTime(pm.createdAt)} · {pm.amountCents < 0 ? 'handed back' : pm.method === 'mpesa' ? `M-Pesa ${pm.reference}` : 'cash'} · {pm.userName}</span>
              <span className="tabular">{formatMoney(pm.amountCents)}</span>
              <Button size="sm" variant="ghost" onClick={() => void printLaybySlip(pm.id)} title="Print the payment slip for the customer">Print slip</Button>
            </div>
          ))}
        </div>
        {l.status === 'CANCELLED' && (
          <p className="text-sm text-ink-muted">Cancelled: {l.cancelReason}. The shop kept {formatMoney(l.keptCents)}.</p>
        )}
        {l.completeError && <p role="alert" className="text-danger-text text-sm font-semibold">The sale did not go through: {l.completeError}</p>}

        {l.status === 'OPEN' && l.balanceCents > 0 && !cancelling && (
          <div className="rounded-card border border-line p-3 space-y-2">
            <h3 className="text-sm font-semibold text-ink">Take a payment</h3>
            <div className="flex gap-2">
              <MoneyInput value={amount} onCents={setAmount} className="flex-1" />
              <Select value={method} onChange={(e) => setMethod(e.target.value as 'cash' | 'mpesa')}>
                <option value="cash">Cash</option>
                {canMpesaCode && <option value="mpesa">M-Pesa code</option>}
              </Select>
            </div>
            {method === 'mpesa' && <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="M-Pesa code" maxLength={10} />}
            <Button variant="primary" className="w-full" onClick={pay} disabled={busy}>
              {busy ? <Spinner className="border-t-white" /> : amount >= l.balanceCents ? `Take ${formatMoney(amount)} and finish the sale` : `Take ${formatMoney(amount)}`}
            </Button>
          </div>
        )}
        {l.status === 'OPEN' && l.balanceCents <= 0 && (
          <Button variant="primary" className="w-full" disabled={busy} onClick={() => run('complete', {}, (x) => {
            if (x.status === 'COMPLETED') toast.success(`Sale ${x.orderNumber} done`)
          })}>
            Finish the sale
          </Button>
        )}
        {l.status === 'OPEN' && canCancel && !cancelling && (
          <button className="text-xs font-semibold text-danger-text" onClick={() => setCancelling(true)}>Cancel this lay-by</button>
        )}
        {cancelling && (
          <div className="rounded-card border border-danger-text/40 p-3 space-y-2">
            <h3 className="text-sm font-semibold text-ink">Cancel and put the goods back</h3>
            <Field label="Why">
              <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. customer changed their mind" />
            </Field>
            <Field label="Cash to hand back" hint={`Up to ${formatMoney(l.paidCents)}. The shop keeps the rest.`}>
              <MoneyInput value={refund} onCents={setRefund} />
            </Field>
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => setCancelling(false)} disabled={busy}>Keep it</Button>
              <Button variant="danger" disabled={busy || !reason.trim() || refund < 0 || refund > l.paidCents}
                onClick={() => run('cancel', { reason: reason.trim(), refundCents: refund }, () => {
                  setCancelling(false)
                  toast.success('Lay-by cancelled', refund > 0 ? `Hand back ${formatMoney(refund)} in cash.` : 'The goods are back on the shelf.')
                })}>
                Cancel lay-by
              </Button>
            </div>
          </div>
        )}
        {error && <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p>}
      </div>
    </Modal>
  )
}
