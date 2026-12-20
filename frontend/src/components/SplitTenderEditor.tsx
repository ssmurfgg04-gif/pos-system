// SplitTenderEditor — mixed-tender builder for the charge modal: one leg
// per payment method (cash / M-Pesa / store credit), a live
// "remaining" readout that must reach exactly 0, and the backend's rule
// baked into the UI: at most ONE asynchronous leg (M-Pesa) —
// the async option is disabled once one exists. Cash and store
// credit settle instantly at the till. (Card tender rode the retired
// Paystack rail — removed in v1.4.4.)
//
// Standalone by design: ChargeModal owns the legs state and only mounts
// this when the cashier opts into split payment.

import { SplitLeg } from '../lib/api'
import { splitRemaining, formatMoney, normalizePhoneKe } from '../lib/money'
import { Input, MoneyInput, Select } from './ui'
import { Plus, X, AlertTriangle } from 'lucide-react'

const METHODS: SplitLeg['method'][] = ['cash', 'mpesa', 'credit']

const METHOD_LABEL: Record<SplitLeg['method'], string> = {
  cash: 'Cash',
  mpesa: 'M-Pesa',
  credit: 'Store credit',
}

export function isAsyncLeg(l: SplitLeg): boolean {
  return l.method === 'mpesa'
}

export function SplitTenderEditor({
  legs,
  onChange,
  totalCents,
  creditEnabled,
  creditReady,
}: {
  legs: SplitLeg[]
  onChange: (legs: SplitLeg[]) => void
  totalCents: number
  creditEnabled: boolean
  /** A customer with store credit is attached to the checkout. */
  creditReady: boolean
}) {
  const remaining = splitRemaining(totalCents, legs)
  const asyncIdx = legs.findIndex(isAsyncLeg)

  const update = (i: number, patch: Partial<SplitLeg>) => {
    onChange(legs.map((l, j) => (j === i ? { ...l, ...patch } : l)))
  }

  const remove = (i: number) => {
    onChange(legs.filter((_, j) => j !== i))
  }

  const addLeg = () => {
    onChange([...legs, { method: 'cash', amountCents: 0 }])
  }

  // Options for one row: capability-gated, and the second async method is
  // disabled once an async leg exists elsewhere (server rejects > 1).
  const optionsFor = (i: number): SplitLeg['method'][] =>
    METHODS.filter((m) => {
      if (m === 'credit' && !creditEnabled) return false
      if (isAsyncLeg({ method: m, amountCents: 0 }) && asyncIdx >= 0 && asyncIdx !== i) return false
      return true
    })

  const remainingState = remaining === 0 ? 'exact' : remaining > 0 ? 'under' : 'over'

  return (
    <div className="space-y-2">
      {legs.map((leg, i) => {
        const blocked = !optionsFor(i).includes(leg.method)
        return (
          <div key={i} className="border border-line rounded-input p-2.5 bg-surface space-y-2 min-w-0">
            {/* v1.16: a grid with shrinkable columns; the amount box used to be
                cut off at the cart's right edge. */}
            <div className={`grid gap-2 items-center ${legs.length > 1 ? 'grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]' : 'grid-cols-2'}`}>
              <Select
                value={leg.method}
                onChange={(e) => update(i, { method: e.target.value as SplitLeg['method'] })}
                className="w-full min-w-0"
                aria-label={`Payment method ${i + 1}`}
              >
                {blocked && <option value={leg.method}>{METHOD_LABEL[leg.method]}</option>}
                {optionsFor(i).map((m) => (
                  <option key={m} value={m}>{METHOD_LABEL[m]}</option>
                ))}
              </Select>
              <MoneyInput
                value={leg.amountCents}
                onCents={(c) => update(i, { amountCents: c })}
                placeholder="0.00"
                className="w-full min-w-0 font-semibold"
                aria-label={`Amount for ${METHOD_LABEL[leg.method]} ${i + 1}`}
              />
              {legs.length > 1 && (
                <button
                  type="button"
                  onClick={() => remove(i)}
                  aria-label={`Remove ${METHOD_LABEL[leg.method]} payment`}
                  className="w-11 h-11 shrink-0 flex items-center justify-center border border-line rounded-input text-ink-muted hover:text-danger-text hover:border-danger-text/40 active:translate-y-[1px]"
                >
                  <X size={16} strokeWidth={2.5} aria-hidden />
                </button>
              )}
            </div>
            {leg.method === 'mpesa' && (
              <Input
                value={leg.phone || ''}
                onChange={(e) => update(i, { phone: e.target.value })}
                inputMode="tel"
                placeholder="Customer M-Pesa phone, 07XX XXX XXX"
                aria-label="M-Pesa phone for this leg"
              />
            )}
            {leg.method === 'mpesa' && leg.phone && !normalizePhoneKe(leg.phone) && (
              <p className="text-sm text-danger-text font-semibold">Not a valid Safaricom number yet.</p>
            )}
            {leg.method === 'credit' && !creditReady && (
              <p className="text-sm text-danger-text font-semibold flex items-center gap-1">
                <AlertTriangle size={12} strokeWidth={2.5} aria-hidden />
                Pick the customer below. Store credit pays from their balance.
              </p>
            )}
          </div>
        )
      })}

      <button
        type="button"
        onClick={addLeg}
        className="min-h-11 px-3 text-sm font-semibold bg-surface-muted border border-line rounded-input hover:border-line-strong active:translate-y-[1px] inline-flex items-center gap-1.5 text-ink"
      >
        <Plus size={14} strokeWidth={2.75} aria-hidden />
        Add payment
      </button>

      <div
        role="status"
        className={`rounded-input border p-3 flex justify-between items-baseline ${
          remainingState === 'over'
            ? 'bg-danger-bg border-danger-text/30 text-danger-text'
            : remainingState === 'under'
              ? 'bg-pending-bg border-pending-text/30 text-pending-text'
              : 'bg-paid-bg border-paid-text/30 text-paid-text'
        }`}
      >
        <span className="font-semibold text-sm">
          {remainingState === 'over' ? 'Split is over the total' : remainingState === 'under' ? 'Still to allocate' : 'Split covers the total'}
        </span>
        <span className="font-bold text-2xl tabular">
          {remainingState === 'exact' ? formatMoney(totalCents) : formatMoney(Math.abs(remaining))}
        </span>
      </div>

      <p className="text-sm text-ink-subtle">
        Cash and store credit settle now. Only one M-Pesa payment can wait for the customer.
      </p>
    </div>
  )
}
