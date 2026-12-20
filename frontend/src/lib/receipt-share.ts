// receipt-share — ONE decision tree that gets the branded receipt IMAGE
// to the customer on WhatsApp from any device (v1.6.1).
//
// The cashier presses Share and the legs are tried in order:
//
//  1. SERVER (PAID order + gateway token): the backend queues the branded
//     image to the customer's number — nothing to touch. The button is an
//     honest RESEND for "I didn't get it".
//  2. NATIVE SHARE: navigator.share with files — Android Chrome/WebView
//     and Windows 11 with the Store WhatsApp app open the OS share sheet
//     and the image + thank-you travel together.
//  3. DESKTOP APP: copy the PNG to the clipboard, download it as a
//     backup, then navigate whatsapp://send?phone=…&text=… — the
//     installed WhatsApp desktop app jumps into the customer's chat with
//     the caption typed; the cashier presses Ctrl+V then Enter and the
//     picture is on its way. (WebView2/Edge show an "Open WhatsApp?"
//     dialog the first time — tick "Always allow".)
//  4. BROWSER CHAT: wa.me click-to-chat opens WhatsApp Web with the
//     caption typed; the downloaded PNG is one drag away.
//
// The UI layer renders the result (button label, toast, fallback link) —
// this module stays headless so it is unit-testable.

import { isAndroidApp, LedgerTill } from './androidTill'
import { Order, api, blob } from './api'
import { waDigits } from './whatsapp'

export interface ReceiptShareResult {
  kind: 'queued' | 'shared' | 'app-opened' | 'chat-opened' | 'cancelled'
  /** Normalized international digits of the customer ('' if none). */
  phone: string
  /** Desktop leg: the image is on the clipboard, ready for Ctrl+V. */
  clipboardOk: boolean
  /** v1.6.2: the Go host opened the installed app itself (true) or the
   *  in-page deep-link hop carried it (false). */
  hostOpened: boolean
  /** wa.me click-to-chat URL shown in the UI as the fallback hop. */
  waWebUrl: string
}

export interface ShareDeps {
  apiPost: (path: string, body: unknown) => Promise<{ queued: boolean; phone: string }>
  fetchImage: () => Promise<Blob>
  share: (data: { files: File[]; text: string }) => Promise<void>
  canShareFiles: (file: File) => boolean
  copyPng: (b: Blob) => Promise<void>
  download: (b: Blob, name: string) => void
  openExternal: (href: string) => void
  /** Android app only: send the image to this number's WhatsApp chat. */
  androidShare?: (png: Blob, filename: string, caption: string, digits: string) => Promise<boolean>
  /** v1.6.2: ask the Go host to open the installed WhatsApp app with
   *  the chat preloaded (the reliable WebView2 path — the host process
   *  runs the OS opener itself). Resolves {opened:false} on an old
   *  server / browser-only box / WhatsApp missing. */
  hostOpen: (phone: string, text: string) => Promise<{ opened: boolean }>
  /** v1.12: phone/tablet (the share sheet is the way to attach the image
   *  there); on a PC the share sheet loses the contact, so a known number
   *  goes straight to the customer's chat. */
  isMobile: () => boolean
}

const IMG_NAME = (order: Order) => `receipt-${order.number}.png`

export function receiptCaption(order: Order, store: string): string {
  const first = (order.customerName || '').trim().split(/\s+/)[0]
  const base = `Thank you for shopping with ${store}. We're glad you chose us.`
  return first ? `Hi ${first}! ${base}` : base
}

/** wa.me needs the full international form (2547…). A stored 07… number
 *  produced an invalid click-to-chat link — normalize exactly like the
 *  server does for automatic sends (services/whatsapp.go). */
export function receiptPhoneDigits(order: Order): string {
  // v1.12: the server resolves the number (customer record first, then the
  // payer leg) — a cash sale to a saved customer has no payment phone, and
  // the chat used to open with no contact.
  const p = (order.payments ?? []).find((x) => (x.phone || '').replace(/\D/g, '').length >= 9)
  return waDigits(order.customerPhone || p?.phone || '')
}

export function waMeLink(digits: string, caption: string): string {
  return digits
    ? `https://wa.me/${digits}?text=${encodeURIComponent(caption)}`
    : `https://wa.me/?text=${encodeURIComponent(caption)}`
}

export function whatsappDeepLink(digits: string, caption: string): string {
  return digits
    ? `whatsapp://send?phone=${digits}&text=${encodeURIComponent(caption)}`
    : `whatsapp://send?text=${encodeURIComponent(caption)}`
}

