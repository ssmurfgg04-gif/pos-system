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
import { useT } from '../lib/i18n'

// v1.17: the Print button prints on the shop's receipt printer (the same
// queue as the automatic receipt). The Windows print window is the
// fallback when no receipt printer is set up, and a second button for
// printing on another printer (an A4 office printer, say).
export function browserPrintReceipt(): void {
  // v1.17: print a copy of the receipt on its own, with the rest of the app
  // taken out of the page (hidden but still there, the app's full height
  // spread the receipt over two pages with blank space).
  const src = document.getElementById('receipt-print')
  const sheet = document.createElement('div')
  sheet.id = 'receipt-print-sheet'
  if (src) sheet.appendChild(src.cloneNode(true))
  document.body.appendChild(sheet)
  document.body.classList.add('printing-receipt')
  window.print()
  window.setTimeout(() => {
    document.body.classList.remove('printing-receipt')
    sheet.remove()
  }, 400)
}

/** v1.17: print on the shop's receipt printer, or the print window when
 *  this till has none. */
async function printOnReceiptPrinter(order: Order): Promise<void> {
  try {
    await api.post(`/api/v1/orders/${order.id}/print`)
    toast.success('Sent to the receipt printer', `Receipt ${order.number}`)
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      browserPrintReceipt() // no receipt printer on this till
    } else {
      toast.error("The receipt didn't print", errText(e, 'Check the printer is on, then try again.'))
    }
  }
}

/** The latest copy of a sale while its receipt is on screen (a KRA
 *  signature that arrived after the list loaded is shown too). */
function useFreshOrder(given: Order, open: boolean): Order {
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
  return fresh && given && fresh.id === given.id ? { ...given, ...fresh } : given
}

