// Help — in-app operational quick answers. Static content on purpose: it
// ships with the binary, works offline, and mirrors the printed
// docs/TROUBLESHOOTING.md. Everyone signed in can open it (no permission
// gate: knowing how the till behaves is not a privilege). Copy is written
// for the person at the counter: no developer terms, no em dashes.

import { useState } from 'react'
import { ChevronDown, LifeBuoy } from 'lucide-react'

export const HELP_TOPICS: { q: string; a: string }[] = [
  {
    q: "The M-Pesa prompt is not arriving on the customer's phone",
    a: 'Wait about 30 seconds and ask them to check their SIM messages, where the prompt lands on some phones. Still nothing? Press "Check payment". You can also ask them to pay the till or paybill number themselves and type the 10-character code from their M-Pesa message.',
  },
  {
    q: 'The customer says they already paid but the sale is still pending',
    a: 'Press "Check payment" in Orders. Payments that arrive late show up there. If it still says pending, type the code from their M-Pesa message. A sale only completes when the right amount arrives. If the amount is different, the sale is marked for the owner to check.',
  },
  {
    q: 'Why is "Resend prompt" locked?',
    a: "A prompt is already open on the customer's phone, and M-Pesa refuses a second one. It unlocks as soon as the customer enters their PIN or cancels, or the prompt fails. Nothing is charged while you wait.",
  },
  {
    q: 'The internet is down. Can I keep selling?',
    a: 'Yes. Cash sales work offline and are saved on this device. They send automatically when the internet is back. M-Pesa prompts need the internet, so while offline take cash or type the M-Pesa code. Nothing is lost.',
  },
  {
    q: 'How do I void or correct a sale?',
    a: "Open Orders, open the sale and press Void, then give a reason. Voiding puts the stock back and reverses store credit and points. A sale that already has a return can't be voided: use another return for the rest of the items. Staff can void their own sales. A manager voids anyone else's.",
  },
  {
    q: 'Closing the shift: what is "short / over"?',
    a: 'Expected cash is the cash you started with plus the cash taken during the shift. Counted is what is really in the drawer. The difference is short (less than expected) or over (more). Small differences happen with change. Big or repeated ones go to the owner the same day.',
  },
  {
    q: 'The receipt did not print',
    a: 'Print it again from the finished sale or from Orders. If the printer does not respond at all, ask the owner to run a test print in Settings, Printer, and check the paper width (58 or 80 mm).',
  },
  {
    q: 'The app offers an update',
    a: 'Finish the current sale, then restart the app when the counter is quiet. Updates are checked before they install and never interrupt a payment.',
  },
  {
    q: 'I see "Saved offline, will sync when back online"',
    a: 'The sale is saved on this device and will be sent once, even if the connection drops again. Keep selling. You will see "Synced" with the number of sales when the connection returns.',
  },
  {
    q: 'Who can see which sales?',
    a: 'Staff see their own sales. The owner and managers can see every sale from every till. The daily report shows the totals for each till, and they match the Orders list.',
  },
]

export function Help() {
  const [open, setOpen] = useState<number | null>(0)
  return (
    <div className="max-w-2xl mx-auto p-4 sm:p-6 space-y-4">
      <div className="flex items-center gap-3">
        <span className="w-10 h-10 rounded-input bg-brand-soft text-brand flex items-center justify-center" aria-hidden>
          <LifeBuoy size={19} strokeWidth={2.25} />
        </span>
        <div>
          <h1 className="font-bold text-ink text-2xl leading-tight">Help</h1>
          <p className="text-sm text-ink-muted">Quick answers for the counter.</p>
        </div>
      </div>

      <div className="space-y-2">
        {HELP_TOPICS.map((t, i) => (
          <div key={i} className="border border-line rounded-input bg-surface overflow-hidden">
            <button
              type="button"
              onClick={() => setOpen(open === i ? null : i)}
              aria-expanded={open === i}
              className="w-full flex items-center justify-between gap-3 px-3.5 py-3 text-left"
            >
              <span className="font-semibold text-ink text-sm">{t.q}</span>
              <ChevronDown
                size={16}
                strokeWidth={2.5}
                aria-hidden
                className={`shrink-0 text-ink-muted transition-transform ${open === i ? 'rotate-180' : ''}`}
              />
            </button>
            {open === i && (
              <p className="px-3.5 pb-3.5 text-sm text-ink-muted leading-relaxed">{t.a}</p>
            )}
          </div>
        ))}
      </div>

      <p className="text-sm text-ink-muted">
        Something not covered here? Ask the shop owner or a manager. Give them the order number and
        a photo of the screen so they can sort it out quickly.
      </p>
    </div>
  )
}
