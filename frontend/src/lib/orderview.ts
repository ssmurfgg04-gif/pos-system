// Pure helpers for how an order reads in the Orders list and drawer.

import type { Order, Payment } from './api'

export const METHOD_LABEL: Record<string, string> = {
  cash: 'Cash',
  mpesa: 'M-Pesa',
  account: 'Pay later',
  paystack: 'Card / M-Money',
  credit: 'Store credit',
  layby: 'Lay-by',
}

export function methodLabel(method?: string): string {
  return (method && METHOD_LABEL[method]) || '-'
}

type PayLike = Pick<Payment, 'method' | 'status'>

/** Every completed leg, in order, each method once: "Cash + M-Pesa".
 *  With no completed leg yet, the latest attempt's method. */
export function paymentSummary(payments: PayLike[] | null | undefined): string {
  const list = payments ?? []
  const done = list.filter((p) => p.status === 'COMPLETED')
  const src = done.length > 0 ? done : list.slice(-1)
  const seen: string[] = []
  for (const p of src) if (!seen.includes(p.method)) seen.push(p.method)
  return seen.length ? seen.map(methodLabel).join(' + ') : '-'
}

/** The sale was put on the customer's account (pay later). */
export function isOnTab(o: Pick<Order, 'payments'>): boolean {
  return (o.payments ?? []).some((p) => p.method === 'account')
}

/** Only a provider payment (M-Pesa prompt, Paystack) can be re-checked. */
export function canRecheck(o: Pick<Order, 'status' | 'payments'>): boolean {
  if (o.status !== 'PENDING' || isOnTab(o)) return false
  return (o.payments ?? []).some((p) => p.method === 'mpesa' || p.method === 'paystack')
}

export type OrderPill = { status: 'paid' | 'pending' | 'review' | 'void' | 'info'; label?: string }

/** Status pill for an order row: amber when the amount needs a look,
 *  "On tab" for pay-later sales still owed. */
export function orderPill(o: Pick<Order, 'status' | 'discrepancy' | 'payments'> & { returnedCents?: number; totalCents?: number }): OrderPill {
  if (o.status === 'VOIDED') return { status: 'void' }
  // v1.17: a sale with a return says so (it used to show a plain "Paid").
  if (o.status === 'PAID' && (o.returnedCents ?? 0) > 0) {
    return { status: 'info', label: o.totalCents !== undefined && (o.returnedCents ?? 0) >= o.totalCents ? 'Returned' : 'Partly returned' }
  }
  if (o.discrepancy) return { status: 'review', label: o.status === 'PAID' ? 'Paid, check amount' : 'Pending, check amount' }
  if (o.status === 'PENDING' && isOnTab(o)) return { status: 'info', label: 'On tab' }
  return o.status === 'PAID' ? { status: 'paid' } : { status: 'pending' }
}

/** "Wanjiku Kamau owes" for a tab sale with a known customer. */
export function owesLine(o: Pick<Order, 'status' | 'payments' | 'customerName'>): string {
  if (o.status !== 'PENDING' || !isOnTab(o)) return ''
  const name = (o.customerName ?? '').trim()
  return name ? `${name} owes` : ''
}

/** Why the Void button is off, or '' when the sale can be voided. */
export function voidBlockReason(o: Pick<Order, 'status'>, hasReturn: boolean): string {
  if (o.status === 'VOIDED') return 'This sale is already voided.'
  if (hasReturn) return "This sale has a return, so it can't be voided. Use another return instead."
  return ''
}
