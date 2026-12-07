// receipt-share — the one decision tree that carries the branded receipt
// IMAGE to WhatsApp on every device. These tests pin the contract:
// server queue wins when it queues; the native share sheet is used when
// the browser can share FILES; everything else is the desktop hop
// (clipboard + download + whatsapp:// deep link into the installed app).
import { describe, expect, it, vi } from 'vitest'
import {
  shareReceiptWhatsapp, waMeLink, whatsappDeepLink,
  receiptPhoneDigits, receiptCaption, ShareDeps,
} from '../src/lib/receipt-share'
import type { Order } from '../src/lib/api'

// Node's Blob is global; File landed as a global later — polyfill the
// same shape for the shop-floor test boxes if it is missing.
if (typeof (globalThis as { File?: unknown }).File === 'undefined') {
  class FakeFile extends Blob {
    name: string
    constructor(parts: BlobPart[], name: string) {
      super(parts)
      this.name = name
    }
  }
  ;(globalThis as { File?: unknown }).File = FakeFile
}

const order = (over: Partial<Order> = {}): Order => ({
  id: 42,
  number: 'L-0123',
  status: 'PAID',
  customerName: 'Amina Wanjiru',
  items: [],
  payments: [{ id: 1, method: 'mpesa', status: 'COMPLETED', amountCents: 0, phone: '0712 345 678' }],
  ...over,
} as unknown as Order)

const pngBlob = (): Blob => new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' })

function deps(over: Partial<ShareDeps> = {}): ShareDeps {
  return {
    apiPost: vi.fn().mockRejectedValue(new Error('gateway off')),
    fetchImage: vi.fn().mockResolvedValue(pngBlob()),
    share: vi.fn().mockResolvedValue(undefined),
    canShareFiles: vi.fn().mockReturnValue(false),
    copyPng: vi.fn().mockResolvedValue(undefined),
    download: vi.fn(),
    openExternal: vi.fn(),
    // default = old server / browser-only: the host leg answers
    // opened:false so the in-page hop carries (v1.6.1 behaviour).
    hostOpen: vi.fn().mockResolvedValue({ opened: false }),
    isMobile: vi.fn().mockReturnValue(true),
    ...over,
  }
}

describe('receipt-share phone + link builders', () => {
  it('normalizes a stored 07… number to 2547… (wa.me needs the international form)', () => {
    expect(receiptPhoneDigits(order())).toBe('254712345678')
  })
  it('accepts an already-international 2547… and falls back to "" without a phone', () => {
    expect(receiptPhoneDigits(order({ payments: [{ id: 1, method: 'cash', status: 'COMPLETED', amountCents: 0, phone: '+254712345678' }] } as unknown as Partial<Order>))).toBe('254712345678')
    expect(receiptPhoneDigits(order({ payments: [] }))).toBe('')
  })
  it('wa.me keeps the chat on WhatsApp Web when there is no app', () => {
    expect(waMeLink('254712345678', 'Hi!')).toBe('https://wa.me/254712345678?text=Hi!')
    expect(waMeLink('', 'Hi!')).toBe('https://wa.me/?text=Hi!')
  })
  it('whatsapp:// opens the INSTALLED app straight in the chat', () => {
    expect(whatsappDeepLink('254712345678', 'Hi Amina!')).toBe('whatsapp://send?phone=254712345678&text=Hi%20Amina!')
    expect(whatsappDeepLink('', 'x')).toBe('whatsapp://send?text=x')
  })
  it('caption greets the customer by first name with the store name', () => {
    const c = receiptCaption(order(), 'Duka Kubwa')
    expect(c.startsWith('Hi Amina!')).toBe(true)
    expect(c).toContain('Duka Kubwa')
  })
})

describe('v1.12 cashier PC: the customer chat opens with the contact', () => {
  it('uses the customer record number when the sale has no payment phone (cash to a saved customer)', () => {
    expect(receiptPhoneDigits(order({ payments: [], customerPhone: '254700111222' } as Partial<Order>))).toBe('254700111222')
  })
  it('on a PC with the number known, the Windows share sheet is skipped (it drops the contact)', async () => {
    const d = deps({ canShareFiles: vi.fn().mockReturnValue(true), isMobile: vi.fn().mockReturnValue(false) })
    const r = await shareReceiptWhatsapp(order(), 'Duka', d)
    expect(d.share).not.toHaveBeenCalled()
    expect(r.kind).toBe('app-opened')
    expect((d.openExternal as ReturnType<typeof vi.fn>).mock.calls[0][0]).toContain('phone=254712345678')
  })
  it('on a PC with NO number, the share sheet is still the way', async () => {
    const d = deps({ canShareFiles: vi.fn().mockReturnValue(true), isMobile: vi.fn().mockReturnValue(false) })
    const r = await shareReceiptWhatsapp(order({ payments: [] }), 'Duka', d)
    expect(r.kind).toBe('shared')
  })
})

