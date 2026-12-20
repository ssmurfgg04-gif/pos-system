// Orders — searchable history with a detail drawer, void with reason,
// manual receipt completion for pending M-Pesa orders, receipt print link.
// Voided orders surface their reason; discounts, redeemed points and
// Paystack payments (card / M-Money via Paystack) render in the detail.
// v1.6.3: paid orders can be partially returned (cash or store credit)
// from a Return row action, and a Returns tab lists every ReturnDoc.

import { useEffect, useMemo, useState } from 'react'
import { api, Customer, DesignJob, GiftCard, Order, OrderEvent, OrderItem, ReturnDoc, WhatsAppContact } from '../lib/api'
import { useAuth, hasAny } from '../stores/auth'
import { openCustomerChat } from '../lib/whatsapp'
import { Button, Card, DateField, EmptyState, Input, Modal, Select, Spinner, StatusPill, Table, Tabs, Textarea, Field, PageHeader } from '../components/ui'
import { InlineReceipt, ReceiptModal } from '../components/Receipt'
import { RefundSlipView } from '../components/RefundSlip'
import { useBranding } from '../stores/branding'
import { centsToAmount, formatMoney, spread } from '../lib/money'
import { fmtQty } from '../lib/qty'
import { itemQtyLabel } from '../lib/packs'
import { toast } from '../stores/toasts'
import { saleProfit } from '../lib/profit'
import { ReceiptText, Banknote, Smartphone, AlertTriangle, Printer, BookUser, CreditCard, Wallet, MessageCircle, Briefcase, History, Undo2, Search } from 'lucide-react'
import { fmtDateTime, fmtTime } from '../lib/when'
import { errText } from '../lib/errors'
import { canRecheck, isOnTab, orderPill, owesLine, paymentSummary, voidBlockReason } from '../lib/orderview'

// Newer orders carry checkout extras the shared Order type doesn't declare
// yet — optional locally so the shared type stays untouched.
type OrderDetail = Order & {
  discountCents?: number
  discountLabel?: string
  pointsRedeemed?: number
}

export function PaymentLabel({ method }: { method?: string }) {
  return method === 'cash' ? (
    <span className="inline-flex items-center gap-1.5"><Banknote size={14} strokeWidth={2.25} aria-hidden />Cash</span>
  ) : method === 'mpesa' ? (
    <span className="inline-flex items-center gap-1.5"><Smartphone size={14} strokeWidth={2.25} aria-hidden />M-Pesa</span>
  ) : method === 'account' ? (
    <span className="inline-flex items-center gap-1.5"><BookUser size={14} strokeWidth={2.25} aria-hidden />Tab</span>
  ) : method === 'paystack' ? (
    <span className="inline-flex items-center gap-1.5"><CreditCard size={14} strokeWidth={2.25} aria-hidden />Card / M-Money</span>
  ) : method === 'credit' ? (
    <span className="inline-flex items-center gap-1.5"><Wallet size={14} strokeWidth={2.25} aria-hidden />Store credit</span>
  ) : method === 'layby' ? (
    <span className="inline-flex items-center gap-1.5"><Wallet size={14} strokeWidth={2.25} aria-hidden />Lay-by</span>
  ) : (
    <span>-</span>
  )
}

const isTabOrder = isOnTab

