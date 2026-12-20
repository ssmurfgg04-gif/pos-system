// Turns raw server error text into a sentence a shop owner can act on.
// The Go services wrap sentinel errors ("invalid state transition: ...",
// "product 12: not found") and the handlers send err.Error() as is, so the
// screens used to show developer text. Known messages map to a plain
// sentence; anything else loses its Go-style "prefix: " chain and gets a
// capital letter and a full stop.

interface Rule {
  test: RegExp
  say: string
}

// Most specific first: the first match wins.
const RULES: Rule[] = [
  // Voids
  { test: /already has a return/i, say: "This sale has a return, so it can't be voided. Use another return instead." },
  { test: /order already voided/i, say: 'This sale is already voided.' },
  { test: /order was voided, refund this payment/i, say: 'This sale was voided. Refund the payment instead of reopening the sale.' },
  // Payments
  { test: /receipt code already recorded/i, say: 'That M-Pesa code has already been used on another sale. Check the code and try again.' },
  { test: /order already paid/i, say: 'This sale is already paid.' },
  { test: /payment exceeds balance|overpayment/i, say: 'That amount is more than what is owed.' },
  { test: /nothing left to collect/i, say: 'Nothing is owed on this sale.' },
  { test: /order has no pending payment/i, say: 'This sale has no payment waiting.' },
  { test: /cannot (push stk|recheck|confirm payment) (for|on|a) (a |an )?(paid|voided)/i, say: 'This sale is already closed, so its payment cannot be checked again.' },
  { test: /an m-pesa prompt was sent to this phone moments ago/i, say: 'An M-Pesa prompt was just sent to this phone. Wait for the customer to enter their PIN, then try again.' },
  { test: /payment provider not configured/i, say: 'This payment method is not set up yet. Turn it on in Settings.' },
  { test: /not enough store credit/i, say: "The customer doesn't have enough store credit." },
  { test: /not enough loyalty points/i, say: "The customer doesn't have enough points." },
  { test: /over (their|the) credit limit|exceeds? (their |the )?credit limit/i, say: 'This would take the customer over their credit limit.' },
  { test: /credit limit cannot be negative/i, say: "The credit limit can't be below zero." },
  // Stock
  { test: /insufficient stock|short by \d+ milli/i, say: "There isn't enough stock for this. Check the count in Inventory." },
  // Shifts
  { test: /a shift is already open/i, say: 'A shift is already open for this person. Close it first.' },
  { test: /no open shift/i, say: 'There is no open shift. Open one first.' },
  { test: /shift already closed/i, say: 'This shift is already closed.' },
  // People and access
  { test: /missing permission|permission denied|no [\w.]+ permission|forbidden/i, say: "Your role doesn't allow this. Ask the shop owner or a manager." },
  { test: /a supervisor needs to approve/i, say: 'A manager needs to approve this.' },
  { test: /username.*(taken|exists)|unique constraint.*username/i, say: 'That username is already in use. Pick another one.' },
  { test: /unique constraint.*(sku|barcode)|(sku|barcode).*(taken|exists|already)/i, say: 'Another product already uses that code. Use a different one.' },
  { test: /customer is inactive/i, say: 'This customer is switched off. Turn them back on first.' },
  // Generic state + lookups
  { test: /^\s*invalid state transition\s*$/i, say: 'This can no longer be changed. Refresh the page to see its latest state.' },
  { test: /^\s*(\w+ )?not found\s*$/i, say: "This record couldn't be found. It may have been removed. Refresh the page and try again." },
  { test: /^\s*invalid input\s*$/i, say: 'Some details are missing or not valid. Check the form and try again.' },
  // Connection
  { test: /failed to fetch|networkerror|network request failed|load failed$/i, say: "Can't reach the till. Check the connection and try again." },
]

// Sentinel or wrapper prefixes the services put in front of the real reason.
const PREFIXES = [
  /^invalid state transition$/i,
  /^invalid input$/i,
  /^not found$/i,
  /^insufficient stock$/i,
  /^receipt code already recorded$/i,
  // "product 12", "batch 3", "order 41"
  /^[a-z]+(?: [a-z]+)? \d+$/i,
]

function looksLikePrefix(seg: string): boolean {
  const s = seg.trim()
  if (PREFIXES.some((re) => re.test(s))) return true
  // Short all-lowercase Go wrappers such as "create order" or "load items".
  return /^[a-z][a-z0-9_ ]*$/.test(s) && s.split(/\s+/).length <= 3
}

function sentence(s: string): string {
  let out = s.trim().replace(/\s+—\s+/g, ', ').replace(/—/g, ', ')
  if (!out) return out
  out = out.charAt(0).toUpperCase() + out.slice(1)
  if (!/[.!?)]$/.test(out)) out += '.'
  return out
}

/** Strips Go-style "prefix: " chains: "invalid state transition: campaign is ENDED" becomes "Campaign is ENDED." */
export function stripPrefixes(message: string): string {
  const parts = message.split(/:\s+/)
  while (parts.length > 1 && looksLikePrefix(parts[0])) parts.shift()
  return parts.join(': ')
}

/** A plain sentence for a raw server error message. */
export function plainError(message: string | null | undefined, fallback = 'Something went wrong. Try again.'): string {
  const raw = (message ?? '').trim()
  if (!raw) return fallback
  for (const r of RULES) if (r.test.test(raw)) return r.say
  const stripped = stripPrefixes(raw)
  if (stripped !== raw) for (const r of RULES) if (r.test.test(stripped)) return r.say
  return sentence(stripped) || fallback
}

/** plainError for a caught value (Error, ApiError or anything else). */
export function errText(e: unknown, fallback?: string): string {
  const msg = e && typeof e === 'object' && 'message' in e ? String((e as { message: unknown }).message ?? '') : typeof e === 'string' ? e : ''
  return plainError(msg, fallback)
}
