// VariantBuilder — v1.19: the owner picks sizes and colours and types how
// many of each are on the shelf. Used by "New product" and by "Add sizes
// or colours" on a product that exists.
import { useEffect, useMemo, useState } from 'react'
import { api, Product } from '../lib/api'
import { errText } from '../lib/errors'
import { parseQtyInput } from '../lib/qty'
import { combine, compareSizes, distinct, parseChoices, sharedName, variantKey, variantLabel, type VariantDraft } from '../lib/variants'
import { askConfirm } from '../stores/dialogs'
import { toast } from '../stores/toasts'
import { Button, Field, Input, Modal, MoneyInput, Spinner } from './ui'
import { Plus, X } from 'lucide-react'

export interface VariantRow {
  size: string
  colour: string
  stockQtyMilli: number
  barcode: string
  /** null = the same price as the product. */
  priceCents: number | null
}

interface Cell { stock: string; barcode: string; price: number }
const EMPTY: Cell = { stock: '', barcode: '', price: 0 }

const SIZE_SETS = [
  { label: 'S to XXL', values: ['S', 'M', 'L', 'XL', 'XXL'] },
  { label: 'Shoes 36 to 45', values: parseChoices('36-45', 20) },
  { label: 'Children 2 to 12', values: ['2', '4', '6', '8', '10', '12'] },
]
const COLOUR_SET = ['Black', 'White', 'Red', 'Blue', 'Green', 'Grey', 'Brown', 'Pink']

