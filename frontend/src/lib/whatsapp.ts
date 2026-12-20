// whatsapp.ts — v1.6.2: ONE way to open a WhatsApp chat from the POS.
//
// The customer complaints that drove this (v1.6.0 behaviour):
//   • on the desktop app the share button "didn't open" anything — the UI
//     runs in a WebView2 shell where window.open('wa.me') and custom-protocol
//     navigation go nowhere (v1.6.0 fell back to WhatsApp Web in a tab);
//   • in a browser, navigator.share({files}) popped the OS "which app?"
//     sheet and the contact never loaded.
// The fix is shared: the receipt screen and the order-detail contact modal
// both open the chat to a NUMBER. In the desktop app the Go host does it
// (POST /api/v1/whatsapp-open → WhatsApp Desktop opens with the chat
// preloaded); in a browser this helper deep-links whatsapp:// first — the
// installed app picks it up with the contact loaded — and only falls back
// to wa.me (WhatsApp Web / the mobile app) when nothing took focus.

/** "0711 222 333" / "711222333" / "+254711222333" / "+254 0711…" →
 *  "254711222333". Numbers from other countries keep their digits. */
export function waDigits(raw: string): string {
  let d = (raw || '').replace(/\D/g, '')
  if (d.startsWith('00')) d = d.slice(2) // 00254… international prefix
  if (d.startsWith('2540')) d = '254' + d.slice(4) // +254 0712… typed with the trunk 0
  if (d.startsWith('0')) d = '254' + d.slice(1)
  else if ((d.startsWith('7') || d.startsWith('1')) && d.length === 9) d = '254' + d
  return d
}

/** True when the digits are a number WhatsApp can open a chat with: a
 *  full Kenyan mobile (2547… or 2541…, 12 digits), or another country's
 *  number in international form (8 to 15 digits). */
export function waValid(digits: string): boolean {
  if (!/^\d+$/.test(digits || '')) return false
  if (digits.startsWith('254')) return /^254(7|1)\d{8}$/.test(digits)
  return digits.length >= 8 && digits.length <= 15 && !digits.startsWith('0')
}

/** How a cashier reads the number back: 254712345678 → "0712 345 678". */
export function waDisplay(digits: string): string {
  const m = /^254(\d{3})(\d{3})(\d{3})$/.exec(digits || '')
  if (m) return `0${m[1]} ${m[2]} ${m[3]}`
  return digits ? `+${digits}` : ''
}

/** Click-to-chat URL: WhatsApp Web on a desktop browser, the app on mobile. */
export function waChatUrl(digits: string, text: string): string {
  const q = text ? `?text=${encodeURIComponent(text)}` : ''
  return digits ? `https://wa.me/${digits}${q}` : `https://wa.me/${q}`
}

/** The installed-app scheme — WhatsApp Desktop registers whatsapp://, the
 *  Android/iOS apps answer it too. Contact rides `phone`, caption `text`. */
export function waAppDeepLink(digits: string, text: string): string {
  const q: string[] = []
  if (digits) q.push(`phone=${digits}`)
  if (text) q.push(`text=${encodeURIComponent(text)}`)
  return `whatsapp://send${q.length ? `?${q.join('&')}` : ''}`
}

export interface WaOpenDeps {
  navigate?: (url: string) => void
  open?: (url: string) => void
  delayMs?: number
  /** true when something took focus away — the app opened, no fallback. */
  appOpened?: () => boolean
}

/**
 * Open the customer's WhatsApp chat with the caption typed in. Deep-links
 * the installed app first; falls back to wa.me only if the OS never handed
 * off to an app (no WhatsApp installed / user dismissed the OS prompt).
 */
export function openWhatsAppChat(digits: string, text: string, deps: WaOpenDeps = {}): void {
  const navigate = deps.navigate ?? ((url: string) => { window.location.href = url })
  const open = deps.open ?? ((url: string) => { window.open(url, '_blank', 'noopener') })
  const delay = deps.delayMs ?? 2200
  const appOpened = deps.appOpened ?? (() => !document.hasFocus() || document.visibilityState === 'hidden')
  // 1) the installed app first — contact preloaded, no share sheet.
  navigate(waAppDeepLink(digits, text))
  // 2) nothing picked it up → WhatsApp Web (desktop) or the app (mobile).
  // Bare global (not window.setTimeout): the host test env is plain Node.
  setTimeout(() => {
    if (appOpened()) return
    open(waChatUrl(digits, text))
  }, delay)
}

/**
 * v1.17: open the customer's chat from anywhere in the app, on every kind
 * of till. Android app: the native bridge opens WhatsApp straight on the
 * number. Desktop app (WebView2, where page links to whatsapp:// go
 * nowhere): the till itself opens WhatsApp Desktop on the chat. Browser:
 * the deep link, then WhatsApp Web.
 */
export async function openCustomerChat(rawPhone: string, text: string): Promise<'android' | 'app' | 'browser'> {
  const digits = waDigits(rawPhone)
  const { isAndroidApp, LedgerTill } = await import('./androidTill')
  if (isAndroidApp()) {
    try {
      await LedgerTill.share({ text, phone: digits })
      return 'android'
    } catch { /* fall through */ }
  }
  try {
    const { api } = await import('./api')
    const r = await api.post<{ opened: boolean }>('/api/v1/whatsapp-open', { phone: digits, text })
    if (r?.opened) return 'app'
  } catch { /* browser-only or older server */ }
  openWhatsAppChat(digits, text)
  return 'browser'
}
