// v1.1.7 regression suite — the client-visible payment batch:
//   1. WHITE-SCREEN CRASH: entering the in-rail STK payment panel unmounted
//      the whole app ("Rendered fewer hooks than expected") because
//      CheckoutRail ran a useMemo BELOW an early return. This test drives
//      the exact cashier flow that crashed: cart → phone → Charge (STK).
//   2. ErrorBoundary: a render crash must show a recovery card, never a
//      white screen.
//   3. Cart: quantity 1 → minus removes the line (card stepper semantics).
// @vitest-environment jsdom
import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

;(React as any).actEnvironment = true

// ---- Module mocks (CheckoutRail's network layer) ----
const paidOrder = (id: number) => ({
  id,
  number: `ORD-${1000 + id}`,
  status: 'PENDING',
  subtotalCents: 55000,
  taxCents: 8483,
  totalCents: 55000,
  cashierId: 1,
  cashierName: 'Test',
  discrepancy: false,
  createdAt: new Date().toISOString(),
  items: [{ id: 1, productId: 7, name: 'Classic Cotton Tee — Black', sku: 'TS-001', qtyMilli: 1000, unitPriceCents: 55000, lineTotalCents: 55000 }],
  payments: [{ id: 1, method: 'mpesa', mode: 'stk', amountCents: 55000, status: 'PENDING', phone: '254722123456' }],
})

const postMock = vi.fn(async (_path: string, _body?: unknown) => paidOrder(42))
const getMock = vi.fn(async (_path: string) => [] as unknown)

vi.mock('../src/lib/api', () => ({
  api: {
    get: (path: string) => getMock(path),
    post: (...a: unknown[]) => postMock(a[0] as string, a[1]),
    put: vi.fn(async () => ({})),
    del: vi.fn(async () => ({})),
    form: vi.fn(async () => ({})),
  },
  isDemoSync: () => false,
  productImageUrl: () => '',
  openPaystackPopup: vi.fn(),
}))

vi.mock('../src/offline/queue', () => ({
  enqueue: vi.fn(async () => {}),
  newClientUuid: () => 'test-uuid-0001',
  isMpesaCode: (s: string) => /^[A-Z0-9]{10}$/.test(s.trim().toUpperCase()),
}))

vi.mock('../src/offline/heartbeat', () => ({
  useNet: (sel: (s: { online: boolean }) => boolean) =>
    sel({ online: true }),
}))

import { CheckoutRail } from '../src/components/CheckoutRail'
import { ErrorBoundary } from '../src/components/ui'
import { useCart, CartLine } from '../src/stores/cart'

let root: Root | null = null
let container: HTMLDivElement