export function ReceiptModal({ order: given, branding, open, onClose, justPaid, phoneHint }: {
  order: Order
  branding: Branding
  open: boolean
  onClose: () => void
  /** v1.17: straight after the sale, so the change to give shows big. A
   *  receipt opened later (Orders, reprint) never says "Change to give". */
  justPaid?: boolean
  /** v1.17.1: a WhatsApp number typed earlier in this sale. */
  phoneHint?: string
}) {
  const [printing, setPrinting] = useState(false)
  const t = useT()
  const order = useFreshOrder(given, open)
  if (!open) return null
  const print = async () => {
    if (printing) return
    setPrinting(true)
    try { await printOnReceiptPrinter(order) } finally { setPrinting(false) }
  }
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Receipt ${order.number}`}
      size="sm"
      footer={
        <>
          <Button variant="primary" disabled={printing} onClick={() => void print()}>
            <Printer size={16} strokeWidth={2.25} aria-hidden />
            {printing ? 'Printing…' : t('receipt.printReceipt')}
          </Button>
          <Button variant="ghost" onClick={browserPrintReceipt} title="Opens the print window, to print on another printer or save as PDF">
            {t('receipt.printOther')}
          </Button>
        </>
      }
    >
      <ReceiptView order={order} branding={branding} justPaid={justPaid} phoneHint={phoneHint} />
    </Modal>
  )
}

/** v1.17: the receipt inside another window (the order window), with its
 *  own Print buttons, so a receipt never opens on top of a window. */
export function InlineReceipt({ order: given, branding }: { order: Order; branding: Branding }) {
  const [printing, setPrinting] = useState(false)
  const order = useFreshOrder(given, true)
  return (
    <div className="space-y-3" data-testid="inline-receipt">
      <div className="flex flex-wrap gap-2 print:hidden">
        <Button variant="primary" size="sm" disabled={printing} onClick={async () => { setPrinting(true); try { await printOnReceiptPrinter(order) } finally { setPrinting(false) } }}>
          <Printer size={15} strokeWidth={2.25} aria-hidden />{printing ? 'Printing…' : 'Print receipt'}
        </Button>
        <Button variant="ghost" size="sm" onClick={browserPrintReceipt}>Print on another printer</Button>
      </div>
      <ReceiptView order={order} branding={branding} />
    </div>
  )
}

/** The on-screen receipt: same title, rows and words as the paper receipt
 *  and the WhatsApp picture (v1.17). */
export function ReceiptView({ order, branding, justPaid, phoneHint }: { order: Order; branding: Branding; justPaid?: boolean; phoneHint?: string }) {
  const t = useT()
  // Older orders (or a partial payload) may omit items/payments — the
  // receipt must render, never crash the POS after money has moved.
  const items = order.items ?? []
  const store = branding.store_name || 'Store'
  const sym = branding.currency_symbol || branding.currency_code || 'KES'
  const cancelled = order.status === 'VOIDED'
  const pays = (order.payments ?? []).filter((p) => p.status !== 'FAILED')
  const changeDue = pays.reduce(
    (sum, p) => sum + (p.method === 'cash' && (p.tenderedCents ?? 0) > p.amountCents ? (p.tenderedCents ?? 0) - p.amountCents : 0),
    0,
  )
  const owed = cancelled ? 0 : pays.filter((p) => p.method === 'account' && p.status !== 'COMPLETED').reduce((s, p) => s + p.amountCents, 0)
  const title = cancelled ? 'Cancelled sale' : order.etims?.status === 'signed' ? 'Tax invoice' : order.buyerPin ? 'Invoice' : 'Sales receipt'
  const units = items.reduce((n, i) => n + i.qtyMilli, 0)
  const count = items.every((i) => i.qtyMilli % 1000 === 0) ? units / 1000 : items.length
  const pct = order.taxPercent || branding.tax_percent
  const incl = order.taxIncluded ?? branding.tax_included
  return (
    <>
      {justPaid && changeDue > 0 && (
        <div className="mb-3 rounded-input border border-paid-text/30 bg-paid-bg px-4 py-3 flex items-baseline justify-between print:hidden" role="status">
          <span className="text-base font-semibold text-paid-text">{t('receipt.changeToGive')}</span>
          <span className="text-2xl font-bold tabular text-paid-text">{formatMoney(changeDue)}</span>
        </div>
      )}
      {!cancelled && (
        <div className="mb-3">
          <WhatsAppSend order={order} store={store} hint={phoneHint} />
        </div>
      )}
      <div id="receipt-print" className="mx-auto max-w-[340px] bg-surface border border-line-strong rounded-input p-5 font-mono text-xs leading-relaxed text-ink">
        <div className="text-center">
          {branding.brand_logo_url && (
            <img src={branding.brand_logo_url} alt="" className="mx-auto mb-1 max-h-14 max-w-[60%] object-contain" />
          )}
          <p className="font-semibold text-base uppercase tracking-wide">{store}</p>
          {branding.store_address && <p className="text-xs text-ink-muted">{branding.store_address}</p>}
          {branding.store_phone && <p className="text-xs text-ink-muted">Tel: {branding.store_phone}</p>}
          {branding.kra_pin && <p className="text-xs text-ink-muted">KRA PIN: {branding.kra_pin}</p>}
          <p className="font-semibold text-xs tracking-widest uppercase mt-1" data-testid="receipt-title">{title}</p>
          {order.buyerPin && <p className="text-xs text-ink-muted">Buyer PIN: {order.buyerPin}</p>}
          {/* A buyer PIN alone is NOT a tax invoice: only an invoice signed
              by KRA eTIMS (control-unit number + QR) is. */}
          {order.buyerPin && order.etims?.status !== 'signed' && <p className="text-xs text-ink-muted">Not a KRA eTIMS tax invoice</p>}
        </div>

        <div className="border-t border-dashed border-line my-2.5" />
        <Row label="Receipt no" value={order.number} />
        <Row label="Date" value={new Date(order.paidAt || order.createdAt).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })} />
        {order.cashierName && <Row label="Served by" value={order.cashierName} />}
        {order.customerName && <Row label="Customer" value={order.customerName} />}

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
                <td className="py-0.5 text-right whitespace-nowrap tabular font-semibold">
                  {centsToAmount(i.lineTotalCents)}
                  {order.etims?.status === 'signed' && <span className="ml-1 text-ink-muted">{i.taxType && i.taxType !== 'X' ? i.taxType : '-'}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="border-t border-dashed border-line my-2.5" />

        <div className="space-y-0.5">
          <p className="text-ink-muted">{count === 1 ? '1 item' : `${count} items`}</p>
          <Row label="Subtotal" value={`${sym} ${centsToAmount(order.subtotalCents ?? order.totalCents)}`} />
          {!!order.discountCents && (
            <Row label={`Discount${order.discountLabel ? ` (${order.discountLabel})` : ''}`} value={`-${centsToAmount(order.discountCents)}`} />
          )}
          {!!order.pointsRedeemed && (
            <Row
              label={`Points used (${order.pointsRedeemed} pts)`}
              value={`-${centsToAmount(order.pointsRedeemed * (branding.loyalty_point_cents || 100))}`}
            />
          )}
          {!!order.taxCents && (() => {
            const groups = vatBreakdown(order.items)
            return (
              <>
                <Row
                  label={groups ? (incl ? 'VAT (incl.)' : 'VAT') : `VAT (${pct}%${incl ? ', incl.' : ''})`}
                  value={`${sym} ${centsToAmount(order.taxCents)}`}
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
            <span className="tabular">{sym} {centsToAmount(order.totalCents)}</span>
          </div>
        </div>

        <div className="border-t border-dashed border-line my-2.5" />

        <div className="space-y-0.5">
          {/* EVERY payment leg shows with its amount, in the same words as
              paper and the WhatsApp picture. */}
          {pays.map((p, i) => (
            <div key={p.id ?? i}>
              <Row label={cancelled ? `${methodName(p.method)} - given back` : paymentLabel(p)} value={centsToAmount(p.amountCents)} />
              {!cancelled && p.mpesaReceipt && <Row label="M-Pesa code" value={p.mpesaReceipt} />}
              {!cancelled && p.method === 'cash' && (p.tenderedCents ?? 0) > p.amountCents && (
                <>
                  <Row label="Cash given" value={centsToAmount(p.tenderedCents ?? 0)} />
                  <Row label="Change" value={centsToAmount((p.tenderedCents ?? 0) - p.amountCents)} />
                </>
              )}
            </div>
          ))}
          {owed > 0 && (
            <div className="flex justify-between font-bold">
              <span>Owed</span>
              <span className="tabular">{sym} {centsToAmount(owed)}</span>
            </div>
          )}
          {!!order.returnedCents && !cancelled && <Row label="Given back on returns" value={`-${centsToAmount(order.returnedCents)}`} />}
          {(order.giftCards ?? []).map((code) => (
            /* The code IS the value — same rows as paper and the picture. */
            <Row key={code} label="Gift card" value={code} />
          ))}
          {cancelled && (
            <p className="text-center font-semibold mt-1">
              *** CANCELLED ***{order.voidReason ? <><br /><span className="font-normal">Reason: {order.voidReason}</span></> : null}
            </p>
          )}
        </div>

        {order.etims && (
          <>
            <div className="border-t border-dashed border-line my-2.5" />
            <EtimsReceiptBlock stamp={order.etims} />
          </>
        )}

        <div className="border-t border-dashed border-line my-2.5" />
        <p className="text-center text-xs text-ink-muted leading-snug">
          Thank you for shopping with us!
          {branding.receipt_footer?.trim() && <><br />{branding.receipt_footer.trim()}</>}
        </p>
      </div>
    </>
  )
}

/** Same words as the paper receipt and the WhatsApp picture
 *  (models.PaymentLabel in Go). A leg not confirmed never says "Paid". */
export function paymentLabel(p: { method: string; status: string }): string {
  const done = p.status === 'COMPLETED'
  switch (p.method) {
    case 'cash': return 'Paid by cash'
    case 'mpesa': return done ? 'Paid by M-Pesa' : 'M-Pesa (not paid yet)'
    case 'layby': return 'Paid by lay-by instalments'
    case 'credit': return done ? 'Paid by store credit' : 'Store credit (not paid yet)'
    case 'account': return done ? 'Pay later (paid since)' : 'Pay later (still owed)'
    case 'paystack': return done ? 'Paid by card / mobile money' : 'Card / mobile money (not paid yet)'
    default: return done ? `Paid by ${p.method}` : `${p.method} (not paid yet)`
  }
}

function methodName(m: string): string {
  return ({ cash: 'Cash', mpesa: 'M-Pesa', account: 'Pay later', credit: 'Store credit', layby: 'Lay-by instalments', paystack: 'Card / mobile money' } as Record<string, string>)[m] ?? m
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
