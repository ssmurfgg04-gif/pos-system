// CheckoutRail — the right-hand checkout rail (desktop 430px; the same
// component fills the mobile bottom sheet). Everything a cashier needs for
// one sale lives here in one vertical flow:
//   cart header → item rows → totals → customer → payment tiles → charge.
// Payment feedback renders IN-RAIL (STK waiting, paid,
// failed + retry) — the customer never leaves the POS screen and no
// separate browser windows/tabs are ever opened. Card/mobile-money rides
// M-Pesa STK pushes straight to the customer's phone captured first in the
// Customer section. Email is optional (receipt only); phone is the primary
// M-Pesa identifier.

import { useEffect, useMemo, useRef, useState } from 'react'
import { api, CheckoutRequest, Customer, Order, PaymentConfig, Product, ProductUnit, SplitLeg } from '../lib/api'
import { packBaseMilli, packLabel, saleUnitsFor } from '../lib/packs'
import { useCart } from '../stores/cart'
import { useBranding } from '../stores/branding'
import { useAuth } from '../stores/auth'
import { cartTotals, formatMoney, formatMoneyCompact, normalizePhoneKe, quickCashAmounts, splitRemaining, redeemValueCents } from '../lib/money'
import { errText, plainError } from '../lib/errors'
import { markOwnSale } from '../lib/ownSales'
import { useT, t as tr } from '../lib/i18n'
import { fmtQty, lineTotalCents } from '../lib/qty'
import { Button, EmptyState, Field, Input, MoneyInput, Spinner, StatusPill, Modal } from './ui'
import { compareVariants, isOut, labelOf } from '../lib/variants'
import { ProductPhoto } from './ProductPhoto'
import { useApproval } from './ApprovalPrompt'
import { SplitTenderEditor, isAsyncLeg } from './SplitTenderEditor'
import { LaybyModal } from './LaybyModal'
import { ReceiptModal } from './Receipt'
import { WhatsAppSend } from './WhatsAppSend'
import { toast } from '../stores/toasts'
import { enqueue, newClientUuid, isMpesaCode, offlineTabOwedCents } from '../offline/queue'
import { offlineTabCap, offlineTabProblem, rememberOfflineTabCap, rosterSearch, saveRoster } from '../offline/tabs'
import { holdLocally, isNetworkError } from '../offline/held'
import { useNet } from '../offline/heartbeat'
import { PAID_HOLD_MS, openCustomerDisplay, publishDisplay, railDisplayState } from '../lib/customerDisplay'
import { withBase } from '../lib/router'
import { ShoppingCart, Smartphone, Banknote, BookUser, Wallet, X, Minus, Plus, Check, AlertTriangle, RotateCcw, Ban, Star, SplitSquareHorizontal, Pause, Archive, Trash2, BadgePercent, MonitorSmartphone, ChevronLeft } from 'lucide-react'

type Method = 'mpesa' | 'cash' | 'tab' | 'credit'
type StkStage = 'sending' | 'sent' | 'waiting' | 'slow' | 'paid' | 'failed'