function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root!.render(el)
  })
  // v1.10 two-step rail: the cart step shows the lines + one Charge button;
  // tapping it opens the payment form these tests exercise.
  const toPay = [...container.querySelectorAll('button')].find(
    (b) => /^Charge /.test(b.textContent || '') && !(b as HTMLButtonElement).disabled,
  )
  if (toPay) act(() => { toPay.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
}

function unmount() {
  if (root) {
    act(() => { root!.unmount() })
    root = null
  }
  container?.remove()
}

/** Types through the native setter so React 18 controlled inputs update. */
function typeInto(el: HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  act(() => {
    setter.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

async function click(el: HTMLElement) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    // let the async checkout promise settle and the state machine mount
    await new Promise((r) => setTimeout(r, 30))
  })
}

const line = (over: Partial<CartLine> = {}): CartLine => ({
  productId: 7,
  name: 'Classic Cotton Tee — Black',
  sku: 'TS-001',
  unitPriceCents: 55000,
  qtyMilli: 1000,
  trackStock: false,
  stockQtyMilli: 0,
  ...over,
})

beforeEach(() => {
  useCart.setState({ lines: [], customerName: '', note: '' })
  postMock.mockClear()
  getMock.mockReset()
  getMock.mockImplementation(async () => [])
})

afterEach(() => { unmount() })

describe('CheckoutRail — in-rail STK payment (white-screen regression)', () => {
  test('entering the STK payment panel keeps every hook mounted and renders in-rail feedback', async () => {
    useCart.setState({ lines: [line()] })
    mount(<CheckoutRail products={null} payConfig={null} onOrderPaid={() => {}} onOrderVoided={() => {}} />)

    // Phone is required for M-Pesa — type a Kenyan number.
    const phone = container.querySelector('input[placeholder="07XX XXX XXX"]') as HTMLInputElement
    expect(phone).toBeTruthy()
    typeInto(phone, '0722123456')

    // The charge button must be enabled and labeled with the STK action.
    const charge = Array.from(container.querySelectorAll('button')).find((b) => /Send M-Pesa request/.test(b.textContent || ''))
    expect(charge).toBeTruthy()
    expect((charge as HTMLButtonElement).disabled).toBe(false)

    await click(charge!)

    // Pre-fix, this re-render crashed the whole React tree
    // ("Rendered fewer hooks than expected") — the app white-screened.
    expect(container.textContent).toMatch(/Payment[,:]/)  // em dash was swept from user-facing copy
    expect(container.textContent).toContain('Sending')
    expect(container.textContent).toContain('Customer enters PIN')
    expect(container.textContent).toContain('Sent')
    expect(postMock).toHaveBeenCalledTimes(2) // checkout, then the STK push
    expect(postMock.mock.calls[0][0]).toContain('/orders/checkout')
    expect(postMock.mock.calls[1][0]).toContain('/stkpush')
  })

  test('failed STK shows an in-rail error with retry — cart preserved, app alive', async () => {
    postMock.mockImplementation(async (path: string) => {
      if (String(path).includes('/stkpush')) {
        const o = paidOrder(43)
        return { ...o, payments: [{ ...o.payments[0], status: 'FAILED', resultDesc: 'Request cancelled by user' }] }
      }
      return paidOrder(43)
    })
    useCart.setState({ lines: [line()] })
    mount(<CheckoutRail products={null} payConfig={null} onOrderPaid={() => {}} onOrderVoided={() => {}} />)

    const phone = container.querySelector('input[placeholder="07XX XXX XXX"]') as HTMLInputElement
    typeInto(phone, '0722123456')
    const charge = Array.from(container.querySelectorAll('button')).find((b) => /Send M-Pesa request/.test(b.textContent || ''))
    await click(charge!)

    expect(container.textContent).toContain('Payment not confirmed yet')
    expect(container.textContent).toContain('The customer cancelled the M-Pesa request')
    // The failed rail leads with the late-money recovery path (a customer can
    // pay long after the till stopped watching) alongside the retry.
    expect(container.textContent).toContain('Check again')
    expect(container.textContent).toContain('Send the M-Pesa request again')
    // The cart is NOT cleared by a failed payment (the order stays pending
    // server-side; the rail only clears on verified success or explicit void).
    expect(useCart.getState().lines).toHaveLength(1)
    // The app itself is still alive — no boundary triggered, no empty root.
    expect(container.children.length).toBeGreaterThan(0)
  })
})

describe('ErrorBoundary', () => {
  test('a render crash renders the recovery card instead of an empty screen', () => {
    function Boom(): never {
      throw new Error('boom — simulated payment panel crash')
    }
    mount(
      <ErrorBoundary label="test" compact>
        <Boom />
      </ErrorBoundary>,
    )
    expect(container.textContent).toContain('This part of the screen stopped working')
    expect(container.textContent).toContain('boom')
    expect(container.textContent).toContain('Try again')
    expect(container.children.length).toBeGreaterThan(0)
  })
})

describe('Cart quantity semantics (card stepper)', () => {
  test('setQty to 0 removes the line — minus at qty 1 means remove (milli units)', () => {
    act(() => { useCart.getState().add({ id: 7, sku: 'TS-001', barcode: '', name: 'Tee', categoryId: 1, categoryName: '', priceCents: 55000, costCents: 0, stockQtyMilli: 10000, trackStock: true, active: true, updatedAt: '' }, 1000) })
    expect(useCart.getState().lines).toHaveLength(1)
    act(() => { useCart.getState().setQty(7, 2000) })
    expect(useCart.getState().lines[0].qtyMilli).toBe(2000)
    act(() => { useCart.getState().setQty(7, 1000) })
    expect(useCart.getState().lines[0].qtyMilli).toBe(1000)
    act(() => { useCart.getState().setQty(7, 0) })
    expect(useCart.getState().lines).toHaveLength(0)
  })
})

// ---- Tab charge (v1.5.0 policy: tab for ANY customer) ----
// The only gate left is a picked customer: tab enables as soon as one is
// selected — any customer, whether or not they were picked beforehand. The
// roster loads the moment the Tab field appears (no typing needed), typing
// only narrows. No credit-limit gate, no cash-only banner — refusing someone
// is a human call at the counter, not a software stop. Store credit keeps
// its balance requirement — a completely separate tender.

describe('Tab charge — the button is never a dead end', () => {
  const customer = (over: Record<string, unknown> = {}) => ({
    id: 11, name: 'Sal', phone: '254722000111', email: '', notes: '',
    balanceCents: 0, creditLimitCents: 0, storeCreditCents: 0, loyaltyPoints: 0,
    active: true, createdAt: '', updatedAt: '', ...over,
  })

  const tabPill = () =>
    Array.from(container.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === 'Pay later')
  const chargeBtn = () =>
    Array.from(container.querySelectorAll('button')).find((b) => /Pay later ·/.test(b.textContent || ''))
  const settleSearch = async () => {
    await act(async () => { await new Promise((r) => setTimeout(r, 320)) }) // past the 250ms debounce
  }

  test('no customer picked yet: the roster is already on screen, button waits for the tap', async () => {
    useCart.setState({ lines: [line()] })
    mount(<CheckoutRail products={null} payConfig={null} onOrderPaid={() => {}} onOrderVoided={() => {}} />)
    await click(tabPill()!)

    // The roster loads with NO typing required — any customer is one tap away.
    expect(getMock).toHaveBeenCalledWith('/api/v1/customers')
    expect(chargeBtn()!.disabled).toBe(true)
    expect(container.textContent).toContain('Tap the customer to charge')
    expect(container.textContent).toContain('anyone works')
  })

  test('roster loads with no typing — tap anyone straight from it, charge enables', async () => {
    getMock.mockImplementation(async (path: string) =>
      String(path).includes('/customers') ? [customer({ creditLimitCents: 0 })] : [])
    useCart.setState({ lines: [line()] })
    mount(<CheckoutRail products={null} payConfig={null} onOrderPaid={() => {}} onOrderVoided={() => {}} />)
    await click(tabPill()!)

    // Never typed a thing — the list is there anyway; pick and charge.
    await click(Array.from(container.querySelectorAll('button')).find((b) => (b.textContent || '').includes('Sal'))!)
    const charge = chargeBtn()!
    expect(charge.disabled).toBe(false)
    expect(charge.textContent).toMatch(/Pay later · KES 550\.00/)
  })

  test('a typed name with no match points to the Customers page instead of silence', async () => {
    useCart.setState({ lines: [line()] })
    mount(<CheckoutRail products={null} payConfig={null} onOrderPaid={() => {}} onOrderVoided={() => {}} />)
    await click(tabPill()!)

    const search = container.querySelector('input[placeholder="Type a name or phone…"]') as HTMLInputElement
    typeInto(search, 'nobody-here')
    await settleSearch()

    expect(getMock).toHaveBeenCalledWith(expect.stringContaining('/api/v1/customers?search=nobody-here'))
    expect(container.textContent).toContain('No customer matches')
    expect(container.textContent).toContain('Customers page first')
    expect(chargeBtn()!.disabled).toBe(true)
  })

  test('picked customer WITHOUT a credit limit: charge enables — no gate, no cash-only banner (v1.5.0 policy)', async () => {
    getMock.mockImplementation(async (path: string) =>
      String(path).includes('/customers') ? [customer()] : [])
    useCart.setState({ lines: [line()] })
    mount(<CheckoutRail products={null} payConfig={null} onOrderPaid={() => {}} onOrderVoided={() => {}} />)
    await click(tabPill()!)

    const search = container.querySelector('input[placeholder="Type a name or phone…"]') as HTMLInputElement
    typeInto(search, 'sal')
    await settleSearch()
    // pick the first result — matched by name, NOT by a class selector (the
    // cart header's Clear button shares classes and sits earlier in the DOM)
    await click(Array.from(container.querySelectorAll('button')).find((b) => (b.textContent || '').includes('Sal'))!)

    // The old "is cash-only (no credit limit set)" trap is gone for good.
    expect(container.textContent).not.toContain('cash-only')
    expect(container.textContent).not.toContain('set a Credit limit')
    const charge = chargeBtn()!
    expect(charge.disabled).toBe(false)
    expect(charge.textContent).toMatch(/Pay later · KES 550\.00/)
  })

  test('picked customer WITH a limit: charge enables, label carries the amount; Enter picks a single match', async () => {
    getMock.mockImplementation(async (path: string) =>
      String(path).includes('/customers') ? [customer({ creditLimitCents: 50000 })] : [])
    useCart.setState({ lines: [line()] })
    mount(<CheckoutRail products={null} payConfig={null} onOrderPaid={() => {}} onOrderVoided={() => {}} />)
    await click(tabPill()!)

    const search = container.querySelector('input[placeholder="Type a name or phone…"]') as HTMLInputElement
    typeInto(search, 'sal')
    await settleSearch()
    // Enter is a shortcut for picking the first match (search box = picker)
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await new Promise((r) => setTimeout(r, 30))
    })

    // The picked customer is displayed INSIDE the search input (an input
    // value — invisible to textContent) and the charge button unlocks with
    // the amount on its label.
    expect(search.value).toMatch(/Sal · owes/)
    const charge = chargeBtn()!
    expect(charge.disabled).toBe(false)
    expect(charge.textContent).toMatch(/Pay later · KES 550\.00/)
  })
})

