// LaybyModal (v1.15) — turn the cart into a lay-by: pick the customer,
// take the deposit, and the goods are set aside until the last payment.
// Prices are the shelf prices of today, locked on the lay-by.

import { useEffect, useState } from 'react'
import { api, Customer, Layby } from '../lib/api'
import { useCart } from '../stores/cart'
import { useAuth } from '../stores/auth'
import { formatMoney } from '../lib/money'
import { laybyCartProblem, laybyMinDeposit } from '../lib/layby'
import { errText } from '../lib/errors'
import { Button, Field, Input, Modal, MoneyInput, Select, Spinner, DateField } from './ui'

export function LaybyModal({
  open, onClose, onCreated, discountCents = 0,
}: {
  open: boolean
  onClose: () => void
  onCreated: (l: Layby) => void
  discountCents?: number
}) {
  const cart = useCart()
  const user = useAuth((s) => s.user)
  const canMpesaCode = user?.permissions.includes('payments.manual') ?? false
  const totals = cart.totals()
  const [pct, setPct] = useState(20)
  const [query, setQuery] = useState('')
  const [options, setOptions] = useState<Customer[]>([])
  const [customer, setCustomer] = useState<Customer | null>(null)
  const [deposit, setDeposit] = useState(0)
  const [method, setMethod] = useState<'cash' | 'mpesa'>('cash')
  const [reference, setReference] = useState('')
  const [dueDate, setDueDate] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // v1.16: a new walk-in can be added here instead of leaving the sale.
  const [newName, setNewName] = useState('')
  const [newPhone, setNewPhone] = useState('')
  const [adding, setAdding] = useState(false)

  const minDeposit = laybyMinDeposit(totals.total, pct)
  const problem = laybyCartProblem(cart.lines, discountCents)

  useEffect(() => {
    if (!open) return
    setError('')
    setCustomer(null)
    setQuery(cart.customerName.trim())
    setReference('')
    setNote(cart.note.trim())
    api.get<{ minDepositPct: number }>('/api/v1/layby-config')
      .then((c) => setPct(c.minDepositPct))
      .catch(() => { /* keep 20 */ })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    if (open) setDeposit(minDeposit)
  }, [open, minDeposit])

  useEffect(() => {
    if (!open || customer) return
    const q = query.trim()
    const t = window.setTimeout(() => {
      api.get<Customer[]>(q ? `/api/v1/customers?search=${encodeURIComponent(q)}` : '/api/v1/customers')
        .then((cs) => setOptions((cs || []).filter((c) => c.active).slice(0, 8)))
        .catch(() => setOptions([]))
    }, q ? 250 : 0)
    return () => window.clearTimeout(t)
  }, [open, query, customer])

  const startAdd = () => {
    const q = query.trim()
    const looksLikePhone = /^[+\d\s]{7,}$/.test(q)
    setNewName(looksLikePhone ? '' : q)
    setNewPhone(looksLikePhone ? q : '')
    setAdding(true)
  }

  const addCustomer = async () => {
    if (busy) return
    setError('')
    if (!newName.trim()) return setError('Type the customer’s name.')
    if (newPhone.replace(/\D/g, '').length < 9) return setError('Type the customer’s phone number, for reminders about the balance.')
    setBusy(true)
    try {
      const c = await api.post<Customer>('/api/v1/customers', {
        name: newName.trim(), phone: newPhone.trim(), email: '', notes: 'added at lay-by', creditLimitCents: 0, priceTier: 'retail',
      })
      if (c) {
        setCustomer(c)
        setAdding(false)
      }
    } catch (e: any) {
      setError(errText(e) || 'Could not add the customer.')
    } finally {
      setBusy(false)
    }
  }

  const save = async () => {
    if (busy) return
    setError('')
    if (problem) return setError(problem)
    if (!customer) return setError('Pick the customer the goods are set aside for.')
    if (deposit < minDeposit) return setError(`The deposit must be at least ${formatMoney(minDeposit)}.`)
    if (deposit >= totals.total) return setError('That pays it all today. Charge it as a normal sale instead.')
    if (method === 'mpesa' && !/^[A-Za-z0-9]{10}$/.test(reference.trim())) return setError('Type the 10-character M-Pesa code from the customer’s SMS.')
    setBusy(true)
    try {
      const l = await api.post<Layby>('/api/v1/laybys', {
        customerId: customer.id,
        items: cart.lines.map((x) => ({ productId: x.productId, qtyMilli: x.qtyMilli })),
        depositCents: deposit,
        method,
        reference: method === 'mpesa' ? reference.trim().toUpperCase() : '',
        dueDate,
        note: note.trim(),
      })
      onCreated(l)
    } catch (e: any) {
      setError(errText(e) || 'Could not open the lay-by.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Lay-by" size="sm" footer={
      <>
        <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="primary" onClick={save} disabled={busy || !!problem}>
          {busy ? <Spinner className="border-t-white" /> : `Take ${formatMoney(deposit)} deposit`}
        </Button>
      </>
    }>
      <div className="space-y-3">
        <p className="text-sm text-ink-muted">
          {formatMoney(totals.total)} at today’s shelf prices. The goods come off the shelf count now and are sold when the last payment is in.
        </p>
        {problem && <p role="alert" className="text-danger-text text-sm font-semibold">{problem}</p>}
        <Field label="Customer">
          {customer ? (
            <div className="flex items-center justify-between rounded-input border border-line px-3 py-2">
              <span className="font-semibold text-ink">{customer.name}<span className="text-ink-muted font-normal"> · {customer.phone}</span></span>
              <button className="text-sm font-semibold text-ink-muted hover:text-ink" onClick={() => setCustomer(null)}>Change</button>
            </div>
          ) : adding ? (
            <div className="space-y-2 rounded-input border border-line p-3">
              <Input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Customer name" aria-label="New customer name" autoFocus />
              <Input value={newPhone} onChange={(e) => setNewPhone(e.target.value)} placeholder="Phone, 07XX XXX XXX" inputMode="tel" aria-label="New customer phone" />
              <div className="flex gap-2 justify-end">
                <Button variant="ghost" size="sm" onClick={() => setAdding(false)} disabled={busy}>Back</Button>
                <Button variant="secondary" size="sm" onClick={addCustomer} disabled={busy}>Add customer</Button>
              </div>
            </div>
          ) : (
            <>
              <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name or phone" autoFocus />
              <div className="mt-1 max-h-40 overflow-y-auto">
                {options.map((c) => (
                  <button key={c.id} onClick={() => setCustomer(c)} className="block w-full text-left px-2 py-1.5 rounded hover:bg-surface-2 text-sm">
                    {c.name} <span className="text-ink-muted">{c.phone}</span>
                  </button>
                ))}
                {options.length === 0 && <p className="text-sm text-ink-subtle px-2 py-1">No customer with that name or phone.</p>}
              </div>
              <button type="button" onClick={startAdd} className="mt-1 text-sm font-semibold text-brand hover:underline">
                + Add a new customer
              </button>
            </>
          )}
        </Field>
        <Field label="Deposit" hint={`At least ${formatMoney(minDeposit)} (${pct}%).`}>
          <MoneyInput value={deposit} onCents={setDeposit} />
        </Field>
        <Field label="Paid by">
          <Select value={method} onChange={(e) => setMethod(e.target.value as 'cash' | 'mpesa')}>
            <option value="cash">Cash</option>
            {canMpesaCode && <option value="mpesa">M-Pesa (type the code)</option>}
          </Select>
        </Field>
        {method === 'mpesa' && (
          <Field label="M-Pesa code">
            <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="e.g. SFK3ABCD12" maxLength={10} />
          </Field>
        )}
        <Field label="Pay by (optional)">
          <DateField label="Due date" value={dueDate} onChange={(v) => setDueDate(v)} className="w-full border border-line-strong rounded-input min-h-11" />
        </Field>
        <Field label="Note (optional)">
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. size 7, collect before school" />
        </Field>
        {error && <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p>}
      </div>
    </Modal>
  )
}
