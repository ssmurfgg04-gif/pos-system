// Receipt — a printable thermal-style receipt rendered from the Order
// object directly (identical in server and demo mode; no separate HTML
// endpoint round-trip). window.print() with print CSS produces a clean
// 80mm-friendly printout; browser "Save as PDF" covers the no-printer case.
//
// v1.6.0: the Share-via-WhatsApp button — the whapi gateway is still under
// review, so the cashier needs a manual path sharing the BRANDED RECEIPT
// IMAGE (server-rendered PNG, invisible watermark included).
//
// v1.6.2: the customer complaints — the button "didn't open" anything on
// the desktop app (the WebView2 shell swallows window.open and custom
// protocols) and browser share sheets asked "which app?" with no contact
// loaded. Now: the image ALWAYS lands in Downloads first, then the HOST
// leg (POST /api/v1/whatsapp-open) launches the installed WhatsApp app
// with the customer's chat + caption preloaded; browser-only boxes fall
// back to the whatsapp:// deep link (wa.me/WhatsApp-Web last resort).
//
// v1.17: Print goes to the shop's receipt printer; WhatsApp sending moved
// to WhatsAppSend, which shows and checks the customer's number first so
// the chat opens on them (it used to open WhatsApp on no chat).

import { ApiError, Branding, Order, api } from '../lib/api'
import { centsToAmount, formatMoney } from '../lib/money'
import { fmtQty } from '../lib/qty'
import { itemQtyLabel } from '../lib/packs'
import { toast } from '../stores/toasts'
import { Button, Modal } from './ui'
import { EtimsReceiptBlock } from './EtimsReceiptBlock'
import { WhatsAppSend } from './WhatsAppSend'
import { Printer } from 'lucide-react'
import { useEffect, useState } from 'react'
import { errText } from '../lib/errors'

// v1.17: the Print button prints on the shop's receipt printer (the same
// queue as the automatic receipt). The Windows print window is the
// fallback when no receipt printer is set up, and a second button for
// printing on another printer (an A4 office printer, say).
export function browserPrintReceipt(): void {
  document.body.classList.add('printing-receipt')
  window.print()
  window.setTimeout(() => document.body.classList.remove('printing-receipt'), 400)
}

