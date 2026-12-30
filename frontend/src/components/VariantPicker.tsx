// VariantPicker — v1.19: the till asks "which size, which colour?" after a
// tap on a product that comes in several. Pick a colour, tap a size, sold.
// With only sizes (or only colours) it is a single tap.
import { useState } from 'react'
import { Product } from '../lib/api'
import { formatMoneyCompact } from '../lib/money'
import { fmtQty } from '../lib/qty'
import { useT } from '../lib/i18n'
import { lowStockAt } from '../lib/stock'
import { distinct, isOut, labelOf, priceRange, type ShelfItem } from '../lib/variants'
import { Modal } from './ui'

export function VariantPicker({ item, cartQty, onPick, onClose }: {
  item: ShelfItem
  /** Milli already in the cart, per product id. */
  cartQty: (productId: number) => number
  onPick: (p: Product) => void
  onClose: () => void
}) {
  const tr = useT()
  const colours = distinct(item.items.map((p) => p.variantColour ?? ''))
  const hasSizes = item.items.some((p) => p.variantSize)
  const twoSteps = hasSizes && colours.length > 1
  const inColour = (c: string) => item.items.filter((p) => (p.variantColour ?? '').toLowerCase() === c.toLowerCase())
  const [colour, setColour] = useState(() => colours.find((c) => inColour(c).some((p) => !isOut(p))) ?? colours[0])
  const shown = twoSteps ? inColour(colour) : item.items
  const [low, high] = priceRange(item.items)

  return (
    <Modal open onClose={onClose} title={item.name} size="md">
      <div className="space-y-4" data-testid="variant-picker">
        {twoSteps && (
          <div>
            <p className="text-sm font-semibold text-ink-muted mb-1.5">{tr('variant.colour')}</p>
            <div className="flex flex-wrap gap-2" role="group" aria-label={tr('variant.colour')}>
              {colours.map((c) => (
                <button
                  key={c || '-'}
                  type="button"
                  aria-pressed={c === colour}
                  onClick={() => setColour(c)}
                  className={`min-h-11 px-4 rounded-pill border text-sm font-semibold ${
                    c === colour ? 'bg-brand border-brand text-white' : 'bg-surface border-line-strong text-ink hover:border-brand'
                  } ${inColour(c).every(isOut) ? 'opacity-60' : ''}`}
                >
                  {c || tr('variant.plain')}
                </button>
              ))}
            </div>
          </div>
        )}
        <div>
          <p className="text-sm font-semibold text-ink-muted mb-1.5">{hasSizes ? tr('variant.size') : tr('variant.colour')}</p>
          <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
            {shown.map((p) => {
              const out = isOut(p)
              const qty = cartQty(p.id)
              const capped = p.trackStock && qty + 1000 > p.stockQtyMilli
              const label = twoSteps ? p.variantSize || tr('variant.oneSize') : labelOf(p)
              return (
                <button
                  key={p.id}
                  type="button"
                  disabled={out || capped}
                  onClick={() => onPick(p)}
                  aria-label={out ? `${p.name}, ${tr('variant.out')}` : `Add ${p.name} to cart`}
                  className={`min-h-16 px-2 py-2 rounded-input border text-center flex flex-col items-center justify-center gap-0.5 ${
                    out || capped ? 'border-line bg-surface-muted opacity-60 cursor-not-allowed' : qty > 0 ? 'border-brand bg-brand-soft/40 hover:bg-brand-soft' : 'border-line-strong bg-surface hover:border-brand'
                  }`}
                >
                  <span className="text-base font-bold text-ink leading-tight break-words max-w-full">{label}</span>
                  {low !== high && <span className="text-sm text-ink tabular">{formatMoneyCompact(p.priceCents)}</span>}
                  {out ? (
                    <span className="text-xs font-semibold text-danger-text">{tr('variant.out')}</span>
                  ) : p.trackStock ? (
                    <span className={`text-xs tabular ${p.stockQtyMilli <= lowStockAt(p) * 1000 ? 'text-pending-text' : 'text-ink-muted'}`}>
                      {tr('variant.left', { n: fmtQty(p.stockQtyMilli) })}
                    </span>
                  ) : null}
                  {qty > 0 && <span className="text-xs font-semibold text-brand tabular">{tr('variant.inCart', { n: fmtQty(qty) })}</span>}
                </button>
              )
            })}
          </div>
        </div>
      </div>
    </Modal>
  )
}