export function CheckoutRail({
  products,
  units = [],
  payConfig,
  onOrderPaid,
  onOrderVoided,
  canHold,
  heldCount,
  onOpenHeld,
  onBusyChange,
  openPayNonce,
}: {
  products: Product[] | null
  /** v1.15 pack sizes on sale (a line can switch between them). */
  units?: ProductUnit[]
  payConfig: PaymentConfig | null
  onOrderPaid: (o: Order) => void
  onOrderVoided: (o: Order) => void
  canHold?: boolean
  heldCount?: number
  onOpenHeld?: () => void
  /** Fires whenever a payment is in flight (STK/inline) or a receipt/park
   *  modal is open. The mobile sheet host uses this to REFUSE closing the
   *  rail mid-payment — dismissing the poll timer used to let a second
   *  charge start for the same basket. */
  onBusyChange?: (busy: boolean) => void
  /** Bumped by the phone's sticky Charge bar: jump straight to paying. */
  openPayNonce?: number
}) {
  const cart = useCart()
  const branding = useBranding((s) => s.branding)
  const online = useNet((s) => s.online)
  const user = useAuth((s) => s.user)
  const totals = cart.totals()

  const [method, setMethod] = useState<Method>('mpesa')
  const [customerName, setCustomerName] = useState('')
  const [phone, setPhone] = useState('')
  const [email, setEmail] = useState('')
  // eTIMS (P6): the customer's KRA PIN — captured only when the shop has
  // its own KRA PIN on file (tax invoices are then available per sale).
  const [buyerPin, setBuyerPin] = useState('')
  const [received, setReceived] = useState<number | null>(null)
  // Offline M-Pesa: the code from the customer's SMS, saved with the sale
  // and checked by the server when the till is back online.
  const [offlineCode, setOfflineCode] = useState('')
  const [busy, setBusy] = useState(false)
  // v1.15: a discount over the cap asks a supervisor for their PIN.
  const approval = useApproval()
  const [error, setError] = useState('')
  // tab / credit picker
  const [tabQuery, setTabQuery] = useState('')
  const [tabOptions, setTabOptions] = useState<Customer[]>([])
  const [tabCustomer, setTabCustomer] = useState<Customer | null>(null)
  // the query the server actually answered (the 250ms debounce means
  // tabOptions can lag tabQuery — "no matches" must never flash mid-debounce)
  const [tabSearchedFor, setTabSearchedFor] = useState('')
  // order-level adjustments
  const [discountCents, setDiscountCents] = useState(0)
  const [discountLabel, setDiscountLabel] = useState('')
  const [redeem, setRedeem] = useState(0)
  const [splitMode, setSplitMode] = useState(false)
  const [splitLegs, setSplitLegs] = useState<SplitLeg[]>([])
  const [editing, setEditing] = useState<number | null>(null)
  const [overrideVal, setOverrideVal] = useState(0)
  // in-rail payment state machines
  const [mode, setMode] = useState<'idle' | 'stk'>('idle')
  const [stkStage, setStkStage] = useState<StkStage>('sending')
  const [activeOrder, setActiveOrder] = useState<Order | null>(null)
  const [elapsed, setElapsed] = useState(0)
  const [payError, setPayError] = useState('')
  const [receiptOpen, setReceiptOpen] = useState(false)
  const [parkOpen, setParkOpen] = useState(false)
  // v1.15: lay-by — deposit now, goods set aside, rest paid later.
  const [laybyOpen, setLaybyOpen] = useState(false)
  const canLayby = user?.permissions.includes('pos.sell') ?? false
  // Two-step rail: 'cart' gives the item list the whole height (every line
  // visible, one Charge button); 'pay' gives the payment form the space and
  // folds the items into a one-line summary. The payment inputs live in this
  // component, so going back to the cart and returning keeps them.
  const [step, setStep] = useState<'cart' | 'pay'>('cart')
  // F2 guard: the mobile sheet must not unmount a rail with a payment in
  // flight (poll timers die, cart stays, second charge becomes possible).
  const paymentBusy = mode !== 'idle' || receiptOpen || parkOpen || laybyOpen
  useEffect(() => {
    onBusyChange?.(paymentBusy)
  }, [paymentBusy, onBusyChange])

  // ---- Customer display feed (lib/customerDisplay) ----
  // The rail is mounted twice on small screens (desktop aside hidden by
  // CSS + the mobile sheet): only the instance the cashier can SEE
  // publishes, detected by a marker that has no offsetParent when hidden.
  const displayMarker = useRef<HTMLSpanElement>(null)
  const paidHoldUntil = useRef(0)
  const isVisibleInstance = () => !!displayMarker.current && displayMarker.current.offsetParent !== null
  const displayBrand = {
    storeName: branding.store_name || branding.app_name,
    logoUrl: branding.brand_logo_url,
    color: branding.brand_color,
  }

  const pollRef = useRef<number | null>(null)
  const timerRef = useRef<number | null>(null)

  const canOverride = useAuth((s) => !!s.user?.permissions.includes('payments.override_price'))
  const canDiscount = !!user?.permissions.includes('payments.apply_discount')
  const canRedeem = !!user?.permissions.includes('loyalty.redeem')
  const creditEnabled = !!(payConfig && payConfig.creditEnabled)
  // v1.15 offline tab sales: the shop's limit (remembered for a till that
  // starts offline) and what this customer already has waiting here.
  useEffect(() => {
    if (payConfig) rememberOfflineTabCap(payConfig.offlineTabCapCents ?? 0)
  }, [payConfig])
  const tabCap = payConfig ? payConfig.offlineTabCapCents ?? 0 : offlineTabCap()
  const [tabOwedOffline, setTabOwedOffline] = useState(0)
  useEffect(() => {
    if (online || !tabCustomer) { setTabOwedOffline(0); return }
    let live = true
    offlineTabOwedCents(tabCustomer.id).then((n) => { if (live) setTabOwedOffline(n) }).catch(() => {})
    return () => { live = false }
  }, [online, tabCustomer])
  const loyaltyEnabled = !!(payConfig && payConfig.loyaltyEnabled)
  const manualMode = branding.payment_mode === 'manual'
  const manualOnly = manualMode || !online

  const resetPayment = () => {
    stopTimers()
    setMode('idle')
    setStkStage('sending')
    setActiveOrder(null)
    setBuyerPin('')
    setElapsed(0)
    setPayError('')
  }

  const stopTimers = () => {
    if (pollRef.current) { window.clearInterval(pollRef.current); pollRef.current = null }
    if (timerRef.current) { window.clearInterval(timerRef.current); timerRef.current = null }
  }

  // Two-note chime when a sale completes — sellers are often turned away
  // from the screen mid-payment; sound closes the loop vision can't.
  // Guarded: autoplay policies or missing audio hardware must never break
  // checkout.
  const celebrate = () => {
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (!Ctx) return
      const ctx = new Ctx()
      const notes = [880, 1318.5] // A5 → E6, a short upbeat "ding-ding"
      notes.forEach((freq, i) => {
        const o = ctx.createOscillator()
        const g = ctx.createGain()
        o.type = 'sine'
        o.frequency.value = freq
        const t0 = ctx.currentTime + i * 0.13
        g.gain.setValueAtTime(0.0001, t0)
        g.gain.exponentialRampToValueAtTime(0.16, t0 + 0.02)
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.24)
        o.connect(g)
        g.connect(ctx.destination)
        o.start(t0)
        o.stop(t0 + 0.27)
      })
      window.setTimeout(() => { ctx.close().catch(() => {}) }, 900)
    } catch { /* never break checkout for sound */ }
  }

  // Single funnel for every "this sale is complete" moment — chime + parent
  // reset. The offline queue reports a null order; skip the chime there.
  const handlePaid = (o: Order | null) => {
    if (o) markOwnSale(o.number)
    if (o) celebrate()
    // customer screen: "Asante" + change, held while the cart resets
    if (o && isVisibleInstance()) {
      paidHoldUntil.current = Date.now() + PAID_HOLD_MS
      publishDisplay({
        kind: 'paid',
        brand: displayBrand,
        total: formatMoney(o.totalCents),
        change: change !== null && change > 0 ? formatMoney(change) : undefined,
      })
    }
    onOrderPaid(o as Order)
  }

  // Reset tender form when the cart is cleared/replaced.
  useEffect(() => {
    setCustomerName(cart.customerName)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cart.customerName])

  useEffect(() => () => stopTimers(), [])

  // Order-level adjustments — an APPROXIMATION of the server's math (the
  // backend recomputes tax on the discounted subtotal and caps redemption
  // authoritatively; it trims whole points when the cap bites).
  // v1.11: the SAME per-line VAT rule as the server (cartTotals →
  // computeLines), so a mixed-rate basket with a discount asks for the
  // exact amount the server will charge.
  const appliedDiscount = canDiscount ? Math.min(discountCents, totals.subtotal) : 0
  const estTotal = appliedDiscount > 0
    ? cartTotals(cart.lines, branding.tax_percent, branding.tax_included, appliedDiscount).total
    : totals.total
  // M7: the shop's own loyalty rules (server Checkout parity), not 100c/50%.
  const estRedeemCents = redeem > 0
    ? redeemValueCents(redeem, estTotal, payConfig?.loyaltyPointCents ?? 100, payConfig?.loyaltyMaxPercent ?? 50)
    : 0
  const due = Math.max(0, estTotal - estRedeemCents)
  const tenderDue = (canDiscount && discountCents > 0) || estRedeemCents > 0 ? due : totals.total
  // v1.15: why a pay-later sale can't be saved offline right now (null = it can).
  const offlineTabIssue = method === 'tab' && !online && !splitMode
    ? redeem > 0
      ? 'Points need the internet. Remove them to save this as pay later.'
      : offlineTabProblem(tabCap, tabOwedOffline, tenderDue)
    : null

  const change = received !== null ? received - tenderDue : null
  const canCash = received === null || (change !== null && change >= 0)

  useEffect(() => {
    if (!isVisibleInstance()) return
    const state = railDisplayState({
      brand: displayBrand,
      lines: cart.lines,
      dueCents: tenderDue,
      discountCents: canDiscount ? Math.min(discountCents, totals.subtotal) : 0,
      receivedCents: method === 'cash' ? received : null,
      pending: mode !== 'idle' && activeOrder
        ? { number: activeOrder.number, totalCents: activeOrder.totalCents, payments: activeOrder.payments, stkStage, manualOnly }
        : null,
      till: branding,
      holdingPaid: Date.now() < paidHoldUntil.current,
      fmt: formatMoney,
    })
    if (state) publishDisplay(state)
    // a new item after a sale starts the next customer's screen at once
    if (cart.lines.length > 0) paidHoldUntil.current = 0
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cart.lines, tenderDue, discountCents, received, method, mode, activeOrder, stkStage, manualOnly, branding])

  // Kenyan phone sanity for the M-Pesa tile ("Required for M-Pesa").
  const normalizedPhone = normalizePhoneKe(phone)
  const phoneOk = !!normalizedPhone || manualMode || method !== 'mpesa'

  // ---- Split-tender validation (mirrors the backend rules) ----
  const splitNeedsCustomer = splitMode && splitLegs.some((l) => l.method === 'credit')
  const splitAsyncLeg = splitMode ? splitLegs.find(isAsyncLeg) : undefined
  const splitMpesaLeg = splitMode ? splitLegs.find((l) => l.method === 'mpesa') : undefined
  const splitValid =
    !!splitMode &&
    splitLegs.length > 0 &&
    splitLegs.every((l) => l.amountCents > 0) &&
    splitRemaining(tenderDue, splitLegs) === 0 &&
    splitLegs.filter(isAsyncLeg).length <= 1 &&
    (!splitLegs.some((l) => l.method === 'credit') || (!!tabCustomer && creditOf(tabCustomer) > 0 && online)) &&
    (!splitLegs.some((l) => l.method === 'mpesa') || online) &&
    (!splitMpesaLeg || manualMode || !!normalizePhoneKe(splitMpesaLeg.phone || '') || !!normalizedPhone)

  // Tab / store-credit customer search (tab = any active customer, no
  // eligibility check since v1.5.0; store credit still needs balance).
  // With an empty query the roster loads immediately — any customer is one
  // tap away whether or not they were picked beforehand; typing only narrows.
  useEffect(() => {
    if (mode !== 'idle') return
    if (method !== 'tab' && method !== 'credit' && !splitNeedsCustomer) return
    const q = tabQuery.trim()
    if (!q) {
      if (tabCustomer) return
      let live = true
      api.get<Customer[]>('/api/v1/customers')
        .then((cs) => {
          if (Array.isArray(cs)) saveRoster(cs)
          if (live) setTabOptions(cs)
        })
        .catch(() => {
          // v1.15: offline, pick from the list saved last time online.
          if (live) setTabOptions(method === 'tab' ? rosterSearch('') : [])
        })
      return () => { live = false }
    }
    const t = window.setTimeout(async () => {
      try {
        setTabOptions(await api.get<Customer[]>(`/api/v1/customers?search=${encodeURIComponent(q)}`))
        setTabSearchedFor(q)
      } catch {
        // v1.15: offline tab sales search the saved roster; store credit
        // still needs the server.
        if (method === 'tab') {
          setTabOptions(rosterSearch(q))
          setTabSearchedFor(q)
        }
      }
    }, 250)
    return () => window.clearTimeout(t)
  }, [method, mode, tabQuery, tabCustomer, splitNeedsCustomer])

  // STK waiting loop — poll the order; the backend Buni claim sweeper
  // completes it from the provider callback and the poll surfaces it.
  // The cashier-facing window is 15 minutes (mirrors the backend sweep
  // timeout): money that lands at ANY point in that window still flips this
  // screen to paid. Field report v1.1.9: a customer paid 21 minutes after
  // the push — the old 3-minute hard fail showed "no money moved" while the
  // money was literally landing, and the sale sat Pending.
  useEffect(() => {
    if (mode !== 'stk' || (stkStage !== 'waiting' && stkStage !== 'slow') || !activeOrder) return
    pollRef.current = window.setInterval(async () => {
      try {
        const o = await api.get<Order>(`/api/v1/orders/${activeOrder.id}`)
        if (!o) return
        setActiveOrder(o)
        const pay = o.payments?.[o.payments.length - 1]
        if (o.status === 'PAID') {
          setStkStage('paid')
          stopTimers()
          handlePaid(o)
        } else if (pay?.status === 'FAILED') {
          setStkStage('failed')
          setPayError(pay.resultDesc ? friendlyCheckoutError(pay.resultDesc) : 'The customer did not pay, or the request ran out of time. Send it again or type the M-Pesa code.')
          stopTimers()
        }
      } catch {
        /* transient network error — keep polling */
      }
    }, 2000)
    timerRef.current = window.setInterval(() => {
      setElapsed((e) => e + 1)
    }, 1000)
    return stopTimers
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, stkStage, activeOrder?.id])

  // Stage transitions driven by elapsed time (kept OUT of the tick updater:
  // updaters must stay pure — StrictMode double-invocation made the old
  // in-updater timeout fire twice). 3 quiet minutes → calm "still waiting"
  // state, never a red failure; 15 minutes → honest "stopped watching" with
  // Check-payment-status recovery in reach.
  useEffect(() => {
    if (mode !== 'stk') return
    if (elapsed >= 180 && elapsed < 900 && stkStage === 'waiting') setStkStage('slow')
    if (elapsed >= 900 && (stkStage === 'waiting' || stkStage === 'slow')) {
      stopTimers()
      setStkStage('failed')
      setPayError('No payment seen after 15 minutes. If the customer says they paid, tap “Check again”. Otherwise send the M-Pesa request again or type the M-Pesa code.')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [elapsed, mode, stkStage])

  const pushStk = async (order: Order, forPhone: string) => {
    setStkStage('sending')
    setPayError('')
    try {
      const o = await api.post<Order>(`/api/v1/orders/${order.id}/stkpush`, { phone: forPhone })
      if (!o) throw new Error('No answer from the shop system. Try again.')
      setActiveOrder(o)
      const pay = o.payments?.[o.payments.length - 1]
      if (pay?.status === 'FAILED') {
        setStkStage('failed')
        setPayError(pay.resultDesc ? friendlyCheckoutError(pay.resultDesc) : 'The M-Pesa request could not be sent. Check the number and try again.')
      } else {
        setElapsed(0)
        // Brief "prompt sent" beat, then the waiting-for-PIN countdown.
        setStkStage('sent')
        window.setTimeout(() => {
          setStkStage((s) => (s === 'sent' ? 'waiting' : s))
        }, 1400)
      }
    } catch (err: any) {
      const msg = String(err?.message || '')
      if (/moments ago|existing ussd session|duplicated msisdn|active m-pesa session/i.test(msg)) {
        // The first request is still on their phone: keep waiting on it.
        setStkStage('waiting')
        toast.info('Request still on their phone', 'Ask the customer to finish or cancel it, then send again.')
        return
      }
      setStkStage('failed')
      setPayError(msg ? friendlyCheckoutError(msg) : 'The M-Pesa request could not be sent. Check the internet and try again.')
    }
  }

  // "Check payment status" — asks the server to re-verify the order's
  // M-Pesa charges and complete the sale if the money actually arrived.
  // The recovery path for late PIN entries: the customer paid after the
  // till stopped watching (Buni claims land via the claim sweep).
  const recheckPayment = async () => {
    if (!activeOrder || busy) return
    setBusy(true)
    try {
      const r = await api.post<{ order: Order; message: string }>(`/api/v1/orders/${activeOrder.id}/recheck`, {})
      if (r?.order?.status === 'PAID') {
        setActiveOrder(r.order)
        setStkStage('paid')
        stopTimers()
        handlePaid(r.order)
        toast.success('Payment confirmed', `${r.order.number}, ${formatMoney(r.order.totalCents)}`)
      } else {
        toast.info('No payment yet', r?.message ? plainError(r.message) : 'The money has not come in for this sale yet.')
      }
    } catch (err: any) {
      toast.error('Could not check', errText(err, 'Could not check the payment. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  // ---- Checkout ----
  const checkout = (paymentMethod: Method | SplitLeg['method'], paymentMode?: 'auto' | 'stk' | 'manual', legs?: SplitLeg[]) => {
    if (busy) return
    setBusy(true)
    setError('')
    const wire = (m: Method | SplitLeg['method']): 'cash' | 'mpesa' | 'account' | 'credit' =>
      m === 'tab' ? 'account' : m
    const wiredMethod = wire(paymentMethod)
    const wiredLegs = legs?.map((l) => ({ ...l, method: wire(l.method) as SplitLeg['method'] }))
    const clientUuid = newClientUuid()
    // The async leg rides LAST so pending-payment readers of
    // payments[payments.length-1] find it on the raw order too.
    const asyncLeg = wiredLegs?.find(isAsyncLeg)
    const orderedLegs = asyncLeg
      ? [...(wiredLegs ?? []).filter((l) => !isAsyncLeg(l)), asyncLeg]
      : wiredLegs
    const body: CheckoutRequest = {
      items: cart.lines.map((l) => ({ productId: l.productId, qtyMilli: l.qtyMilli, unitId: l.unitId })),
      paymentMethod: wiredMethod,
      paymentMode: paymentMethod === 'mpesa' ? paymentMode : undefined,
      customerName: customerName.trim() || undefined,
      customerPhone: (normalizedPhone || phone.trim()) || undefined,
      customerEmail: email.trim() || undefined,
      customerId: tabCustomer ? tabCustomer.id : undefined,
      buyerPin: buyerPin.trim() ? buyerPin.trim().toUpperCase() : undefined,
      clientUuid,
      discountCents: canDiscount && discountCents > 0 ? discountCents : undefined,
      discountLabel: canDiscount && discountCents > 0 && discountLabel.trim() ? discountLabel.trim() : undefined,
      redeemPoints: redeem > 0 && tabCustomer ? redeem : undefined,
      splitPayments: orderedLegs && orderedLegs.length > 0 ? orderedLegs : undefined,
      cashTenderedCents: paymentMethod === 'cash' && !legs && received !== null && received >= tenderDue ? received : undefined,
    }
    // What the offline queue stores: the facts of the sale as it happened
    // (time, shelf prices, cashier) so the server records it faithfully
    // whenever it arrives (H3).
    const forQueue = (extra?: Partial<CheckoutRequest>): CheckoutRequest => ({
      ...body,
      items: cart.lines.map((l) => ({ productId: l.productId, qtyMilli: l.qtyMilli, unitPriceCents: l.unitPriceCents, unitId: l.unitId })),
      offlineCapturedAt: new Date().toISOString(),
      offlineCashierId: user?.id,
      ...extra,
    })
    const offlineMpesa = paymentMethod === 'mpesa' && !legs && !online
    // v1.15: a pay-later sale with no internet goes on the customer's tab
    // in the offline queue, within the shop's offline tab limit.
    const saveOfflineTab = async (): Promise<boolean> => {
      if (paymentMethod !== 'tab' || legs || !tabCustomer) return false
      const owed = await offlineTabOwedCents(tabCustomer.id).catch(() => 0)
      const problem = redeem > 0 ? 'Points need the internet. Remove them to save this as pay later.' : offlineTabProblem(tabCap, owed, tenderDue)
      if (problem) {
        setError(problem)
        return true
      }
      await enqueue(forQueue({ redeemPoints: undefined }), tenderDue)
      await useNet.getState().refreshPending()
      toast.info(tr('pay.savedOffline'), `Added to ${tabCustomer.name}'s tab. It is sent when the internet is back.`)
      handlePaid(null)
      return true
    }
    ;(async () => {
      if (paymentMethod === 'tab' && !legs && !online) {
        try {
          await saveOfflineTab()
        } catch {
          setError(tr('pay.failed'))
        } finally {
          setBusy(false)
        }
        return
      }
      if (offlineMpesa) {
        // No internet: the customer paid to the Till/Paybill and read out
        // the code. Save the sale like cash; the server checks the code
        // (format, not used before) when it arrives.
        const code = offlineCode.trim().toUpperCase()
        if (!isMpesaCode(code)) {
          setError(tr('pay.mpesaCodeBad'))
          setBusy(false)
          return
        }
        try {
          await enqueue(forQueue({ paymentMode: 'manual', mpesaReceipt: code, customerPhone: undefined }))
          await useNet.getState().refreshPending()
          toast.info(tr('pay.savedOffline'), tr('pay.savedOfflineMpesa'))
          setOfflineCode('')
          handlePaid(null)
        } catch {
          setError(tr('pay.failed'))
        } finally {
          setBusy(false)
        }
        return
      }
      try {
        const o = await approval.run((a) => api.post<Order>('/api/v1/orders/checkout', a ? { ...body, ...a } : body))
        if (!o) {
          setError('The discount needs a supervisor, so the sale was not made.')
          return
        }
        setActiveOrder(o)
        markOwnSale(o.number)
        // Route to the in-rail payment state machine.
        if (o.status === 'PENDING') {
          if (asyncLeg?.method === 'mpesa' || (!asyncLeg && wiredMethod === 'mpesa')) {
            setMode('stk')
            const legPhone = normalizePhoneKe(asyncLeg?.phone || '') || normalizedPhone
            if (manualMode) {
              setStkStage('waiting') // manual: no auto push; the panel offers receipt entry
              if (!asyncLeg?.phone) void pushManualPhase(o)
            } else if (legPhone) {
              // The server already sent the prompt at checkout. Resending
              // here used to supersede it and send a second prompt.
              const leg = o.payments?.[o.payments.length - 1]
              const sent = !!leg && (leg.promptSent ?? !!(leg as { checkoutRequestId?: string }).checkoutRequestId)
              if (leg?.status === 'PENDING' && sent) {
                setPayError('')
                setElapsed(0)
                setStkStage('sent')
                window.setTimeout(() => setStkStage((s) => (s === 'sent' ? 'waiting' : s)), 1400)
              } else if (leg && leg.method === 'mpesa' && leg.status === 'FAILED') {
                setStkStage('failed')
                setPayError(leg.resultDesc ? friendlyCheckoutError(leg.resultDesc) : 'The M-Pesa request could not be sent. Check the number and try again.')
              } else {
                void pushStk(o, legPhone)
              }
            } else {
              setStkStage('failed')
              setPayError('Add the customer’s phone number, then send the M-Pesa request.')
            }
          } else {
            handlePaid(o)
          }
        } else {
          handlePaid(o)
        }
      } catch (err: any) {
        // Network failure → queue offline (cash only; M-Pesa needs a
        // live connection to know payment state).
        const splitNeedsServer = !!legs && legs.some((l) => isAsyncLeg(l) || l.method === 'credit')
        if (!navigator.onLine || /network|fetch/i.test(String(err))) {
          if (paymentMethod === 'tab' && !legs) {
            try {
              if (await saveOfflineTab()) return
            } catch {
              /* IndexedDB unavailable */
            }
          }
          if (paymentMethod === 'cash' && !splitNeedsServer) {
            try {
              await enqueue(forQueue())
              await useNet.getState().refreshPending()
              toast.info(tr('pay.savedOffline'), tr('pay.savedOfflineBody'))
              handlePaid(null)
              return
            } catch {
              /* IndexedDB unavailable */
            }
          }
          setError(tr('pay.noInternet'))
          return
        }
        setError(friendlyCheckoutError(err?.message))
      } finally {
        setBusy(false)
      }
    })()
  }

  // Manual M-Pesa mode: the order is pending; the rail shows the paybill
  // instructions + receipt-code entry (no STK).
  const pushManualPhase = async (_o: Order) => { /* stage already 'waiting'; UI shows manual panel */ }

  const submitManual = async (code: string) => {
    if (!activeOrder || busy) return
    setBusy(true)
    setPayError('')
    try {
      const o = await api.post<Order>(`/api/v1/orders/${activeOrder.id}/manual`, {
        receiptCode: code.trim().toUpperCase(),
      })
      setActiveOrder(o)
      setStkStage('paid')
      stopTimers()
      handlePaid(o)
      toast.success('Payment confirmed', `Receipt ${code.trim().toUpperCase()}`)
    } catch (err: any) {
      setPayError(friendlyCheckoutError(err?.message) || tr('pay.mpesaCodeBad'))
    } finally {
      setBusy(false)
    }
  }

  // Leave a pending async order without voiding: the cart is already an
  // order — clear it so the next sale doesn't double-charge the items.
  const abandonPending = () => {
    const n = activeOrder?.number
    resetPayment()
    cart.clear()
    if (n) toast.info(`Sale ${n} is still waiting for payment`, 'If the customer has left, cancel it from Orders.')
  }

  // ⚠️ Hooks MUST run before any early return — a conditional hook was the
  //   v1.1.6 white-screen crash ("Rendered fewer hooks than expected") the
  //   moment a sale entered the payment panel. productById lives ABOVE the
  //   early return for that reason; never move it back down.
  useEffect(() => {
    if (cart.lines.length === 0) setStep('cart')
  }, [cart.lines.length])
  useEffect(() => {
    if (openPayNonce && cart.lines.length > 0) setStep('pay')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPayNonce])

  // F12 = pay (keyboard tills): on the cart it opens the payment step; on
  // the payment step it presses the main pay button, only when that button
  // is enabled. Not Enter: barcode scanners end every scan with Enter.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'F12' || cart.lines.length === 0) return
      e.preventDefault()
      if (step === 'cart') { setStep('pay'); return }
      const btn = document.querySelector<HTMLButtonElement>('[data-primary-charge]')
      if (btn && !btn.disabled) btn.click()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [step, cart.lines.length])

  const productById = useMemo(() => {
    const m = new Map<number, Product>()
    for (const p of products ?? []) m.set(p.id, p)
    return m
  }, [products])

  // v1.6.3 wholesale tier: the picked customer decides which catalog price
  // the cart lines carry. A wholesale customer moves lines still priced at
  // retail to the product's wholesale price; picking anyone else (or
  // clearing) moves lines still priced at wholesale back down to retail.
  // Manually overridden lines are never touched (the store only reprices
  // lines still sitting at a catalog price). No customer is attached for
  // cash/STK sales, so the wholesale pill + repricing only ever show here.
  const pickCustomer = (c: Customer | null) => {
    setTabCustomer(c)
    cart.setPriceTier(c?.priceTier === 'wholesale' ? 'wholesale' : 'retail', productById)
  }

  if (mode !== 'idle' && activeOrder) {
    return (
      <>
        <span ref={displayMarker} aria-hidden className="sr-only" />
        <PaymentPanel
          mode={mode}
          stkStage={stkStage}
          order={activeOrder}
          elapsed={elapsed}
          phone={activeOrder.payments?.[activeOrder.payments.length - 1]?.phone || normalizedPhone || phone}
          manualOnly={manualOnly}
          branding={branding}
          payError={payError}
          busy={busy}
          onRetryStk={(p) => pushStk(activeOrder, p)}
          onRecheck={recheckPayment}
          onManualCode={submitManual}
          onBack={abandonPending}
          onVoidedOrder={(v) => { onOrderVoided(v); resetPayment(); cart.clear() }}
          onNewSale={() => { resetPayment(); cart.clear() }}
          onReceipt={() => setReceiptOpen(true)}
        />
        <ReceiptModal
          open={receiptOpen && !!activeOrder}
          order={activeOrder}
          branding={branding}
          onClose={() => setReceiptOpen(false)}
          justPaid
          phoneHint={normalizedPhone || phone}
        />
      </>
    )
  }

  // v1.16: the next notes above the total (it offered KES 1,000 on a 1,550 sale).
  const quick = quickCashAmounts(tenderDue)

  return (
    <div className="h-full flex flex-col">
      <span ref={displayMarker} aria-hidden className="sr-only" />
      {approval.prompt}
      {/* Rail header */}
      <header className="px-4 pt-4 pb-3 border-b border-line flex items-center justify-between gap-3 bg-surface rounded-t-card shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="w-9 h-9 rounded-input bg-brand-soft text-brand flex items-center justify-center shrink-0" aria-hidden>
            <ShoppingCart size={17} strokeWidth={2.25} />
          </span>
          <div className="min-w-0">
            <h2 className="font-semibold text-ink leading-tight">{tr('cart.currentSale')}</h2>
            <p className="text-sm text-ink-subtle leading-tight">
              {totals.count === 1 ? tr('cart.count1') : tr('cart.countN', { n: fmtQty(totals.count * 1000) })}
              {canHold && heldCount ? ` · ${tr('cart.parked', { n: heldCount })}` : ''}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {/* desktop-only: a phone can't drive a second window */}
          <span className="hidden lg:inline-flex">
            <Button size="sm" variant="ghost" onClick={() => openCustomerDisplay(withBase)} title="Open the customer screen (drag it to a second monitor facing the customer)">
              <MonitorSmartphone size={14} strokeWidth={2.5} aria-hidden />
            </Button>
          </span>
          {canHold && onOpenHeld && (
            <Button size="sm" variant="ghost" onClick={onOpenHeld} title="Parked sales">
              <Archive size={14} strokeWidth={2.5} aria-hidden />
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => { cart.clear(); setError('') }} disabled={cart.lines.length === 0} title="Clear cart">
            <Trash2 size={14} strokeWidth={2.5} aria-hidden />
            {tr('cart.clear')}
          </Button>
        </div>
      </header>

      {/* Items, compact rows (photo, name, inline stepper) so multi-item
          carts fit without scrolling the rail into a sliver */}
      {step === 'pay' && cart.lines.length > 0 ? (
        <button
          type="button"
          onClick={() => setStep('cart')}
          className="mx-2.5 mt-2.5 shrink-0 flex items-center gap-2 rounded-input border border-line bg-surface px-3 py-2 text-left hover:bg-surface-muted"
          aria-label="Back to the cart to see or change the items"
        >
          <ChevronLeft size={16} strokeWidth={2.5} className="text-ink-muted shrink-0" aria-hidden />
          <span className="flex-1 min-w-0">
            <span className="block text-sm font-semibold text-ink">
              {totals.count === 1 ? tr('cart.count1') : tr('cart.countN', { n: fmtQty(totals.count * 1000) })} · {formatMoney(totals.total)}
            </span>
            <span className="block text-sm text-ink-subtle truncate">
              {cart.lines.map((l) => `${fmtQty(l.qtyMilli)}× ${l.name}${l.unitName ? ` (${l.unitName})` : ''}`).join(', ')}
            </span>
          </span>
          <span className="text-sm font-semibold text-brand shrink-0">{tr('cart.edit')}</span>
        </button>
      ) : (
      <div className="flex-1 min-h-0 overflow-y-auto px-2.5 py-2.5 space-y-1.5">
        {cart.lines.length === 0 ? (
          <EmptyState icon={<ShoppingCart size={24} strokeWidth={2.25} />} title={tr('cart.empty')} body={tr('cart.emptyHint')} />
        ) : (
          cart.lines.map((l) => {
            const packs = saleUnitsFor(units, l.productId)
            const lineProduct = productById.get(l.productId)
            // v1.19: a size/colour shows on its own line and can be swapped
            // here when the customer changes their mind.
            const group = lineProduct?.variantGroup
            const choices = group && !l.unitId
              ? (products ?? []).filter((x) => x.variantGroup === group && (x.id === l.productId || (x.active && !isOut(x)))).sort(compareVariants)
              : []
            // One photo serves every size and colour that has none of its own.
            const photoOf = group && !lineProduct?.hasImage
              ? products?.find((x) => x.variantGroup === group && x.hasImage) ?? lineProduct
              : lineProduct
            return (
              <div key={`${l.productId}:${l.unitId ?? 0}`} className="flex gap-2 px-1.5 py-1 rounded-input border border-line bg-surface">
                <Thumb p={photoOf} name={l.name} />
                <div className="flex-1 min-w-0">
                  <div className="flex items-start justify-between gap-1.5">
                    <p className="text-sm font-semibold text-ink leading-snug line-clamp-1" title={l.name}>{choices.length > 0 ? lineProduct?.variantName || l.name : l.name}</p>
                    <button
                      onClick={() => cart.remove(l.productId, l.unitId)}
                      aria-label={`Remove ${l.name} from cart`}
                      className="text-ink-subtle hover:text-danger-text w-11 h-11 md:w-7 md:h-7 -mr-1 flex items-center justify-center rounded-input hover:bg-danger-bg shrink-0"
                    >
                      <X size={14} strokeWidth={2.5} aria-hidden />
                    </button>
                  </div>
                  {choices.length > 0 && (
                    <select
                      aria-label={`Size and colour of ${lineProduct?.variantName || l.name}`}
                      value={l.productId}
                      onChange={(e) => {
                        const to = choices.find((x) => x.id === Number(e.target.value))
                        if (to) cart.setVariant(l.productId, to)
                      }}
                      className="mt-0.5 h-11 md:h-6 max-w-full text-sm rounded-input border border-line bg-surface text-ink px-1"
                    >
                      {choices.map((x) => <option key={x.id} value={x.id}>{labelOf(x)}</option>)}
                    </select>
                  )}
                  {packs.length > 0 && lineProduct && (
                    <select
                      aria-label={`Sell ${l.name} as`}
                      value={l.unitId ?? 0}
                      onChange={(e) => {
                        const id = Number(e.target.value)
                        cart.setUnit(l.productId, l.unitId, lineProduct, packs.find((u) => u.id === id))
                      }}
                      className="mt-0.5 h-11 md:h-6 text-sm rounded-input border border-line bg-surface text-ink px-1"
                    >
                      <option value={0}>Pieces</option>
                      {packs.map((u) => (
                        <option key={u.id} value={u.id}>{packLabel(u)}</option>
                      ))}
                    </select>
                  )}
                  <div className="flex items-center justify-between gap-2 mt-0.5">
                    <div className="flex items-center border border-line-strong rounded-input overflow-hidden h-11 md:h-7">
                      <button
                        onClick={() => cart.setQty(l.productId, l.qtyMilli - 1000, l.unitId)}
                        aria-label={l.qtyMilli === 1000 ? `Remove ${l.name}` : 'Decrease quantity'}
                        className="w-11 md:w-7 h-full bg-surface-muted font-semibold text-ink hover:bg-line flex items-center justify-center"
                      >
                        {/* ALWAYS a − glyph: at quantity 1 it removes the line,
                            but the control must look identical at every count
                            (the ✕-swap made the cashier think it was a delete
                            affordance and made the stepper shape unstable). */}
                        <Minus size={12} strokeWidth={2.75} aria-hidden />
                      </button>
                      <span className="w-8 text-center font-semibold tabular text-ink text-sm">{fmtQty(l.qtyMilli)}</span>
                      {(() => {
                        const atCap = l.trackStock && (l.unitFactorMilli
                          ? packBaseMilli(l.qtyMilli + 1000, l.unitFactorMilli) > l.stockQtyMilli
                          : l.qtyMilli >= l.stockQtyMilli)
                        return (
                          <button
                            onClick={() => cart.setQty(l.productId, Math.min(100_000_000, l.qtyMilli + 1000), l.unitId)}
                            disabled={atCap}
                            aria-label={atCap ? 'No more stock' : 'Increase quantity'}
                            title={atCap ? `Only ${fmtQty(l.stockQtyMilli)} in stock` : undefined}
                            className={`w-11 md:w-7 h-full bg-surface-muted font-semibold flex items-center justify-center ${atCap ? 'text-ink-subtle/60 cursor-not-allowed' : 'text-ink hover:bg-line'}`}
                          >
                            <Plus size={12} strokeWidth={2.75} aria-hidden />
                          </button>
                        )
                      })()}
                    </div>
                    <div className="flex items-baseline gap-2 text-right">
                      <button
                        onClick={() => {
                          if (l.unitId) { toast.info('Pack price is fixed', 'Change it in Inventory, or sell the line as pieces'); return }
                          if (canOverride) { setEditing(l.productId); setOverrideVal(l.unitPriceCents) } else toast.error('Only a manager can change the price')
                        }}
                        className={`min-h-11 md:min-h-0 text-sm font-semibold ${canOverride ? 'text-ink-subtle hover:text-ink underline' : 'text-ink-subtle'}`}
                      >
                        @ {formatMoneyCompact(l.unitPriceCents)}
                      </button>
                      <p className="font-bold text-sm text-ink tabular leading-none">{formatMoneyCompact(lineTotalCents(l.unitPriceCents, l.qtyMilli))}</p>
                    </div>
                  </div>
                </div>
              </div>
            )
          })
        )}
        {editing !== null && (
          <div className="border border-line rounded-input p-2.5 bg-surface-muted space-y-2">
            <p className="text-sm font-semibold text-ink">Change the price</p>
            <div className="flex gap-2 items-end">
              <div className="flex-1">
                <MoneyInput value={overrideVal} onCents={setOverrideVal} autoFocus />
              </div>
              <Button size="sm" variant="primary" onClick={() => { cart.setUnitPrice(editing, overrideVal); setEditing(null) }}>Set</Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
            </div>
          </div>
        )}
      </div>
      )}

      {/* Totals + payment, the totals stay PINNED (money info never scrolls
          away) and the interactive payment form scrolls INSIDE the footer
          when it grows (split tender, M-Pesa panel, discounts): the items
          list above keeps its flex-1 share and neither region ever clips a
          button. pb-6 keeps rounded action cards off the window frame. */}
      <footer className={`border-t border-line bg-shell-edge rounded-b-card px-3.5 pt-2.5 pb-6 flex flex-col ${step === 'pay' && cart.lines.length > 0 ? 'flex-1 min-h-0 mt-2.5' : 'shrink-0'}`}>
        <div className="space-y-1 shrink-0 pb-2">
          <Row label={tr('cart.subtotal')} value={formatMoney(totals.subtotal)} />
          {/* v1.17: a shop with VAT off shows no VAT line at all. */}
          {(Number(branding.tax_percent) > 0 || totals.tax > 0) && (
            <Row
              label={(totals.byRate?.length ?? 0) > 1
                ? tr(branding.tax_included ? 'cart.vatMixedIncl' : 'cart.vatMixed')
                : tr(branding.tax_included ? 'cart.vatIncl' : 'cart.vat', { pct: branding.tax_percent })}
              value={formatMoney(totals.tax)}
            />
          )}
          <div className="flex items-baseline justify-between border-t border-line-strong pt-1.5 mt-1.5">
            <span className="font-semibold text-ink">{tr('cart.total')}</span>
            <span className="font-bold text-2xl leading-none text-ink tabular tracking-tight">{formatMoney(totals.total)}</span>
          </div>
        </div>

        {cart.lines.length === 0 ? (
          <div className="shrink-0">
            <Button variant="primary" size="lg" className="w-full min-h-[50px] text-base! whitespace-nowrap" disabled>
              Charge {formatMoney(totals.total)} →
            </Button>
          </div>
        ) : mode === 'idle' && step === 'cart' ? (
          <div className="shrink-0 space-y-2">
            <Button variant="primary" size="lg" className="w-full h-[50px] text-base" onClick={() => setStep('pay')} aria-keyshortcuts="F12" title="Shortcut: F12">
              Charge {formatMoney(totals.total)} →
            </Button>
            {(canHold || (canLayby && online)) && (
              <div className="flex gap-2">
                {canHold && (
                  <Button variant="secondary" className="flex-1" onClick={() => setParkOpen(true)}>
                    Park for later
                  </Button>
                )}
                {canLayby && online && (
                  <Button variant="secondary" className="flex-1" onClick={() => setLaybyOpen(true)} title="Customer pays part now and the rest later. You keep the goods for them.">
                    Lay-by
                  </Button>
                )}
              </div>
            )}
          </div>
        ) : mode === 'idle' ? (
          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain -mx-1 px-1">
            <PaymentForm
            {...{
              method, setMethod, creditEnabled, manualMode, online, offlineCode, setOfflineCode,
              phone, setPhone, phoneOk, normalizedPhone, email, setEmail, customerName, setCustomerName,
              buyerPin, setBuyerPin,
              received, setReceived, quick, change, canCash,
              tabQuery, setTabQuery, tabOptions, tabCustomer, setTabCustomer: pickCustomer, tabSearchedFor,
              discountCents, setDiscountCents, discountLabel, setDiscountLabel, redeem, setRedeem,
              splitMode, setSplitMode, splitLegs, setSplitLegs, splitValid, splitNeedsCustomer, splitAsyncLeg,
              canDiscount, canRedeem, loyaltyEnabled, tabCustomerLoyalty: tabCustomer,
              pointCents: payConfig?.loyaltyPointCents ?? 100,
              tenderDue, totals, busy, error, branding,
              checkout, offlineTabIssue,
            }}
            onPark={canHold ? () => setParkOpen(true) : undefined}
          />
          </div>
        ) : null}
      </footer>

      <LaybyModal
        open={laybyOpen}
        discountCents={discountCents}
        onClose={() => setLaybyOpen(false)}
        onCreated={(l) => {
          setLaybyOpen(false)
          cart.clear()
          toast.success(`Lay-by ${l.number} opened`, `${l.customerName} owes ${formatMoney(l.balanceCents)}. Find it under Lay-by.`)
        }}
      />
      <ParkModal
        open={parkOpen}
        onClose={() => setParkOpen(false)}
        onParked={(name) => {
          setParkOpen(false)
          cart.clear()
          toast.success('Sale parked', name)
        }}
      />
    </div>
  )
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between text-sm">
      <span className="text-ink-muted">{label}</span>
      <span className="text-ink font-semibold tabular">{value}</span>
    </div>
  )
}

// ---- Cart thumbnail: 44px photo in the shared fallback chain — the
// cashier should SEE what they're selling from the cart ("images on the
// right"), while the row stays compact enough for a multi-item cart.
function Thumb({ p, name }: { p?: Product; name: string }) {
  return (
    <div className="w-10 h-10 rounded-input overflow-hidden bg-surface-muted border border-line p-0.5 shrink-0 self-center" aria-hidden>
      <ProductPhoto p={p} name={name} />
    </div>
  )
}

function creditOf(c: Customer): number {
  return Number((c as unknown as { storeCreditCents?: number }).storeCreditCents ?? 0)
}

// ---- PaymentForm: tiles + customer + per-method inputs + charge button ----

function PaymentForm(props: {
  method: Method; setMethod: (m: Method) => void
  creditEnabled: boolean; manualMode: boolean; online: boolean
  offlineCode: string; setOfflineCode: (v: string) => void; pointCents: number
  phone: string; setPhone: (v: string) => void; phoneOk: boolean; normalizedPhone: string | null
  buyerPin: string; setBuyerPin: (v: string) => void
  email: string; setEmail: (v: string) => void
  customerName: string; setCustomerName: (v: string) => void
  received: number | null; setReceived: (n: number | null) => void; quick: number[]; change: number | null; canCash: boolean
  tabQuery: string; setTabQuery: (v: string) => void; tabOptions: Customer[]; tabCustomer: Customer | null; setTabCustomer: (c: Customer | null) => void; tabSearchedFor: string
  discountCents: number; setDiscountCents: (n: number) => void; discountLabel: string; setDiscountLabel: (v: string) => void
  redeem: number; setRedeem: (n: number) => void
  splitMode: boolean; setSplitMode: (b: boolean) => void; splitLegs: SplitLeg[]; setSplitLegs: (l: SplitLeg[]) => void
  splitValid: boolean; splitNeedsCustomer: boolean; splitAsyncLeg?: SplitLeg
  canDiscount: boolean; canRedeem: boolean; loyaltyEnabled: boolean; tabCustomerLoyalty: Customer | null
  tenderDue: number; totals: { subtotal: number; tax: number; total: number; count: number }
  busy: boolean; error: string; branding: ReturnType<typeof useBranding.getState>['branding']
  checkout: (m: Method, mode?: 'auto' | 'stk' | 'manual', legs?: SplitLeg[]) => void
  offlineTabIssue: string | null
  onPark?: () => void
}) {
  const {
    method, setMethod, creditEnabled, manualMode, online, offlineCode, setOfflineCode, pointCents,
    phone, setPhone, phoneOk, normalizedPhone, email, setEmail, customerName, setCustomerName,
    buyerPin, setBuyerPin,
    received, setReceived, quick, change, canCash,
    tabQuery, setTabQuery, tabOptions, tabCustomer, setTabCustomer, tabSearchedFor,
    discountCents, setDiscountCents, discountLabel, setDiscountLabel, redeem, setRedeem,
    splitMode, setSplitMode, splitLegs, setSplitLegs, splitValid, splitNeedsCustomer, splitAsyncLeg,
    canDiscount, canRedeem, loyaltyEnabled, tabCustomerLoyalty,
    tenderDue, busy, error, branding, checkout, onPark, offlineTabIssue,
  } = props

  // Card tender rode the retired Paystack rail (v1.4.4) — M-Pesa STK is
  // the electronic tender now, cash and credit carry the rest.
  const t = useT()
  // Name, email, KRA PIN and discount are rarely used: tucked behind "More"
  // so the money and the Charge button fit on a phone screen.
  const [more, setMore] = useState(false)
  const offlineMpesa = method === 'mpesa' && !online && !splitMode
  const codeOk = isMpesaCode(offlineCode)
  const tiles: { key: Method; label: string; sub: string; icon: React.ReactNode; enabled: boolean }[] = [
    { key: 'mpesa', label: t('pay.mpesa'), sub: manualMode || !online ? 'Type the code' : 'Request on phone', icon: <Smartphone size={17} strokeWidth={2.25} />, enabled: true },
    { key: 'cash', label: t('pay.cash'), sub: 'Shows the change', icon: <Banknote size={17} strokeWidth={2.25} />, enabled: true },
  ]

  const chargeDisabled =
    busy ||
    (splitMode
      ? !splitValid
      : (method === 'cash' && !canCash) ||
        (canDiscount && discountCents >= props.totals.subtotal && discountCents > 0) ||
        (offlineMpesa && !codeOk) ||
        (method === 'mpesa' && online && !manualMode && !normalizePhoneKe(phone)) ||
        (method === 'tab' && (!tabCustomer || (!online && !!offlineTabIssue))) ||
        (method === 'credit' && (!online || !tabCustomer || creditOf(tabCustomer) <= 0)))

  const amount = formatMoney(tenderDue)
  const chargeLabel = busy
    ? 'Working…'
    : splitMode
      ? `Charge ${amount}, ${splitLegs.length} payment${splitLegs.length === 1 ? '' : 's'}`
      : method === 'cash'
        ? t('pay.takeCash', { amount })
        : method === 'tab'
          ? online ? `Pay later · ${amount}` : `Save on tab offline · ${amount}`
          : method === 'credit'
            ? `Take ${amount} from store credit`
            : offlineMpesa
              ? t('pay.saveOfflineMpesa', { amount })
              : manualMode
                ? `Confirm M-Pesa · ${amount}`
                : t('pay.sendPrompt', { amount })

  return (
    <div className="space-y-2.5">
      {/* Payment method tiles */}
      <div className={`grid gap-2 ${tiles.length === 3 ? 'grid-cols-3' : 'grid-cols-2'}`}>
        {tiles.map((t) => (
          <button
            key={t.key}
            type="button"
            disabled={!t.enabled}
            onClick={() => setMethod(t.key)}
            aria-pressed={method === t.key}
            className={`min-h-[46px] rounded-input border text-left px-2.5 py-1.5 transition-colors ${
              method === t.key
                ? 'border-brand bg-brand-soft'
                : 'border-line-strong bg-surface hover:bg-surface-muted'
            } ${!t.enabled ? 'opacity-40 cursor-not-allowed' : ''}`}
          >
            <span className={`flex items-center gap-1.5 text-sm font-semibold ${method === t.key ? 'text-brand' : 'text-ink'}`}>
              {t.icon}
              {t.label}
            </span>
            <span className="block text-sm text-ink-subtle mt-0.5">{t.sub}</span>
          </button>
        ))}
      </div>
      {/* Secondary tenders */}
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          onClick={() => setMethod('tab')}
          className={`min-h-11 md:min-h-8 px-3 md:px-2.5 rounded-pill border text-sm font-semibold inline-flex items-center gap-1.5 ${
            method === 'tab' ? 'bg-brand-soft border-brand text-brand' : 'border-line text-ink-muted hover:text-ink'
          }`}
        >
          <BookUser size={13} strokeWidth={2.25} aria-hidden /> {t('pay.tab')}
        </button>
        {creditEnabled && (
          <button
            type="button"
            onClick={() => setMethod('credit')}
            className={`min-h-11 md:min-h-8 px-3 md:px-2.5 rounded-pill border text-sm font-semibold inline-flex items-center gap-1.5 ${
              method === 'credit' ? 'bg-brand-soft border-brand text-brand' : 'border-line text-ink-muted hover:text-ink'
            }`}
          >
            <Wallet size={13} strokeWidth={2.25} aria-hidden /> {t('pay.credit')}
          </button>
        )}
        <label className="min-h-11 md:min-h-0 flex items-center gap-1.5 text-sm font-semibold text-ink cursor-pointer select-none ml-auto">
          <input
            type="checkbox"
            checked={splitMode}
            onChange={(e) => {
              const on = e.target.checked
              setSplitMode(on)
              if (on && splitLegs.length === 0) {
                setSplitLegs([
                  { method: 'cash', amountCents: tenderDue },
                  { method: 'cash', amountCents: 0 },
                ])
              }
            }}
            className="w-4 h-4 accent-[#0047AB]"
          />
          <SplitSquareHorizontal size={13} strokeWidth={2.25} aria-hidden />
          {t('pay.split')}
        </label>
      </div>

      {/* Customer, compact two-row grid (phone is the primary M-Pesa
          identifier; the in-rail "valid" check replaces the permanent hint) */}
      {offlineMpesa && (
        <div className="bg-pending-bg border border-pending-text/30 rounded-input p-3 space-y-2" data-testid="offline-mpesa">
          <p className="text-sm font-semibold text-pending-text">{t('pay.offlineMpesaTitle')}</p>
          <p className="text-sm text-ink">
            {t('pay.offlineMpesaHelp')}
            {(branding.paybill_number || branding.till_number) && (
              <> <strong>{branding.paybill_number ? `Paybill ${branding.paybill_number}` : `Till ${branding.till_number}`}</strong></>
            )}
          </p>
          <label className="block">
            <span className="block text-sm font-semibold text-ink mb-0.5">{t('pay.mpesaCode')}</span>
            <Input
              value={offlineCode}
              onChange={(e) => setOfflineCode(e.target.value.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 10))}
              placeholder="SJK1ABC2DE"
              autoCapitalize="characters"
              autoComplete="off"
              className="font-mono text-xl tracking-wider"
              aria-invalid={offlineCode.length === 10 && !codeOk}
              aria-describedby="offline-code-help"
            />
          </label>
          <p id="offline-code-help" className={`text-sm ${offlineCode.length > 0 && !codeOk ? 'text-danger-text font-semibold' : 'text-ink-muted'}`}>
            {offlineCode.length > 0 && !codeOk ? t('pay.mpesaCodeBad') : `${offlineCode.length}/10`}
          </p>
        </div>
      )}
      <button
        type="button"
        onClick={() => setMore((v) => !v)}
        aria-expanded={more}
        className="min-h-11 md:min-h-8 text-sm font-semibold text-brand underline text-left"
      >
        {more ? t('pay.lessOptions') : t('pay.moreOptions')}
      </button>
      <div className="grid grid-cols-2 gap-2">
        <label className={method === 'mpesa' && online && !manualMode && !splitMode ? 'block col-span-2' : more ? 'block' : 'hidden'}>
          <span className="block text-sm font-semibold text-ink-muted mb-0.5">{t('pay.phone')} {method === 'mpesa' && online && !manualMode ? <em className="not-italic text-danger-text">{t('pay.required')}</em> : ''}</span>
          <Input
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            inputMode="tel"
            placeholder="07XX XXX XXX"
            className="min-h-11 md:min-h-9"
            aria-invalid={method === 'mpesa' && !manualMode && !phoneOk}
          />
        </label>
        <label className={more ? 'block' : 'hidden'}>
          <span className="block text-sm font-semibold text-ink-muted mb-0.5">{t('pay.name')}</span>
          <Input value={customerName} onChange={(e) => setCustomerName(e.target.value)} placeholder={t('pay.walkIn')} className="min-h-9" />
        </label>
        <label className={more ? 'block col-span-2 -mt-1' : 'hidden'}>
          <span className="block text-sm font-semibold text-ink-muted mb-0.5">{t('pay.email')} <span className="font-normal text-ink-subtle">{t('pay.emailHint')}</span></span>
          <Input
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            inputMode="email"
            placeholder="optional@email.com"
            className="min-h-9"
          />
        </label>
        {branding.kra_pin && more ? (
          <label className="block col-span-2 -mt-1">
            <span className="block text-sm font-semibold text-ink-muted mb-0.5">{t('pay.buyerPin')} <span className="font-normal text-ink-subtle">{t('pay.buyerPinHint')}</span></span>
            <Input
              value={buyerPin}
              onChange={(e) => setBuyerPin(e.target.value.replace(/[^A-Za-z0-9]/g, '').toUpperCase())}
              placeholder="P051234567X"
              className="min-h-9 font-mono"
            />
          </label>
        ) : null}
        {method === 'mpesa' && !manualMode && normalizedPhone && (
          <span className="col-span-2 flex items-center gap-1 text-sm font-semibold text-paid-text -mt-1">
            <Check size={12} strokeWidth={3} aria-hidden /> The M-Pesa request goes to {phone}
          </span>
        )}
      </div>

      {/* Per-method inputs */}
      {splitMode ? (
        <SplitTenderEditor
          legs={splitLegs}
          onChange={setSplitLegs}
          totalCents={tenderDue}
          creditEnabled={!!creditEnabled}
          creditReady={!!tabCustomer && creditOf(tabCustomer) > 0}
        />
      ) : method === 'cash' ? (
        <>
          <Field label="Cash received">
            <MoneyInput value={received ?? 0} onCents={(c) => setReceived(c)} placeholder="0.00" className="text-xl font-semibold" />
          </Field>
          <div className="grid grid-cols-5 gap-2">
            {quick.map((q, i) => (
              <button
                key={i}
                onClick={() => setReceived(q)}
                className="min-h-10 px-1 text-sm font-semibold whitespace-nowrap tabular bg-surface border border-line rounded-input hover:bg-surface-muted active:bg-surface-muted"
              >
                {i === 0 ? 'Exact' : formatMoneyCompact(q)}
              </button>
            ))}
          </div>
        </>
      ) : method === 'tab' || method === 'credit' || splitNeedsCustomer ? (
        <>
          <Field
            label={splitNeedsCustomer ? 'Customer (paying with store credit)' : method === 'credit' ? 'Customer (store credit)' : 'Customer who pays later'}
            hint={splitNeedsCustomer || method === 'credit'
              ? 'Pays from their prepaid store credit.'
              : online ? 'We check how much they can owe.' : 'No internet: saved on this till and sent when the internet is back.'}
          >
            <Input
              value={
                tabCustomer
                  ? splitNeedsCustomer || method === 'credit'
                    ? `${tabCustomer.name} · credit ${formatMoney(creditOf(tabCustomer))}`
                    : `${tabCustomer.name} · owes ${formatMoney(tabCustomer.balanceCents)}`
                  : tabQuery
              }
              onChange={(e) => { setTabCustomer(null); setTabQuery(e.target.value) }}
              onKeyDown={(e) => {
                // Enter picks the first match — the search box doubles as the
                // picker (field report v1.4.5: cashiers typed the name and
                // stared at a dead charge button, never seeing the result list).
                if (e.key === 'Enter' && !tabCustomer && tabOptions.length > 0) {
                  setTabCustomer(tabOptions[0])
                  setTabQuery('')
                }
              }}
              placeholder="Type a name or phone…"
            />
          </Field>
          {method === 'tab' && !online && tabCustomer && offlineTabIssue && (
            <p role="alert" className="text-sm font-semibold text-danger-text -mt-1">{offlineTabIssue}</p>
          )}
          {tabCustomer?.priceTier === 'wholesale' && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-pill bg-pending-bg text-pending-text text-sm font-semibold w-fit -mt-1">
              <BadgePercent size={12} strokeWidth={2.5} aria-hidden />
              Wholesale prices
            </span>
          )}
          {!tabCustomer && !tabQuery.trim() && (
            <p className="text-sm text-ink-muted -mt-1">
              Tap the customer to charge: anyone works. Type a name or phone to search if the list is long.
            </p>
          )}
          {!tabCustomer && tabOptions.length > 0 && (
            <div className="border border-line rounded-input overflow-hidden">
              {tabOptions.slice(0, 6).map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => { setTabCustomer(c); setTabQuery('') }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left hover:bg-surface-muted active:bg-surface-muted"
                >
                  <span>
                    <span className="block text-sm font-semibold text-ink">{c.name}</span>
                    <span className="block text-sm text-ink-subtle">{c.phone || 'no phone'}</span>
                  </span>
                  <span className={`text-sm font-semibold ${
                    method === 'credit'
                      ? creditOf(c) > 0 ? 'text-paid-text' : 'text-ink-subtle'
                      : c.creditLimitCents > 0 && c.balanceCents >= c.creditLimitCents ? 'text-danger-text' : 'text-ink-muted'
                  }`}>
                    {method === 'credit'
                      ? creditOf(c) > 0 ? `${formatMoneyCompact(creditOf(c))} credit` : 'no credit'
                      : c.creditLimitCents > 0
                        ? `owes ${formatMoney(c.balanceCents)} / ${formatMoney(c.creditLimitCents)}`
                        : `owes ${formatMoney(c.balanceCents)}`}
                  </span>
                </button>
              ))}
            </div>
          )}
          {!tabCustomer && tabQuery.trim() && tabSearchedFor === tabQuery.trim() && tabOptions.length === 0 && (
            <p className="text-sm font-semibold text-ink -mt-1">
              No customer matches “{tabQuery.trim()}” , so add them on the Customers page first, then pick them here.
            </p>
          )}
          {method === 'credit' && tabCustomer && creditOf(tabCustomer) <= 0 && (
            <p className="text-danger-text text-sm font-semibold">
              {tabCustomer.name} has no store credit. Top up from their record on the Customers page first.
            </p>
          )}
          {!online && (
            <p className="text-pending-text text-sm font-semibold">{t('pay.needsInternet', { what: t(method === 'credit' ? 'pay.credit' : 'pay.tab') })}</p>
          )}
        </>
      ) : offlineMpesa ? null : method === 'mpesa' && manualMode ? (
        <div className="bg-surface-muted border border-line rounded-input p-3 text-sm text-ink-muted">
          {branding.paybill_number || branding.till_number
            ? t('pay.payTill', { where: branding.paybill_number ? 'Paybill ' + branding.paybill_number : 'Till ' + branding.till_number })
            : t('pay.payTillMissing')}
        </div>
      ) : method === 'mpesa' ? (
        <div className="bg-surface-muted border border-line rounded-input p-3 text-sm text-ink-muted space-y-1">
          <p>{t('pay.popupHelp')}</p>
        </div>
      ) : null}

      {/* Order-level discount, permission-gated, all tenders */}
      {canDiscount && more && (
        <div className="grid grid-cols-2 gap-2 border-t border-line pt-3">
          <Field label="Discount name" hint="Shown on the receipt.">
            <Input value={discountLabel} onChange={(e) => setDiscountLabel(e.target.value)} placeholder="e.g. Staff 10%" />
          </Field>
          <Field label="Discount amount">
            <MoneyInput value={discountCents} onCents={setDiscountCents} placeholder="0.00" />
          </Field>
          {discountCents > 0 && (
            <p className="col-span-2 text-sm text-ink-muted -mt-1">
              New total ≈ <strong className="text-ink tabular">{formatMoney(Math.max(0, tenderDue))}</strong>
            </p>
          )}
        </div>
      )}

      {/* Loyalty redemption, needs an attached customer, the program on,
          and loyalty.redeem. The backend caps redemption authoritatively. */}
      {tabCustomerLoyalty && loyaltyEnabled && canRedeem && (
        <div className="border border-line rounded-input p-3 bg-surface-muted space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-semibold text-ink flex items-center gap-1.5">
              <Star size={14} strokeWidth={2.5} aria-hidden />
              {tabCustomerLoyalty.name}, {tabCustomerLoyalty.loyaltyPoints} point{tabCustomerLoyalty.loyaltyPoints === 1 ? '' : 's'}
            </span>
            <span className="text-sm text-ink-subtle">1 pt ≈ {formatMoneyCompact(pointCents)}</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setRedeem(Math.max(0, redeem - 1))}
              aria-label="Redeem one point less"
              className="w-11 h-11 bg-surface border border-line-strong rounded-input font-semibold text-ink hover:bg-surface-muted flex items-center justify-center"
            >
              <Minus size={15} strokeWidth={2.75} aria-hidden />
            </button>
            <Input
              value={redeem === 0 ? '' : String(redeem)}
              onChange={(e) => {
                const n = parseInt(e.target.value.replace(/\D/g, ''), 10)
                setRedeem(isNaN(n) ? 0 : Math.min(n, tabCustomerLoyalty.loyaltyPoints))
              }}
              inputMode="numeric"
              placeholder="0"
              className="text-center font-semibold"
              aria-label="Points to redeem"
            />
            <button
              type="button"
              onClick={() => setRedeem(Math.min(tabCustomerLoyalty.loyaltyPoints, redeem + 1))}
              aria-label="Redeem one more point"
              className="w-11 h-11 bg-surface border border-line-strong rounded-input font-semibold text-ink hover:bg-surface-muted flex items-center justify-center"
            >
              <Plus size={15} strokeWidth={2.75} aria-hidden />
            </button>
            {tabCustomerLoyalty.loyaltyPoints > 0 && (
              <Button size="sm" variant="ghost" onClick={() => setRedeem(tabCustomerLoyalty.loyaltyPoints)} className="shrink-0">
                All
              </Button>
            )}
          </div>
        </div>
      )}

      {error && <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p>}

      {/* Charge — sticks to the bottom of the sheet so it is always in
          reach on a phone, however long the form above gets. */}
      <div className="sticky bottom-0 -mx-1 px-1 pt-2 pb-1 bg-shell-edge z-10">
      {/* v1.16: the change sits with the Charge button, so the button can
          never cover it. */}
        {!splitMode && method === 'cash' && change !== null && (
          <div className={`mb-2 rounded-input border p-3 flex justify-between items-baseline ${change < 0 ? 'bg-danger-bg border-danger-text/30' : 'bg-paid-bg border-paid-text/30'}`}>
            <span className={`font-semibold text-base ${change < 0 ? 'text-danger-text' : 'text-paid-text'}`}>
              {change < 0 ? 'Still owed' : 'Change'}
            </span>
            <span className={`font-bold text-2xl tabular ${change < 0 ? 'text-danger-text' : 'text-paid-text'}`}>
              {formatMoney(Math.abs(change))}
            </span>
          </div>
          )}
      <Button
        variant="primary"
        size="lg"
        className="w-full h-[50px] text-base"
        disabled={chargeDisabled}
        data-primary-charge=""
        aria-keyshortcuts="F12"
        onClick={() =>
          splitMode
            ? checkout((splitLegs[0]?.method as Method) ?? 'cash', splitAsyncLeg?.method === 'mpesa' ? (branding.payment_mode as 'auto' | 'stk' | 'manual') : undefined, splitLegs)
            : checkout(method, method === 'mpesa' ? (offlineMpesa ? 'manual' : (branding.payment_mode as 'auto' | 'stk' | 'manual')) : undefined)
        }
      >
        {busy ? <Spinner className="border-t-white" /> : chargeLabel}
      </Button>
      </div>
      {onPark && (
        <Button variant="secondary" className="w-full" onClick={onPark}>
          <Pause size={15} strokeWidth={2.5} aria-hidden />
          Park for later
        </Button>
      )}
    </div>
  )
}

