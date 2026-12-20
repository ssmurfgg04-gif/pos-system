// v1.17: the refund slip the customer keeps after a return (it used to be
// a toast and nothing else). Same layout as the paper slip; Print sends it
// to the receipt printer, or the print window on a till without one.

import { useEffect, useState } from 'react'
import { ApiError, ReturnDoc, api } from '../lib/api'
import { centsToAmount } from '../lib/money'
import { fmtQty } from '../lib/qty'
import { useBranding } from '../stores/branding'
import { toast } from '../stores/toasts'
import { errText } from '../lib/errors'
import { Button, Spinner } from './ui'
import { browserPrintReceipt } from './Receipt'
import { Printer } from 'lucide-react'

export function RefundSlipView({ doc: given }: { doc: ReturnDoc }) {
  const branding = useBranding((s) => s.branding)
  const [doc, setDoc] = useState<ReturnDoc>(given)
  const [printing, setPrinting] = useState(false)
  useEffect(() => {
    if (given.items?.length) return
    api.get<ReturnDoc>(`/api/v1/returns/${given.id}`).then(setDoc).catch(() => undefined)
  }, [given.id])
  const sym = branding.currency_symbol || 'KES'
  const print = async () => {
    setPrinting(true)
    try {
      await api.post(`/api/v1/returns/${doc.id}/print`)
      toast.success('Sent to the receipt printer', `Refund slip ${doc.number}`)
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) browserPrintReceipt()
      else toast.error("The refund slip didn't print", errText(e, 'Check the printer is on, then try again.'))
    } finally {
      setPrinting(false)
    }
  }
  return (
    <div className="space-y-3" data-testid="refund-slip">
      <div className="flex flex-wrap gap-2 print:hidden">
        <Button variant="primary" size="sm" onClick={() => void print()} disabled={printing}>
          {printing ? <Spinner /> : <Printer size={15} strokeWidth={2.25} aria-hidden />}Print refund slip
        </Button>
        <Button variant="ghost" size="sm" onClick={browserPrintReceipt}>Print on another printer</Button>
      </div>
      <div id="receipt-print" className="mx-auto max-w-[340px] bg-surface border border-line-strong rounded-input p-5 font-mono text-xs leading-relaxed text-ink">
        <div className="text-center">
          <p className="font-semibold text-base uppercase tracking-wide">{branding.store_name || 'Store'}</p>
          {branding.store_address && <p className="text-ink-muted">{branding.store_address}</p>}
          {branding.store_phone && <p className="text-ink-muted">Tel: {branding.store_phone}</p>}
          <p className="font-semibold tracking-widest uppercase mt-1">Refund slip</p>
        </div>
        <div className="border-t border-dashed border-line my-2.5" />
        <Row label="Number" value={doc.number} />
        <Row label="Date" value={new Date(doc.createdAt).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })} />
        <Row label="Served by" value={doc.createdByName} />
        <Row label="For receipt" value={doc.orderNumber} />
        {!!doc.items?.length && (
          <>
            <div className="border-t border-dashed border-line my-2.5" />
            {doc.items.map((it) => (
              <div key={it.id} className="flex justify-between gap-2">
                <span>{it.name}<br /><span className="text-ink-muted">{fmtQty(it.qtyMilli)} × {centsToAmount(it.unitPriceCents)}</span></span>
                <span className="tabular font-semibold">{centsToAmount(it.lineTotalCents)}</span>
              </div>
            ))}
          </>
        )}
        <div className="border-t border-dashed border-line my-2.5" />
        <div className="flex justify-between font-bold text-sm"><span>REFUND</span><span className="tabular">{sym} {centsToAmount(doc.totalCents)}</span></div>
        <Row label="Paid back by" value={doc.method === 'STORE_CREDIT' ? 'Store credit' : 'Cash'} />
        {doc.reason && <Row label="Reason" value={doc.reason} />}
        {branding.receipt_footer?.trim() && (
          <>
            <div className="border-t border-dashed border-line my-2.5" />
            <p className="text-center text-ink-muted">{branding.receipt_footer.trim()}</p>
          </>
        )}
      </div>
    </div>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-2">
      <span className="text-ink-muted">{label}</span>
      <span className="tabular text-right">{value}</span>
    </div>
  )
}
