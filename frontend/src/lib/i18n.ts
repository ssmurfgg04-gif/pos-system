// Tiny i18n layer: English + Kiswahili for the cashier-facing screens
// (sell, pay, receipt, offline bar, closing the day). No dependency — a
// flat dictionary and a zustand store; ~2 KB. English is the source text
// and the fallback for any key a language lacks.
//
// Swahili is everyday Kenyan shop Swahili ("Lipa", "Jumla", "Chenji",
// "Funga siku"), not a word-for-word translation. M-Pesa, KES and product
// names stay as they are.

import { create } from 'zustand'

export type Lang = 'en' | 'sw'
export const LANGS: { code: Lang; label: string }[] = [
  { code: 'en', label: 'English' },
  { code: 'sw', label: 'Kiswahili' },
]

const en = {
  // navigation
  'nav.sell': 'Sell',
  'nav.salesToday': 'Sales today',
  'nav.stock': 'Stock',
  'nav.more': 'More',
  'nav.menu': 'Menu',
  // offline bar
  'offline.title': 'Offline',
  'offline.waiting': '{n} sales waiting to send',
  'offline.waiting1': '1 sale waiting to send',
  'offline.none': 'Sales are saved on this device',
  'offline.sending': 'Back online, sending {n} sales…',
  'offline.attention': '{n} need attention',
  'offline.view': 'View',
  'offline.sendNow': 'Send now',
  'queue.title': 'Sales saved on this device',
  'queue.empty': 'Nothing waiting. Every sale has been sent.',
  'queue.attentionHelp': 'These sales could not be saved online. The money was taken, so they are kept here. Check the reason, then send again or remove.',
  'queue.waitingHelp': 'These will send by themselves when the internet is back.',
  'queue.sendAgain': 'Send again',
  'queue.remove': 'Remove',
  'queue.removeTitle': 'Remove this sale for good?',
  'queue.removeConfirm': 'Only do this if it was entered again by hand. It will not be in your sales.',
  'queue.mpesaCode': 'M-Pesa code {code}',
  'queue.cash': 'Cash',
  'queue.retrying': 'Trying again ({n})',
  'queue.close': 'Close',
  // cart + sell
  'cart.title': 'Cart',
  'cart.empty': 'Cart is empty',
  'cart.emptyHint': 'Tap products or scan',
  'cart.total': 'Total',
  'cart.items': '{n} items',
  'cart.charge': 'Charge',
  'cart.clear': 'Clear',
  'cart.remove': 'Remove {name}',
  'cart.less': 'One less {name}',
  'cart.more': 'One more {name}',
  'cart.back': 'Back to cart',
  // v1.17: the rest of the Sell and pay screens
  'cart.currentSale': 'Current sale',
  'cart.edit': 'Change',
  'cart.subtotal': 'Subtotal',
  'cart.count1': '1 item',
  'cart.countN': '{n} items',
  'cart.parked': '{n} parked',
  'cart.vatIncl': 'Includes VAT {pct}%',
  'cart.vat': 'VAT {pct}%',
  'cart.vatMixedIncl': 'VAT included (mixed rates)',
  'cart.vatMixed': 'VAT (mixed rates)',
  'sell.all': 'All',
  'sell.allProducts': 'All products',
  'sell.products': 'Products',
  'sell.sortFeatured': 'Featured',
  'sell.sortName': 'Name, A to Z',
  'sell.sortPriceUp': 'Price, low to high',
  'sell.sortPriceDown': 'Price, high to low',
  // v1.19 sizes and colours
  'variant.size': 'Size',
  'variant.colour': 'Colour',
  'variant.plain': 'Plain',
  'variant.oneSize': 'One size',
  'variant.out': 'Out of stock',
  'variant.left': '{n} left',
  'variant.inCart': '{n} in cart',
  'variant.choose': '{n} choices',
  'variant.from': 'from {price}',
  'pay.required': '(required)',
  'pay.name': 'Name',
  'pay.walkIn': 'Walk-in',
  'pay.email': 'Email',
  'pay.emailHint': '(optional, for the receipt)',
  'pay.buyerPin': "Customer's KRA PIN",
  'pay.buyerPinHint': '(optional, printed on the invoice)',
  'pay.popupHelp': "An M-Pesa pop-up shows on the customer's phone. Ask them to enter their M-Pesa PIN.",
  'pay.payTill': 'The customer pays to {where} (Account: the sale number). Then you type the M-Pesa code from their SMS.',
  'pay.payTillMissing': "Ask the customer to pay your shop's till, then type the M-Pesa code from their SMS. The till number isn't saved yet: the owner can add it in Settings, Payments.",
  'pay.needsInternet': 'No internet. {what} needs the internet.',
  'receipt.title': 'Sales receipt',
  'receipt.thanks': 'Thank you for shopping with us!',
  'receipt.changeToGive': 'Change to give',
  'receipt.printReceipt': 'Print receipt',
  'receipt.printOther': 'Print on another printer',
  // pay
  'pay.howPaying': 'How is the customer paying?',
  'pay.cash': 'Cash',
  'pay.mpesa': 'M-Pesa',
  'pay.tab': 'Pay later',
  'pay.credit': 'Store credit',
  'pay.split': 'Two ways',
  'pay.moreOptions': 'More (name, email, discount)',
  'pay.lessOptions': 'Hide extra details',
  'pay.phone': 'Customer phone',
  'pay.received': 'Cash received',
  'pay.change': 'Change',
  'pay.short': 'Short by {amount}',
  'pay.sendPrompt': 'Send M-Pesa request · {amount}',
  'pay.takeCash': 'Take cash · {amount}',
  'pay.offlineMpesaTitle': 'No internet: enter the M-Pesa code',
  'pay.offlineMpesaHelp': 'Ask the customer to pay to the shop till or paybill number, then type the code from their SMS. The sale is saved now and the code is checked when the internet is back.',
  'pay.mpesaCode': 'M-Pesa code (10 letters/numbers)',
  'pay.mpesaCodeBad': 'An M-Pesa code has 10 letters and numbers, like SJK1ABC2DE.',
  'pay.saveOfflineMpesa': 'Save sale · {amount}',
  'pay.savedOffline': 'Sale saved on this device',
  'pay.savedOfflineBody': 'It will send by itself when the internet is back.',
  'pay.savedOfflineMpesa': 'Code saved, it will be checked when online.',
  'pay.waiting': 'Waiting for the customer to pay…',
  'pay.checkAgain': 'Check again',
  'pay.enterCode': 'Enter M-Pesa code instead',
  'pay.noInternet': 'No internet. Take cash or type the M-Pesa code. The sale is saved on this device.',
  'pay.failed': 'The sale did not go through. Check the details and try again.',
  // receipt
  'receipt.paid': 'Paid',
  'receipt.newSale': 'New sale',
  'receipt.whatsapp': 'Share on WhatsApp',
  'receipt.print': 'Print',
  // shift close
  'shift.startCash': 'Cash in drawer at start',
  'shift.countNow': 'Count the cash now',
  'shift.short': 'Short by {amount}',
  'shift.over': 'Over by {amount}',
  'shift.exact': 'Cash matches',
  'shift.todaySoFar': 'Today so far',
  'shift.closeDay': 'Close the day',
  'shift.dayClosed': 'Day closed',
  'shift.offlineWarn': 'You are offline. The day will close on this device and send when the internet is back.',
  // settings
  'settings.language': 'Language',
  // check M-Pesa codes (owner)
  'mc.title': 'Check M-Pesa codes',
  'mc.sub': 'Codes typed by hand at the till, checked against your M-Pesa statement.',
  'mc.import': 'Import M-Pesa statement',
  'mc.importHelp': 'Log in to your M-Pesa business account online, download your statement as an Excel or CSV file and choose it here. A PDF statement cannot be read, so download Excel or CSV.',
  'mc.importing': 'Reading statement…',
  'mc.imported': '{n} payments read, {new} new.',
  'mc.allGood': 'Every typed code matches the statement.',
  'mc.noCodes': 'No M-Pesa codes have been typed by hand yet.',
  'mc.problems': 'Codes that do not check out',
  'mc.waiting': 'Waiting for a statement',
  'mc.byCashier': 'By cashier',
  'mc.cashier': 'Cashier',
  'mc.codes': 'Codes',
  'mc.ok': 'OK',
  'mc.bad': 'Problems',
  'mc.atRisk': 'Money at risk',
  'mc.sale': 'Sale',
  'mc.code': 'Code',
  'mc.amount': 'Sale amount',
  'mc.when': 'When',
  'mc.statementSays': 'Statement says',
  'mc.notOnStatement': 'Not on statement',
  'mc.status.matched': 'Matches',
  'mc.status.amount_mismatch': 'Wrong amount',
  'mc.status.wrong_time': 'Old or wrong date',
  'mc.status.already_used': 'Used for another sale',
  'mc.status.not_found': 'Code not found',
  'mc.status.pending': 'Not checked yet',
  'mc.lastImport': 'Last statement: {from} to {to}',
  'mc.noImport': 'No statement imported yet.',
}