// ---- PaymentPanel: in-rail payment lifecycle (STK) ----

function PaymentPanel({
  mode, stkStage, order, elapsed, phone, manualOnly, branding,
  payError, busy, onRetryStk, onRecheck, onManualCode, onBack, onVoidedOrder, onNewSale, onReceipt,
}: {
  mode: 'stk'
  stkStage: StkStage
  order: Order
  elapsed: number
  phone: string
  manualOnly: boolean
  branding: ReturnType<typeof useBranding.getState>['branding']
  payError: string
  busy: boolean
  onRetryStk: (phone: string) => void
  onRecheck: () => void
  onManualCode: (code: string) => void
  onBack: () => void
  onVoidedOrder: (o: Order) => void
  onNewSale: () => void
  onReceipt: () => void
}) {
  const [code, setCode] = useState('')
  const [voiding, setVoiding] = useState(false)
  const paid = stkStage === 'paid'
  const [localPhone, setLocalPhone] = useState(phone)
  useEffect(() => { setLocalPhone(phone) }, [phone])
  const lastPayment = order.payments?.[order.payments.length - 1]
  // v1.6.1: sending the receipt on WhatsApp sits DIRECTLY on the paid
  // screen. v1.17: as a panel that shows the customer's number first
  // (WhatsAppSend), so the chat opens on them.

  // STK progress steps, the cashier should SEE the journey, not guess:
  // Initiating → Prompt sent → Waiting for PIN → Result (paid/failed).
  const stkStep =
    stkStage === 'sending' ? 0
      : stkStage === 'sent' ? 1
        : (stkStage === 'waiting' || stkStage === 'slow') ? 2
          : 3 // paid or failed, terminal

  return (
    <div className="h-full flex flex-col">
      <header className="px-4 pt-4 pb-3 border-b border-line flex items-center justify-between">
        <div>
          <h2 className="font-semibold text-ink">Payment, sale {order.number}</h2>
          <p className="text-sm text-ink-subtle">Amount and sale number below.</p>
        </div>
        <StatusPill status={paid ? 'paid' : 'pending'} label={paid ? 'Paid' : 'Waiting'} />
      </header>

      <div className="flex-1 min-h-0 overflow-y-auto px-4 py-4 space-y-4">
        <div className="flex items-baseline justify-between">
          <span className="text-ink-muted text-sm font-semibold">Amount due</span>
          <span className="text-4xl leading-none font-bold text-ink tabular">{formatMoney(order.totalCents)}</span>
        </div>

        {mode === 'stk' && stkStage !== 'paid' && (
          <StkPanel
            stage={stkStage}
            step={stkStep}
            elapsed={elapsed}
            phone={localPhone}
            setPhone={setLocalPhone}
            manualOnly={manualOnly}
            branding={branding}
            orderNumber={order.number}
            payError={payError}
            busy={busy}
            onSend={() => onRetryStk(normalizePhoneKe(localPhone) || localPhone)}
            onRecheck={onRecheck}
            code={code}
            setCode={setCode}
            onManualCode={onManualCode}
          />
        )}

        {paid && (
          <div className="text-center py-4 space-y-4" role="status">
            <div className="w-20 h-20 mx-auto rounded-full bg-paid-bg border border-paid-text flex items-center justify-center text-paid-text anim-pop" aria-hidden>
              <Check size={42} strokeWidth={3} />
            </div>
            <div>
              <p className="font-bold text-paid-text text-2xl tracking-tight">Sale complete</p>
              <p className="text-4xl leading-none font-bold text-ink tabular mt-2">{formatMoney(order.totalCents)}</p>
              <p className="text-ink-muted text-sm mt-2">
                Order <span className="tabular font-semibold text-ink">{order.number}</span>
                {lastPayment?.mpesaReceipt
                  ? <> · M-Pesa receipt <strong className="text-ink tabular">{lastPayment.mpesaReceipt}</strong></>
                  : null}
              </p>
            </div>
            <div className="flex justify-center">
              <StatusPill status={order.discrepancy ? 'review' : 'paid'} label={order.discrepancy ? 'Amount does not match, check it' : 'Payment checked'} />
            </div>
          </div>
        )}
        {paid && <WhatsAppSend order={order} store={branding.store_name || 'Store'} compact hint={localPhone} />}

        {/* Void (pending orders only) */}
        {!paid && voiding && (
          <VoidReasonPicker
            order={order}
            onVoided={(v) => { setVoiding(false); onVoidedOrder(v) }}
            onCancel={() => setVoiding(false)}
          />
        )}
      </div>

      <footer className="border-t border-line px-4 pt-3 pb-6 space-y-2 bg-shell-edge rounded-b-card">
        {paid ? (
          <>
            <Button variant="primary" size="lg" className="w-full" onClick={onNewSale}>
              Start a new sale
            </Button>
            <Button variant="ghost" className="w-full" onClick={onReceipt}>
              View receipt
            </Button>
          </>
        ) : !voiding ? (
          <>
            <Button variant="secondary" className="w-full" onClick={onBack}>
              Leave it waiting &amp; start over…
            </Button>
            <Button variant="ghost" className="w-full text-danger-text hover:bg-danger-bg" onClick={() => setVoiding(true)}>
              <Ban size={15} strokeWidth={2.5} aria-hidden />
              Cancel this sale…
            </Button>
          </>
        ) : null}
      </footer>
    </div>
  )
}

