// InvoicePhoto — v1.19: add stock by photographing a supplier's invoice.
//
//   1. photo   take or choose up to 4 photos (or go straight to typing)
//   2. review  every line as read, matched to the shop's products; the owner
//              fixes what is wrong and says yes to anything the till is not
//              sure of. NOTHING is saved until "Add to stock" is pressed.
//   3. done    what went in
//
// The rules (what matches, what needs a look, the cost sums) live in
// lib/invoice.ts; the server checks everything again.

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  api, ApiError, Category, InvoiceReading, InvoiceStockInput, Product, ProductUnit, PurchaseOrder, Supplier, SupplierItemName,
} from '../lib/api'
import {
  blankDraft, costFromTotal, defaultVatSave, Draft, draftFrom, lineMath, lineState, matchLine, matchSupplier, rematch, totalsAgree, VatSave,
} from '../lib/invoice'
import { errText } from '../lib/errors'
import { formatMoneyCompact, parseToCents } from '../lib/money'
import { fmtQty, unitLabel, UNITS } from '../lib/qty'
import { normalizeInvoicePhoto, PHOTO_ACCEPT } from '../lib/photo'
import { readOnDevice } from '../lib/invoiceReader'
import { fmtDate } from '../lib/when'
import { newClientUuid } from '../offline/queue'
import { useAuth } from '../stores/auth'
import { useBranding } from '../stores/branding'
import { askConfirm } from '../stores/dialogs'
import { Button, DateField, Field, Input, Modal, Select, Spinner } from './ui'
import { Camera, Check, CircleAlert, ImagePlus, Plus, X } from 'lucide-react'

const MAX_PHOTOS = 4
const NEW_SUPPLIER = '-1'

type Step = 'photo' | 'reading' | 'review' | 'saving' | 'done'
interface Shot { file: File; url: string }