export type MsgKey = keyof typeof en

const sw: Partial<Record<MsgKey, string>> = {
  'nav.sell': 'Uza',
  'nav.salesToday': 'Mauzo ya leo',
  'nav.stock': 'Bidhaa',
  'nav.more': 'Zaidi',
  'nav.menu': 'Menyu',
  'offline.title': 'Hakuna mtandao',
  'offline.waiting': 'Mauzo {n} yanasubiri kutumwa',
  'offline.waiting1': 'Mauzo 1 yanasubiri kutumwa',
  'offline.none': 'Mauzo yanahifadhiwa kwenye kifaa hiki',
  'offline.sending': 'Mtandao umerudi, tunatuma mauzo {n}…',
  'offline.attention': '{n} yanahitaji kuangaliwa',
  'offline.view': 'Angalia',
  'offline.sendNow': 'Tuma sasa',
  'queue.title': 'Mauzo yaliyo kwenye kifaa hiki',
  'queue.empty': 'Hakuna kinachosubiri. Mauzo yote yametumwa.',
  'queue.attentionHelp': 'Mauzo haya hayakuweza kuhifadhiwa mtandaoni. Pesa ilishalipwa, kwa hiyo yamehifadhiwa hapa. Angalia sababu, kisha tuma tena au ondoa.',
  'queue.waitingHelp': 'Haya yatatumwa yenyewe mtandao ukirudi.',
  'queue.sendAgain': 'Tuma tena',
  'queue.remove': 'Ondoa',
  'queue.removeTitle': 'Uondoe mauzo haya kabisa?',
  'queue.removeConfirm': 'Fanya hivi tu kama uliyaingiza tena kwa mkono. Hayataonekana kwenye mauzo yako.',
  'queue.mpesaCode': 'Namba ya M-Pesa {code}',
  'queue.cash': 'Pesa taslimu',
  'queue.retrying': 'Inajaribu tena ({n})',
  'queue.close': 'Funga',
  'cart.title': 'Kikapu',
  'cart.empty': 'Kikapu ni tupu',
  'cart.emptyHint': 'Gusa bidhaa au skani',
  'cart.total': 'Jumla',
  'cart.items': 'Vitu {n}',
  'cart.charge': 'Lipisha',
  'cart.clear': 'Futa',
  'cart.remove': 'Ondoa {name}',
  'cart.less': 'Punguza {name}',
  'cart.more': 'Ongeza {name}',
  'cart.back': 'Rudi kwa kikapu',
  'cart.currentSale': 'Mauzo ya sasa',
  'cart.edit': 'Badilisha',
  'cart.subtotal': 'Jumla ndogo',
  'cart.count1': 'Kitu 1',
  'cart.countN': 'Vitu {n}',
  'cart.parked': '{n} zimewekwa kando',
  'cart.vatIncl': 'Pamoja na VAT {pct}%',
  'cart.vat': 'VAT {pct}%',
  'cart.vatMixedIncl': 'Pamoja na VAT (viwango tofauti)',
  'cart.vatMixed': 'VAT (viwango tofauti)',
  'sell.all': 'Zote',
  'sell.allProducts': 'Bidhaa zote',
  'sell.products': 'Bidhaa',
  'sell.sortFeatured': 'Zinazopendwa',
  'sell.sortName': 'Jina, A hadi Z',
  'sell.sortPriceUp': 'Bei, chini hadi juu',
  'sell.sortPriceDown': 'Bei, juu hadi chini',
  'variant.size': 'Saizi',
  'variant.colour': 'Rangi',
  'variant.plain': 'Kawaida',
  'variant.oneSize': 'Saizi moja',
  'variant.out': 'Imeisha',
  'variant.left': 'Zimebaki {n}',
  'variant.inCart': '{n} kwenye kikapu',
  'variant.choose': 'Aina {n}',
  'variant.from': 'kuanzia {price}',
  'pay.required': '(lazima)',
  'pay.name': 'Jina',
  'pay.walkIn': 'Mteja wa kupita',
  'pay.email': 'Barua pepe',
  'pay.emailHint': '(si lazima, kwa risiti)',
  'pay.buyerPin': 'PIN ya KRA ya mteja',
  'pay.buyerPinHint': '(si lazima, itachapishwa kwenye ankara)',
  'pay.popupHelp': 'Ujumbe wa M-Pesa utatokea kwenye simu ya mteja. Mwambie aweke PIN yake ya M-Pesa.',
  'pay.payTill': 'Mteja analipa kwa {where} (Akaunti: namba ya mauzo). Kisha andika namba ya M-Pesa iliyo kwenye SMS yake.',
  'pay.payTillMissing': 'Mwambie mteja alipe kwa till ya duka, kisha andika namba ya M-Pesa iliyo kwenye SMS yake. Namba ya till bado haijahifadhiwa: mwenye duka anaweza kuiongeza kwenye Mipangilio, Malipo.',
  'pay.needsInternet': 'Hakuna mtandao. {what} inahitaji mtandao.',
  'receipt.title': 'Risiti ya mauzo',
  'receipt.thanks': 'Asante kwa kununua kwetu!',
  'receipt.changeToGive': 'Chenji ya kumpa',
  'receipt.printReceipt': 'Chapisha risiti',
  'receipt.printOther': 'Chapisha kwa printa nyingine',
  'pay.howPaying': 'Mteja analipa vipi?',
  'pay.cash': 'Pesa taslimu',
  'pay.mpesa': 'M-Pesa',
  'pay.tab': 'Lipa baadaye',
  'pay.credit': 'Salio la duka',
  'pay.split': 'Njia mbili',
  'pay.moreOptions': 'Zaidi (jina, barua pepe, punguzo)',
  'pay.lessOptions': 'Ficha maelezo ya ziada',
  'pay.phone': 'Simu ya mteja',
  'pay.received': 'Pesa uliyopokea',
  'pay.change': 'Chenji',
  'pay.short': 'Imepungua {amount}',
  'pay.sendPrompt': 'Tuma ombi la M-Pesa · {amount}',
  'pay.takeCash': 'Pokea pesa · {amount}',
  'pay.offlineMpesaTitle': 'Hakuna mtandao: weka namba ya M-Pesa',
  'pay.offlineMpesaHelp': 'Mwambie mteja alipe kwa namba ya till au paybill ya duka, kisha andika namba iliyo kwenye SMS yake. Mauzo yanahifadhiwa sasa na namba itakaguliwa mtandao ukirudi.',
  'pay.mpesaCode': 'Namba ya M-Pesa (herufi/nambari 10)',
  'pay.mpesaCodeBad': 'Namba ya M-Pesa ina herufi na nambari 10, mfano SJK1ABC2DE.',
  'pay.saveOfflineMpesa': 'Hifadhi mauzo · {amount}',
  'pay.savedOffline': 'Mauzo yamehifadhiwa kwenye kifaa hiki',
  'pay.savedOfflineBody': 'Yatatumwa yenyewe mtandao ukirudi.',
  'pay.savedOfflineMpesa': 'Namba imehifadhiwa, itakaguliwa mtandao ukirudi.',
  'pay.waiting': 'Tunasubiri mteja alipe…',
  'pay.checkAgain': 'Angalia tena',
  'pay.enterCode': 'Weka namba ya M-Pesa badala yake',
  'pay.noInternet': 'Hakuna mtandao. Pokea pesa taslimu au weka namba ya M-Pesa, mauzo yamehifadhiwa kwenye kifaa hiki.',
  'pay.failed': 'Mauzo hayajapita. Angalia maelezo kisha jaribu tena.',
  'receipt.paid': 'Imelipwa',
  'receipt.newSale': 'Mauzo mapya',
  'receipt.whatsapp': 'Tuma kwa WhatsApp',
  'receipt.print': 'Chapisha',
  'shift.startCash': 'Pesa kwenye droo mwanzoni',
  'shift.countNow': 'Hesabu pesa sasa',
  'shift.short': 'Imepungua {amount}',
  'shift.over': 'Imezidi {amount}',
  'shift.exact': 'Pesa iko sawa',
  'shift.todaySoFar': 'Leo hadi sasa',
  'shift.closeDay': 'Funga siku',
  'shift.dayClosed': 'Siku imefungwa',
  'shift.offlineWarn': 'Hakuna mtandao. Siku itafungwa kwenye kifaa hiki na kutumwa mtandao ukirudi.',
  'settings.language': 'Lugha',
  'mc.title': 'Kagua namba za M-Pesa',
  'mc.sub': 'Namba zilizoandikwa kwa mkono kaunta, zikilinganishwa na taarifa yako ya M-Pesa.',
  'mc.import': 'Leta taarifa ya M-Pesa',
  'mc.importHelp': 'Ingia kwenye akaunti yako ya biashara ya M-Pesa mtandaoni, pakua taarifa yako kama faili ya Excel au CSV kisha ichague hapa. Taarifa ya PDF haiwezi kusomwa, kwa hiyo pakua Excel au CSV.',
  'mc.importing': 'Inasoma taarifa…',
  'mc.imported': 'Malipo {n} yamesomwa, {new} mapya.',
  'mc.allGood': 'Namba zote zilizoandikwa ziko sawa na taarifa.',
  'mc.noCodes': 'Bado hakuna namba ya M-Pesa iliyoandikwa kwa mkono.',
  'mc.problems': 'Namba zisizo sawa',
  'mc.waiting': 'Zinasubiri taarifa',
  'mc.byCashier': 'Kwa kila keshia',
  'mc.cashier': 'Keshia',
  'mc.codes': 'Namba',
  'mc.ok': 'Sawa',
  'mc.bad': 'Shida',
  'mc.atRisk': 'Pesa hatarini',
  'mc.sale': 'Mauzo',
  'mc.code': 'Namba',
  'mc.amount': 'Kiasi cha mauzo',
  'mc.when': 'Lini',
  'mc.statementSays': 'Taarifa inasema',
  'mc.notOnStatement': 'Haipo kwenye taarifa',
  'mc.status.matched': 'Iko sawa',
  'mc.status.amount_mismatch': 'Kiasi si sahihi',
  'mc.status.wrong_time': 'Namba ya zamani au tarehe tofauti',
  'mc.status.already_used': 'Imetumika kwa mauzo mengine',
  'mc.status.not_found': 'Namba haipatikani',
  'mc.status.pending': 'Bado haijakaguliwa',
  'mc.lastImport': 'Taarifa ya mwisho: {from} hadi {to}',
  'mc.noImport': 'Bado hakuna taarifa iliyoletwa.',
}

