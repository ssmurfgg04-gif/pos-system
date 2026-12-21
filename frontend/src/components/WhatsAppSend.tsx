// WhatsAppSend — v1.17: one place, on the paid screen and on the receipt,
// to send the receipt to the customer's own WhatsApp chat.
//
// The complaint it fixes: "it just opens WhatsApp but not the customer's
// WhatsApp". Most sales have no saved number, so WhatsApp opened with no
// chat. Now the cashier sees (and can type or fix) the number first, the
// button stays off until it is a full number, and the line under it says
// exactly what to do in the chat:
//   - Android app: the receipt picture is already in the customer's chat,
//     the cashier taps Send;
//   - Windows/desktop: WhatsApp opens on the customer's chat with the
//     thank-you typed, the picture is on the clipboard: Ctrl+V, Send;
//   - "Chat didn't open?" opens the same chat through WhatsApp's web page.

import { useEffect, useMemo, useState } from 'react'
import { Check, MessageCircle, Pencil } from 'lucide-react'
import { api, Order } from '../lib/api'
import { isAndroidApp } from '../lib/androidTill'
import { openChatInBrowser, receiptCaption, receiptPhoneDigits, shareReceiptWhatsapp } from '../lib/receipt-share'
import { waDigits, waDisplay, waValid } from '../lib/whatsapp'
import { Button, Input } from './ui'

type Stage = 'idle' | 'working' | 'done' | 'error'

// hint: a number typed for this customer earlier in the same sale (the
// M-Pesa number or the customer details at checkout), used when the sale
// itself carries none yet. v1.17.1: the cashier never types it twice.
export function WhatsAppSend({ order, store, compact = false, hint = '' }: { order: Order; store: string; compact?: boolean; hint?: string }) {
  const known = useMemo(() => {
    const own = receiptPhoneDigits(order)
    if (waValid(own)) return own
    const h = waDigits(hint)
    return waValid(h) ? h : own
  }, [order, hint])
  const [typed, setTyped] = useState(known ? waDisplay(known) : '')
  const [editing, setEditing] = useState(!known)
  const [stage, setStage] = useState<Stage>('idle')
  const [note, setNote] = useState('')
  const [sentTo, setSentTo] = useState('')
  useEffect(() => {
    setTyped(known ? waDisplay(known) : '')
    setEditing(!known)
    setStage('idle')
    setNote('')
  }, [order.id, known])

  const digits = waDigits(typed)
  const valid = waValid(digits)
  const showError = typed.replace(/\D/g, '').length >= 9 && !valid
  const android = isAndroidApp()

  const send = async () => {
    if (!valid || stage === 'working') return
    setStage('working')
    setNote('')
    try {
      const r = await shareReceiptWhatsapp(order, store, undefined, { phone: digits })
      if (r.kind === 'cancelled') {
        setStage('idle')
        return
      }
      setSentTo(digits)
      setStage('done')
      // Remember the number on the sale, so reopening this receipt (here or
      // on another till) fills it in. Best effort: the send already worked.
      if (order.id > 0 && digits !== receiptPhoneDigits(order)) {
        void api.post(`/api/v1/orders/${order.id}/receipt-phone`, { phone: digits }).catch(() => {})
      }
      if (android || r.kind === 'shared') {
        setNote('The receipt picture is in the chat. Tap Send in WhatsApp.')
      } else if (r.clipboardOk) {
        setNote('In the chat, press Ctrl+V to paste the receipt picture, then press Send.')
      } else {
        setNote('The receipt picture is in your Downloads folder. Drag it into the chat, then press Send.')
      }
    } catch {
      setStage('error')
      setNote("The receipt picture couldn't be made. Check the till is running, then try again.")
    }
  }

  const label = stage === 'working' ? 'Opening WhatsApp…' : stage === 'done' ? 'Open the chat again' : 'Send receipt on WhatsApp'

  return (
    <section
      className={`rounded-input border border-line bg-surface ${compact ? 'p-3' : 'p-3.5'} space-y-2.5 print:hidden`}
      aria-label="Send the receipt on WhatsApp"
    >
      <div className="flex items-center gap-2">
        <span className="inline-flex h-7 w-7 items-center justify-center rounded-full bg-paid-bg text-paid-text" aria-hidden>
          <MessageCircle size={16} strokeWidth={2.5} />
        </span>
        <p className="font-semibold text-ink text-sm">Send the receipt on WhatsApp</p>
      </div>

      {editing ? (
        <label className="block">
          <span className="block text-sm font-semibold text-ink-muted mb-1">Customer's WhatsApp number</span>
          <Input
            inputMode="tel"
            autoComplete="off"
            placeholder="0712 345 678"
            value={typed}
            onChange={(e) => { setTyped(e.target.value); if (stage !== 'working') setStage('idle') }}
            onKeyDown={(e) => { if (e.key === 'Enter') void send() }}
            aria-invalid={showError}
          />
          <span className={`block text-xs mt-1 ${showError ? 'text-danger-text font-semibold' : 'text-ink-subtle'}`}>
            {showError ? 'Type the whole number, like 0712 345 678.' : 'Their own number, so the chat opens straight to them.'}
          </span>
        </label>
      ) : (
        <div className="flex items-center justify-between gap-2 rounded-input bg-surface-muted px-3 py-2">
          <span className="text-sm text-ink">
            To <strong className="tabular">{waDisplay(digits)}</strong>
            {order.customerName ? <span className="text-ink-muted"> ({order.customerName})</span> : null}
          </span>
          <Button variant="ghost" size="sm" onClick={() => setEditing(true)} aria-label="Change the number">
            <Pencil size={14} strokeWidth={2.5} aria-hidden />
            Change
          </Button>
        </div>
      )}

      <Button variant="primary" className="w-full" disabled={!valid || stage === 'working'} onClick={() => void send()}>
        {stage === 'done' ? <Check size={16} strokeWidth={2.5} aria-hidden /> : <MessageCircle size={16} strokeWidth={2.5} aria-hidden />}
        {label}
      </Button>

      {note && (
        <p role="status" className={`text-sm ${stage === 'error' ? 'text-danger-text font-semibold' : 'text-ink'}`}>
          {stage === 'done' && <>WhatsApp is open on {waDisplay(sentTo)}. </>}
          {note}
        </p>
      )}
      {stage === 'done' && !android && (
        <button
          type="button"
          className="text-sm font-semibold text-brand underline underline-offset-2"
          onClick={() => void openChatInBrowser(sentTo, receiptCaption(order, store))}
        >
          Chat didn't open? Open it through the WhatsApp website
        </button>
      )}
    </section>
  )
}