export function ReceiptModal({ order: given, branding, open, onClose }: {
  order: Order
  branding: Branding
  open: boolean
  onClose: () => void
}) {
  const [printing, setPrinting] = useState(false)
  // v1.10: the receipt always shows the LATEST copy of the sale, so a KRA
  // eTIMS signature that arrived after the list loaded is printed too.
  const [fresh, setFresh] = useState<Order | null>(null)
  useEffect(() => {
    if (!open || !given?.id) return
    let live = true
    let tries = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = () => {
      api.get<Order>(`/api/v1/orders/${given.id}`)
        .then((o) => {
          if (!live) return
          setFresh(o)
          // KRA usually signs within seconds: keep looking briefly so the
          // receipt turns into the tax invoice while it is on screen.
          if (o.etims?.status === 'pending' && ++tries < 10) timer = setTimeout(load, 2000)
        })
        .catch(() => {})
    }
    load()
    return () => { live = false; if (timer) clearTimeout(timer) }
  }, [open, given?.id])
  const order: Order = fresh && given && fresh.id === given.id ? { ...given, ...fresh } : given
  if (!open) return null
  // Older orders (or a partial payload) may omit items/payments — the
  // receipt must render, never crash the POS after money has moved.
  const items = order.items ?? []
  const store = branding.store_name || 'Store'
  // v1.16: the change stays on screen after a cash sale.
  const changeDue = (order.payments ?? []).reduce(
    (sum, p) => sum + (p.method === 'cash' && p.status !== 'FAILED' && (p.tenderedCents ?? 0) > p.amountCents ? (p.tenderedCents ?? 0) - p.amountCents : 0),
    0,
  )

  const printReceipt = async () => {
    if (printing) return
    setPrinting(true)
    try {
      await api.post(`/api/v1/orders/${order.id}/print`)
      toast.success('Sent to the receipt printer', `Receipt ${order.number}`)
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        // No receipt printer on this till: the Windows print window.
        browserPrintReceipt()
      } else {
        toast.error("The receipt didn't print", errText(e, 'Check the printer is on, then try again.'))
      }
    } finally {
      setPrinting(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Receipt ${order.number}`}
      size="sm"
      footer={
        <>
          <Button variant="primary" disabled={printing} onClick={() => void printReceipt()}>
            <Printer size={16} strokeWidth={2.25} aria-hidden />
            {printing ? 'Printing…' : 'Print receipt'}
          </Button>
          <Button variant="ghost" onClick={browserPrintReceipt} title="Opens the print window, to print on another printer or save as PDF">
            Print on another printer
          </Button>
        </>
      }
    >
      {changeDue > 0 && (
        <div className="mb-3 rounded-input border border-paid-text/30 bg-paid-bg px-4 py-3 flex items-baseline justify-between print:hidden" role="status">
          <span className="text-base font-semibold text-paid-text">Change to give</span>
          <span className="text-2xl font-bold tabular text-paid-text">{formatMoney(changeDue)}</span>
        </div>
      )}
      <div className="mb-3">
        <WhatsAppSend order={order} store={store} />
      </div>
      <div id="receipt-print" className="mx-auto max-w-[340px] bg-surface border border-line-strong rounded-input p-5 font-mono text-xs leading-relaxed text-ink">
        <div className="text-center">
          <p className="font-semibold text-base uppercase tracking-wide">{store}</p>
          {(branding.store_address || branding.store_phone) && (
            <p className="text-xs text-ink-muted">
              {[branding.store_address, branding.store_phone].filter(Boolean).join(' · ')}
            </p>
          )}
          {branding.app_name && branding.app_name !== store && !/^(point of sale|ledgerpos)$/i.test(branding.app_name.trim()) && (
            <p className="text-xs text-ink-muted">{branding.app_name}</p>
          )}
          {/* A buyer KRA PIN makes this an INVOICE with both PINs on it, but
              NOT a tax invoice: only an invoice transmitted to KRA eTIMS
              (control-unit number + QR) lets the buyer claim input VAT, and
              LedgerPOS does not transmit yet. Saying "TAX INVOICE" here
              would mislead the buyer's accountant. */}
          {order.etims?.status === 'signed' ? (
            <p className="font-semibold text-xs tracking-widest uppercase mt-1">Tax invoice</p>
          ) : order.buyerPin && (
            <>
              <p className="font-semibold text-xs tracking-widest uppercase mt-1">Invoice</p>
              <p className="text-xs text-ink-muted">Not a KRA eTIMS tax invoice</p>
            </>
          )}
          {branding.kra_pin && (
            <p className="text-xs text-ink-muted">KRA PIN: {branding.kra_pin}</p>
          )}
          {order.buyerPin && <p className="text-xs text-ink-muted">Buyer PIN: {order.buyerPin}</p>}
          <p className="text-xs text-ink-muted mt-0.5">
            {new Date(order.paidAt || order.createdAt).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })}
          </p>
          <p className="text-xs text-ink-muted">Order {order.number}</p>
        </div>

        <div className="border-t border-dashed border-line my-2.5" />

        <table className="w-full">
          <tbody>
            {items.map((i) => (
              <tr key={i.id} className="align-top">
                <td className="py-0.5 pr-2">
                  <span className="block">{i.name}</span>
                  <span className="text-xs text-ink-muted">
                    {i.unitName && i.unitQtyMilli
                      ? `${itemQtyLabel(i)} × ${centsToAmount(Math.round(i.lineTotalCents / (i.unitQtyMilli / 1000)))}`
                      : `${fmtQty(i.qtyMilli)} × ${centsToAmount(i.unitPriceCents)}`}
                  </span>
                </td>
                <td className="py-0.5 text-right whitespace-nowrap tabular font-semibold">{centsToAmount(i.lineTotalCents)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="border-t border-dashed border-line my-2.5" />

        <div className="space-y-0.5">
          <Row label="Subtotal" value={centsToAmount(order.subtotalCents)} />
          {!!order.discountCents && (
            <Row label={`Discount${order.discountLabel ? ` (${order.discountLabel})` : ''}`} value={`-${centsToAmount(order.discountCents)}`} />
          )}
          {!!order.pointsRedeemed && (
            <Row
              label={`Points redeemed (${order.pointsRedeemed} pts)`}
              value={`-${centsToAmount(order.pointsRedeemed * (branding.loyalty_point_cents || 100))}`}
            />
          )}
          {!!order.taxCents && (() => {
            const groups = vatBreakdown(order.items)
            return (
              <>
                <Row
                  label={groups ? 'VAT' : `VAT (${order.taxPercent || branding.tax_percent}%)`}
                  value={centsToAmount(order.taxCents)}
                />
                {groups?.map((g) => (
                  <div key={g.rate} className="flex justify-between text-xs text-ink-muted pl-2">
                    <span>{g.label} on {centsToAmount(g.grossCents)}</span>
                    <span className="tabular">{centsToAmount(g.taxCents)}</span>
                  </div>
                ))}
              </>
            )
          })()}
          <div className="flex justify-between font-bold text-sm border-t border-line mt-1 pt-1">
            <span>TOTAL</span>
            <span className="tabular">{branding.currency_code} {centsToAmount(order.totalCents)}</span>
          </div>
        </div>

        <div className="border-t border-dashed border-line my-2.5" />

        <div className="space-y-0.5">
          {/* EVERY payment leg prints (split tender cash 300 + M-Pesa 700 must
              reconcile against the TOTAL) with the method named correctly
              the old last-leg-only render showed "Paid (M-Pesa) 300.00" and
              labelled a card charge as M-Pesa. */}
          {(order.payments ?? []).filter((p) => p.status !== 'FAILED').map((p, i) => (
            <div key={p.id ?? i}>
              <Row label={paymentLabel(p)} value={centsToAmount(p.amountCents)} />
              {p.method === 'cash' && (p.tenderedCents ?? 0) > p.amountCents && (
                <>
                  <Row label="Cash given" value={centsToAmount(p.tenderedCents ?? 0)} />
                  <Row label="Change" value={centsToAmount((p.tenderedCents ?? 0) - p.amountCents)} />
                </>
              )}
              {p.method === 'account' && (
                <p className="text-center text-sm text-ink-muted">
                  {order.customerName ? `Added to ${order.customerName}'s account` : 'Added to the customer\'s account'}
                </p>
              )}
              {p.mpesaReceipt && <Row label="M-Pesa receipt" value={p.mpesaReceipt} />}
              {p.method === 'credit' && <p className="text-center text-sm font-semibold text-ink-muted">Paid from store credit</p>}
            </div>
          ))}
          {(order.giftCards ?? []).map((code) => (
            /* The code IS the value — same rows as paper, image and HTML. */
            <Row key={code} label="Gift card" value={code} />
          ))}
          {order.customerName && <Row label="Customer" value={order.customerName} />}
          <Row label="Served by" value={order.cashierName} />
          {order.status === 'VOIDED' && <p className="text-center font-semibold mt-1">** CANCELLED **</p>}
        </div>

        {order.etims && (
          <>
            <div className="border-t border-dashed border-line my-2.5" />
            <EtimsReceiptBlock stamp={order.etims} />
          </>
        )}

        <div className="border-t border-dashed border-line my-2.5" />
        <p className="text-center text-xs text-ink-muted leading-snug">
          {branding.store_name || store}, thank you!
          <br />
          {settingFooter(branding)}
        </p>
      </div>
    </Modal>
  )
}