function defaultDeps(order: Order): ShareDeps {
  // Lazy lookup: the test env (node) has no navigator — tests inject
  // every dep, so the closure body below must never run there.
  const nav = () => navigator as Navigator & {
    canShare?: (d: ShareData) => boolean
    share?: (d: ShareData) => Promise<void>
  }
  return {
    apiPost: (path, body) => api.post<{ queued: boolean; phone: string }>(path, body),
    fetchImage: () => blob(`/api/v1/orders/${order.id}/receipt-image`),
    share: (d) => nav().share!(d),
    canShareFiles: (file) => {
      const n = nav()
      // Runtime guard (some browsers lack share) — typeof keeps TS honest.
      return typeof n.share === 'function' && !!n.canShare?.({ files: [file] })
    },
    copyPng: async (b) => {
      if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
        throw new Error('clipboard images unsupported')
      }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': b })])
    },
    download: (b, name) => {
      const url = URL.createObjectURL(b)
      const a = document.createElement('a')
      a.href = url
      a.download = name
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 8000)
    },
    // Anchor-click navigation: the reliable way to hand a custom
    // protocol (whatsapp://) to the OS from a page — Chromium fires the
    // registered handler without navigating the tab away.
    androidShare: isAndroidApp()
      ? async (png, filename, caption, digits) => {
          const data = await blobToBase64(png)
          await LedgerTill.share({ data, mime: 'image/png', filename, text: caption, phone: digits })
          return true
        }
      : undefined,
    openExternal: (href) => {
      const a = document.createElement('a')
      a.href = href
      document.body.appendChild(a)
      a.click()
      a.remove()
    },
    // v1.6.2: the HOST leg. A non-2xx (endpoint missing on an old
    // server) resolves {opened:false} so the caller falls back to the
    // in-page hop — the decision tree never throws on it.
    isMobile: () => /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || ''),
    hostOpen: async (phone, text) => {
      try {
        return await api.post<{ opened: boolean }>('/api/v1/whatsapp-open', { phone, text })
      } catch {
        return { opened: false }
      }
    },
  }
}

export async function shareReceiptWhatsapp(
  order: Order,
  store: string,
  overrides?: Partial<ShareDeps>,
  opts: { phone?: string } = {},
): Promise<ReceiptShareResult> {
  const d: ShareDeps = { ...defaultDeps(order), ...overrides }
  const caption = receiptCaption(order, store)
  // v1.17: the number the cashier confirmed or typed on screen wins. Most
  // sales have no saved number, and WhatsApp then opened on no chat.
  const digits = opts.phone !== undefined ? waDigits(opts.phone) : receiptPhoneDigits(order)
  const waWeb = waMeLink(digits, caption)
  const base = { phone: digits, clipboardOk: false, hostOpened: false, waWebUrl: waWeb }

  // v1.13 SAVE & SEND: the button always opens WhatsApp on the
  // customer's number. The old server-queue leg answered "queued" and
  // opened nothing, and the share sheet lost the contact — both gone
  // whenever a number is known.
  const b = await d.fetchImage()

  // Leg 1 — ANDROID APP with a known number: the native bridge hands the
  // image straight to that customer's WhatsApp chat (jid extra), so the
  // cashier only taps Send. Falls through on any failure.
  if (digits && d.androidShare) {
    try {
      if (await d.androidShare(b, IMG_NAME(order), caption, digits)) {
        return { ...base, kind: 'app-opened' }
      }
    } catch {
      /* fall through to the generic legs */
    }
  }

  // Leg 2 — native share sheet (Android, Windows 11 + Store WhatsApp).
  // On a PC with the customer's number known, skip it: Windows' sheet
  // opens WhatsApp without the contact (the cashier then had to search).
  const file = new File([b], IMG_NAME(order), { type: 'image/png' })
  if (!digits && d.canShareFiles(file)) {
    try {
      await d.share({ files: [file], text: caption })
      return { ...base, kind: 'shared' }
    } catch (e) {
      // The cashier cancelling the share sheet is normal, not an error —
      // but stop there instead of surprising them with more windows.
      if (e instanceof DOMException && e.name === 'AbortError') {
        return { ...base, kind: 'cancelled' }
      }
      /* fall through to the desktop leg */
    }
  }

  // Leg 3 — DESKTOP APP: clipboard + download backup, then the chat is
  // opened with the contact preloaded. v1.6.2: the GO HOST is asked
  // first (POST /api/v1/whatsapp-open — the host process runs the OS
  // opener on whatsapp://send?phone=&text=; the reliable path inside
  // the WebView2 shell, no "Open WhatsApp?" prompt). When the host is
  // not there / refuses (old server, browser-only box, WhatsApp
  // missing) the v1.6.1 in-page hop carries it: anchor deep link into
  // the installed app's chat.
  let clipboardOk = false
  try {
    await d.copyPng(b)
    clipboardOk = true
  } catch {
    /* clipboard blocked (focus/permissions) — the downloaded file below
       is the attach path. */
  }
  try {
    d.download(b, IMG_NAME(order))
  } catch {
    /* a blocked download must not kill the chat hop */
  }
  let hostOpened = false
  try {
    const r = await d.hostOpen(digits, caption)
    hostOpened = !!r?.opened
  } catch {
    /* the host leg must never kill the hop */
  }
  if (!hostOpened) {
    d.openExternal(whatsappDeepLink(digits, caption))
  }
  return { ...base, kind: 'app-opened', clipboardOk, hostOpened }
}

/** v1.17: "Chat didn't open?" — open the customer's chat through
 *  WhatsApp's own web page (wa.me), which then offers WhatsApp Desktop or
 *  WhatsApp Web. On the till the host opens it in the default browser,
 *  because the app window can't open a browser tab itself. */
export async function openChatInBrowser(digits: string, caption: string): Promise<void> {
  try {
    const r = await api.post<{ opened: boolean }>('/api/v1/whatsapp-open', { phone: digits, text: caption, web: true })
    if (r?.opened) return
  } catch { /* browser-only box: open it here */ }
  window.open(waMeLink(digits, caption), '_blank', 'noopener')
}

function blobToBase64(b: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ''))
    r.onerror = () => reject(r.error)
    r.readAsDataURL(b)
  })
}
