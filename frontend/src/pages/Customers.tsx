// Customers — tabs, credit limits & store credit. Any active customer can
// be charged to tab (v1.5.0 policy: the credit limit is advisory — a
// human decides at the counter); store credit is prepaid money the shop
// owes them (topped up here, redeemed at checkout). The ledger is the
// audit trail (charges, payments, adjustments, loyalty, credit top-ups and
// redemptions). Cashiers see balances and take payments; managing customers
// needs customers.manage, topping up credit needs credit.manage.

import { useEffect, useState } from 'react'
import { api, Customer, CustomerStatement, LedgerEntry, OrderSummary } from '../lib/api'
import { useAuth } from '../stores/auth'
import { formatMoney } from '../lib/money'
import { Button, Card, EmptyState, Field, Input, Modal, RowMenu, Select, Spinner, StatusPill, Table, Tabs, Textarea, PageHeader } from '../components/ui'
import { toast } from '../stores/toasts'
import { BookUser, Ticket, ReceiptText, Banknote, Smartphone, BellRing } from 'lucide-react'
import { fmtDateTime } from '../lib/when'
import { ReminderModal, ReminderSettingsModal } from '../components/DebtReminders'
import { SetupModal } from './Promotions'
import { DebtAgeingCard, StatementView, TabPromptList } from '../components/Receivables'
import { errText } from '../lib/errors'
import { todayLocal } from '../lib/katime'

// Older backends may not send the prepaid balance yet — optional locally so
// the shared Customer type stays untouched.
type CustomerRow = Customer & { storeCreditCents?: number }

// Ledger kind labels; credit entries get their own colours (green = money
// the shop owes the customer went UP, amber = redeemed at checkout).
const KIND_META: Record<LedgerEntry['kind'], { label: string; cls?: string }> = {
  charge: { label: 'Charge' },
  payment: { label: 'Payment' },
  adjustment: { label: 'Adjustment' },
  opening: { label: 'Opening balance', cls: 'bg-pending-bg text-pending-text' },
  loyalty: { label: 'Loyalty' },
  credit_topup: { label: 'Credit top-up', cls: 'bg-paid-bg text-paid-text' },
  credit_redeem: { label: 'Credit redeemed', cls: 'bg-pending-bg text-pending-text' },
}