// v1.16.1: how long a request stays on the customer's phone before the
// cashier may send it again (KCB refuses a second one sooner).
const RESEND_AFTER_S = 75

function StkPanel({
  stage, step, elapsed, phone, setPhone, manualOnly, branding, orderNumber, payError, busy, onSend, onRecheck,
  code, setCode, onManualCode,
}: {
  stage: StkStage
  step: number
  elapsed: number
  phone: string
  setPhone: (v: string) => void
  manualOnly: boolean
  branding: ReturnType<typeof useBranding.getState>['branding']
  orderNumber: string
  payError: string
  busy: boolean
  onSend: () => void
  onRecheck: () => void
  code: string
  setCode: (v: string) => void
  onManualCode: (code: string) => void
}) {
  const till = branding.till_number || branding.paybill_number
  // 254712345678 reads as 0712 345 678 to a cashier.
  const shownPhone = (() => {
    const d = (phone || '').replace(/\D/g, '')
    const local = d.startsWith('254') && d.length === 12 ? '0' + d.slice(3) : d
    return local.length === 10 ? `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}` : phone
  })()
  const resendIn = Math.max(0, RESEND_AFTER_S - elapsed)
  const resendBtn = (
    <div className="space-y-1">
      <Button variant="secondary" className="w-full" onClick={onSend} disabled={busy || resendIn > 0}>
        <RotateCcw size={15} strokeWidth={2.5} aria-hidden />
        Send the M-Pesa request again
      </Button>
      <p className="text-sm text-ink-subtle text-center" aria-live="polite">
        {resendIn > 0 ? `You can send it again in ${resendIn} seconds, if they didn't get it.` : 'Use this if the customer did not get the request.'}
      </p>
    </div>
  )

  // Visible state machine: Initiating → Prompt sent → Enter PIN → Result.
  const steps = ['Sending', 'Sent', 'Customer enters PIN', 'Done']
  const stepEl = (
    <ol className="flex items-center gap-0 select-none" aria-label="Payment progress">
      {steps.map((label, i) => {
        const done = i < step
        const active = i === step && stage !== 'failed'
        const failedHere = i === 3 && stage === 'failed'
        return (
          <li key={label} className="flex items-center flex-1 last:flex-none">
            <div className="flex flex-col items-center gap-1">
              <span
                aria-current={active ? 'step' : undefined}
                className={`w-6 h-6 rounded-full text-sm font-semibold flex items-center justify-center border transition-colors ${
                  failedHere ? 'bg-danger-bg border-danger-text text-danger-text'
                    : done ? 'bg-paid-bg border-paid-text text-paid-text'
                      : active ? 'bg-brand-soft border-brand text-brand anim-pulse-dot'
                        : 'bg-surface-muted border-line text-ink-subtle'
                }`}
              >
                {done ? <Check size={12} strokeWidth={3.5} aria-hidden /> : failedHere ? '!' : i + 1}
              </span>
              <span className={`text-sm font-semibold whitespace-nowrap ${failedHere ? 'text-danger-text' : done || active ? 'text-ink' : 'text-ink-subtle'}`}>
                {label}
              </span>
            </div>
            {i < steps.length - 1 && <span className={`flex-1 h-0.5 mx-1 mb-4 rounded-pill ${i < step ? 'bg-paid-text' : 'bg-line'}`} aria-hidden />}
          </li>
        )
      })}
    </ol>
  )

  if (stage === 'sending') {
    return (
      <div className="space-y-5">
        {stepEl}
        <div className="text-center py-6 space-y-3">
          <Spinner className="w-7 h-7 border-4 mx-auto" />
          <p className="font-semibold text-ink">Sending the M-Pesa request…</p>
          <p className="text-ink-muted text-sm">Sending to {phone || 'the customer phone'}</p>
        </div>
      </div>
    )
  }
  if (stage === 'sent') {
    return (
      <div className="space-y-5">
        {stepEl}
        <div className="text-center py-6 space-y-2">
          <p className="font-semibold text-ink text-xl">Sent ✓</p>
          <p className="text-ink-muted text-sm">The M-Pesa request is on its way to <strong className="text-ink tabular">{shownPhone}</strong></p>
        </div>
      </div>
    )
  }
  if (stage === 'waiting' && !manualOnly) {
    return (
      <div className="space-y-5 text-center pt-2 pb-4">
        {stepEl}
        <div className="flex justify-center">
          <span className="relative flex w-16 h-16 items-center justify-center">
            <span className="absolute inset-0 rounded-full bg-pending-bg border border-pending-text/40 anim-pulse-dot" aria-hidden />
            <Smartphone size={30} strokeWidth={2.25} className="text-pending-text" aria-hidden />
          </span>
        </div>
        <div>
          <p className="font-semibold text-ink text-xl">{tr('pay.waiting')}</p>
          <p className="text-ink-muted text-sm mt-1">We sent an M-Pesa request to this number. Ask the customer to enter their M-Pesa PIN:</p>
          <p className="mt-2 inline-block tabular font-bold text-2xl text-ink bg-surface border border-line rounded-input px-4 py-2 select-none" aria-label="Customer phone number (read-only)">
            {shownPhone}
          </p>
        </div>
        {/* No countdown (UI review #12): a ticking clock pressures the
            customer; this screen confirms by itself when the money lands. */}
        <Button variant="secondary" className="w-full" onClick={onRecheck} disabled={busy}>
          {tr('pay.checkAgain')}
        </Button>
        {resendBtn}
        <p className="text-sm text-ink-subtle max-w-xs mx-auto leading-relaxed">
          On their phone it shows <strong className="text-ink">7853959-CDC</strong>
          {branding.store_name ? <> for <strong className="text-ink">{branding.store_name}</strong></> : null}
          . The money goes to the shop's account.
        </p>
        {till && (
          <div className="text-left bg-surface-muted border border-line rounded-input p-3">
            <p className="text-sm font-semibold text-ink">Didn't get it? They can pay like this:</p>
            <p className="text-sm text-ink-muted mt-1">
              Send to <strong className="text-ink">{branding.paybill_number ? 'Paybill ' + branding.paybill_number : 'Till ' + till}</strong>
              {' '}(Account: <strong className="text-ink">{orderNumber}</strong>), then type the M-Pesa code below.
            </p>
          </div>
        )}
        <ManualEntry code={code} setCode={setCode} busy={busy} onSubmit={() => onManualCode(code)} error={payError} plain />
      </div>
    )
  }
  if (stage === 'slow') {
    // 3–15 minutes of quiet: NOT a failure — customers reach their phone
    // late, and money that lands at any point in this window still flips
    // the screen to paid (the poll keeps running). Calm amber, clear next
    // moves, manual code entry always in reach.
    return (
      <div className="space-y-5 text-center pt-2 pb-4">
        {stepEl}
        <div className="flex justify-center">
          <span className="relative flex w-16 h-16 items-center justify-center">
            <span className="absolute inset-0 rounded-full bg-pending-bg border border-pending-text/40 anim-pulse-dot" aria-hidden />
            <Smartphone size={30} strokeWidth={2.25} className="text-pending-text" aria-hidden />
          </span>
        </div>
        <div>
          <p className="font-semibold text-ink text-xl">{tr('pay.waiting')}</p>
          <p className="text-ink-muted text-sm mt-1 max-w-xs mx-auto">
            Taking longer than usual. If the customer already entered their PIN, this screen
            confirms by itself the moment the money shows up.
          </p>
          <p className="mt-2 inline-block tabular font-bold text-2xl text-ink bg-surface border border-line rounded-input px-4 py-2 select-none" aria-label="Customer phone number (read-only)">
            {shownPhone}
          </p>
        </div>
        <div className="text-left bg-pending-bg border border-pending-text/30 rounded-input p-3">
          <p className="text-sm font-semibold text-pending-text">While you wait:</p>
          <ul className="text-sm text-ink-muted mt-1 space-y-0.5 list-disc pl-4">
            <li>Ask them to look for the M-Pesa pop-up, or check the M-Pesa menu on their phone (SIM toolkit).</li>
            <li>They can also pay from their M-Pesa menu, then you type the code below.</li>
            <li>Didn't get it? Tap "Send the M-Pesa request again" below.</li>
            <li>Wrong number? Leave this sale waiting and start it again.</li>
          </ul>
        </div>
        <ManualEntry code={code} setCode={setCode} busy={busy} onSubmit={() => onManualCode(code)} error={payError} plain />
        <Button variant="secondary" className="w-full" onClick={onRecheck} disabled={busy}>
          {tr('pay.checkAgain')}
        </Button>
        {resendBtn}
      </div>
    )
  }
  // failed (or manual waiting) — check-status, retry, change number, manual code
  return (
    <div className="space-y-4">
      {stepEl}
      {stage === 'failed' && (
        <div className="flex items-start gap-3 bg-pending-bg border border-pending-text/30 rounded-input p-3">
          <AlertTriangle size={20} strokeWidth={2.5} className="text-pending-text shrink-0 mt-0.5" aria-hidden />
          <div>
            <p className="font-semibold text-pending-text text-sm">Payment not confirmed yet</p>
            <p role="alert" className="text-sm text-ink-muted mt-0.5">{payError || 'The customer may have cancelled, or the request ran out of time. The sale is still waiting. Nothing was marked as paid.'}</p>
          </div>
        </div>
      )}
      <Button variant="primary" size="lg" className="w-full" onClick={onRecheck} disabled={busy}>
        {tr('pay.checkAgain')}
      </Button>
      <p className="text-sm text-ink-muted text-center -mt-2">
        Looks again for the customer’s M-Pesa payment and finishes the sale if it arrived.
      </p>
      <Field label="Change M-Pesa number" hint="Wrong number? Fix it here. The items stay in the sale.">
        <Input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" placeholder="07XX XXX XXX" />
      </Field>
      <Button variant="secondary" size="lg" className="w-full" onClick={onSend} disabled={busy || !phone.trim()}>
        <RotateCcw size={16} strokeWidth={2.5} aria-hidden />
        Send the M-Pesa request again
      </Button>
      {till && (
        <div className="bg-surface-muted border border-line rounded-input p-3">
          <p className="text-sm font-semibold text-ink">Didn't get it? They can pay like this:</p>
          <p className="text-sm text-ink-muted mt-1">
            Send to <strong className="text-ink">{branding.paybill_number ? 'Paybill ' + branding.paybill_number : 'Till ' + till}</strong>
            {' '}(Account: <strong className="text-ink">{orderNumber}</strong>), then type the M-Pesa code below.
          </p>
        </div>
      )}
      <ManualEntry code={code} setCode={setCode} busy={busy} onSubmit={() => onManualCode(code)} error={payError} highlight />
    </div>
  )
}

