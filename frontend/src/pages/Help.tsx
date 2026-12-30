// Help — in-app operational quick answers. Static content on purpose: it
// ships with the binary, works offline, and mirrors the printed
// docs/TROUBLESHOOTING.md. Everyone signed in can open it (no permission
// gate: knowing how the till behaves is not a privilege). Copy is written
// for the person at the counter: no developer terms, no em dashes.

import { useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { PageHeader } from '../components/ui'
import { FirstSteps } from '../components/FirstSteps'
import { ShareLedgerPOS } from '../components/ShareLedgerPOS'
import { useAuth } from '../stores/auth'

export const HELP_TOPICS: { q: string; a: string }[] = [
  {
    q: "The M-Pesa request is not showing on the customer's phone",
    a: 'Wait about 30 seconds and ask them to check the M-Pesa menu on their phone (SIM toolkit), where it shows on some phones. Still nothing? Press "Check again". You can also ask them to pay the till or paybill number themselves and type the 10-character code from their M-Pesa message.',
  },
  {
    q: 'The customer says they already paid but the sale is still waiting',
    a: 'Press "Check payment" in Orders. Payments that arrive late show up there. If it is still waiting, type the code from their M-Pesa message. A sale only completes when the right amount arrives. If the amount is different, the sale is marked for the owner to check.',
  },
  {
    q: 'Why can\'t I send the M-Pesa request again yet?',
    a: "A request is already open on the customer's phone, and M-Pesa refuses a second one. You can send again once the customer enters their PIN or cancels, or after a short wait. Nothing is charged while you wait.",
  },
  {
    q: 'The internet is down. Can I keep selling?',
    a: 'Yes. Cash sales work offline and are saved on this device. They send automatically when the internet is back. M-Pesa requests to the customer\u2019s phone need the internet, so while offline take cash or type the M-Pesa code. Nothing is lost.',
  },
  {
    q: 'How do I cancel or correct a sale?',
    a: "Open Orders, open the sale and press Void order (this cancels the sale), then give a reason. Cancelling puts the stock back and gives back store credit and points. A sale that already has a return can't be cancelled, so return the rest of the items instead. Staff can cancel their own sales. A manager can cancel anyone's.",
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
    a: 'Finish the current sale, then restart the app when the counter is quiet. Updates are checked for safety before they install and never interrupt a payment.',
  },
  {
    q: 'I see "Sale saved on this device"',
    a: 'The sale is saved on this device and will be sent once, even if the connection drops again. Keep selling. When the internet is back, the sales send by themselves and the yellow bar goes away.',
  },
  {
    q: 'Who can see which sales?',
    a: 'Staff see their own sales. The owner and managers can see every sale from every till. The daily report shows the totals for each till, and they match the Orders list.',
  },
]

export function Help() {
  const [open, setOpen] = useState<number | null>(0)
  const owner = useAuth((s) => !!s.user?.permissions.includes('settings.manage'))
  return (
    <div className="max-w-2xl mx-auto space-y-4">
      <PageHeader title="Help" subtitle="Quick answers for the counter." />

      {owner && <FirstSteps />}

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

      <ShareLedgerPOS />
    </div>
  )
}