function ChoiceBox({ label, hint, placeholder, max, values, onChange, children }: {
  label: string
  hint: string
  placeholder: string
  max: number
  values: string[]
  onChange: (v: string[]) => void
  children: React.ReactNode
}) {
  const [text, setText] = useState('')
  const add = () => {
    const more = parseChoices(text, max)
    if (more.length) onChange(distinct([...values, ...more]))
    setText('')
  }
  return (
    <div className="space-y-2">
      <div className="flex gap-2 items-end">
        <div className="flex-1 min-w-0">
          <Field label={label}>
            <Input
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add() } }}
              onBlur={add}
              placeholder={placeholder}
            />
          </Field>
        </div>
        <Button size="sm" variant="secondary" className="min-h-11" onClick={add} aria-label={`Add to ${label.toLowerCase()}`}>
          <Plus size={14} strokeWidth={2.5} aria-hidden />
          Add
        </Button>
      </div>
      <p className="text-xs text-ink-subtle">{hint}</p>
      <div className="flex flex-wrap gap-1.5">{children}</div>
      {values.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" aria-label={`Chosen ${label.toLowerCase()}`}>
          {values.map((v) => (
            <li key={v}>
              <button
                type="button"
                onClick={() => onChange(values.filter((x) => x !== v))}
                aria-label={`Take out ${v}`}
                className="min-h-9 pl-3 pr-2 rounded-pill bg-brand-soft text-brand text-sm font-semibold inline-flex items-center gap-1 hover:bg-danger-bg hover:text-danger-text"
              >
                {v}
                <X size={13} strokeWidth={2.75} aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

const quickCls = 'min-h-9 px-3 rounded-pill border border-line-strong bg-surface text-sm text-ink-muted hover:text-ink hover:border-brand'

export function VariantBuilder({ priceCents, trackStock, existing = [], onRows }: {
  /** The product's price, shown where a size has no price of its own. */
  priceCents: number
  trackStock: boolean
  /** Sizes/colours the product already has: never offered twice. */
  existing?: VariantDraft[]
  /** The rows to save, or a sentence saying what is still wrong. */
  onRows: (rows: VariantRow[], problem: string | null) => void
}) {
  const [sizes, setSizes] = useState(() => distinct(existing.map((v) => v.size).filter(Boolean)).sort(compareSizes))
  const [colours, setColours] = useState(() => distinct(existing.map((v) => v.colour).filter(Boolean)))
  // Gaps the shop already has (no XL in red) start left out, so adding
  // green doesn't also add a red XL nobody asked for.
  const [skipped, setSkipped] = useState<Set<string>>(() => {
    const have = new Set(existing.map((v) => variantKey(v.size, v.colour)))
    return new Set(combine(sizes, colours).map((v) => variantKey(v.size, v.colour)).filter((k) => !have.has(k)))
  })
  const [cells, setCells] = useState<Record<string, Cell>>({})
  const [all, setAll] = useState('')

  const have = useMemo(() => new Set(existing.map((v) => variantKey(v.size, v.colour))), [existing])
  // Nothing chosen on one side: go by what the product already comes in,
  // so adding sizes to a black shirt makes black ones.
  const fresh = useMemo(() => {
    if (sizes.length === 0 && colours.length === 0) return []
    const own = (pick: (v: VariantDraft) => string) => distinct(existing.map(pick).filter(Boolean))
    return combine(sizes.length ? sizes : own((v) => v.size), colours.length ? colours : own((v) => v.colour))
      .filter((v) => !have.has(variantKey(v.size, v.colour)))
  }, [sizes, colours, have, existing])
  const rows = fresh.filter((v) => !skipped.has(variantKey(v.size, v.colour)))
  const left = fresh.filter((v) => skipped.has(variantKey(v.size, v.colour)))

  const edit = (k: string, patch: Partial<Cell>) => setCells((c) => ({ ...c, [k]: { ...EMPTY, ...c[k], ...patch } }))
  const stockOf = (text: string): number | null => (text.trim() === '' || Number(text) === 0 ? 0 : parseQtyInput(text))

  useEffect(() => {
    let problem: string | null = rows.length === 0 ? 'Add at least one size or colour.' : null
    const out = rows.map((v) => {
      const c = cells[variantKey(v.size, v.colour)] ?? EMPTY
      const stock = stockOf(c.stock)
      if (stock === null || stock % 1000 !== 0) problem = `Type a whole number in stock for ${variantLabel(v.size, v.colour)}.`
      return { ...v, stockQtyMilli: stock ?? 0, barcode: c.barcode.trim(), priceCents: c.price > 0 ? c.price : null }
    })
    if (rows.length > 200) problem = 'That is more than 200 sizes and colours. Take some out.'
    onRows(out, problem)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fresh, skipped, cells])

  return (
    <div className="space-y-4" data-testid="variant-builder">
      <div className="grid sm:grid-cols-2 gap-4">
        <ChoiceBox label="Sizes" placeholder="S, M, L or 36-45" hint="Type them with a comma between, or tap a set." max={20} values={sizes} onChange={setSizes}>
          {SIZE_SETS.map((s) => (
            <button key={s.label} type="button" className={quickCls} onClick={() => setSizes(distinct([...sizes, ...s.values]))}>{s.label}</button>
          ))}
        </ChoiceBox>
        <ChoiceBox label="Colours" placeholder="Black, White" hint="Leave empty if it comes in one colour." max={30} values={colours} onChange={setColours}>
          {COLOUR_SET.filter((c) => !colours.some((x) => x.toLowerCase() === c.toLowerCase())).map((c) => (
            <button key={c} type="button" className={quickCls} onClick={() => setColours([...colours, c])}>{c}</button>
          ))}
        </ChoiceBox>
      </div>

      {rows.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-end justify-between gap-2">
            <p className="text-sm font-semibold text-ink">{existing.length ? `${rows.length} to add` : `${rows.length} sizes and colours`}</p>
            {trackStock && rows.length > 1 && (
              <div className="flex items-center gap-2">
                <div className="w-20">
                  <Input
                    value={all}
                    onChange={(e) => setAll(e.target.value.replace(/\D/g, ''))}
                    inputMode="numeric"
                    placeholder="10"
                    aria-label="Same stock for all"
                    className="tabular"
                  />
                </div>
                <Button size="sm" variant="secondary" className="whitespace-nowrap min-h-11" disabled={all === ''} onClick={() => rows.forEach((v) => edit(variantKey(v.size, v.colour), { stock: all }))}>
                  Same stock for all
                </Button>
              </div>
            )}
          </div>
          <ul className="border border-line rounded-input divide-y divide-line">
            {rows.map((v) => {
              const k = variantKey(v.size, v.colour)
              const c = cells[k] ?? EMPTY
              const label = variantLabel(v.size, v.colour)
              return (
                <li key={k} className="p-2 grid grid-cols-[1fr_auto] sm:grid-cols-[minmax(0,1.2fr)_5rem_minmax(0,1fr)_minmax(0,1.2fr)_auto] gap-2 items-center">
                  <span className="text-sm font-semibold text-ink break-words">{label}</span>
                  {trackStock ? (
                    <div className="w-20 sm:w-full"><Input value={c.stock} onChange={(e) => edit(k, { stock: e.target.value.replace(/\D/g, '') })} inputMode="numeric" placeholder="Stock" aria-label={`Stock of ${label}`} className="tabular" /></div>
                  ) : <span />}
                  <div className="col-span-2 sm:col-span-1" title={priceCents > 0 ? 'Leave empty to use the product price' : undefined}>
                    <MoneyInput value={c.price} onCents={(n) => edit(k, { price: n })} placeholder="Same price" aria-label={`Price of ${label}`} />
                  </div>
                  <Input value={c.barcode} onChange={(e) => edit(k, { barcode: e.target.value })} maxLength={64} placeholder="Barcode (optional)" aria-label={`Barcode of ${label}`} />
                  <button
                    type="button"
                    onClick={() => setSkipped((s) => new Set(s).add(k))}
                    aria-label={`Leave out ${label}`}
                    title="We don't stock this one"
                    className="w-11 h-11 sm:w-8 sm:h-8 flex items-center justify-center rounded-input text-ink-subtle hover:bg-danger-bg hover:text-danger-text"
                  >
                    <X size={15} strokeWidth={2.5} aria-hidden />
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      )}
      {left.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-ink-subtle">Left out, tap to add:</span>
          {left.map((v) => {
            const k = variantKey(v.size, v.colour)
            return (
              <button key={k} type="button" className={quickCls} onClick={() => setSkipped((s) => { const n = new Set(s); n.delete(k); return n })}>
                {variantLabel(v.size, v.colour)}
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

/** Asks before typed sizes and stock are thrown away. Escape reaches this
 *  window and the question at once, so a second ask waits for the first. */
let asking = false
export async function mayLeave(rows: VariantRow[]): Promise<boolean> {
  if (rows.length === 0) return true
  if (asking) return false
  asking = true
  try {
    return await askConfirm({ title: 'Leave without saving?', body: "The sizes and colours you typed won't be kept.", confirmLabel: 'Leave', danger: true })
  } finally {
    setTimeout(() => { asking = false }, 0)
  }
}

/** "Add sizes or colours" on a product that exists. */
export function AddVariantsModal({ product, siblings, onClose, onSaved }: {
  product: Product
  /** Every row of its group, archived ones too ([product] when ungrouped). */
  siblings: Product[]
  onClose: () => void
  onSaved: () => void
}) {
  const grouped = !!product.variantGroup
  const [ownSize, setOwnSize] = useState('')
  const [ownColour, setOwnColour] = useState('')
  const [rows, setRows] = useState<VariantRow[]>([])
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const existing = useMemo<VariantDraft[]>(
    () => grouped
      ? siblings.map((p) => ({ size: p.variantSize ?? '', colour: p.variantColour ?? '' }))
      : ownSize.trim() || ownColour.trim() ? [{ size: ownSize.trim(), colour: ownColour.trim() }] : [],
    [grouped, siblings, ownSize, ownColour],
  )
  const needOwn = !grouped && existing.length === 0
  const name = grouped ? sharedName(siblings) : product.name

  const close = async () => { if (await mayLeave(rows)) onClose() }
  const save = async () => {
    setError('')
    if (needOwn) { setError('First say which size or colour the one you already have is.'); return }
    if (problem) { setError(problem); return }
    setBusy(true)
    try {
      await api.post(`/api/v1/products/${product.id}/variants`, { ownSize: ownSize.trim(), ownColour: ownColour.trim(), variants: rows })
      toast.success('Sizes and colours added', name)
      onSaved()
      onClose()
    } catch (e: any) {
      setError(errText(e, 'Could not add the sizes and colours'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open onClose={close} title={`Sizes and colours, ${name}`} size="lg" footer={
      <>
        <Button variant="ghost" onClick={close}>Cancel</Button>
        <Button variant="primary" onClick={save} disabled={busy || rows.length === 0}>
          {busy ? <Spinner className="border-t-brand-ink" /> : 'Save sizes and colours'}
        </Button>
      </>
    }>
      <div className="space-y-4">
        {!grouped && (
          <div className="border border-line rounded-input p-3 space-y-2 bg-surface-muted">
            <p className="text-sm font-semibold text-ink">Which one do you already have?</p>
            <p className="text-xs text-ink-subtle">The stock, barcode and past sales of {product.name} stay with this size or colour.</p>
            <div className="grid grid-cols-2 gap-2">
              <Field label="Its size"><Input value={ownSize} onChange={(e) => setOwnSize(e.target.value)} maxLength={20} placeholder="M" /></Field>
              <Field label="Its colour"><Input value={ownColour} onChange={(e) => setOwnColour(e.target.value)} maxLength={30} placeholder="Black" /></Field>
            </div>
          </div>
        )}
        <VariantBuilder
          priceCents={product.priceCents}
          trackStock={product.trackStock}
          existing={existing}
          onRows={(r, p) => { setRows(r); setProblem(p) }}
        />
        {error && <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p>}
      </div>
    </Modal>
  )
}