function ManualEntry({
  code, setCode, busy, onSubmit, error, highlight, plain,
}: {
  code: string
  setCode: (v: string) => void
  busy: boolean
  onSubmit: () => void
  error: string
  highlight?: boolean
  plain?: boolean
}) {
  const valid = /^[A-Z0-9]{10}$/.test(code.trim().toUpperCase())
  return (
    <div className={plain ? 'pt-2 border-t border-line' : ''}>
      <Field
        label="Or type the M-Pesa code"
        hint="Customer paid to the till or paybill themselves? Type the 10-letter code from their M-Pesa SMS."
      >
        <Input
          value={code}
          onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10))}
          placeholder="e.g. NLJ7RT61SV"
          className="tabular tracking-widest font-semibold text-center text-xl"
          autoComplete="off"
        />
      </Field>
      {error && !busy && <p role="alert" className="text-danger-text text-sm font-semibold mb-2">{error}</p>}
      <Button
        variant={highlight ? 'primary' : 'secondary'}
        className="w-full mt-1"
        onClick={onSubmit}
        disabled={busy || !valid}
      >
        Confirm payment with code
      </Button>
    </div>
  )
}

// ---- VoidReasonPicker — catalog-backed void reasons ----

export function VoidReasonPicker({
  order,
  onVoided,
  onCancel,
}: {
  order: Order
  onVoided: (o: Order) => void
  onCancel: () => void
}) {
  const [reasons, setReasons] = useState<{ id: number; label: string }[] | null>(null)
  const [catalogFailed, setCatalogFailed] = useState(false)
  const [label, setLabel] = useState('')
  const [extra, setExtra] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    api.get<{ id: number; label: string }[]>('/api/v1/void-reasons')
      .then((rs) => { if (alive) setReasons(Array.isArray(rs) ? rs : null) })
      .catch(() => { if (alive) setCatalogFailed(true) })
    return () => { alive = false }
  }, [])

  const combined = catalogFailed
    ? extra.trim()
    : (label ? label + (extra.trim() ? ', ' + extra.trim() : '') : '')

  const submit = async () => {
    if (!combined || busy) return
    setBusy(true)
    setError('')
    try {
      const o = await api.post<Order>(`/api/v1/orders/${order.id}/void`, { reason: combined })
      onVoided(o)
    } catch (err: any) {
      setError(errText(err, 'Could not cancel the sale. Try again.'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-start gap-3 bg-danger-bg border border-danger-text/30 rounded-input p-3">
        <Ban size={20} strokeWidth={2.5} className="text-danger-text shrink-0 mt-0.5" aria-hidden />
        <div>
          <p className="font-semibold text-danger-text text-sm">Cancel sale {order.number}</p>
          <p className="text-sm text-ink-muted mt-0.5">This cancels the sale. The reason is saved in the shop's history.</p>
        </div>
      </div>

      {catalogFailed ? (
        <Field label="Reason" hint="No internet, so the list of reasons is not here. Type the reason.">
          <Input value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="e.g. Customer changed mind" autoFocus />
        </Field>
      ) : !reasons ? (
        <div className="py-3 flex justify-center"><Spinner /></div>
      ) : (
        <>
          <Field label="Reason">
            <select
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              className="w-full min-h-11 px-3 bg-surface border border-line-strong rounded-input text-ink"
            >
              <option value="">Pick a reason…</option>
              {reasons.map((r) => (
                <option key={r.id} value={r.label}>{r.label}</option>
              ))}
            </select>
          </Field>
          <Field label="Extra detail (optional)">
            <Input value={extra} onChange={(e) => setExtra(e.target.value)} placeholder="Anything worth remembering" />
          </Field>
        </>
      )}

      {error && <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p>}
      <div className="flex gap-2 justify-end">
        <Button variant="ghost" onClick={onCancel} disabled={busy}>Back</Button>
        <Button variant="danger" onClick={submit} disabled={busy || !combined}>
          {busy ? <Spinner className="border-t-white" /> : 'Void order'}
        </Button>
      </div>
    </div>
  )
}

// ---- ParkModal — freeze the current cart under a reference name ----

function ParkModal({
  open, onClose, onParked,
}: {
  open: boolean
  onClose: () => void
  onParked: (refName: string) => void
}) {
  const cart = useCart()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const totals = cart.totals()

  const defaultRef = () =>
    cart.customerName.trim() || `Sale ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`

  useEffect(() => {
    if (open) {
      setName(defaultRef())
      setError('')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const park = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    const refName = name.trim() || defaultRef()
    const body = {
      refName,
      cart: {
        items: cart.lines.map((l) => ({ productId: l.productId, qtyMilli: l.qtyMilli, unitPriceCents: l.unitPriceCents, unitId: l.unitId })),
        paymentMethod: 'cash' as const,
        customerName: cart.customerName.trim() || undefined,
        note: cart.note.trim() || undefined,
      },
    }
    try {
      await api.post('/api/v1/held-sales', body)
      onParked(refName)
    } catch (e: any) {
      // v1.15: no internet — park it on this till; it reaches the server
      // (and the other tills) when the internet is back.
      if (isNetworkError(e)) {
        try {
          holdLocally(body, useAuth.getState().user?.username || '')
          toast.info('Parked on this till', 'It is shared with the other tills when the internet is back.')
          onParked(refName)
          return
        } catch {
          /* device storage full */
        }
      }
      setError(errText(e, 'Could not park the sale'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} onClose={onClose} title="Park this sale" size="sm" footer={
      <>
        <Button variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="primary" onClick={park} disabled={busy || cart.lines.length === 0}>
          {busy ? <Spinner className="border-t-white" /> : 'Park sale'}
        </Button>
      </>
    }>
      <div className="space-y-3">
        <p className="text-sm text-ink-muted">
          {fmtQty(totals.count * 1000)} item{totals.count === 1 ? '' : 's'} · {formatMoney(totals.total)}, nothing is charged until the sale is resumed and completed.
        </p>
        <Field label="Reference name" hint="Find it again in the Parked drawer.">
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Grace, hoodies"
            autoFocus
            onKeyDown={(e) => e.key === 'Enter' && park()}
          />
        </Field>
        {error && <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p>}
      </div>
    </Modal>
  )
}

// Server/demo error texts → what a cashier should do next (UI review #10).
// Unknown messages pass through unchanged.
function friendlyCheckoutError(msg?: string): string {
  const m = (msg || '').toLowerCase()
  if (!m) return tr('pay.failed')
  if (m.includes('insufficient stock')) return 'Not enough stock for this sale. Lower the number, or update the stock count in Stock.'
  if (m.includes('receipt code already') || m.includes('already used')) return 'That M-Pesa code was already used on another sale. Check the customer’s SMS and type the code again.'
  if (m.includes('invalid receipt') || m.includes('10 letters')) return tr('pay.mpesaCodeBad')
  if (m.includes('customer phone')) return 'Check the customer’s phone number (07XX XXX XXX), then try again.'
  if (m.includes('split total')) return 'The two payments must add up to the total. Change one amount.'
  if (m.includes('not enough store credit')) return 'The customer does not have enough store credit. Take the rest in cash or M-Pesa.'
  if (m.includes('not enough loyalty points') || m.includes('points value too small')) return 'Not enough points for this sale. Use fewer points.'
  if (m.includes('permission')) return 'Your account is not allowed to do this. Ask the owner.'
  if (m.includes('active m-pesa session') || m.includes('moments ago') || m.includes('duplicated msisdn') || m.includes('ussd session')) return 'The customer’s phone already shows an M-Pesa request. Ask them to finish or cancel it, then send again.'
  if (m.includes('cancelled by user') || m.includes('canceled by user') || m.includes('request cancelled')) return 'The customer cancelled the M-Pesa request. Send it again or take another payment.'
  if (m.includes('ds timeout') || m.includes('cannot be reached') || m.includes('timed out') || m.includes('timeout')) return 'The customer’s phone did not answer in time. Check the phone is on, then send again.'
  if (m.includes('insufficient') && (m.includes('balance') || m.includes('funds'))) return 'The customer does not have enough money on M-Pesa. Ask them to top up, or take another payment.'
  if (m.includes('initiator') || m.includes('wrong pin') || m.includes('invalid pin')) return 'The PIN was wrong. Ask the customer to try again.'
  // v1.16: anything else goes through the shared plain-sentence mapping
  // instead of showing raw server text.
  return plainError(msg as string, tr('pay.failed'))
}