export function Orders() {
  const canVoid = useAuth((s) => !!s.user?.permissions.includes('pos.void'))
  const canManual = useAuth((s) => !!s.user?.permissions.includes('payments.manual'))
  const canSell = useAuth((s) => !!s.user?.permissions.includes('pos.sell'))
  const canAssign = useAuth((s) => !!s.user?.permissions.includes('orders.assign'))
  const canReturn = useAuth((s) => !!s.user?.permissions.includes('returns.manage'))
  // v1.6.2: contacting a customer is orders.notify work, but till roles
  // created before that key existed hold pos.sell — either may open the
  // interface (matches the server's RequirePermissionAny on /notify).
  const canNotify = useAuth((s) => hasAny(s.user, 'orders.notify', 'pos.sell'))
  const canViewAll = useAuth((s) => !!s.user?.permissions.includes('orders.view.all'))
  const [settleFor, setSettleFor] = useState<Order | null>(null)
  const [orders, setOrders] = useState<Order[] | null>(null)
  const [status, setStatus] = useState<'all' | 'PAID' | 'PENDING' | 'VOIDED' | 'RETURNS'>('all')
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<Order | null>(null)
  const [voiding, setVoiding] = useState<Order | null>(null)
  const [manualFor, setManualFor] = useState<Order | null>(null)
  const [discrepancyOnly, setDiscrepancyOnly] = useState(false)
  const [receiptFor, setReceiptFor] = useState<Order | null>(null)
  const [checkingId, setCheckingId] = useState<number | null>(null)
  // v1.6.3: returns ledger + the return modal target.
  const [returning, setReturning] = useState<Order | null>(null)
  const [returns, setReturns] = useState<ReturnDoc[] | null>(null)
  // v1.17: a return's refund slip (Returns list, and right after a return).
  const [slipFor, setSlipFor] = useState<ReturnDoc | null>(null)

  // Query UI (v1.6.0): the server filters by date (EAT calendar days),
  // cashier (orders.view.all holders only) and serves pages of PAGE rows.
  // We fetch PAGE+1 to know whether an Older page exists without a
  // separate count query.
  const PAGE = 50
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [cashier, setCashier] = useState('all')
  const [cashiers, setCashiers] = useState<{ id: number; name: string }[]>([])
  const [offset, setOffset] = useState(0)
  const [hasMore, setHasMore] = useState(false)

  // Re-verify a stuck PENDING order's charges with the provider — the
  // recovery path for money that arrived after the till stopped watching
  // (late M-Pesa PIN entry). Completes the sale exactly-once when paid.
  const recheck = async (o: Order) => {
    if (checkingId) return
    setCheckingId(o.id)
    try {
      const r = await api.post<{ order: Order; message: string }>(`/api/v1/orders/${o.id}/recheck`, {})
      if (r?.order?.status === 'PAID') {
        toast.success('Payment confirmed', `${r.order.number}, the money arrived, order is now paid`)
        load()
      } else {
        toast.info('No payment yet', r?.message || 'No confirmed payment for this order yet.')
      }
    } catch (e: any) {
      toast.error('Check failed', errText(e, 'Could not re-check the payment.'))
    } finally {
      setCheckingId(null)
    }
  }

  const load = async () => {
    // The Returns tab does not query orders — its own effect fetches those.
    if (status === 'RETURNS') return
    try {
      const q = new URLSearchParams({ limit: String(PAGE + 1), offset: String(offset) })
      if (status !== 'all') q.set('status', status)
      if (search.trim()) q.set('search', search.trim())
      if (from) q.set('from', from)
      if (to) q.set('to', to)
      if (cashier !== 'all') q.set('cashierId', cashier)
      const rows = await api.get<Order[]>(`/api/v1/orders?${q}`)
      setHasMore(rows.length > PAGE)
      setOrders(rows.slice(0, PAGE))
    } catch (e: any) {
      toast.error('Load failed', errText(e))
    }
  }
  useEffect(() => { load() }, [status, from, to, cashier, offset])

  // Returns ledger (v1.6.3): refetched whenever the tab is opened.
  useEffect(() => {
    if (status !== 'RETURNS') return
    let alive = true
    api.get<ReturnDoc[]>('/api/v1/returns')
      .then((rows) => { if (alive) setReturns(rows) })
      .catch((e: any) => { if (alive) { setReturns([]); toast.error('Load failed', errText(e)) } })
    return () => { alive = false }
  }, [status])

  // Cashier dropdown options — only full-order viewers get the filter
  // (the endpoint 403s anyone else; their list is their own sales).
  useEffect(() => {
    if (!canViewAll) return
    api.get<{ id: number; name: string }[]>('/api/v1/orders/cashiers').then(setCashiers).catch(() => setCashiers([]))
  }, [canViewAll])

  // A filter change means a fresh result set — always start at page one.
  const resetPage = () => setOffset(0)

  const shown = useMemo(
    () => (orders ?? []).filter((o) => !discrepancyOnly || o.discrepancy),
    [orders, discrepancyOnly],
  )

  return (
    <div className="space-y-4">
      <PageHeader title="Orders"
        subtitle={status === 'RETURNS'
          ? (returns ? `${returns.length} shown` : 'Loading…')
          : (orders ? `${shown.length} shown` : 'Loading…')}
        actions={
          status !== 'RETURNS' ? (
            <label className="flex items-center gap-2 text-sm font-semibold text-ink-muted cursor-pointer">
              <input type="checkbox" checked={discrepancyOnly} onChange={(e) => setDiscrepancyOnly(e.target.checked)} className="w-4.5 h-4.5 accent-brand" />
              Only amounts that don't match
            </label>
          ) : undefined
        }
      />
      <Card pad={false}>
        <div className="px-4 py-3 flex flex-wrap xl:flex-nowrap items-center gap-2">
          <Tabs
            compact
            tabs={[
              { key: 'all' as const, label: 'All' },
              { key: 'PAID' as const, label: 'Paid' },
              { key: 'PENDING' as const, label: 'Not paid yet' },
              { key: 'VOIDED' as const, label: 'Cancelled' },
              { key: 'RETURNS' as const, label: 'Returns', icon: <Undo2 size={15} strokeWidth={2.25} aria-hidden /> },
            ]}
            value={status}
            onChange={setStatus}
          />
          {status !== 'RETURNS' && (
            <>
              <form className="flex-1 min-w-40 flex" role="search" onSubmit={(e) => { e.preventDefault(); resetPage(); load() }}>
                <div className="relative w-full">
                  <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Order, customer, code, phone" aria-label="Search orders" className="pr-11" />
                  <button type="submit" aria-label="Search" title="Search" className="absolute right-0 top-0 h-full min-w-11 flex items-center justify-center text-ink-muted hover:text-ink">
                    <Search size={16} strokeWidth={2.25} aria-hidden />
                  </button>
                </div>
              </form>
              <div className="flex items-center gap-0.5 px-1 min-h-11 border border-line-strong rounded-input bg-surface shrink-0" role="group" aria-label="Date range">
                <DateField label="From date" placeholder="From" value={from} max={to || undefined} onChange={(v) => { setFrom(v); resetPage() }} />
                <span className="text-xs text-ink-subtle" aria-hidden>to</span>
                <DateField label="To date" placeholder="To" value={to} min={from || undefined} onChange={(v) => { setTo(v); resetPage() }} />
              </div>
              {canViewAll && (
                <div className="w-36 shrink-0"><Select value={cashier} onChange={(e) => { setCashier(e.target.value); resetPage() }} aria-label="Cashier">
                  <option value="all">All cashiers</option>
                  {cashiers.map((cs) => (
                    <option key={cs.id} value={String(cs.id)}>{cs.name}</option>
                  ))}
                </Select></div>
              )}
              {(from || to || cashier !== 'all') && (
                <Button size="sm" variant="ghost" onClick={() => { setFrom(''); setTo(''); setCashier('all'); resetPage() }} title="Clear the date and cashier filters">Clear</Button>
              )}
            </>
          )}
        </div>

        {status === 'RETURNS' ? (
          !returns ? (
            <div className="py-12 flex justify-center"><Spinner /></div>
          ) : returns.length === 0 ? (
            <EmptyState icon={<Undo2 size={24} strokeWidth={2.25} />} title="No returns yet" body="Refunds processed from a paid order's Return action appear here." />
          ) : (
            <Table head={['Number', 'Created', 'Order', 'Total', 'Method', 'By', 'Reason', '']}>
              {returns.map((r) => (
                <tr key={r.id}>
                  <td className="px-3 py-2.5 font-semibold text-ink text-sm tabular">{r.number}</td>
                  <td className="px-3 py-2.5 text-xs text-ink-subtle">{fmtDateTime(r.createdAt)}</td>
                  <td className="px-3 py-2.5 tabular text-sm text-ink">{r.orderNumber}</td>
                  <td className="px-3 py-2.5 font-bold tabular text-ink">{centsToAmount(r.totalCents)}</td>
                  <td className="px-3 py-2.5 text-sm text-ink-muted"><ReturnMethodLabel method={r.method} /></td>
                  <td className="px-3 py-2.5 text-sm text-ink-muted">{r.createdByName}</td>
                  <td className="px-3 py-2.5 text-sm text-ink-muted max-w-56 truncate" title={r.reason}>{r.reason || '-'}</td>
                  <td className="px-3 py-2.5 text-right">
                    <Button size="sm" variant="ghost" onClick={() => setSlipFor(r)}>View and print</Button>
                  </td>
                </tr>
              ))}
            </Table>
          )
        ) : !orders ? (
          <div className="py-12 flex justify-center"><Spinner /></div>
        ) : shown.length === 0 ? (
          <EmptyState icon={<ReceiptText size={24} strokeWidth={2.25} />} title="No orders" body={search || from || to || cashier !== 'all' ? 'Nothing matches these filters. Clear one and try again.' : 'Sales will appear here.'} />
        ) : (
          <Table head={['Order', 'Status', 'Items', 'Total', 'Payment', 'Cashier', '']}>
            {shown.map((o) => {
              const pill = orderPill(o)
              const owes = owesLine(o)
              const codes = o.payments
                .filter((p) => (p.method === 'mpesa' || p.method === 'paystack') && p.mpesaReceipt && p.status !== 'FAILED')
                .map((p) => p.mpesaReceipt)
              return (
                <tr key={o.id} className={o.discrepancy ? 'bg-pending-bg/50' : ''}>
                  <td className="px-3 py-2.5">
                    <p className="font-semibold text-ink text-sm tabular">{o.number}</p>
                    <p className="text-xs text-ink-subtle">{fmtDateTime(o.createdAt)}</p>
                  </td>
                  <td className="px-3 py-2.5">
                    <StatusPill status={pill.status} label={pill.label} />
                    {owes && <p className="mt-1 text-xs text-ink-muted max-w-44 truncate" title={owes}>{owes}</p>}
                    {o.status === 'VOIDED' && o.voidReason && (
                      <p className="mt-1 text-xs font-semibold text-void-text max-w-44 truncate" title={o.voidReason}>
                        Why cancelled: {o.voidReason}
                      </p>
                    )}
                  </td>
                  <td className="px-3 py-2.5 tabular text-ink-muted">{fmtQty(o.items.reduce((n, i) => n + i.qtyMilli, 0))}</td>
                  <td className="px-3 py-2.5 font-bold tabular text-ink">{centsToAmount(o.totalCents)}</td>
                  <td className="px-3 py-2.5 text-sm text-ink-muted">
                    <span className="whitespace-nowrap">{paymentSummary(o.payments)}</span>
                    {codes.length > 0 && (
                      <span className="block font-mono text-xs text-ink" title="Payment reference">{codes.join(', ')}</span>
                    )}
                  </td>
                  <td className="px-3 py-2.5 text-sm text-ink-muted">{o.cashierName}</td>
                  <td className="px-3 py-2.5 text-right">
                    <div className="flex items-center justify-end gap-1">
                      {canRecheck(o) && canSell && (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={checkingId === o.id}
                          onClick={() => recheck(o)}
                          title="Checks again for the M-Pesa money and finishes the sale if it came in"
                        >
                          {checkingId === o.id ? <Spinner /> : 'Check payment'}
                        </Button>
                      )}
                      {o.status === 'PAID' && canReturn && (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => setReturning(o)}
                          title="Refund items from this sale"
                        >
                          <Undo2 size={14} strokeWidth={2.25} aria-hidden />
                          Return
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" onClick={() => setSelected(o)}>View</Button>
                    </div>
                  </td>
                </tr>
              )
            })}
          </Table>
        )}

        {(status !== 'RETURNS' && (offset > 0 || hasMore)) && (
          <div className="flex items-center justify-between px-4 py-3 border-t border-line">
            <Button size="sm" variant="secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>← Newer</Button>
            <span className="text-xs font-semibold text-ink-muted tabular">
              {shown.length > 0 ? `${offset + 1}–${offset + shown.length}` : '0'}
            </span>
            <Button size="sm" variant="secondary" disabled={!hasMore} onClick={() => setOffset(offset + PAGE)}>Older →</Button>
          </div>
        )}
      </Card>

      {selected && (
        <OrderDrawer
          order={selected}
          onClose={() => setSelected(null)}
          onVoid={canVoid ? () => { setVoiding(selected); setSelected(null) } : undefined}
          onManual={canManual && selected.status === 'PENDING' && !isTabOrder(selected) ? () => { setManualFor(selected); setSelected(null) } : undefined}
          onSettle={canSell && selected.status === 'PENDING' && isTabOrder(selected) ? () => { setSettleFor(selected); setSelected(null) } : undefined}
          onRecheck={canSell && canRecheck(selected) ? () => recheck(selected) : undefined}
          checking={checkingId === selected.id}
          canAssign={canAssign}
          canNotify={canNotify}
          onChanged={load}
        />
      )}

      {settleFor && (
        <SettleModal
          order={settleFor}
          onClose={() => setSettleFor(null)}
          onDone={() => { setSettleFor(null); load() }}
        />
      )}

      {voiding && <VoidModal order={voiding} onClose={() => setVoiding(null)} onDone={() => { setVoiding(null); load() }} />}

      {returning && (
        <ReturnModal
          order={returning}
          onClose={() => setReturning(null)}
          onDone={(doc) => { setReturning(null); load(); if (doc) setSlipFor(doc) }}
        />
      )}

      {slipFor && (
        <Modal open onClose={() => setSlipFor(null)} title={`Refund slip ${slipFor.number}`} size="sm"
          footer={<Button variant="primary" onClick={() => setSlipFor(null)}>Done</Button>}>
          <RefundSlipView doc={slipFor} />
        </Modal>
      )}

      {manualFor && (
        <ManualModal
          order={manualFor}
          onClose={() => setManualFor(null)}
          onDone={() => { setManualFor(null); load() }}
        />
      )}

      {receiptFor && (
        <ReceiptModal
          open={!!receiptFor}
          order={receiptFor}
          branding={useBranding.getState().branding}
          onClose={() => setReceiptFor(null)}
        />
      )}
    </div>
  )
}

function OrderDrawer({
  order,
  onClose,
  onVoid,
  onManual,
  onSettle,
  onRecheck,
  checking,
  canAssign,
  canNotify,
  onChanged,
}: {
  order: Order
  onClose: () => void
  onVoid?: () => void
  onManual?: () => void
  onSettle?: () => void
  onRecheck?: () => void
  checking?: boolean
  canAssign?: boolean
  canNotify?: boolean
  onChanged?: () => void
}) {
  const [live, setLive] = useState<OrderDetail>(order)
  // v1.10 profit on this sale: owners/managers only (reports.view), never
  // cashiers (buying prices stay private).
  const canSeeProfit = useAuth((s) => !!s.user?.permissions.includes('reports.view'))
  const [events, setEvents] = useState<OrderEvent[]>([])
  const [jobModal, setJobModal] = useState(false)
  const [contact, setContact] = useState<WhatsAppContact | null>(null)
  const refreshTimeline = async () => {
    try {
      setEvents(await api.get<OrderEvent[]>(`/api/v1/orders/${order.id}/events`))
    } catch { /* timeline unavailable */ }
  }
  const [receiptOpen, setReceiptOpen] = useState(false)
  // A sale with a return can't be voided (the server refuses: the returned
  // part was already refunded). Look it up so the Void button says so
  // up front instead of failing with a server error.
  const [hasReturn, setHasReturn] = useState(false)
  useEffect(() => {
    let alive = true
    setHasReturn(false)
    api.get<ReturnDoc[]>(`/api/v1/returns?orderId=${order.id}`)
      .then((rows) => { if (alive) setHasReturn((rows ?? []).some((r) => r.orderId === order.id)) })
      .catch(() => { /* unknown: leave Void on, the server still guards it */ })
    return () => { alive = false }
  }, [order.id])
  const voidBlocked = voidBlockReason(live, hasReturn)
  // Gift cards mint on paid sales — fetch them lazily, only when this order
  // plausibly contains a gift-card line and only for PAID orders. Fails
  // soft: an old backend just shows no chips.
  const [giftCards, setGiftCards] = useState<GiftCard[] | null>(null)
  const branding = useBranding((s) => s.branding)
  const looksGiftCard = live.items.some((i) => /^gc-/i.test(i.sku) || /gift card/i.test(i.name))
  useEffect(() => {
    setGiftCards(null)
    if (live.status !== 'PAID' || !looksGiftCard) return
    let alive = true
    api.get<{ cards: GiftCard[] }>(`/api/v1/gift-cards?orderId=${order.id}`)
      .then((r) => { if (alive) setGiftCards(Array.isArray(r) ? (r as unknown as GiftCard[]) : r?.cards ?? []) })
      .catch(() => { if (alive) setGiftCards([]) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order.id, live.status, looksGiftCard])
  useEffect(() => {
    refreshTimeline()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order.id])
  useEffect(() => {
    const t = setInterval(async () => {
      try {
        setLive(await api.get<OrderDetail>(`/api/v1/orders/${order.id}`))
      } catch { /* ignore */ }
    }, 3000)
    return () => clearInterval(t)
  }, [order.id])

  return (
    <Modal
      open
      onClose={onClose}
      title={`Order ${live.number}`}
      footer={
        <>
          {onRecheck && live.status === 'PENDING' && (
            <Button variant="secondary" onClick={onRecheck} disabled={checking} title="Checks again for the M-Pesa money and finishes the sale if it came in">
              {checking ? <Spinner /> : 'Check payment'}
            </Button>
          )}
          {onManual && live.status === 'PENDING' && (
            <Button variant="secondary" onClick={onManual}>Type M-Pesa code</Button>
          )}
          {onSettle && live.status === 'PENDING' && isTabOrder(live) && (
            <Button variant="primary" onClick={onSettle}>Settle tab</Button>
          )}
          <Button variant="secondary" onClick={() => setReceiptOpen((v) => !v)} aria-pressed={receiptOpen}>
            <Printer size={15} strokeWidth={2.25} aria-hidden />
            {receiptOpen ? 'Sale details' : 'Receipt'}
          </Button>
          {onVoid && live.status !== 'VOIDED' && (
            <Button variant="danger" onClick={onVoid} disabled={!!voidBlocked} title={voidBlocked || 'Cancel this sale and put the stock back'}>Void order</Button>
          )}
          <Button variant="primary" onClick={onClose}>Close</Button>
        </>
      }
    >
      {receiptOpen && <InlineReceipt order={live} branding={branding} />}
      <div className={receiptOpen ? 'hidden' : ''}>
      <div className="flex items-center gap-2 mb-3">
        <StatusPill {...orderPill(live)} />
        {owesLine(live) && <span className="text-sm text-ink-muted">{owesLine(live)}</span>}
        <span className="text-ink-subtle text-xs ml-auto">{fmtDateTime(live.createdAt)}</span>
      </div>
      {voidBlocked && hasReturn && onVoid && (
        <p className="mb-3 text-sm text-ink-muted">{voidBlocked}</p>
      )}

      <Table head={['Item', 'Qty', 'Unit', 'Total']}>
        {live.items.map((i) => (
          <tr key={i.id}>
            <td className="px-3 py-2">
              <p className="font-semibold text-ink text-sm">{i.name}</p>
              <p className="text-xs text-ink-subtle">{i.sku}</p>
            </td>
            <td className="px-3 py-2 tabular">{itemQtyLabel(i)}</td>
            <td className="px-3 py-2 tabular text-ink-muted">{centsToAmount(i.unitPriceCents)}</td>
            <td className="px-3 py-2 tabular font-semibold">{centsToAmount(i.lineTotalCents)}</td>
          </tr>
        ))}
      </Table>

      <div className="mt-3 space-y-1 text-sm">
        <div className="flex justify-between"><span className="text-ink-muted">Subtotal</span><span className="tabular font-semibold">{centsToAmount(live.subtotalCents)}</span></div>
        {!!live.discountCents && live.discountCents > 0 && (
          <div className="flex justify-between">
            <span className="text-ink-muted">Discount{live.discountLabel ? `, ${live.discountLabel}` : ''}</span>
            <span className="tabular font-semibold text-pending-text">−{centsToAmount(live.discountCents)}</span>
          </div>
        )}
        {!!live.pointsRedeemed && live.pointsRedeemed > 0 && (
          <div className="flex justify-between">
            <span className="text-ink-muted">Points redeemed</span>
            <span className="tabular font-semibold text-pending-text">{live.pointsRedeemed} pts</span>
          </div>
        )}
        <div className="flex justify-between"><span className="text-ink-muted">Tax</span><span className="tabular font-semibold">{centsToAmount(live.taxCents)}</span></div>
        <div className="flex justify-between border-t border-line pt-1">
          <span className="font-semibold">Total</span>
          <span className="font-bold tabular text-xl">{formatMoney(live.totalCents)}</span>
        </div>
        {canSeeProfit && live.status === 'PAID' && (() => {
          const p = saleProfit(live.totalCents, live.taxCents, live.items)
          return (
            <div className="flex justify-between pt-1 text-sm" title="Total minus VAT minus the buying price of each item at the time of sale">
              <span className="text-ink-muted">Profit on this sale</span>
              {p.profitCents === null ? (
                <span className="font-semibold text-pending-text">unknown, {p.uncostedLines} item{p.uncostedLines === 1 ? '' : 's'} without a buying price</span>
              ) : (
                <span className={`tabular font-bold ${p.profitCents >= 0 ? 'text-paid-text' : 'text-danger-text'}`}>
                  {formatMoney(p.profitCents)}{p.marginPct !== null ? ` (${p.marginPct.toFixed(1)}%)` : ''}
                </span>
              )}
            </div>
          )
        })()}
      </div>

      {live.payments.map((p) => {
        const failed = p.status !== 'COMPLETED' && p.status !== 'PENDING' && p.status !== 'VOIDED'
        return (
          <div key={p.id} className="mt-3 border border-line rounded-input p-3 text-sm">
            <div className="flex justify-between">
              <span className="font-semibold"><PaymentLabel method={p.method} /> <span className="text-ink-subtle font-normal">({p.mode || '-'})</span></span>
              <StatusPill status={p.status === 'COMPLETED' ? 'paid' : p.status === 'PENDING' ? 'pending' : p.status === 'VOIDED' ? 'void' : 'danger'} label={p.status} />
            </div>
            <div className="mt-1 grid grid-cols-2 gap-x-3 text-ink-muted">
              <span>Amount: <span className="tabular text-ink font-semibold">{centsToAmount(p.amountCents)}</span></span>
              {p.phone && <span>Phone: <span className="tabular text-ink">{p.phone}</span></span>}
              {p.email && <span className="truncate" title={p.email}>Email: <span className="text-ink">{p.email}</span></span>}
              {p.mpesaReceipt && (
                <span>
                  {p.method === 'paystack' ? 'Ref: ' : 'Receipt: '}
                  <span className="tabular text-ink font-semibold">{p.mpesaReceipt}</span>
                </span>
              )}
              {p.discrepancy && <span className="text-pending-text font-semibold col-span-2 inline-flex items-center gap-1.5"><AlertTriangle size={13} strokeWidth={2.5} aria-hidden />Paid amount does not match</span>}
              {p.resultDesc && (
                <span className={`col-span-2 truncate ${failed ? 'text-danger-text font-semibold' : 'text-ink-subtle'}`}>
                  {failed ? `Result: ${p.resultDesc}` : p.resultDesc}
                </span>
              )}
            </div>
          </div>
        )
      })}

      {giftCards && giftCards.length > 0 && (
        <div className="mt-3">
          <p className="text-sm font-semibold text-ink-muted mb-1.5">Gift cards minted</p>
          <div className="flex flex-wrap gap-2">
            {giftCards.map((g) => (
              <span
                key={g.id}
                className="inline-flex items-center gap-2 px-2.5 py-1 rounded-pill border border-line-strong bg-surface text-xs font-semibold"
                title={g.status === 'ACTIVE' ? 'Redeemable, credit the code to a customer from their profile' : 'Already redeemed to store credit'}
              >
                <span className="font-mono tracking-wider text-ink">{g.code}</span>
                <span className="text-ink-muted tabular">{formatMoney(g.initialCents)}</span>
                <StatusPill status={g.status === 'ACTIVE' ? 'paid' : 'void'} label={g.status === 'ACTIVE' ? 'Active' : 'Redeemed'} />
              </span>
            ))}
          </div>
        </div>
      )}

      {live.voidReason && (
        <div className="mt-3 flex items-start gap-2 text-sm font-semibold text-void-text bg-void-bg border border-void-text/30 rounded-input p-3">
          <AlertTriangle size={15} strokeWidth={2.5} className="shrink-0 mt-0.5" aria-hidden />
          <span>
            Cancelled{live.voidedAt ? ` ${fmtDateTime(live.voidedAt)}` : ''}, reason: {live.voidReason}
          </span>
        </div>
      )}

      {canNotify && live.status === 'PAID' && (
        <Button
          variant="primary"
          size="md"
          className="w-full mt-3"
          onClick={async () => {
            try {
              setContact(await api.post<WhatsAppContact>(`/api/v1/orders/${live.id}/notify`))
            } catch (e: any) {
              toast.error('Could not prepare the message', errText(e))
            }
          }}
        >
          <MessageCircle size={15} strokeWidth={2.5} aria-hidden />
          Contact customer on WhatsApp
        </Button>
      )}

      <div className="mt-4 border-t border-line pt-3">
        <div className="flex items-center justify-between mb-2">
          <p className="text-sm font-semibold text-ink-muted flex items-center gap-1.5">
            <Briefcase size={13} strokeWidth={2.5} aria-hidden />
            Fulfilment jobs
          </p>
          {canAssign && live.status === 'PAID' && (
            <Button size="sm" variant="secondary" onClick={() => setJobModal(true)}>+ Create job</Button>
          )}
        </div>
        {(live.jobs ?? []).length === 0 ? (
          <p className="text-xs text-ink-subtle">
            No jobs yet{canAssign && live.status === 'PAID' ? ', create one to route this sale to a designer or the branding team.' : '.'}
          </p>
        ) : (
          <ul className="space-y-1.5">
            {(live.jobs ?? []).map((j: DesignJob) => (
              <li key={j.id} className="flex items-center gap-2 text-sm bg-surface-muted border border-line rounded-input px-2.5 py-1.5">
                <StatusPill
                  status={j.status === 'delivered' ? 'paid' : j.status === 'ready' ? 'info' : j.status === 'in_progress' ? 'pending' : 'void'}
                  label={j.status.replace('_', ' ')}
                />
                <span className="font-semibold text-ink truncate flex-1">{j.title}</span>
                <span className="text-ink-subtle text-xs">{j.assigneeName || 'unassigned'}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="mt-4 border-t border-line pt-3">
        <p className="text-sm font-semibold text-ink-muted mb-2 flex items-center gap-1.5">
          <History size={13} strokeWidth={2.5} aria-hidden />
          Activity
        </p>
        {events.length === 0 ? (
          <p className="text-xs text-ink-subtle">Job moves, WhatsApp contacts and notes will appear here.</p>
        ) : (
          <ol className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
            {events.map((e) => (
              <li key={e.id} className="text-xs flex gap-2">
                <span className="text-ink-subtle tabular shrink-0">{fmtTime(e.createdAt)}</span>
                <span className="text-ink-muted flex-1">
                  {e.kind === 'whatsapp' && <MessageCircle size={12} strokeWidth={2.5} className="inline mr-1 text-paid-text" aria-hidden />}
                  {e.message}
                  {e.username && <span className="text-ink-subtle">, {e.username}</span>}
                </span>
              </li>
            ))}
          </ol>
        )}
      </div>

      </div>
      {contact && (
        <Modal open onClose={() => setContact(null)} title="Contact customer on WhatsApp" size="sm"
          footer={<Button variant="primary" onClick={() => setContact(null)}>Close</Button>}>
          <div className="space-y-3">
            <p className="text-sm text-ink-muted">
              Ready for pickup, message to <span className="font-semibold text-ink">{contact.phone}</span>:
            </p>
            <p className="bg-surface-muted border border-line rounded-input px-3 py-2.5 text-sm text-ink select-all">
              {contact.message}
            </p>
            <p className="text-xs text-ink-subtle">
              WhatsApp opens straight to this customer with the draft typed (in the desktop app or the
              browser, whichever this machine answers). Review it, attach the receipt image if you like,
              and press send there. The contact attempt is already on the activity timeline; the app never
              sends automatically.
            </p>
            <Button variant="primary" size="lg" className="w-full"
              onClick={() => {
                // v1.6.2: the installed app first (contact preloaded) —
                // window.open('wa.me') landed on WhatsApp Web in a tab and
                // went nowhere in the WebView2 app window.
                void openCustomerChat(contact.phone, contact.message)
                toast.success('WhatsApp opened', 'Send the message from there.')
                refreshTimeline()
              }}
            >
              <MessageCircle size={16} strokeWidth={2.5} aria-hidden className="mr-2" />
              Open WhatsApp
            </Button>
          </div>
        </Modal>
      )}

      {jobModal && (
        <JobFromOrderModal
          order={live}
          onClose={() => setJobModal(false)}
          onDone={async () => {
            setJobModal(false)
            setLive(await api.get<OrderDetail>(`/api/v1/orders/${order.id}`))
            refreshTimeline()
            onChanged?.()
          }}
        />
      )}

    </Modal>
  )
}

// CreateJobFromOrderModal (orders.assign): turn a paid sale into a tracked
// job with a deadline, priority and assignee — the sale → design handoff.
function JobFromOrderModal({ order, onClose, onDone }: { order: Order; onClose: () => void; onDone: () => void }) {
  const [title, setTitle] = useState('')
  const [deadline, setDeadline] = useState('')
  const [priority, setPriority] = useState('normal')
  const [assigneeId, setAssigneeId] = useState(0)
  const [staff, setStaff] = useState<{ id: number; fullName: string; roleName: string }[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    api.get<typeof staff>('/api/v1/assignees')
      .then(setStaff)
      .catch(() => { /* team list unavailable, unassigned is fine */ })
  }, [])

  const go = async () => {
    setBusy(true)
    setError('')
    try {
      await api.post(`/api/v1/orders/${order.id}/jobs`, {
        title: title.trim() || `Job for ${order.number}`,
        deadline,
        priority,
        assigneeId,
      })
      toast.success('Job created', `${order.number} routed to the production board`)
      onDone()
    } catch (e: any) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open onClose={onClose} title={`Create job from ${order.number}`} size="sm" footer={
      <>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" onClick={go} disabled={busy}>
          {busy ? <Spinner className="border-t-brand-ink" /> : 'Create & route'}
        </Button>
      </>
    }>
      <div className="space-y-3">
        <Field label="Job title" hint="Defaults to the order number.">
          <Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder={`e.g. Print run for ${order.customerName || 'customer'}`} autoFocus />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Deadline">
            <DateField label="Deadline" value={deadline} onChange={(v) => setDeadline(v)} className="w-full border border-line-strong rounded-input min-h-11" />
          </Field>
          <Field label="Priority">
            <select value={priority} onChange={(e) => setPriority(e.target.value)}
              className="w-full min-h-10 px-3 bg-surface-muted border border-line rounded-input text-ink text-sm">
              <option value="normal">Normal</option>
              <option value="high">High</option>
              <option value="low">Low</option>
            </select>
          </Field>
        </div>
        <Field label="Assign to">
          <select value={assigneeId} onChange={(e) => setAssigneeId(Number(e.target.value))}
            className="w-full min-h-10 px-3 bg-surface-muted border border-line rounded-input text-ink text-sm">
            <option value={0}>Not given to anyone yet</option>
            {staff.map((m) => (
              <option key={m.id} value={m.id}>{m.fullName || String(m.id)}{m.roleName ? `, ${m.roleName}` : ''}</option>
            ))}
          </select>
        </Field>
        {error && <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p>}
      </div>
    </Modal>
  )
}

function SettleModal({ order, onClose, onDone }: { order: Order; onClose: () => void; onDone: () => void }) {
  const [method, setMethod] = useState<'cash' | 'mpesa'>('cash')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const valid = method === 'cash' || /^[A-Z0-9]{10}$/.test(code)

  const go = async () => {
    setBusy(true)
    setError('')
    try {
      await api.post(`/api/v1/orders/${order.id}/settle`, method === 'cash' ? { method } : { method, receiptCode: code })
      toast.success('Tab settled', `${order.number}, ${formatMoney(order.totalCents)}`)
      onDone()
    } catch (e: any) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open onClose={onClose} title={`Settle tab, ${order.number}`} size="sm" footer={
      <>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" onClick={go} disabled={busy || !valid}>Settle {formatMoney(order.totalCents)}</Button>
      </>
    }>
      <p className="text-sm text-ink-muted mb-3">
        Owed <strong className="text-danger-text">{formatMoney(order.totalCents)}</strong>, settling marks the order paid and clears the tab.
      </p>
      <Tabs
        tabs={[
          { key: 'cash' as const, label: 'Cash', icon: <Banknote size={15} strokeWidth={2.25} aria-hidden /> },
          { key: 'mpesa' as const, label: 'M-Pesa receipt', icon: <Smartphone size={15} strokeWidth={2.25} aria-hidden /> },
        ]}
        value={method}
        onChange={setMethod}
      />
      {method === 'mpesa' && (
        <div className="mt-3">
          <Field label="M-Pesa code" hint="10 letters and numbers, from the customer's M-Pesa SMS.">
            <Input value={code} autoFocus onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10))} placeholder="AAAAAAAAAA" className="font-mono" />
          </Field>
        </div>
      )}
      {error && <p role="alert" className="text-danger-text text-sm font-semibold mt-2">{error}</p>}
    </Modal>
  )
}

function VoidModal({ order, onClose, onDone }: { order: Order; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const go = async () => {
    setBusy(true)
    setError('')
    try {
      await api.post(`/api/v1/orders/${order.id}/void`, { reason })
      toast.success('Sale cancelled', `${order.number}, the stock is back on the shelf`)
      onDone()
    } catch (e: any) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open onClose={onClose} title={`Cancel sale ${order.number}?`} size="sm" footer={
      <>
        <Button variant="ghost" onClick={onClose}>Keep the sale</Button>
        <Button variant="danger" onClick={go} disabled={busy || !reason.trim()}>
          {busy ? <Spinner /> : 'Void & restore stock'}
        </Button>
      </>
    }>
      <Field label="Reason (required)" hint="Void cancels the sale and puts the stock back. The reason is saved in the shop's history.">
        <Textarea value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
      </Field>
      {error && <p role="alert" className="text-danger-text text-sm font-semibold mt-2">{error}</p>}
    </Modal>
  )
}

function ManualModal({ order, onClose, onDone }: { order: Order; onClose: () => void; onDone: () => void }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const valid = /^[A-Z0-9]{10}$/.test(code)

  const go = async () => {
    setBusy(true)
    setError('')
    try {
      await api.post(`/api/v1/orders/${order.id}/manual`, { receiptCode: code })
      toast.success('Payment confirmed', `${order.number}, receipt ${code}`)
      onDone()
    } catch (e: any) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open onClose={onClose} title={`M-Pesa code, sale ${order.number}`} size="sm" footer={
      <>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" onClick={go} disabled={busy || !valid}>Confirm payment</Button>
      </>
    }>
      <p className="text-sm text-ink-muted mb-3">
        Customer paid {formatMoney(order.totalCents)} to the till/paybill themselves. Type the 10-character
        code from their M-Pesa SMS.
      </p>
      <Input
        value={code}
        onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10))}
        placeholder="NLJ7RT61SV"
        className="tabular tracking-widest font-semibold text-center text-xl"
        autoFocus
      />
      {error && <p role="alert" className="text-danger-text text-sm font-semibold mt-2">{error}</p>}
    </Modal>
  )
}

// How the money goes back on a ReturnDoc — cash from the drawer or the
// customer's store-credit wallet.
function ReturnMethodLabel({ method }: { method: string }) {
  return method === 'STORE_CREDIT' ? (
    <span className="inline-flex items-center gap-1.5"><Wallet size={14} strokeWidth={2.25} aria-hidden />Store credit</span>
  ) : (
    <span className="inline-flex items-center gap-1.5"><Banknote size={14} strokeWidth={2.25} aria-hidden />Cash</span>
  )
}

// ReturnModal (returns.manage): pick items + quantities off a paid sale,
// choose how the money goes back — cash from the drawer, or store credit
// to the customer's wallet — and record the reason. The server owns the
// over-return math; its 4xx message is shown as-is (it reads like prose).
// refundBasis mirrors services/returns.go: what was paid for each whole
// line, VAT included, after discount and points.
function refundBasis(items: OrderItem[], orderTotalCents: number): Record<number, number> {
  const out: Record<number, number> = {}
  const paidSum = items.reduce((a, i) => a + (i.paidCents ?? 0), 0)
  if (paidSum > 0) {
    items.forEach((i) => { out[i.id] = i.paidCents ?? 0 })
    return out
  }
  const weights = items.map((i) => i.lineTotalCents)
  const ltSum = weights.reduce((a, w) => a + w, 0)
  const shares = orderTotalCents <= ltSum
    ? spread(weights, orderTotalCents)
    : spread(weights, orderTotalCents - ltSum).map((x, k) => x + weights[k])
  items.forEach((i, k) => { out[i.id] = shares[k] })
  return out
}

function ReturnModal({ order, onClose, onDone }: { order: Order; onClose: () => void; onDone: (doc?: ReturnDoc) => void }) {
  const [items, setItems] = useState<OrderItem[] | null>(null)
  const [qtys, setQtys] = useState<Record<number, number>>({})
  const [method, setMethod] = useState<'CASH' | 'STORE_CREDIT'>('CASH')
  const [customers, setCustomers] = useState<Customer[] | null>(null)
  const [custSearch, setCustSearch] = useState('')
  const [customerId, setCustomerId] = useState(0)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // Fresh copy of the order: the row's snapshot may be stale (a colleague
  // could have already returned part of this sale).
  useEffect(() => {
    let alive = true
    const fill = (o: Order) => {
      setItems(o.items)
      setQtys(Object.fromEntries(o.items.map((i) => [i.id, 0])))
    }
    api.get<Order>(`/api/v1/orders/${order.id}`)
      .then((o) => { if (alive) fill(o) })
      .catch(() => { if (alive) fill(order) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [order.id])

  // Customer picker loads only when a store-credit refund is chosen.
  useEffect(() => {
    if (method !== 'STORE_CREDIT') return
    let alive = true
    api.get<Customer[]>('/api/v1/customers')
      .then((cs) => { if (alive) setCustomers(cs) })
      .catch(() => { if (alive) setCustomers([]) })
    return () => { alive = false }
  }, [method])

  // v1.8.0: the picker holds MILLI quantities; the input stays in UNITS
  // (decimals allowed for weighed lines) and ×1000 becomes the payload.
  const setQty = (id: number, units: number, maxMilli: number) =>
    setQtys((q) => ({ ...q, [id]: Math.max(0, Math.min(maxMilli, Math.round(units * 1000) || 0)) }))

  const lines = (items ?? [])
    .filter((i) => (qtys[i.id] || 0) > 0)
    .map((i) => ({ orderItemId: i.id, qtyMilli: qtys[i.id] || 0 }))
  // The refund is what the customer actually paid (after discount and
  // points), the same rule the server applies. Older lines without a
  // stored paid amount share the order total by value.
  const paidById = useMemo(() => refundBasis(items ?? [], order.totalCents), [items, order.totalCents])
  const lineRefund = (i: OrderItem) => {
    const q = qtys[i.id] || 0
    if (q <= 0 || i.qtyMilli <= 0) return 0
    const paid = paidById[i.id] ?? 0
    return q >= i.qtyMilli ? paid : Math.floor((paid * q) / i.qtyMilli)
  }
  const refundCents = (items ?? []).reduce((s, i) => s + lineRefund(i), 0)
  const picked = (customers ?? []).find((c) => c.id === customerId)
  const canSubmit = !!items && lines.length > 0 && (method === 'CASH' || customerId > 0)

  const filteredCustomers = (customers ?? []).filter((c) => {
    const n = custSearch.trim().toLowerCase()
    if (!n) return true
    return c.name.toLowerCase().includes(n) || (c.phone || '').includes(n)
  })

  const go = async () => {
    setBusy(true)
    setError('')
    try {
      const r = await api.post<ReturnDoc>('/api/v1/returns', {
        orderId: order.id,
        lines,
        method,
        ...(method === 'STORE_CREDIT' ? { customerId } : {}),
        reason: reason.trim(),
      })
      toast.success(
        'Return recorded',
        `${r.number}, refunding ${formatMoney(r.totalCents)}${method === 'STORE_CREDIT' && picked ? ` to ${picked.name}'s store credit` : ' in cash'}`,
      )
      onDone(r)
    } catch (e: any) {
      setError(errText(e, 'Could not record the return.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open onClose={onClose} title={`Return items from ${order.number}`} size="md" footer={
      <>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" onClick={go} disabled={busy || !canSubmit}>
          {busy ? <Spinner /> : `Refund ${formatMoney(refundCents)}`}
        </Button>
      </>
    }>
      {!items ? (
        <div className="py-10 flex justify-center"><Spinner /></div>
      ) : (
        <div className="space-y-3">
          <Table head={['Item', 'Sold', 'Price', 'Return qty', 'Refund']}>
            {items.map((i) => (
              <tr key={i.id}>
                <td className="px-3 py-2">
                  <p className="font-semibold text-ink text-sm">{i.name}</p>
                  <p className="text-xs text-ink-subtle">{i.sku}</p>
                </td>
                <td className="px-3 py-2 tabular text-ink-muted">{itemQtyLabel(i)}{i.unitName ? ` = ${fmtQty(i.qtyMilli)}` : ''}</td>
                <td className="px-3 py-2 tabular text-ink-muted">{centsToAmount(i.unitPriceCents)}</td>
                <td className="px-3 py-2">
                  <Input
                    type="number"
                    min={0}
                    max={i.qtyMilli / 1000}
                    step={0.001}
                    value={(qtys[i.id] ?? 0) / 1000}
                    onChange={(e) => setQty(i.id, Number(e.target.value), i.qtyMilli)}
                    className="w-20"
                    aria-label={`Return quantity for ${i.name}`}
                  />
                </td>
                <td className="px-3 py-2 tabular font-semibold">{centsToAmount(lineRefund(i))}</td>
              </tr>
            ))}
          </Table>

          <Field label="Refund method">
            <Select value={method} onChange={(e) => setMethod(e.target.value as 'CASH' | 'STORE_CREDIT')}>
              <option value="CASH">Refund in cash</option>
              <option value="STORE_CREDIT">Add to customer's store credit</option>
            </Select>
          </Field>

          {method === 'STORE_CREDIT' && (
            <div className="space-y-2 border border-line rounded-input p-3 bg-surface-muted">
              <Field label="Customer">
                <Input value={custSearch} onChange={(e) => setCustSearch(e.target.value)} placeholder="Filter by name or phone…" />
              </Field>
              <select
                value={customerId}
                onChange={(e) => setCustomerId(Number(e.target.value))}
                className="w-full min-h-10 px-3 bg-surface border border-line-strong rounded-input text-ink text-sm"
                aria-label="Customer to credit"
              >
                <option value={0}>{customers === null ? 'Loading customers…' : 'Pick a customer…'}</option>
                {filteredCustomers.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}{c.phone ? ` · ${c.phone}` : ''}{c.active ? '' : ' (inactive)'}</option>
                ))}
              </select>
              <p className="text-xs text-ink-subtle">Refund lands as store credit the customer can spend.</p>
            </div>
          )}

          <Field label="Reason" hint="Recorded with the return for the audit trail.">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. wrong size, customer changed mind" />
          </Field>

          <div className="flex justify-between border-t border-line pt-2 text-sm">
            <span className="font-semibold">Total refund</span>
            <span className="font-bold tabular text-xl">{formatMoney(refundCents)}</span>
          </div>

          {error && <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p>}
        </div>
      )}
    </Modal>
  )
}
