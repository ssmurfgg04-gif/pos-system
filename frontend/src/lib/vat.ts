// v1.17: VAT choices in plain words. The letters are KRA's tax types
// (eTIMS), stored on each product as etimsTaxType; '' = the shop default.
// How much VAT each one charges is decided on the server (vatFor):
//   B = the shop's VAT rate (16% in Kenya), E = 8%, A / C / D = none.
// A shop that switches VAT off charges none on anything.

export interface VatChoice {
  code: string
  label: string
  hint: string
}

export const VAT_CHOICES: VatChoice[] = [
  { code: 'B', label: 'Standard VAT', hint: 'Most goods. Charged at the shop rate, 16% in Kenya.' },
  { code: 'C', label: 'Zero-rated (0%)', hint: 'Goods KRA lists as zero-rated. No VAT is charged, but they count as taxable sales.' },
  { code: 'A', label: 'Exempt (no VAT)', hint: 'Goods KRA lists as exempt, like some foods, medicines and farm inputs.' },
  { code: 'D', label: 'Not part of VAT', hint: 'Items outside VAT, or every item when the shop is not VAT registered.' },
  { code: 'E', label: '8% (old fuel rate)', hint: 'KRA stopped using this rate in 2023. Only for items still set to it.' },
]

export function vatChoice(code: string | undefined | null): VatChoice | undefined {
  return VAT_CHOICES.find((c) => c.code === (code || '').toUpperCase())
}

/** The label of a product's VAT, with the rate the shop charges now. */
export function vatLabel(code: string | undefined | null, shopPct: number, shopDefault: string): string {
  const eff = (code || '').toUpperCase() || shopDefault || (shopPct > 0 ? 'B' : 'D')
  if (shopPct <= 0) return 'No VAT (the shop has VAT off)'
  const c = vatChoice(eff)
  if (!c) return 'Standard VAT'
  if (c.code === 'B') return `Standard VAT (${trimPct(shopPct)}%)`
  return c.label
}

export function trimPct(n: number): string {
  return String(Math.round(n * 100) / 100)
}
