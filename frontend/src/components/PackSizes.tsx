// PackSizes — v1.15 packs and pieces: the pack sizes of one product, set
// up from the product editor. Stock stays in the product's own unit; a
// pack is another way to sell or buy it (a crate of 24, a 50 kg bale).
import { useEffect, useState } from 'react'
import { api, Product, ProductUnit } from '../lib/api'
import { centsToAmount } from '../lib/money'
import { fmtQty, parseQtyInput, unitLabel } from '../lib/qty'
import { packError } from '../lib/packs'
import { toast } from '../stores/toasts'
import { Button, Field, Input, MoneyInput } from './ui'
import { Trash2 } from 'lucide-react'
import { errText } from '../lib/errors'

export function PackSizes({ product }: { product: Product }) {
  const [units, setUnits] = useState<ProductUnit[] | null>(null)
  const [name, setName] = useState('')
  const [holds, setHolds] = useState('')
  const [barcode, setBarcode] = useState('')
  const [price, setPrice] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = () =>
    api.get<ProductUnit[]>(`/api/v1/products/${product.id}/units`)
      .then((u) => setUnits(Array.isArray(u) ? u : []))
      .catch(() => setUnits([]))
  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product.id])

  const add = async () => {
    const factor = parseQtyInput(holds) ?? 0
    const problem = packError(factor, product.allowFraction, name)
    if (problem) {
      setError(problem)
      return
    }
    setBusy(true)
    setError('')
    try {
      await api.post(`/api/v1/products/${product.id}/units`, { name: name.trim(), factorMilli: factor, barcode: barcode.trim(), priceCents: price })
      setName('')
      setHolds('')
      setBarcode('')
      setPrice(0)
      await load()
      toast.success('Pack size added')
    } catch (e: any) {
      setError(errText(e, 'Could not add the pack size'))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (u: ProductUnit) => {
    try {
      await api.del(`/api/v1/product-units/${u.id}`)
      await load()
    } catch (e: any) {
      toast.error('Could not remove the pack size', e?.message)
    }
  }

  const base = unitLabel(product.unit)
  return (
    <div className="sm:col-span-2 border-t border-line pt-3 space-y-2">
      <p className="text-sm font-semibold text-ink">Pack sizes</p>
      <p className="text-xs text-ink-subtle">
        Sell or buy this product by the crate, carton or bale. Stock is still counted in {base}s, and a pack sale takes
        the right number off the shelf.
      </p>
      {units && units.length > 0 && (
        <ul className="space-y-1">
          {units.map((u) => (
            <li key={u.id} className="flex items-center justify-between gap-2 text-sm border border-line rounded-input px-2 py-1">
              <span className="text-ink">
                <b>{u.name}</b> = {fmtQty(u.factorMilli)} {base}
                {u.barcode ? `, barcode ${u.barcode}` : ''}
              </span>
              <span className="flex items-center gap-2">
                <span className="tabular text-ink-muted">{u.priceCents > 0 ? centsToAmount(u.priceCents) : 'Buying only'}</span>
                <button type="button" aria-label={`Remove ${u.name}`} onClick={() => remove(u)} className="w-11 h-11 md:w-7 md:h-7 flex items-center justify-center rounded-input hover:bg-danger-bg text-ink-subtle hover:text-danger-text">
                  <Trash2 size={14} aria-hidden />
                </button>
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 items-end">
        <Field label="Pack name">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Crate" maxLength={40} />
        </Field>
        <Field label={`Holds (${base})`}>
          <Input value={holds} onChange={(e) => setHolds(e.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" placeholder="24" />
        </Field>
        <Field label="Pack barcode" hint="Optional">
          <Input value={barcode} onChange={(e) => setBarcode(e.target.value)} maxLength={64} />
        </Field>
        <Field label="Pack price" hint="0 = buying only">
          <MoneyInput value={price} onCents={setPrice} />
        </Field>
      </div>
      {error && <p role="alert" className="text-danger-text text-sm font-semibold">{error}</p>}
      <Button size="sm" onClick={add} disabled={busy}>Add pack size</Button>
    </div>
  )
}