describe('receipt-share decision tree', () => {
  it('v1.13 save & send: a known number never goes to the server queue — the chat opens', async () => {
    const apiPost = vi.fn().mockResolvedValue({ queued: true, phone: '254712345678' })
    const d = deps({ apiPost, canShareFiles: vi.fn().mockReturnValue(true), isMobile: () => true })
    const r = await shareReceiptWhatsapp(order(), 'Duka', d)
    expect(apiPost).not.toHaveBeenCalled()
    expect(d.share).not.toHaveBeenCalled()
    expect(r.kind).toBe('app-opened')
    expect(d.download).toHaveBeenCalledTimes(1)
    expect(d.openExternal).toHaveBeenCalledTimes(1)
  })

  it('no number + browser can share FILES → native share sheet carries image + caption', async () => {
    const d = deps({ canShareFiles: vi.fn().mockReturnValue(true) })
    const r = await shareReceiptWhatsapp(order({ payments: [], customerPhone: '' } as Partial<Order>), 'Duka', d)
    expect(r.kind).toBe('shared')
    expect(d.share).toHaveBeenCalledTimes(1)
    const call = (d.share as ReturnType<typeof vi.fn>).mock.calls[0][0] as { files: File[]; text: string }
    expect(call.files).toHaveLength(1)
    expect(call.files[0].name).toBe('receipt-L-0123.png')
    expect(call.files[0].type).toBe('image/png')
    expect(call.text).toContain('Duka')
    expect(d.download).not.toHaveBeenCalled()
    expect(d.openExternal).not.toHaveBeenCalled()
  })

  it('no file share (desktop PC) → clipboard + download + whatsapp:// opens the APP', async () => {
    const d = deps()
    const r = await shareReceiptWhatsapp(order(), 'Duka', d)
    expect(r.kind).toBe('app-opened')
    expect(r.clipboardOk).toBe(true)
    expect(d.copyPng).toHaveBeenCalledTimes(1)
    expect(d.download).toHaveBeenCalledTimes(1)
    expect((d.download as ReturnType<typeof vi.fn>).mock.calls[0][1]).toBe('receipt-L-0123.png')
    expect(d.openExternal).toHaveBeenCalledWith("whatsapp://send?phone=254712345678&text=Hi%20Amina!%20Thank%20you%20for%20shopping%20with%20Duka%20%E2%80%94%20we're%20glad%20you%20chose%20us.")
  })

  it('v1.6.2 host leg: the Go host opens the app → no in-page hop fires', async () => {
    const d = deps({ hostOpen: vi.fn().mockResolvedValue({ opened: true }) })
    const r = await shareReceiptWhatsapp(order(), 'Duka', d)
    expect(r.kind).toBe('app-opened')
    expect(r.hostOpened).toBe(true)
    expect((d.hostOpen as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe('254712345678')
    expect(d.openExternal).not.toHaveBeenCalled()
  })

  it('v1.6.2 host missing (old server / browser-only) → the v1.6.1 hop carries', async () => {
    const d = deps({ hostOpen: vi.fn().mockRejectedValue(new Error('404')) })
    const r = await shareReceiptWhatsapp(order(), 'Duka', d)
    expect(r.kind).toBe('app-opened')
    expect(r.hostOpened).toBe(false)
    expect(d.openExternal).toHaveBeenCalledTimes(1)
  })

  it('v1.6.2 host says not installed (opened:false) → hop still tries, result is honest', async () => {
    const d = deps({ hostOpen: vi.fn().mockResolvedValue({ opened: false }) })
    const r = await shareReceiptWhatsapp(order(), 'Duka', d)
    expect(r.hostOpened).toBe(false)
    expect(d.openExternal).toHaveBeenCalledTimes(1)
  })

  it('clipboard blocked → still opens the app; the downloaded PNG is the attach path', async () => {
    const d = deps({ copyPng: vi.fn().mockRejectedValue(new Error('not focused')) })
    const r = await shareReceiptWhatsapp(order(), 'Duka', d)
    expect(r.kind).toBe('app-opened')
    expect(r.clipboardOk).toBe(false)
    expect(d.openExternal).toHaveBeenCalledTimes(1)
    expect(d.download).toHaveBeenCalledTimes(1)
  })

  it('cashier cancels the share sheet → nothing more opens (that is normal)', async () => {
    const d = deps({
      canShareFiles: vi.fn().mockReturnValue(true),
      share: vi.fn().mockRejectedValue(new DOMException('user cancelled', 'AbortError')),
    })
    const r = await shareReceiptWhatsapp(order({ payments: [], customerPhone: '' } as Partial<Order>), 'Duka', d)
    expect(r.kind).toBe('cancelled')
    expect(d.download).not.toHaveBeenCalled()
    expect(d.openExternal).not.toHaveBeenCalled()
  })

  it('non-PAID orders never touch the server leg either', async () => {
    const apiPost = vi.fn().mockResolvedValue({ queued: true, phone: '254712345678' })
    const d = deps({ apiPost })
    await shareReceiptWhatsapp(order({ status: 'PENDING' }), 'Duka', d)
    expect(apiPost).not.toHaveBeenCalled()
  })
})

describe('android app leg', () => {
  it('sends the image straight to the customer chat when a number is known', async () => {
    const androidShare = vi.fn().mockResolvedValue(true)
    const d = deps({ androidShare })
    const r = await shareReceiptWhatsapp(order(), 'Duka', d)
    expect(r.kind).toBe('app-opened')
    expect(androidShare).toHaveBeenCalledWith(expect.any(Blob), expect.any(String), expect.any(String), '254712345678')
    expect(d.openExternal).not.toHaveBeenCalled()
  })
  it('falls back to the normal path when the bridge fails', async () => {
    const d = deps({ androidShare: vi.fn().mockRejectedValue(new Error('no whatsapp')) })
    const r = await shareReceiptWhatsapp(order(), 'Duka', d)
    expect(r.kind).toBe('app-opened')
    expect(d.openExternal).toHaveBeenCalledTimes(1)
  })
})