export function InvoicePhotoModal({ onClose, onAdded }: { onClose: () => void; onAdded?: () => void }) {
  const canAddProducts = useAuth((s) => !!s.user?.permissions.includes('products.manage'))
  const taxPercent = Number(useBranding((s) => s.branding.tax_percent)) || 0

  const [step, setStep] = useState<Step>('photo')
  const [shots, setShots] = useState<Shot[]>([])
  const [problem, setProblem] = useState('')
  // Photos are read on this device. Only where the online service has a paid
  // reader switched on are they sent there instead.
  const [online, setOnline] = useState(false)
  const [progress, setProgress] = useState(0)

  const [products, setProducts] = useState<Product[]>([])
  const [units, setUnits] = useState<ProductUnit[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const loaded = useRef<Promise<{ products: Product[]; units: ProductUnit[]; suppliers: Supplier[] }> | null>(null)

  const [reading, setReading] = useState<InvoiceReading | null>(null)
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [supplierId, setSupplierId] = useState('')
  const [supplierName, setSupplierName] = useState('')
  const [supplierPhone, setSupplierPhone] = useState('')
  const [invoiceNo, setInvoiceNo] = useState('')
  const [invoiceDate, setInvoiceDate] = useState('')
  const [vat, setVat] = useState<VatSave>('printed')
  const [result, setResult] = useState<PurchaseOrder | null>(null)
  // One id per invoice on the screen: pressing the button twice, or again
  // after the connection dropped, can never add the stock twice.
  const uuid = useRef(newClientUuid())

  const load = () => {
    loaded.current ??= Promise.all([
      api.get<Product[]>('/api/v1/products'),
      api.get<ProductUnit[]>('/api/v1/product-units').catch(() => []),
      api.get<Supplier[]>('/api/v1/suppliers?search='),
    ]).then(([p, u, s]) => {
      const out = { products: p.filter((x) => x.active), units: Array.isArray(u) ? u : [], suppliers: s.filter((x) => x.active) }
      setProducts(out.products)
      setUnits(out.units)
      setSuppliers(out.suppliers)
      return out
    }).catch((e) => { loaded.current = null; throw e })
    return loaded.current
  }
  useEffect(() => {
    load().catch((e) => setProblem(errText(e)))
    api.get<Category[]>('/api/v1/categories').then(setCategories).catch(() => setCategories([]))
    api.get<{ online: boolean }>('/api/v1/stock-invoices/ready').then((r) => setOnline(!!r.online)).catch(() => setOnline(false))
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const shotsRef = useRef<Shot[]>([])
  shotsRef.current = shots
  useEffect(() => () => shotsRef.current.forEach((s) => URL.revokeObjectURL(s.url)), [])

  const close = async () => {
    if (step === 'saving') return
    const busy = step === 'reading' || (step === 'review' && drafts.some((d) => d.description || d.qty || d.kind))
    if (busy && !(await askConfirm({ title: 'Leave without adding?', body: 'Nothing from this invoice has been saved yet.', confirmLabel: 'Leave', cancelLabel: 'Stay', danger: true }))) return
    onClose()
  }

  // ---- step 1: photos ----
  const addPhotos = async (files: FileList | null) => {
    if (!files?.length) return
    setProblem('')
    const room = MAX_PHOTOS - shotsRef.current.length
    if (files.length > room) setProblem(`Up to ${MAX_PHOTOS} photos for one invoice.`)
    for (const f of Array.from(files).slice(0, Math.max(0, room))) {
      try {
        const file = await normalizeInvoicePhoto(f)
        setShots((s) => (s.length >= MAX_PHOTOS ? s : [...s, { file, url: URL.createObjectURL(file) }]))
      } catch {
        setProblem('That picture could not be opened. Choose a JPG or PNG, or take the photo again.')
      }
    }
  }
  const removeShot = (url: string) => {
    URL.revokeObjectURL(url)
    setShots((s) => s.filter((x) => x.url !== url))
  }

  const readPhotos = async (): Promise<InvoiceReading> => {
    if (online) {
      const form = new FormData()
      shots.forEach((s) => form.append('pages', s.file, s.file.name))
      try {
        return await api.form<InvoiceReading>('/api/v1/stock-invoices/read', form)
      } catch { /* no internet, or a limit reached: read it here */ }
    }
    let r: InvoiceReading | null
    try {
      r = await readOnDevice(shots.map((s) => s.file), setProgress)
    } catch (e) {
      console.error('invoice reader', e)
      throw new Error("This device couldn't read the photo. Type the items in instead, or try on another device.")
    }
    if (!r) throw new Error('No items could be read. Take the photo again: page flat, good light, close enough to read the prices. Handwriting has to be typed in.')
    return r
  }
  const read = async () => {
    setProblem('')
    setProgress(0)
    setStep('reading')
    try {
      const [r, have] = await Promise.all([readPhotos(), load()])
      const sid = matchSupplier(r, have.suppliers)
      const learned = sid ? await itemNames(sid) : []
      setReading(r)
      setDrafts(r.lines.map((l) => draftFrom(l, matchLine(l, have.products, have.units, learned))))
      setSupplierId(sid ? String(sid) : r.supplierName ? NEW_SUPPLIER : '')
      setSupplierName(r.supplierName)
      setSupplierPhone(r.supplierPhone)
      setInvoiceNo(r.invoiceNo)
      setInvoiceDate(r.invoiceDate)
      setVat(defaultVatSave(r.vatMode, taxPercent > 0))
      setStep('review')
    } catch (e) {
      setProblem(errText(e))
      setStep('photo')
    }
  }

  const typeInstead = () => {
    setProblem('')
    setReading(null)
    setDrafts([blankDraft()])
    setStep('review')
  }

  // ---- step 2: review ----
  const itemNames = (id: number) => api.get<SupplierItemName[]>(`/api/v1/suppliers/${id}/item-names`).catch(() => [])
  const chooseSupplier = async (v: string) => {
    setSupplierId(v)
    if (Number(v) > 0) {
      const learned = await itemNames(Number(v))
      if (learned.length) setDrafts((ds) => ds.map((d) => rematch(d, products, units, learned)))
    }
  }
  const change = (key: string, patch: Partial<Draft>) => setDrafts((ds) => ds.map((d) => (d.key === key ? { ...d, ...patch } : d)))

  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products])
  const rows = useMemo(() => drafts.map((d) => {
    const product = d.kind === 'product' ? byId.get(d.productId) : undefined
    const math = lineMath(d, vat, product, taxPercent || 16)
    return { d, product, math, state: lineState(d, math, product) }
  }), [drafts, vat, byId, taxPercent])
  const adding = rows.filter((r) => r.d.kind !== 'skip')
  const waiting = adding.filter((r) => !r.state.ready).length
  const printedSum = rows.reduce((a, r) => a + (r.math?.printedCents ?? 0), 0)
  const savedSum = adding.reduce((a, r) => a + (r.math?.savedCents ?? 0), 0)
  const agrees = reading ? totalsAgree(printedSum, rows.length, reading) : null
  const supplierOK = Number(supplierId) > 0 || (supplierId === NEW_SUPPLIER && supplierName.trim() !== '')

  const save = async (allowDuplicate = false) => {
    if (!supplierOK || waiting > 0 || adding.length === 0) return
    setProblem('')
    setStep('saving')
    const body: InvoiceStockInput = {
      clientUuid: uuid.current,
      supplierId: Math.max(0, Number(supplierId)),
      supplierName: supplierName.trim(), supplierPhone: supplierPhone.trim(),
      invoiceNo: invoiceNo.trim(), invoiceDate, allowDuplicate,
      lines: adding.map(({ d, math }) => ({
        invoiceName: d.description,
        productId: d.kind === 'product' ? d.productId : 0,
        ...(d.kind === 'new'
          ? { newProduct: { name: d.newName.trim(), barcode: d.newBarcode.trim(), priceCents: parseToCents(d.newPrice) ?? 0, categoryId: d.newCategoryId, unit: d.newUnit } }
          : {}),
        qtyMilli: math!.qtyMilli, packSize: math!.pack, totalCents: math!.savedCents,
        expiryDate: d.expiryDate, batchNo: d.batchNo.trim(),
      })),
    }
    try {
      setResult(await api.post<PurchaseOrder>('/api/v1/stock-invoices', body))
      setStep('done')
      onAdded?.()
    } catch (e) {
      setStep('review')
      if (e instanceof ApiError && e.body?.code === 'duplicate_invoice') {
        const when = e.body.addedAt ? ` on ${fmtDate(e.body.addedAt)}` : ''
        const again = await askConfirm({
          title: 'You may have added this invoice already',
          body: `Order ${e.body.orderNumber} from this supplier${e.body.invoiceNo ? ` has the same invoice number, ${e.body.invoiceNo}, and was` : ' has the same total and was'} added${when}. Adding it again counts the goods twice.`,
          confirmLabel: 'Add it again', cancelLabel: "Don't add", danger: true,
        })
        if (again) await save(true)
        return
      }
      setProblem(errText(e))
    }
  }

  const footer = step === 'photo' ? (
    <>
      <Button variant="ghost" onClick={typeInstead}>Type it in instead</Button>
      <Button variant="primary" disabled={shots.length === 0} onClick={read}>Read the invoice</Button>
    </>
  ) : step === 'review' || step === 'saving' ? (
    <>
      <p className="mr-auto text-sm text-ink-muted self-center" aria-live="polite" data-testid="invoice-status">
        {!supplierOK ? 'Choose the supplier first.'
          : adding.length === 0 ? 'Every line is left out.'
            : waiting > 0 ? `${waiting} ${waiting === 1 ? 'item needs' : 'items need'} your attention.`
              : `Total cost ${formatMoneyCompact(savedSum)}`}
      </p>
      <Button variant="ghost" onClick={close} disabled={step === 'saving'}>Cancel</Button>
      <Button variant="primary" onClick={() => save()} disabled={step === 'saving' || !supplierOK || waiting > 0 || adding.length === 0}>
        {step === 'saving' ? <Spinner /> : `Add ${adding.length} ${adding.length === 1 ? 'item' : 'items'} to stock`}
      </Button>
    </>
  ) : step === 'done' ? <Button variant="primary" onClick={onClose}>Done</Button> : undefined

  return (
    <Modal open onClose={close} size="xl" title={step === 'done' ? 'Stock added' : step === 'photo' || step === 'reading' ? 'Add stock from an invoice' : 'Check the invoice'} footer={footer}>
      {problem && (
        <p role="alert" className="mb-3 flex items-start gap-2 rounded-input bg-danger-bg px-3 py-2 text-sm font-semibold text-danger-text">
          <CircleAlert size={16} strokeWidth={2.5} className="mt-0.5 shrink-0" aria-hidden /> {problem}
        </p>
      )}

      {step === 'photo' && (
        <div className="space-y-4">
          <p className="text-sm text-ink-muted">
            Lay the invoice flat in good light and fill the picture with it. Printed invoices read best. You check every line before anything goes into stock.
          </p>
          {shots.length > 0 && (
            <ul className="flex flex-wrap gap-3">
              {shots.map((s, i) => (
                <li key={s.url} className="relative">
                  <img src={s.url} alt={`Page ${i + 1}`} className="h-36 w-28 rounded-input border border-line object-cover" />
                  <button type="button" onClick={() => removeShot(s.url)} aria-label={`Remove page ${i + 1}`}
                    className="absolute -right-2 -top-2 flex h-9 w-9 items-center justify-center rounded-full border border-line-strong bg-surface text-ink">
                    <X size={16} strokeWidth={2.5} aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {shots.length < MAX_PHOTOS && (
            <div className="flex flex-wrap gap-2">
              <PhotoButton primary={shots.length === 0} camera onFiles={addPhotos}><Camera size={18} strokeWidth={2.25} aria-hidden /> {shots.length ? 'Photo of the next page' : 'Take a photo'}</PhotoButton>
              <PhotoButton onFiles={addPhotos}><ImagePlus size={18} strokeWidth={2.25} aria-hidden /> Choose a picture</PhotoButton>
            </div>
          )}
          <p className="text-xs text-ink-subtle" data-testid="invoice-where">
            {online ? "The photo is sent to an online reading service. LedgerPOS doesn't keep a copy." : 'The photo is read on this device. It works without internet and the photo is not sent anywhere.'}
          </p>
        </div>
      )}

      {step === 'reading' && (
        <div className="flex flex-col items-center gap-3 py-14 text-center" role="status">
          <Spinner />
          <p className="font-semibold text-ink">Reading the invoice…</p>
          {progress > 0 && (
            <div className="h-2 w-56 overflow-hidden rounded-full bg-surface-muted" aria-hidden>
              <div className="h-full bg-brand transition-all duration-700" style={{ width: `${Math.round(progress * 100)}%` }} />
            </div>
          )}
          <p className="text-sm text-ink-muted">This can take up to a minute on an older phone.</p>
        </div>
      )}

      {(step === 'review' || step === 'saving') && (
        <fieldset disabled={step === 'saving'} className="space-y-4">
          {shots.length > 0 && reading && (
            <details className="rounded-input border border-line">
              <summary className="cursor-pointer px-3 py-2.5 text-sm font-semibold text-ink">Show the photo</summary>
              <div className="space-y-2 p-2">
                {shots.map((s, i) => <img key={s.url} src={s.url} alt={`Page ${i + 1} of the invoice`} className="w-full rounded-input" />)}
              </div>
            </details>
          )}

          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Supplier">
              <Select value={supplierId} onChange={(e) => chooseSupplier(e.target.value)}>
                <option value="">Choose…</option>
                <option value={NEW_SUPPLIER}>New supplier</option>
                {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </Select>
            </Field>
            <Field label="Invoice number"><Input value={invoiceNo} maxLength={60} onChange={(e) => setInvoiceNo(e.target.value)} /></Field>
            <div>
              <span className="block text-sm font-semibold text-ink-muted mb-1">Invoice date</span>
              <DateField label="Invoice date" value={invoiceDate} onChange={setInvoiceDate} className="w-full border border-line-strong rounded-input min-h-11" />
            </div>
            {supplierId === NEW_SUPPLIER && (
              <>
                <Field label="New supplier's name"><Input value={supplierName} maxLength={120} onChange={(e) => setSupplierName(e.target.value)} /></Field>
                <Field label="Their phone (optional)"><Input value={supplierPhone} maxLength={40} inputMode="tel" onChange={(e) => setSupplierPhone(e.target.value)} /></Field>
              </>
            )}
          </div>

          {reading && reading.vatMode !== 'none' && (
            <Field
              label={reading.vatMode === 'added' ? 'This invoice adds VAT at the end' : 'The prices on this invoice include VAT'}
              hint={taxPercent > 0
                ? 'Shops registered for VAT claim it back, so their cost is usually without VAT.'
                : 'Your shop has VAT switched off, so VAT you pay is part of the cost.'}
            >
              <Select value={vat} onChange={(e) => setVat(e.target.value as VatSave)}>
                <option value="printed">Save the prices as printed</option>
                {reading.vatMode === 'added' ? <option value="add">Add the VAT to the cost</option> : <option value="remove">Take the VAT out of the cost</option>}
              </Select>
            </Field>
          )}

          <ol className="space-y-3">
            {rows.map(({ d, product, math, state }, i) => (
              <LineCard key={d.key} n={i + 1} d={d} product={product} eachCents={math?.eachCents} baseMilli={math?.baseMilli}
                missing={state.missing} look={state.look} ready={state.ready} products={products} categories={categories}
                canAddProducts={canAddProducts} vatChanged={vat !== 'printed'}
                onChange={(p) => change(d.key, p)}
                onRemove={d.description ? undefined : () => setDrafts((ds) => ds.filter((x) => x.key !== d.key))} />
            ))}
          </ol>
          <Button size="sm" variant="secondary" onClick={() => setDrafts((ds) => [...ds, blankDraft()])}>
            <Plus size={15} strokeWidth={2.5} aria-hidden /> Add an item
          </Button>

          {reading && (
            <p className={`rounded-input px-3 py-2 text-sm ${agrees === false ? 'bg-pending-bg font-semibold text-pending-text' : 'bg-surface-muted text-ink-muted'}`} data-testid="invoice-totals">
              {agrees === null ? `These lines add up to ${formatMoneyCompact(printedSum)}.`
                : agrees ? `These lines add up to ${formatMoneyCompact(printedSum)}, which agrees with the invoice.`
                  : `These lines add up to ${formatMoneyCompact(printedSum)}, but the invoice says ${formatMoneyCompact(reading.subtotalCents || reading.totalCents)}. A line may be missing or a number misread.`}
            </p>
          )}
        </fieldset>
      )}

      {step === 'done' && result && <DoneList po={result} added={rows.filter((r) => r.d.kind === 'new').length} />}
    </Modal>
  )
}

function PhotoButton({ children, onFiles, camera = false, primary = false }: { children: React.ReactNode; onFiles: (f: FileList | null) => void; camera?: boolean; primary?: boolean }) {
  const ref = useRef<HTMLInputElement>(null)
  return (
    <>
      <Button variant={primary ? 'primary' : 'secondary'} onClick={() => ref.current?.click()}>{children}</Button>
      <input ref={ref} type="file" className="hidden" accept={camera ? 'image/*' : PHOTO_ACCEPT} multiple={!camera}
        {...(camera ? { capture: 'environment' as const } : {})} data-testid={camera ? 'invoice-camera' : 'invoice-file'}
        onChange={(e) => { onFiles(e.target.files); e.target.value = '' }} />
    </>
  )
}

const amount = (v: string) => v.replace(/[^\d.]/g, '')

function LineCard({ n, d, product, eachCents, baseMilli, missing, look, ready, products, categories, canAddProducts, vatChanged, onChange, onRemove }: {
  n: number; d: Draft; product?: Product; eachCents?: number; baseMilli?: number
  missing: string[]; look: string[]; ready: boolean
  products: Product[]; categories: Category[]; canAddProducts: boolean; vatChanged: boolean
  onChange: (p: Partial<Draft>) => void; onRemove?: () => void
}) {
  const [picking, setPicking] = useState(false)
  const unit = d.kind === 'new' ? d.newUnit : unitLabel(product?.unit)
  const name = d.description || d.newName || product?.name || `Item ${n}`
  if (d.kind === 'skip') {
    return (
      <li className="flex items-center justify-between gap-3 rounded-input border border-line bg-surface-muted px-3 py-2">
        <span className="text-sm text-ink-muted"><s>{name}</s> · left out</span>
        <Button size="sm" variant="ghost" onClick={() => onChange({ kind: d.productId ? 'product' : '' })}>Put it back</Button>
      </li>
    )
  }
  // A figure the owner typed is no longer "hard to read".
  const edit = (p: Partial<Draft>) => onChange({ ...p, unsure: false, checked: false })
  const fromTotal = costFromTotal(d)
  const discount = look.some((l) => l.startsWith('Quantity times price')) && fromTotal && fromTotal !== d.cost
  return (
    <li className={`rounded-input border p-3 space-y-3 ${ready ? 'border-line' : 'border-pending-text/50'}`} aria-label={name} data-testid="invoice-line">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-semibold text-ink break-words">{name}</p>
          <p className={`text-xs font-semibold inline-flex items-center gap-1 ${ready ? 'text-paid-text' : 'text-pending-text'}`}>
            {ready ? <Check size={13} strokeWidth={3} aria-hidden /> : <CircleAlert size={13} strokeWidth={2.5} aria-hidden />}
            {ready ? 'Ready' : missing.length ? 'Not finished' : 'Please check'}
          </p>
        </div>
        {onRemove
          ? <Button size="sm" variant="ghost" onClick={onRemove} aria-label={`Remove item ${n}`}><X size={15} strokeWidth={2.25} aria-hidden /></Button>
          : <Button size="sm" variant="ghost" onClick={() => onChange({ kind: 'skip' })}>Leave out</Button>}
      </div>

      <div className="grid grid-cols-3 gap-2">
        <Field label="How many"><Input value={d.qty} inputMode="decimal" className="tabular" onChange={(e) => edit({ qty: amount(e.target.value) })} /></Field>
        <Field label="Pieces in each"><Input value={d.pack} inputMode="numeric" className="tabular" onChange={(e) => edit({ pack: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Price for each"><Input value={d.cost} inputMode="decimal" className="tabular" onChange={(e) => edit({ cost: amount(e.target.value) })} /></Field>
      </div>
      {baseMilli !== undefined && eachCents !== undefined && (
        <p className="text-xs text-ink-muted tabular">
          Adds {fmtQty(baseMilli)} {unit !== 'pc' ? unit : baseMilli === 1000 ? 'piece' : 'pieces'} at {formatMoneyCompact(eachCents)} each
          {vatChanged ? ' after VAT is worked out' : ''}
          {product && product.priceCents > 0 ? `. You sell it for ${formatMoneyCompact(product.priceCents)}` : ''}
          {product && product.priceCents > 0 && eachCents >= product.priceCents ? <b className="text-danger-text">, so there is no profit at that price.</b> : product && product.priceCents > 0 ? '.' : ''}
        </p>
      )}

      {picking || (d.kind === '' && !d.newName && !d.description) ? (
        <ProductPicker products={products} start={d.kind === '' ? '' : product?.name ?? ''} canAddProducts={canAddProducts}
          onCancel={picking ? () => setPicking(false) : undefined}
          onPick={(p) => { onChange({ kind: 'product', productId: p.id, level: 'sure', checked: false }); setPicking(false) }}
          onNew={(typed) => { onChange({ kind: 'new', newName: d.newName || typed, checked: false }); setPicking(false) }} />
      ) : d.kind === 'new' ? (
        <div className="rounded-input bg-surface-muted p-2.5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-semibold text-ink">New product</p>
            <Button size="sm" variant="ghost" onClick={() => setPicking(true)}>Choose one you have</Button>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="Name"><Input value={d.newName} maxLength={200} onChange={(e) => onChange({ newName: e.target.value })} /></Field>
            <Field label="Selling price"><Input value={d.newPrice} inputMode="decimal" className="tabular" placeholder="0.00" onChange={(e) => onChange({ newPrice: amount(e.target.value) })} /></Field>
            <Field label="Category">
              <Select value={d.newCategoryId || ''} onChange={(e) => onChange({ newCategoryId: Number(e.target.value) || 0 })}>
                <option value="">Uncategorised</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </Select>
            </Field>
            <Field label="Counted in">
              <Select value={d.newUnit} onChange={(e) => onChange({ newUnit: e.target.value })}>
                {UNITS.map((u) => <option key={u} value={u}>{u === 'pc' ? 'pieces' : u}</option>)}
              </Select>
            </Field>
            <Field label="Barcode (optional)"><Input value={d.newBarcode} maxLength={64} onChange={(e) => onChange({ newBarcode: e.target.value })} /></Field>
          </div>
        </div>
      ) : d.kind === 'product' && product ? (
        <div className="flex items-center justify-between gap-2 rounded-input bg-surface-muted px-3 py-2">
          <p className="text-sm text-ink min-w-0 break-words">Goes to <b>{product.name}</b></p>
          <Button size="sm" variant="ghost" onClick={() => setPicking(true)}>Change</Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 rounded-input bg-surface-muted px-3 py-2">
          <p className="text-sm text-ink mr-auto">Not one of your products yet?</p>
          <Button size="sm" variant="secondary" onClick={() => setPicking(true)}>Choose a product</Button>
          {canAddProducts && <Button size="sm" variant="secondary" onClick={() => onChange({ kind: 'new' })}>Add as new</Button>}
        </div>
      )}

      {product?.trackBatches && (
        <div className="grid grid-cols-2 gap-2">
          <div>
            <span className="block text-sm font-semibold text-ink-muted mb-1">Expiry date (optional)</span>
            <DateField label="Expiry date" value={d.expiryDate} onChange={(v) => onChange({ expiryDate: v })} className="w-full border border-line-strong rounded-input min-h-11" />
          </div>
          <Field label="Batch number (optional)"><Input value={d.batchNo} maxLength={80} onChange={(e) => onChange({ batchNo: e.target.value })} /></Field>
        </div>
      )}

      {(missing.length > 0 || look.length > 0) && (
        <ul className="space-y-1 text-sm">
          {missing.map((m) => <li key={m} className="font-semibold text-pending-text">{m}</li>)}
          {look.map((m) => <li key={m} className={d.checked ? 'text-ink-subtle' : 'text-pending-text'}>{m}</li>)}
        </ul>
      )}
      {!d.checked && look.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {missing.length === 0 && <Button size="sm" variant="primary" onClick={() => onChange({ checked: true })}>Yes, this is right</Button>}
          {discount && <Button size="sm" variant="secondary" onClick={() => edit({ cost: fromTotal })}>Use {formatMoneyCompact(parseToCents(fromTotal) ?? 0)} for each</Button>}
        </div>
      )}
    </li>
  )
}

function ProductPicker({ products, start, canAddProducts, onPick, onNew, onCancel }: {
  products: Product[]; start: string; canAddProducts: boolean
  onPick: (p: Product) => void; onNew: (typed: string) => void; onCancel?: () => void
}) {
  const [q, setQ] = useState(start)
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const found = products.filter((p) => !p.isGiftCard && words.every((w) => `${p.name} ${p.sku} ${p.barcode}`.toLowerCase().includes(w))).slice(0, 8)
  return (
    <div className="rounded-input border border-line bg-surface-muted p-2.5 space-y-2">
      <Field label="Find the product"><Input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Name or barcode" onFocus={(e) => e.target.select()} /></Field>
      <ul className="space-y-1">
        {found.map((p) => (
          <li key={p.id}>
            <button type="button" onClick={() => onPick(p)} className="flex w-full min-h-11 items-center justify-between gap-3 rounded-input border border-line bg-surface px-3 text-left text-sm hover:border-brand">
              <span className="font-semibold text-ink">{p.name}</span>
              <span className="shrink-0 tabular text-ink-subtle">{fmtQty(p.stockQtyMilli)} in stock</span>
            </button>
          </li>
        ))}
        {found.length === 0 && <li className="px-1 text-sm text-ink-muted">No product matches that.</li>}
      </ul>
      <div className="flex flex-wrap gap-2">
        {canAddProducts && <Button size="sm" variant="secondary" onClick={() => onNew(q.trim())}>Add as new</Button>}
        {onCancel && <Button size="sm" variant="ghost" onClick={onCancel}>Back</Button>}
      </div>
    </div>
  )
}

function DoneList({ po, added }: { po: PurchaseOrder; added: number }) {
  return (
    <div className="space-y-3" data-testid="invoice-done">
      <p className="text-ink">
        {po.items.length} {po.items.length === 1 ? 'item from' : 'items from'} <b>{po.supplierName}</b> {po.items.length === 1 ? 'is' : 'are'} now in stock, {formatMoneyCompact(po.subtotalCents)} in all.
        {added > 0 ? ` ${added} ${added === 1 ? 'is a new product' : 'are new products'}.` : ''}
      </p>
      <ul className="divide-y divide-line rounded-input border border-line">
        {po.items.map((i) => (
          <li key={i.id} className="flex justify-between gap-3 px-3 py-2 text-sm">
            <span className="text-ink">{i.name}</span>
            <span className="tabular text-ink-muted">+{fmtQty(i.qtyMilli)}</span>
          </li>
        ))}
      </ul>
      <p className="text-xs text-ink-subtle">Saved as order {po.number}, under Suppliers → Purchase orders.</p>
    </div>
  )
}