export function Customers() {
  const { can } = useAuth()
  const manage = can('customers.manage')
  const canCredit = can('credit.manage')
  const canTakePayment = can('pos.sell')
  const canRemind = can('marketing.send')
  const [customers, setCustomers] = useState<CustomerRow[] | null>(null)
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<CustomerRow | 'new' | null>(null)
  const [ledgerFor, setLedgerFor] = useState<CustomerRow | null>(null)
  const [ledger, setLedger] = useState<LedgerEntry[] | null>(null)
  const [openingFor, setOpeningFor] = useState<CustomerRow | null>(null)
  const [reverseFor, setReverseFor] = useState<LedgerEntry | null>(null)
  const [payFor, setPayFor] = useState<CustomerRow | null>(null)
  const [creditFor, setCreditFor] = useState<CustomerRow | null>(null)
  const [redeemFor, setRedeemFor] = useState<CustomerRow | null>(null)
  const [historyFor, setHistoryFor] = useState<CustomerRow | null>(null)
  const [history, setHistory] = useState<OrderSummary[] | null>(null)
  const [statementFor, setStatementFor] = useState<{ id: number; name: string } | null>(null)
  const [ageingKey, setAgeingKey] = useState(0)
  const [remindFor, setRemindFor] = useState<number | null>(null)
  const [reminders, setReminders] = useState(false)
  const [smsSetup, setSmsSetup] = useState(false)

  const load = async (q = search) => {
    try {
      setCustomers(await api.get<Customer[]>(`/api/v1/customers?search=${encodeURIComponent(q)}`))
    } catch (e: any) {
      toast.error('Load failed', errText(e))
    }
  }
  useEffect(() => { load('') }, [])
  useEffect(() => {
    const t = window.setTimeout(() => load(), 250)
    return () => window.clearTimeout(t)
  }, [search])

  const openHistory = async (c: Customer) => {
    setHistoryFor(c)
    setHistory(null)
    try {
      setHistory(await api.get<OrderSummary[]>(`/api/v1/customers/${c.id}/orders`))
    } catch (e: any) {
      toast.error('History failed', errText(e))
    }
  }

  const reversedIds = new Set((ledger ?? []).filter((e) => e.reversalOf).map((e) => e.reversalOf as number))

  const openLedger = async (c: Customer) => {
    setLedgerFor(c)
    setLedger(null)
    try {
      setLedger(await api.get<LedgerEntry[]>(`/api/v1/customers/${c.id}/ledger`))
    } catch (e: any) {
      toast.error('Ledger failed', errText(e))
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader title="Customers"
        subtitle="Tabs, store credit and loyalty points"
        actions={manage ? <Button variant="primary" size="sm" onClick={() => setEditing('new')}>+ Customer</Button> : undefined}
      />
      <Card pad={false}>
        <div className="px-4 py-3">
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name or phone" aria-label="Search customers" />
        </div>
        {!customers ? (
          <div className="py-12 flex justify-center"><Spinner /></div>
        ) : customers.length === 0 ? (
          <EmptyState icon={<BookUser size={24} strokeWidth={2.25} />} title="No customers" />
        ) : (
          <Table head={['Customer', 'Balance', 'Store credit', 'Limit', 'Loyalty', 'Status', '']}>
            {customers.map((c) => (
              <tr key={c.id} className={c.active ? '' : 'opacity-50'}>
                <td className="px-3 py-2.5">
                  <p className="font-semibold text-ink text-sm">
                    {c.name}
                    {c.priceTier === 'wholesale' && (
                      <span className="ml-1.5 inline-flex items-center px-1.5 py-0.5 rounded-pill bg-pending-bg text-pending-text text-xs font-semibold align-middle">
                        WHOLESALE
                      </span>
                    )}
                  </p>
                  <p className="text-xs text-ink-subtle">{c.phone || 'no phone'}</p>
                </td>
                <td className={`px-3 py-2.5 text-sm font-bold ${c.balanceCents > 0 ? 'text-danger-text' : 'text-ink-muted'}`}>
                  {formatMoney(c.balanceCents)}
                </td>
                <td className={`px-3 py-2.5 text-sm font-bold ${(c.storeCreditCents ?? 0) > 0 ? 'text-paid-text' : 'text-ink-subtle'}`}>
                  {c.storeCreditCents !== undefined ? formatMoney(c.storeCreditCents) : '-'}
                </td>
                <td className="px-3 py-2.5 text-sm text-ink-muted">
                  {c.creditLimitCents > 0 ? formatMoney(c.creditLimitCents) : 'None'}
                </td>
                <td className="px-3 py-2.5 text-sm text-ink-muted">{c.loyaltyPoints} pts</td>
                <td className="px-3 py-2.5">
                  <StatusPill status={c.active ? 'paid' : 'void'} label={c.active ? 'Active' : 'Inactive'} />
                </td>
                <td className="px-3 py-2.5 text-right whitespace-nowrap">
                  <span className="inline-flex items-center gap-1">
                    {c.balanceCents > 0 && canTakePayment ? (
                      <Button size="sm" variant="secondary" onClick={() => setPayFor(c)}>Take payment</Button>
                    ) : (
                      <Button size="sm" variant="ghost" onClick={() => openHistory(c)}>History</Button>
                    )}
                    <RowMenu
                      ariaLabel={`More actions for ${c.name}`}
                      items={[
                        c.balanceCents > 0 && canTakePayment && { label: 'Purchase history', onSelect: () => openHistory(c) },
                        c.balanceCents > 0 && canRemind && { label: 'Send reminder', onSelect: () => setRemindFor(c.id) },
                        { label: 'Ledger', onSelect: () => openLedger(c) },
                        { label: 'Statement', onSelect: () => setStatementFor({ id: c.id, name: c.name }) },
                        canCredit && { label: 'Top up store credit', onSelect: () => setCreditFor(c) },
                        canCredit && { label: 'Redeem gift card', onSelect: () => setRedeemFor(c) },
                        manage && { label: 'Opening balance', onSelect: () => setOpeningFor(c) },
                        manage && { label: 'Edit customer', onSelect: () => setEditing(c) },
                      ]}
                    />
                  </span>
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <Modal open={editing !== null} onClose={() => setEditing(null)} title={editing === 'new' ? 'New customer' : 'Edit customer'}>
        {editing && <CustomerForm initial={editing === 'new' ? null : editing} onDone={() => { setEditing(null); load() }} />}
      </Modal>

      <DebtAgeingCard key={ageingKey} onStatement={(id, name) => setStatementFor({ id, name })}
        onRemind={canRemind ? setRemindFor : undefined}
        onReminderSettings={canRemind ? () => setReminders(true) : undefined} />

      {remindFor !== null && !smsSetup && (
        <ReminderModal customerId={remindFor} onClose={() => setRemindFor(null)} onSetup={() => setSmsSetup(true)}
          onSent={() => { setRemindFor(null); setAgeingKey((k) => k + 1) }} />
      )}
      {reminders && !smsSetup && <ReminderSettingsModal onClose={() => { setReminders(false); setAgeingKey((k) => k + 1) }} onSetup={() => setSmsSetup(true)} />}
      {smsSetup && <SetupModal onClose={() => setSmsSetup(false)} />}

      <Modal open={statementFor !== null} onClose={() => setStatementFor(null)} title={statementFor ? `Statement, ${statementFor.name}` : 'Statement'} size="lg">
        {statementFor && <StatementView customerId={statementFor.id} onChanged={() => { load(); setAgeingKey((k) => k + 1) }} />}
      </Modal>

      <Modal open={historyFor !== null} onClose={() => { setHistoryFor(null); setHistory(null) }} title={historyFor ? `Purchases, ${historyFor.name}` : 'Purchase history'} size="lg">
        {!history ? (
          <div className="py-8 flex justify-center"><Spinner /></div>
        ) : history.length === 0 ? (
          <EmptyState icon={<ReceiptText size={24} strokeWidth={2.25} />} title="No purchases yet" body="Sales with this customer's phone attached will appear here." />
        ) : (
          <Table head={['Order', 'Status', 'When', 'Total']}>
            {history.map((o) => (
              <tr key={o.id}>
                <td className="px-3 py-2 font-semibold text-ink text-sm tabular">{o.number}</td>
                <td className="px-3 py-2">
                  <StatusPill status={o.status === 'PAID' ? 'paid' : o.status === 'PENDING' ? 'pending' : 'void'} label={o.status} />
                </td>
                <td className="px-3 py-2 text-xs text-ink-subtle">{fmtDateTime(o.paidAt || o.createdAt)}</td>
                <td className="px-3 py-2 font-bold tabular text-ink">{formatMoney(o.totalCents)}</td>
              </tr>
            ))}
          </Table>
        )}
      </Modal>

      <Modal open={ledgerFor !== null} onClose={() => { setLedgerFor(null); setLedger(null) }} title={ledgerFor ? `Ledger, ${ledgerFor.name}` : 'Ledger'} size="lg">
        {!ledger ? (
          <div className="py-8 flex justify-center"><Spinner /></div>
        ) : ledger.length === 0 ? (
          <EmptyState icon={<BookUser size={24} strokeWidth={2.25} />} title="No entries yet" />
        ) : (
          <Table head={['When', 'Kind', 'Amount', 'Balance', 'Note', '']}>
            {ledger.map((e) => {
              const kind = KIND_META[e.kind] ?? { label: e.kind }
              const isCredit = e.kind === 'credit_topup' || e.kind === 'credit_redeem'
              const cancelled = reversedIds.has(e.id)
              return (
                <tr key={e.id} className={cancelled ? 'opacity-50' : ''}>
                  <td className="px-3 py-2 text-xs text-ink-subtle">{fmtDateTime(e.createdAt)}</td>
                  <td className="px-3 py-2">
                    {kind.cls ? (
                      <span className={`inline-flex items-center px-2 py-0.5 rounded-pill text-xs font-semibold ${kind.cls}`}>
                        {kind.label}
                      </span>
                    ) : (
                      <span className="text-xs font-semibold text-ink">{kind.label}</span>
                    )}
                    {e.reversalOf ? <span className="ml-1 text-xs text-ink-subtle">reversal</span> : null}
                  </td>
                  <td className={`px-3 py-2 text-xs font-semibold ${isCredit ? kind.cls : e.amountCents > 0 ? 'text-danger-text' : 'text-paid-text'}`}>
                    {e.amountCents > 0 ? '+' : ''}{formatMoney(e.amountCents)}
                  </td>
                  <td className="px-3 py-2 text-xs font-semibold text-ink-muted">
                    {e.balanceAfter !== undefined ? formatMoney(e.balanceAfter) : '-'}
                  </td>
                  <td className="px-3 py-2 text-xs text-ink-muted max-w-48 truncate">{e.note}</td>
                  <td className="px-3 py-2 text-right whitespace-nowrap">
                    {manage && e.orderId === 0 && !cancelled && !e.reversalOf && (
                      <Button size="sm" variant="ghost" onClick={() => setReverseFor(e)}>Reverse</Button>
                    )}
                  </td>
                </tr>
              )
            })}
          </Table>
        )}
      </Modal>

      <Modal open={openingFor !== null} onClose={() => setOpeningFor(null)} title={openingFor ? `Opening balance, ${openingFor.name}` : 'Opening balance'} size="sm">
        {openingFor && <OpeningBalanceForm customer={openingFor} onDone={() => { setOpeningFor(null); load() }} />}
      </Modal>

      <Modal open={reverseFor !== null} onClose={() => setReverseFor(null)} title="Reverse ledger entry" size="sm">
        {reverseFor && ledgerFor && (
          <ReverseForm
            customer={ledgerFor}
            entry={reverseFor}
            onDone={() => { setReverseFor(null); openLedger(ledgerFor); load() }}
          />
        )}
      </Modal>

      <Modal open={payFor !== null} onClose={() => setPayFor(null)} title={payFor ? `Take payment, ${payFor.name}` : 'Take payment'}>
        {payFor && <PaymentForm customer={payFor} onDone={() => { setPayFor(null); load() }} />}
      </Modal>

      <Modal
        open={creditFor !== null}
        onClose={() => setCreditFor(null)}
        title={creditFor ? `Top up credit, ${creditFor.name}` : 'Top up credit'}
        size="sm"
      >
        {creditFor && <CreditTopUpForm customer={creditFor} onDone={() => { setCreditFor(null); load() }} />}
      </Modal>

      <Modal
        open={redeemFor !== null}
        onClose={() => setRedeemFor(null)}
        title="Redeem gift card"
        size="sm"
      >
        {redeemFor && (
          <GiftCardRedeemForm
            initial={redeemFor}
            onDone={() => {
              setRedeemFor(null)
              load()
              // A minted card lands as store credit — keep the open ledger honest.
              if (ledgerFor) openLedger(ledgerFor)
            }}
          />
        )}
      </Modal>
    </div>
  )
}

function CustomerForm({ initial, onDone }: { initial: Customer | null; onDone: () => void }) {
  const [name, setName] = useState(initial?.name || '')
  const [phone, setPhone] = useState(initial?.phone || '')
  const [email, setEmail] = useState(initial?.email || '')
  const [notes, setNotes] = useState(initial?.notes || '')
  const [limit, setLimit] = useState(initial ? String(initial.creditLimitCents / 100) : '')
  // v1.6.3: retail is the default tier — older backends that don't send
  // priceTier come back undefined and stay retail.
  const [tier, setTier] = useState<'retail' | 'wholesale'>(initial?.priceTier === 'wholesale' ? 'wholesale' : 'retail')
  const [active, setActive] = useState(initial?.active ?? true)
  // v1.12: consent to offers (Data Protection Act) — off until the customer says yes
  const [offers, setOffers] = useState(!!initial?.marketingOptIn)
  const [noReminders, setNoReminders] = useState(!!initial?.noDebtReminders)
  const [busy, setBusy] = useState(false)

  const save = async () => {
    if (!name.trim()) {
      toast.error('Name required')
      return
    }
    setBusy(true)
    try {
      const body = {
        name: name.trim(),
        phone: phone.trim(),
        email: email.trim(),
        notes: notes.trim(),
        creditLimitCents: Math.max(0, Math.round(Number(limit || '0') * 100)),
        priceTier: tier,
        ...(initial ? { active } : {}),
      }
      let id = initial?.id ?? 0
      if (initial) {
        await api.put(`/api/v1/customers/${initial.id}`, body)
        toast.success('Customer updated')
      } else {
        const c = await api.post<Customer>('/api/v1/customers', body)
        id = c?.id ?? 0
        toast.success('Customer added')
      }
      if (id && offers !== !!initial?.marketingOptIn) {
        await api.put(`/api/v1/customers/${id}/marketing`, { optIn: offers })
      }
      if (id && noReminders !== !!initial?.noDebtReminders) {
        await api.put(`/api/v1/customers/${id}/reminders-off`, { off: noReminders })
      }
      onDone()
    } catch (e: any) {
      toast.error('Save failed', errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <Field label="Name">
        <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder="e.g. Mama Mboga" />
      </Field>
      <Field label="Phone" hint="Keys the shared purchase history, one customer per number">
        <Input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" placeholder="07XX XXX XXX" />
      </Field>
      <Field label="Email (optional)">
        <Input value={email} onChange={(e) => setEmail(e.target.value)} type="email" placeholder="name@example.com" />
      </Field>
      <Field label="Notes (optional)">
        <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Preferences, sizes, delivery notes…" />
      </Field>
      <Field label="Credit limit (KES, advisory)" hint="A note for the counter only. Tab charges are allowed for every customer, whatever this number says.">
        <Input value={limit} onChange={(e) => setLimit(e.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" placeholder="0" />
      </Field>
      <Field label="Price tier" hint="Wholesale customers auto-get each product's wholesale price at the till.">
        <Select value={tier} onChange={(e) => setTier(e.target.value as 'retail' | 'wholesale')}>
          <option value="retail">Retail prices</option>
          <option value="wholesale">Wholesale prices</option>
        </Select>
      </Field>
      <label className="flex items-start gap-2 text-sm font-semibold text-ink">
        <input type="checkbox" checked={offers} onChange={(e) => setOffers(e.target.checked)} className="w-5 h-5 mt-0.5" />
        <span>OK to send offers by SMS / WhatsApp<span className="block text-xs font-normal text-ink-subtle">Tick only when the customer agreed. They can stop any time.</span></span>
      </label>
      <label className="flex items-start gap-2 text-sm font-semibold text-ink">
        <input type="checkbox" checked={noReminders} onChange={(e) => setNoReminders(e.target.checked)} className="w-5 h-5 mt-0.5" />
        <span>No automatic payment reminders<span className="block text-xs font-normal text-ink-subtle">Tick for a customer you'd rather speak to yourself.</span></span>
      </label>
      {initial && (
        <label className="flex items-center gap-2 text-sm font-semibold text-ink">
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} className="w-5 h-5" />
          Active
        </label>
      )}
      <Button variant="primary" size="lg" className="w-full" onClick={save} disabled={busy}>
        {busy ? <Spinner /> : initial ? 'Save' : 'Add customer'}
      </Button>
    </div>
  )
}

type PayMethod = 'cash' | 'mpesa' | 'prompt'

function PaymentForm({ customer, onDone }: { customer: Customer; onDone: () => void }) {
  const [method, setMethod] = useState<PayMethod>('cash')
  const [amount, setAmount] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Prompts go per unpaid tab sale; the statement lists them.
  const [tabs, setTabs] = useState<CustomerStatement | null>(null)
  useEffect(() => {
    if (method !== 'prompt' || tabs) return
    const day = todayLocal()
    api.get<CustomerStatement>(`/api/v1/customers/${customer.id}/statement?from=${day}&to=${day}`)
      .then(setTabs)
      .catch((e) => setError(errText(e, 'Could not load the unpaid tab sales.')))
  }, [method, tabs, customer.id])

  const cents = Math.round(Number(amount || '0') * 100)
  const codeOk = /^[A-Z0-9]{10}$/.test(code)

  const pay = async () => {
    setError('')
    if (!(cents > 0)) {
      setError('Enter the amount the customer paid.')
      return
    }
    if (method === 'mpesa' && !codeOk) {
      setError('Type the 10-character code from the M-Pesa message.')
      return
    }
    setBusy(true)
    try {
      await api.post(`/api/v1/customers/${customer.id}/payments`,
        method === 'mpesa' ? { amountCents: cents, method: 'mpesa', receiptCode: code } : { amountCents: cents, method: 'cash' })
      toast.success('Payment recorded', `${formatMoney(cents)} ${method === 'mpesa' ? 'by M-Pesa' : 'in cash'}`)
      onDone()
    } catch (e: any) {
      setError(errText(e, 'Could not record the payment.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-ink-muted">
        Owes <span className="font-bold text-danger-text tabular">{formatMoney(customer.balanceCents)}</span>
      </p>
      <div>
        <p className="text-sm font-semibold text-ink-muted mb-1">How did they pay?</p>
        <Tabs
          tabs={[
            { key: 'cash' as const, label: 'Cash', icon: <Banknote size={15} strokeWidth={2.25} aria-hidden /> },
            { key: 'mpesa' as const, label: 'M-Pesa code', icon: <Smartphone size={15} strokeWidth={2.25} aria-hidden /> },
            { key: 'prompt' as const, label: 'M-Pesa request', icon: <BellRing size={15} strokeWidth={2.25} aria-hidden /> },
          ]}
          value={method}
          onChange={(m) => { setMethod(m); setError('') }}
        />
      </div>
      {method === 'prompt' ? (
        tabs ? (
          <TabPromptList openTabs={tabs.openTabs} initialPhone={tabs.customer.phone || customer.phone || ''} onPaid={onDone} />
        ) : !error ? (
          <div className="py-4 flex justify-center"><Spinner /></div>
        ) : null
      ) : (
        <>
          <Field label="Amount (KES)">
            <div className="flex gap-2">
              <Input value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" autoFocus placeholder="0.00" aria-label="Amount paid" />
              <Button variant="secondary" onClick={() => setAmount((customer.balanceCents / 100).toFixed(2))}>Full amount</Button>
            </div>
          </Field>
          {method === 'mpesa' && (
            <Field label="M-Pesa code" hint="10 characters, from the customer's M-Pesa message.">
              <Input value={code} onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10))} placeholder="SLK4AB12CD" className="font-mono" aria-label="M-Pesa code" />
            </Field>
          )}
          {method === 'cash' && <p className="text-xs text-ink-subtle">Cash goes into this drawer and counts at the shift close.</p>}
          <Button variant="primary" size="lg" className="w-full" onClick={pay} disabled={busy}>
            {busy ? <Spinner /> : method === 'mpesa' ? 'Record M-Pesa payment' : 'Record cash payment'}
          </Button>
        </>
      )}
      {error && <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p>}
    </div>
  )
}

// Prepaid store credit: money the customer has paid up front that the shop
// owes them. Needs credit.manage. The server records a credit_topup ledger
// entry and returns the updated customer.
function CreditTopUpForm({ customer, onDone }: { customer: CustomerRow; onDone: () => void }) {
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)

  const topUp = async () => {
    const cents = Math.round(Number(amount || '0') * 100)
    if (!(cents > 0)) {
      toast.error('Enter an amount')
      return
    }
    setBusy(true)
    try {
      await api.post<Customer>(`/api/v1/customers/${customer.id}/credit-topup`, { amountCents: cents, note: note.trim() })
      toast.success('Credit topped up', `${customer.name}, ${formatMoney(cents)}`)
      onDone()
    } catch (e: any) {
      toast.error('Top-up failed', errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-ink-muted">
        Store credit is prepaid money the shop owes the customer, they spend it at checkout.
        {customer.storeCreditCents !== undefined && (
          <> Current balance: <strong className="text-paid-text">{formatMoney(customer.storeCreditCents)}</strong>.</>
        )}
      </p>
      <Field label="Amount received (KES)">
        <Input value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" autoFocus placeholder="0.00" />
      </Field>
      <Field label="Note (optional)" hint="Printed in the ledger, e.g. cash received, refund issued as credit.">
        <Textarea value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <Button variant="primary" size="lg" className="w-full" onClick={topUp} disabled={busy}>
        {busy ? <Spinner /> : 'Top up credit'}
      </Button>
    </div>
  )
}

// Gift-card redemption (credit.manage, like the top-up): converts a minted
// code into the customer's prepaid store credit. The server matches codes
// case-insensitively and returns the updated customer — the credited amount
// is the store-credit delta.
function GiftCardRedeemForm({ initial, onDone }: { initial: CustomerRow; onDone: () => void }) {
  const [code, setCode] = useState('')
  const [customer, setCustomer] = useState<CustomerRow | null>(initial)
  const [query, setQuery] = useState(initial.name)
  const [options, setOptions] = useState<CustomerRow[]>([])
  const [busy, setBusy] = useState(false)

  // Customer picker search (same debounce pattern as checkout).
  useEffect(() => {
    const q = query.trim()
    if (!q || customer) return
    const t = window.setTimeout(async () => {
      try {
        setOptions(await api.get<CustomerRow[]>(`/api/v1/customers?search=${encodeURIComponent(q)}`))
      } catch {
        /* offline — the picker needs the server */
      }
    }, 250)
    return () => window.clearTimeout(t)
  }, [query, customer])

  const redeem = async () => {
    const trimmed = code.trim()
    if (!customer) {
      toast.error('Pick a customer')
      return
    }
    if (!trimmed) {
      toast.error('Enter the gift card code')
      return
    }
    setBusy(true)
    try {
      const r = await api.post<{ customer: CustomerRow }>('/api/v1/gift-cards/redeem', {
        code: trimmed,
        customerId: customer.id,
      })
      const updated = r?.customer
      const credited = updated && updated.storeCreditCents !== undefined
        ? updated.storeCreditCents - (customer.storeCreditCents ?? 0)
        : 0
      toast.success(
        'Gift card redeemed',
        credited > 0
          ? `${trimmed.toUpperCase()}, ${formatMoney(credited)} credited to ${updated?.name ?? customer.name}`
          : `${customer.name}, store credit now ${formatMoney(updated?.storeCreditCents ?? 0)}`,
      )
      onDone()
    } catch (e: any) {
      toast.error('Redeem failed', errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-ink-muted">
        The card's remaining value becomes store credit for the customer, one ledger entry, spendable at checkout.
      </p>
      <Field label="Gift card code" hint="Printed on the card, e.g. GC-KQ7P-2MX9. Case doesn't matter.">
        <Input
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase())}
          placeholder="GC-XXXX-XXXX"
          className="font-mono uppercase tracking-wider font-semibold"
          autoFocus
          onKeyDown={(e) => e.key === 'Enter' && redeem()}
        />
      </Field>
      <Field label="Customer">
        <Input
          value={customer ? `${customer.name}${customer.phone ? ` · ${customer.phone}` : ''}` : query}
          onChange={(e) => { setCustomer(null); setQuery(e.target.value) }}
          placeholder="Type a name or phone…"
        />
      </Field>
      {!customer && options.length > 0 && (
        <div className="border border-line rounded-input overflow-hidden">
          {options.slice(0, 6).map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => { setCustomer(c); setOptions([]) }}
              className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left hover:bg-surface-muted active:bg-surface-muted"
            >
              <span>
                <span className="block text-sm font-semibold text-ink">{c.name}</span>
                <span className="block text-xs text-ink-subtle">{c.phone || 'no phone'}</span>
              </span>
              <span className="text-xs font-semibold text-ink-muted">
                {c.storeCreditCents !== undefined ? `${formatMoney(c.storeCreditCents)} credit` : ''}
              </span>
            </button>
          ))}
        </div>
      )}
      {!customer && !options.length && (
        <p className="text-xs text-ink-subtle flex items-center gap-1.5">
          <Ticket size={13} strokeWidth={2.25} aria-hidden />
          Search above and pick who receives the credit.
        </p>
      )}
      <Button variant="primary" size="lg" className="w-full" onClick={redeem} disabled={busy || !customer || !code.trim()}>
        {busy ? <Spinner /> : 'Redeem to store credit'}
      </Button>
    </div>
  )
}

// v1.7.0 — opening balance: the debt a customer carried in when the shop
// joined, recorded as a first-class ledger row (never a bare number —
// bare numbers can't be receipted, matched, or disputed).
function OpeningBalanceForm({ customer, onDone }: { customer: CustomerRow; onDone: () => void }) {
  const [amount, setAmount] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)

  const save = async () => {
    const cents = Math.round(Number(amount || '0') * 100)
    if (cents === 0) {
      toast.error('Enter an amount (use a minus for money the customer overpaid)')
      return
    }
    setBusy(true)
    try {
      await api.post<Customer>(`/api/v1/customers/${customer.id}/opening-balance`, { amountCents: cents, note: note.trim() || 'opening balance' })
      toast.success('Opening balance recorded', `${customer.name}, ${formatMoney(cents)}`)
      onDone()
    } catch (e: any) {
      toast.error('Opening balance failed', errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-ink-muted">
        Debt the customer already owes from before the shop started using LedgerPOS
        (an old notebook balance). Positive = they owe the shop. It lands in the
        ledger like any other charge and can be receipted and reversed.
      </p>
      <Field label="Amount owed (KES)">
        <Input value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^\d.-]/g, ''))} inputMode="decimal" autoFocus placeholder="0.00" />
      </Field>
      <Field label="Note (optional)" hint="e.g. old book balance, carried from October.">
        <Textarea value={note} onChange={(e) => setNote(e.target.value)} />
      </Field>
      <Button variant="primary" size="lg" className="w-full" onClick={save} disabled={busy}>
        {busy ? <Spinner /> : 'Record opening balance'}
      </Button>
    </div>
  )
}

// v1.7.0 — soft reversal: cancels one manual ledger entry with a mirrored
// row; the original is never edited or deleted.
function ReverseForm({ customer, entry, onDone }: { customer: CustomerRow; entry: LedgerEntry; onDone: () => void }) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)

  const reverse = async () => {
    if (!reason.trim()) {
      toast.error('A reversal reason is required')
      return
    }
    setBusy(true)
    try {
      await api.post<Customer>(`/api/v1/customers/${customer.id}/ledger/${entry.id}/reverse`, { reason: reason.trim() })
      toast.success('Entry reversed', formatMoney(-entry.amountCents))
      onDone()
    } catch (e: any) {
      toast.error('Reversal failed', errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-sm text-ink-muted">
        Cancels <strong className="text-ink">{entry.kind}</strong> of{' '}
        <strong className="text-ink">{formatMoney(entry.amountCents)}</strong> with a mirrored
        entry. The original row stays in the ledger for the audit trail.
      </p>
      <Field label="Reason (required)" hint="e.g. entered twice, wrong amount, customer paid the old book instead.">
        <Textarea value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
      </Field>
      <Button variant="primary" size="lg" className="w-full" onClick={reverse} disabled={busy || !reason.trim()}>
        {busy ? <Spinner /> : 'Reverse entry'}
      </Button>
    </div>
  )
}