const DICTS: Record<Lang, Partial<Record<MsgKey, string>>> = { en, sw }
const LS_KEY = 'pos-lang'

function initialLang(): Lang {
  try {
    const v = localStorage.getItem(LS_KEY)
    if (v === 'en' || v === 'sw') return v
  } catch { /* storage unavailable */ }
  return 'en'
}

interface LangState {
  lang: Lang
  setLang: (l: Lang) => void
}

export const useLang = create<LangState>((set) => ({
  lang: initialLang(),
  setLang: (lang) => {
    try { localStorage.setItem(LS_KEY, lang) } catch { /* ignore */ }
    try { document.documentElement.lang = lang } catch { /* ignore */ }
    set({ lang })
  },
}))

export type Vars = Record<string, string | number>

export function translate(lang: Lang, key: MsgKey, vars?: Vars): string {
  let s = DICTS[lang][key] ?? en[key] ?? key
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v))
  return s
}

/** Non-hook access (toasts, callbacks). */
export function t(key: MsgKey, vars?: Vars): string {
  return translate(useLang.getState().lang, key, vars)
}

/** Hook: re-renders when the language changes. */
export function useT(): (key: MsgKey, vars?: Vars) => string {
  const lang = useLang((s) => s.lang)
  return (key, vars) => translate(lang, key, vars)
}

/** Every key a language is missing (tests keep Swahili complete). */
export function missingKeys(lang: Lang): MsgKey[] {
  return (Object.keys(en) as MsgKey[]).filter((k) => DICTS[lang][k] === undefined)
}
