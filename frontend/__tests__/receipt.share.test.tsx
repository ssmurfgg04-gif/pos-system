// Receipt share — v1.6.0 manual path, v1.6.2 open-the-app flow, and
// v1.17: the receipt shows the customer's WhatsApp number (typed or fixed
// on screen) before WhatsApp opens, because most sales have no saved
// number and WhatsApp opened on no chat. Print goes to the receipt printer.
// The customer complaints behind v1.6.2: on the desktop app (WebView2) the
// v1.6.0 flow never opened the installed WhatsApp, and in a browser the
// share sheet asked "which app?" with no contact loaded. The contract now:
//   1. the gateway leg still wins for PAID orders (image queued server-side);
//   2. the image ALWAYS downloads first — WhatsApp can't receive a link;
//   3. HOST leg: POST /whatsapp-open opened=true → no browser fallback;
//   4. HOST opened=false → honest hint, no silent nothing;
//   5. HOST endpoint missing (old server / browser-only) → openWhatsAppChat
//      deep link with the customer's digits + caption;
//   6. secondary "Send image…" rides the Web Share sheet (files + caption);
//   7. stored 07… numbers normalize to 2547…;
//   8. no phone on the order → chat without a number.
// @vitest-environment jsdom
import { describe, expect, test, vi, beforeEach } from 'vitest'
import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

;(React as any).actEnvironment = true

const blobMock = vi.fn(async () => new Blob(['PNG'], { type: 'image/png' }))
// Server leg (v1.6.0): default = gateway refusal (no token on the till),
// which is the state the shop actually runs in while whapi is in review.
const apiPostMock = vi.fn(async () => { throw new Error('WhatsApp gateway not connected') })

vi.mock('../src/lib/api', () => ({
  ApiError: class ApiError extends Error {
    status: number
    constructor(status: number, message: string) { super(message); this.status = status }
  },
  blob: (p: string) => blobMock(p),
  api: { post: (path: string, body?: unknown) => apiPostMock(path, body), get: () => Promise.reject(new Error('offline in test')) },
  isDemoSync: () => false,
}))

const waChatMock = vi.fn()
vi.mock('../src/lib/whatsapp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/whatsapp')>()
  return { ...actual, openWhatsAppChat: (...a: unknown[]) => waChatMock(...a) }
})

import { ReceiptModal } from '../src/components/Receipt'

let root: Root | null = null
let container: HTMLDivElement

function mount(el: React.ReactElement) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root!.render(el)
  })
}

const order = (over: Partial<any> = {}) => ({
  id: 42,
  number: 'ORD-1042',
  status: 'PAID',
  totalCents: 55000,
  customerName: 'Amina Njeri',
  createdAt: '2026-10-29T09:00:00.000Z',
  items: [{ id: 1, productId: 1, name: 'Mug', sku: 'M1', qtyMilli: 1000, unitPriceCents: 55000, lineTotalCents: 55000 }],
  payments: [{ id: 1, method: 'mpesa', status: 'COMPLETED', amountCents: 55000, phone: '254722123456', mpesaReceipt: 'QGH7XYZ1' }],
  ...over,
})

const branding = { store_name: 'Creative Divine', app_name: 'LedgerPOS', brand_color: '#10B981', currency_symbol: 'KES' }

beforeEach(() => {
  blobMock.mockClear()
  waChatMock.mockClear()
  apiPostMock.mockClear()
  apiPostMock.mockImplementation(async () => { throw new Error('WhatsApp gateway not connected') })
  if (root) {
    act(() => root!.unmount())
    root = null
  }
  document.body.innerHTML = ''
  URL.createObjectURL = vi.fn(() => 'blob:mock') as unknown as typeof URL.createObjectURL
  URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL
})

function findBtn(text: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text))
}

