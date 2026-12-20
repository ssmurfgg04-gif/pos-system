// How the shop is named on screen. A fresh install seeds the store name
// "My Store" and the app name "Point of Sale"; neither is the shop's real
// name, so screens treat them as unset and fall back to the LedgerPOS
// wordmark instead of showing a made-up name.

const PLACEHOLDER_STORE_NAMES = new Set(['my store', 'point of sale'])

/** The shop's own name, or '' while it is still the install default. */
export function shopName(b: { store_name?: string | null } | null | undefined): string {
  const n = (b?.store_name ?? '').trim()
  return n && !PLACEHOLDER_STORE_NAMES.has(n.toLowerCase()) ? n : ''
}

/** "Wanjiku Kamau" -> "Wanjiku"; a bare username stays as it is. */
export function firstName(name: string | null | undefined): string {
  return (name ?? '').trim().split(/\s+/)[0] ?? ''
}

/** "Wanjiku Kamau" -> "WK", "admin" -> "AD". */
export function initials(name: string | null | undefined): string {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return ''
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}

// ---- First sign-in on this device ----
// The greeting says "Welcome" the first time someone signs in on this
// till and "Welcome back" after that. The server doesn't keep a last
// sign-in time, so the till remembers who has signed in here before.

const SEEN_KEY = 'ledgerpos_signed_in_users'

interface KV { getItem(k: string): string | null; setItem(k: string, v: string): void }

function store(): KV | null {
  try { return typeof localStorage !== 'undefined' ? localStorage : null } catch { return null }
}

/** Greeting for a successful sign-in; records the user as seen on this device.
 *  A user who must still change the seeded password is always new. */
export function signInGreeting(
  user: { id: number; mustRotate?: boolean; shopId?: string },
  kv: KV | null = store(),
): 'Welcome' | 'Welcome back' {
  const key = `${user.shopId ?? ''}:${user.id}`
  let seen: string[] = []
  try { seen = JSON.parse(kv?.getItem(SEEN_KEY) ?? '[]') } catch { seen = [] }
  if (!Array.isArray(seen)) seen = []
  const before = seen.includes(key)
  if (!before) {
    try { kv?.setItem(SEEN_KEY, JSON.stringify([...seen, key].slice(-200))) } catch { /* storage full or off */ }
  }
  return before && !user.mustRotate ? 'Welcome back' : 'Welcome'
}