function settingFooter(b: Branding): string {
  // The configured footer now rides the branding payload; fall back to
  // the generic retention line only when the shop never set one.
  return b.receipt_footer?.trim() || 'Goods remain the property of the store until fully paid.'
}

/** Human label per payment method — a Paystack CARD charge must never
 *  print as "M-Pesa". */
function paymentLabel(p: { method: string; status: string }): string {
  switch (p.method) {
    case 'cash': return 'Paid (cash)'
    case 'account': return 'Pay later'
    case 'credit': return 'Store credit'
    case 'layby': return 'Paid (lay-by)'
    case 'paystack': return p.status === 'COMPLETED' ? 'Paid (card/mobile)' : 'Card/mobile'
    case 'mpesa': return p.status === 'COMPLETED' ? 'Paid (M-Pesa)' : 'M-Pesa'
    default: return `Paid (${p.method})`
  }
}

// (v1.5.0) Receipts also go out AUTOMATICALLY to the customer's number
// when a whapi.cloud token is configured (Settings → WhatsApp): one job
// per paid sale, branded image, English thank-you — zero cashier steps.
// The button above is the manual path for the days the gateway is off
// (it is under review) — same image, same caption, human hands.

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-2">
      <span className="text-ink-muted">{label}</span>
      <span className="tabular">{value}</span>
    </div>
  )
}

/** v1.11 VAT analysis per rate — null for single-rate (or older) sales.
 *  Twin of models.VatBreakdown (Go). */
export function vatBreakdown(items: Order['items']) {
  const out: { rate: number; type: string; taxCents: number; grossCents: number; label: string }[] = []
  for (const it of items || []) {
    if (!it.taxType) return null
    let g = out.find((x) => x.rate === (it.taxRate ?? 0))
    if (!g) {
      const rate = it.taxRate ?? 0
      const t = it.taxType
      const label = rate > 0 ? `VAT ${rate}%` : t === 'A' ? 'Exempt' : t === 'C' ? 'Zero-rated' : t === 'X' ? 'Gift cards (no VAT)' : 'No VAT'
      g = { rate, type: t, taxCents: 0, grossCents: 0, label }
      out.push(g)
    }
    g.taxCents += it.taxCents ?? 0
    g.grossCents += it.paidCents ?? 0
  }
  return out.length > 1 ? out : null
}
