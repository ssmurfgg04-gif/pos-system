import { beforeEach, describe, expect, it } from 'vitest'
import { combine, compareSizes, parseChoices, shelfItems, variantFullName, variantLabel } from '../src/lib/variants'
import { errText } from '../src/lib/errors'
import { missingKeys } from '../src/lib/i18n'
import { useCart } from '../src/stores/cart'
import type { Product } from '../src/lib/api'

const p = (id: number, over: Partial<Product> = {}): Product => ({
  id, sku: `S${id}`, barcode: '', name: `P${id}`, categoryId: 1, categoryName: '', priceCents: 1000, costCents: 0,
  stockQtyMilli: 5000, trackStock: true, active: true, updatedAt: '', ...over,
})
const v = (id: number, colour: string, size: string, over: Partial<Product> = {}) =>
  p(id, { variantGroup: 'g', variantName: 'Polo', variantColour: colour, variantSize: size, name: variantFullName('Polo', size, colour), ...over })

describe('sizes and colours', () => {
  // The same table as TestVariantNames in Go.
  it('names each one like the server', () => {
    expect(variantFullName('Shoe', 'L', 'Red')).toBe('Shoe (Red, L)')
    expect(variantFullName('Shoe', '42', 'Black')).toBe('Shoe (Black, size 42)')
    expect(variantFullName('Shoe', '42', '')).toBe('Shoe (size 42)')
    expect(variantFullName('Shoe', '', 'Blue')).toBe('Shoe (Blue)')
    expect(variantLabel('', '')).toBe('')
  })

  it('puts sizes in the order a shop does', () => {
    expect(['XL', 'S', '10', 'M', '9', 'XXL', 'Free', '2XL', 'L'].sort(compareSizes)).toEqual(['S', 'M', 'L', 'XL', 'XXL', '2XL', '9', '10', 'Free'])
  })

  it('reads lists and runs of numbers', () => {
    expect(parseChoices(' S, m ,S,, Free  size', 20)).toEqual(['S', 'm', 'Free size'])
    expect(parseChoices('36-39', 20)).toEqual(['36', '37', '38', '39'])
    expect(parseChoices('45-36, 7.5', 20)).toEqual(['45-36', '7.5'])
    expect(combine(['S', 'M'], ['Red'])).toHaveLength(2)
    expect(combine([], ['Red', 'Blue'])).toEqual([{ size: '', colour: 'Red' }, { size: '', colour: 'Blue' }])
    expect(combine([], [])).toEqual([])
  })

  it('lists one line per product, where its first match is', () => {
    const all = [p(1), v(2, 'Red', 'L'), v(3, 'Red', 'S'), p(4), v(5, 'Black', 'M')]
    const shelf = shelfItems(all, all)
    expect(shelf.map((x) => x.name)).toEqual(['P1', 'Polo', 'P4'])
    expect(shelf[1].items.map((x) => x.id)).toEqual([5, 3, 2])
  })

  it('a search keeps every size to pick from, or sells the only match', () => {
    const all = [v(2, 'Red', 'L'), v(3, 'Red', 'S'), v(5, 'Black', 'M')]
    expect(shelfItems(all.slice(0, 2), all, true)[0].items).toHaveLength(3)
    const one = shelfItems([all[2]], all, true)
    expect(one[0].grouped).toBe(false)
    expect(one[0].items[0].id).toBe(5)
  })

  it('the newest rename wins while two tills disagree', () => {
    const items = [v(1, 'Red', 'S', { updatedAt: '2026-01-01' }), v(2, 'Red', 'M', { updatedAt: '2026-01-02', variantName: 'Golf shirt' })]
    expect(shelfItems(items, items)[0].name).toBe('Golf shirt')
  })

  it('says server errors plainly', () => {
    expect(errText(new Error('Red, L is there twice: invalid input'))).toBe('Red, L is there twice.')
    expect(errText(new Error('invalid input'))).toMatch(/details are missing/)
  })

  it('is complete in Swahili', () => expect(missingKeys('sw')).toEqual([]))
})

describe('changing the size in the cart', () => {
  beforeEach(() => useCart.getState().clear())
  it('swaps in place at its own price and never past the shelf', () => {
    const cart = useCart.getState()
    cart.add(v(2, 'Red', 'L'), 3000)
    cart.add(p(9))
    cart.setVariant(2, v(3, 'Red', 'S', { priceCents: 1200, stockQtyMilli: 2000 }))
    const [a, b] = useCart.getState().lines
    expect(a).toMatchObject({ productId: 3, name: 'Polo (Red, S)', unitPriceCents: 1200, qtyMilli: 2000 })
    expect(b.productId).toBe(9)
  })
  it('joins a line that is already that size, and keeps a wholesale customer on wholesale', () => {
    const cart = useCart.getState()
    cart.setPriceTier('wholesale')
    cart.add(v(2, 'Red', 'L'))
    cart.setVariant(2, v(4, 'Red', 'M', { wholesalePriceCents: 800 }))
    expect(useCart.getState().lines[0].unitPriceCents).toBe(800)
    cart.add(v(5, 'Red', 'S'))
    cart.setVariant(5, v(4, 'Red', 'M', { wholesalePriceCents: 800 }))
    expect(useCart.getState().lines).toHaveLength(1)
    expect(useCart.getState().lines[0].qtyMilli).toBe(2000)
  })
})