describe('Receipt share via WhatsApp', () => {
  const sendBtn = () => findBtn('Send receipt on WhatsApp')
  const phoneInput = () => container.querySelector('input[inputmode="tel"]') as HTMLInputElement | null
  const typeInto = (el: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    act(() => {
      setter.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }

  test('a known number is shown before sending, and the chat opens on it', async () => {
    apiPostMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/whatsapp-open')) return { opened: true }
      throw new Error('unexpected: ' + path)
    })
    const downloadSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    mount(React.createElement(ReceiptModal, { order: order(), branding, open: true, onClose: () => {} }))
    expect(container.textContent).toContain('To 0722 123 456')
    await act(async () => {
      sendBtn()!.click()
    })
    // Image saved first (WhatsApp can't receive a file over a link)…
    expect(blobMock).toHaveBeenCalledWith('/api/v1/orders/42/receipt-image')
    expect(downloadSpy).toHaveBeenCalled()
    // …then the till opens WhatsApp on that customer's chat.
    expect(apiPostMock).toHaveBeenCalledWith('/api/v1/whatsapp-open', {
      phone: '254722123456',
      text: expect.stringContaining('Thank you for shopping with Creative Divine'),
    })
    expect(waChatMock).not.toHaveBeenCalled()
    expect(container.textContent).toContain('WhatsApp is open on 0722 123 456')
    downloadSpy.mockRestore()
  })

  test('no number on the sale: the cashier types it, and the button waits for a whole number', async () => {
    apiPostMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/whatsapp-open')) return { opened: true }
      throw new Error('unexpected: ' + path)
    })
    const downloadSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    mount(React.createElement(ReceiptModal, {
      order: order({ payments: [{ id: 1, method: 'cash', status: 'COMPLETED', amountCents: 55000 }] }),
      branding, open: true, onClose: () => {},
    }))
    expect(phoneInput()).toBeTruthy()
    expect(sendBtn()!.disabled).toBe(true)
    typeInto(phoneInput()!, '0711 222 33')
    expect(sendBtn()!.disabled).toBe(true)
    typeInto(phoneInput()!, '0711 222 333')
    expect(sendBtn()!.disabled).toBe(false)
    await act(async () => {
      sendBtn()!.click()
    })
    expect(apiPostMock).toHaveBeenCalledWith('/api/v1/whatsapp-open', expect.objectContaining({ phone: '254711222333' }))
    // v1.17.1: the typed number is kept on the sale, so it is never typed twice.
    expect(apiPostMock).toHaveBeenCalledWith('/api/v1/orders/42/receipt-phone', { phone: '254711222333' })
    downloadSpy.mockRestore()
  })

  test('v1.17.1: a number typed earlier in the sale fills the box, nothing to retype', async () => {
    apiPostMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/whatsapp-open')) return { opened: true }
      if (path.endsWith('/receipt-phone')) return { phone: '254711222333' }
      throw new Error('unexpected: ' + path)
    })
    const downloadSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    mount(React.createElement(ReceiptModal, {
      order: order({ payments: [{ id: 1, method: 'cash', status: 'COMPLETED', amountCents: 55000 }] }),
      branding, open: true, onClose: () => {}, justPaid: true, phoneHint: '0711 222 333',
    }))
    expect(phoneInput()).toBeNull()
    expect(container.textContent).toContain('To 0711 222 333')
    expect(sendBtn()!.disabled).toBe(false)
    await act(async () => {
      sendBtn()!.click()
    })
    expect(apiPostMock).toHaveBeenCalledWith('/api/v1/whatsapp-open', expect.objectContaining({ phone: '254711222333' }))
    downloadSpy.mockRestore()
  })

  test('v1.17.1: a number already on the sale is not saved again', async () => {
    apiPostMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/whatsapp-open')) return { opened: true }
      throw new Error('unexpected: ' + path)
    })
    const downloadSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    mount(React.createElement(ReceiptModal, { order: order({ customerPhone: '254722123456' }), branding, open: true, onClose: () => {} }))
    await act(async () => {
      sendBtn()!.click()
    })
    expect(apiPostMock.mock.calls.some((c) => String(c[0]).endsWith('/receipt-phone'))).toBe(false)
    downloadSpy.mockRestore()
  })

  test('a wrong number says how to type it', () => {
    mount(React.createElement(ReceiptModal, {
      order: order({ payments: [] }), branding, open: true, onClose: () => {},
    }))
    typeInto(phoneInput()!, '0812 345 678')
    expect(container.textContent).toContain('Type the whole number, like 0712 345 678.')
    expect(sendBtn()!.disabled).toBe(true)
  })

  test('HOST opened=false (no WhatsApp app on the till, or a cashier PC) → this screen opens the chat itself', async () => {
    apiPostMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/whatsapp-open')) return { opened: false }
      throw new Error('unexpected: ' + path)
    })
    const downloadSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    mount(React.createElement(ReceiptModal, { order: order(), branding, open: true, onClose: () => {} }))
    await act(async () => {
      sendBtn()!.click()
    })
    // the in-page deep link to the app's chat (anchor click), never a dead end
    const hrefs = downloadSpy.mock.contexts.map((a) => (a as HTMLAnchorElement).href)
    expect(hrefs.some((h) => h.startsWith('whatsapp://send?phone=254722123456'))).toBe(true)
    downloadSpy.mockRestore()
  })

  test('a stored 07… number normalizes to 2547… for the chat (the server rule)', async () => {
    apiPostMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/whatsapp-open')) return { opened: true }
      throw new Error('unexpected: ' + path)
    })
    const downloadSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    mount(React.createElement(ReceiptModal, {
      order: order({ payments: [{ id: 2, method: 'cash', status: 'COMPLETED', amountCents: 55000, phone: '0711 222 333' }] }),
      branding, open: true, onClose: () => {},
    }))
    await act(async () => {
      sendBtn()!.click()
    })
    expect(apiPostMock).toHaveBeenCalledWith('/api/v1/whatsapp-open', expect.objectContaining({ phone: '254711222333' }))
    downloadSpy.mockRestore()
  })

  test("Chat didn't open? opens the chat through WhatsApp's web page on the till", async () => {
    apiPostMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/whatsapp-open')) return { opened: true }
      throw new Error('unexpected: ' + path)
    })
    const downloadSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    mount(React.createElement(ReceiptModal, { order: order(), branding, open: true, onClose: () => {} }))
    await act(async () => {
      sendBtn()!.click()
    })
    await act(async () => {
      findBtn("Chat didn't open?")!.click()
    })
    expect(apiPostMock).toHaveBeenCalledWith('/api/v1/whatsapp-open', expect.objectContaining({ phone: '254722123456', web: true }))
    downloadSpy.mockRestore()
  })

  test('Print sends the receipt to the receipt printer; no printer → the print window', async () => {
    const printSpy = vi.fn()
    window.print = printSpy
    apiPostMock.mockImplementation(async (path: string) => {
      if (path.endsWith('/orders/42/print')) return { queued: true }
      throw new Error('unexpected: ' + path)
    })
    mount(React.createElement(ReceiptModal, { order: order(), branding, open: true, onClose: () => {} }))
    await act(async () => {
      findBtn('Print receipt')!.click()
    })
    expect(apiPostMock).toHaveBeenCalledWith('/api/v1/orders/42/print', undefined)
    expect(printSpy).not.toHaveBeenCalled()

    const { ApiError } = await import('../src/lib/api')
    apiPostMock.mockImplementation(async () => { throw new (ApiError as any)(409, 'No receipt printer is set up yet.') })
    await act(async () => {
      findBtn('Print receipt')!.click()
    })
    expect(printSpy).toHaveBeenCalledTimes(1)
  })

  test('the configured receipt footer rides branding; the same thank-you as paper and picture', () => {
    mount(React.createElement(ReceiptModal, {
      order: order(),
      branding: { store_name: 'Creative Divine', receipt_footer: 'Karibu tena!' } as any,
      open: true,
      onClose: () => {},
    }))
    expect(container.textContent).toContain('Karibu tena!')

    container.innerHTML = ''
    mount(React.createElement(ReceiptModal, {
      order: order(),
      branding: { store_name: 'Creative Divine' } as any,
      open: true,
      onClose: () => {},
    }))
    // v1.17: no made-up footer; the screen says what paper and the
    // WhatsApp picture say.
    expect(container.textContent).toContain('Thank you for shopping with us!')
    expect(container.textContent).not.toContain('Goods remain the property')
    expect(container.textContent).toContain('Sales receipt')
    // Reopened later (no justPaid), it never says "Change to give".
    expect(container.textContent).not.toContain('Change to give')
  })

  test('zero-tax orders show no VAT row', () => {
    mount(React.createElement(ReceiptModal, {
      order: order({ taxCents: 0, taxPercent: 0 }),
      branding: { store_name: 'Creative Divine' } as any,
      open: true,
      onClose: () => {},
    }))
    expect(container.textContent).not.toContain('VAT')
  })
})
