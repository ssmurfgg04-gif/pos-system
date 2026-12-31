// The LedgerPOS website address, and the message an owner can pass on to
// another shop owner. No rewards and no prices in the wording, on purpose.
// Join links are built from it too, so this is the one place the app keeps it.
// scripts/site_pages.py (DEFAULT_URL) must say the same; a test checks.
export const SITE_URL = 'https://creativeconceptspos.netlify.app'

export const SHARE_MESSAGE =
  'I use LedgerPOS in my shop. It takes M-Pesa, counts stock, remembers who owes me, ' +
  `and works when the internet is down. Have a look: ${SITE_URL}/`
