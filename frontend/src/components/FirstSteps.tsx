// First steps for a new shop: what to do after the setup screens, in order,
// each with a button to the right page. Open while the shop has no products,
// folded away after that. The website's "Get started" page says the same.

import { useEffect, useState } from 'react'
import { api } from '../lib/api'
import { navigate } from '../lib/router'
import { Button } from './ui'

export const FIRST_STEPS: { title: string; body: string; to: string; go: string }[] = [
  {
    title: 'Add ten products',
    body: 'Start with the ones you sell most. Give each a name, a selling price and how many you have. You can bring in a spreadsheet later.',
    to: '/inventory',
    go: 'Open Inventory',
  },
  {
    title: 'Put in your M-Pesa number',
    body: 'In Settings, Payments, add your till or paybill number, so customers know where to pay.',
    to: '/settings',
    go: 'Open Settings',
  },
  {
    title: 'Make a test sale',
    body: 'Sell one item for cash and send the receipt to your own WhatsApp. Then open the sale in Orders and press Void order. The item goes back into stock.',
    to: '/',
    go: 'Open Sell',
  },
  {
    title: 'Add your cashier',
    body: 'Give each person their own PIN, so every sale has the right name on it.',
    to: '/users',
    go: 'Open People',
  },
  {
    title: 'Open and close the day',
    body: 'In the morning, type the cash in the drawer. In the evening, press Close the day and count it.',
    to: '/shifts',
    go: 'Open Shifts',
  },
]

export function FirstSteps() {
  // null while we don't know yet: folded, so the page doesn't jump shut.
  const [open, setOpen] = useState<boolean | null>(null)
  useEffect(() => {
    let live = true
    api.get<unknown[]>('/api/v1/products?active=true')
      .then((p) => { if (live) setOpen((was) => was ?? (Array.isArray(p) && p.length === 0)) })
      .catch(() => undefined)
    return () => { live = false }
  }, [])
  return (
    <section className="border border-line rounded-card bg-surface">
      <h2>
        <button
          type="button"
          onClick={() => setOpen(!open)}
          aria-expanded={!!open}
          className="w-full min-h-11 px-4 py-3 text-left flex items-center justify-between gap-3"
        >
          <span className="text-base font-semibold text-ink">First steps for a new shop</span>
          <span className="text-sm font-semibold text-brand shrink-0">{open ? 'Hide' : 'Show'}</span>
        </button>
      </h2>
      {open && (
        <ol className="px-4 pb-2">
          {FIRST_STEPS.map((s, i) => (
            <li key={s.to} className="border-t border-line py-3 flex flex-wrap items-center gap-x-4 gap-y-2">
              <div className="flex-1 min-w-56">
                <h3 className="text-sm font-semibold text-ink">{i + 1}. {s.title}</h3>
                <p className="text-sm text-ink-muted mt-0.5">{s.body}</p>
              </div>
              <Button variant="secondary" onClick={() => navigate(s.to)}>{s.go}</Button>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