describe('Two-step rail — every cart line stays visible', () => {
  afterEach(unmount)
  test('cart step lists all lines with one Charge button; Edit from the payment step returns to them', () => {
    useCart.setState({ lines: [1, 2, 3, 4, 5].map((i) => line({ productId: i, name: `Item ${i}` })) })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => { root!.render(<CheckoutRail products={null} payConfig={null} onOrderPaid={() => {}} onOrderVoided={() => {}} />) })
    const removeBtns = () => container.querySelectorAll('button[aria-label$="from cart"]').length
    expect(removeBtns()).toBe(5)
    expect(container.textContent).not.toContain('Customer phone')
    const charge = [...container.querySelectorAll('button')].find((b) => /^Charge /.test(b.textContent || ''))!
    act(() => { charge.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(removeBtns()).toBe(0)
    expect(container.textContent).toContain('5 items')
    const back = container.querySelector('button[aria-label^="Back to the cart"]') as HTMLButtonElement
    act(() => { back.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    expect(removeBtns()).toBe(5)
  })
})

describe('F12 pays from the keyboard', () => {
  afterEach(unmount)
  test('F12 opens the payment step, a second F12 presses the enabled pay button', () => {
    useCart.setState({ lines: [line({ productId: 1, name: 'Item 1' })] })
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    act(() => { root!.render(<CheckoutRail products={null} payConfig={null} onOrderPaid={() => {}} onOrderVoided={() => {}} />) })
    expect(container.querySelector('[data-primary-charge]')).toBeNull()
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F12' })) })
    const pay = container.querySelector<HTMLButtonElement>('[data-primary-charge]')
    expect(pay).not.toBeNull()
    let clicked = 0
    pay!.addEventListener('click', () => { clicked++ })
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F12' })) })
    expect(clicked).toBe(pay!.disabled ? 0 : 1)
  })
})
