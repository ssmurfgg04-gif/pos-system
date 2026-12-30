// Suppliers — supplier records, purchase orders (receive posts stock with
// weighted-average cost), and stock takes (count vs expected + variance).
// Viewing needs suppliers.view; everything mutating needs suppliers.manage.

import { useEffect, useState } from 'react'
import { api, Supplier, PurchaseOrder, StockTake, Product, ProductUnit } from '../lib/api'
import { useAuth } from '../stores/auth'
import { formatMoney } from '../lib/money'
import { fmtQty, unitLabel } from '../lib/qty'
import { packLabel } from '../lib/packs'
import { Button, Card, EmptyState, Field, Input, Modal, Select, Spinner, StatusPill, Table, Tabs, Textarea, PageHeader, DateField } from '../components/ui'
import { toast } from '../stores/toasts'
import { Camera, Truck, X } from 'lucide-react'
import { fmtDate } from '../lib/when'
import { ImportsTab, SupplierInvoicesTab } from '../components/EtimsPurchases'
import { InvoicePhotoModal } from '../components/InvoicePhoto'

export function Suppliers() {
  const manage = useAuth((s) => !!s.user?.permissions.includes('suppliers.manage'))
  const [tab, setTab] = useState<'suppliers' | 'orders' | 'takes' | 'kra' | 'imports'>('suppliers')

  return (
    <div className="space-y-4">
      <Tabs
        tabs={[
          { key: 'suppliers' as const, label: 'Suppliers', icon: <Truck size={15} strokeWidth={2.25} aria-hidden /> },
          { key: 'orders' as const, label: 'Purchase orders' },
          { key: 'takes' as const, label: 'Stock takes' },
          { key: 'kra' as const, label: 'KRA invoices' },
          { key: 'imports' as const, label: 'Imports' },
        ]}
        value={tab}
        onChange={setTab}
      />
      {tab === 'suppliers' && <SupplierList manage={manage} />}
      {tab === 'orders' && <POList manage={manage} />}
      {tab === 'takes' && <TakeList manage={manage} />}
      {tab === 'kra' && <SupplierInvoicesTab manage={manage} />}
      {tab === 'imports' && <ImportsTab manage={manage} />}
    </div>
  )
}

function SupplierList({ manage }: { manage: boolean }) {
  const [suppliers, setSuppliers] = useState<Supplier[] | null>(null)
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState<Supplier | 'new' | null>(null)

  const load = async (q = search) => {
    try {
      setSuppliers(await api.get<Supplier[]>(`/api/v1/suppliers?search=${encodeURIComponent(q)}`))
    } catch (e: any) {
      toast.error('Load failed', e?.message)
    }
  }
  useEffect(() => { load('') }, [])
  useEffect(() => {
    const t = window.setTimeout(() => load(), 250)
    return () => window.clearTimeout(t)
  }, [search])

  return (
    <div className="space-y-4">
      <PageHeader title="Suppliers"
        actions={manage ? <Button variant="primary" size="sm" onClick={() => setEditing('new')}>+ Supplier</Button> : undefined}
      />
      <Card pad={false}>
        <div className="px-4 py-3">
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name or phone…" />
        </div>
        {!suppliers ? (
          <div className="py-12 flex justify-center"><Spinner /></div>
        ) : suppliers.length === 0 ? (
          <EmptyState icon={<Truck size={24} strokeWidth={2.25} />} title="No suppliers" />
        ) : (
          <Table head={['Supplier', 'Contact', 'Status', '']}>
            {suppliers.map((s) => (
              <tr key={s.id} className={s.active ? '' : 'opacity-50'}>
                <td className="px-3 py-2.5">
                  <p className="font-semibold text-ink text-sm">{s.name}</p>
                  <p className="text-xs text-ink-subtle">{s.address || 'no address'}</p>
                </td>
                <td className="px-3 py-2.5 text-sm text-ink-muted">{s.phone || s.email || '-'}</td>
                <td className="px-3 py-2.5">
                  <StatusPill status={s.active ? 'paid' : 'void'} label={s.active ? 'Active' : 'Inactive'} />
                </td>
                <td className="px-3 py-2.5 text-right">
                  {manage && <Button size="sm" variant="ghost" onClick={() => setEditing(s)}>Edit</Button>}
                </td>
              </tr>
            ))}
          </Table>
        )}
        <Modal open={editing !== null} onClose={() => setEditing(null)} title={editing === 'new' ? 'New supplier' : 'Edit supplier'}>
          {editing && <SupplierForm initial={editing === 'new' ? null : editing} onDone={() => { setEditing(null); load() }} />}
        </Modal>
      </Card>
    </div>
  )
}

function SupplierForm({ initial, onDone }: { initial: Supplier | null; onDone: () => void }) {
  const [name, setName] = useState(initial?.name || '')
  const [phone, setPhone] = useState(initial?.phone || '')
  const [email, setEmail] = useState(initial?.email || '')
  const [address, setAddress] = useState(initial?.address || '')
  const [notes, setNotes] = useState(initial?.notes || '')
  const [active, setActive] = useState(initial?.active ?? true)
  const [busy, setBusy] = useState(false)

  const save = async () => {
    if (!name.trim()) {
      toast.error('Name required')
      return
    }
    setBusy(true)
    try {
      const body = { name: name.trim(), phone: phone.trim(), email: email.trim(), address: address.trim(), notes: notes.trim(), ...(initial ? { active } : {}) }
      if (initial) {
        await api.put(`/api/v1/suppliers/${initial.id}`, body)
        toast.success('Supplier updated')
      } else {
        await api.post('/api/v1/suppliers', body)
        toast.success('Supplier added')
      }
      onDone()
    } catch (e: any) {
      toast.error('Save failed', e?.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder="e.g. Nairobi Wholesalers" /></Field>
      <Field label="Phone"><Input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" placeholder="07XX XXX XXX" /></Field>
      <Field label="Email"><Input value={email} onChange={(e) => setEmail(e.target.value)} inputMode="email" placeholder="orders@example.com" /></Field>
      <Field label="Address"><Input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Shop, street, town" /></Field>
      <Field label="Notes"><Textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Delivery days, terms…" /></Field>
      {initial && (
        <label className="flex items-center gap-2 text-sm font-semibold text-ink">
          <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} className="w-5 h-5" />
          Active
        </label>
      )}
      <Button variant="primary" size="lg" className="w-full" onClick={save} disabled={busy}>
        {busy ? <Spinner /> : initial ? 'Save' : 'Add supplier'}
      </Button>
    </div>
  )
}

function POList({ manage }: { manage: boolean }) {
  const [orders, setOrders] = useState<PurchaseOrder[] | null>(null)
  const [creating, setCreating] = useState(false)
  const [fromPhoto, setFromPhoto] = useState(false) // v1.19
  const [viewing, setViewing] = useState<PurchaseOrder | null>(null)

  const load = async () => {
    try {
      setOrders(await api.get<PurchaseOrder[]>('/api/v1/purchase-orders'))
    } catch (e: any) {
      toast.error('Load failed', e?.message)
    }
  }
  useEffect(() => { load() }, [])

  const receive = async (o: PurchaseOrder) => {
    try {
      await api.post(`/api/v1/purchase-orders/${o.id}/receive`, {})
      toast.success('Stock received', `${o.number}, quantities added, costs averaged`)
      load()
      setViewing(null)
    } catch (e: any) {
      toast.error('Receive failed', e?.message)
    }
  }

  return (
    <Card
      title="Purchase orders"
      sub="Receiving adds the stock and updates the average cost"
      actions={manage ? (
        <div className="flex flex-col sm:flex-row items-end gap-2">
          <Button variant="primary" size="sm" onClick={() => setFromPhoto(true)}><Camera size={14} strokeWidth={2.5} aria-hidden /> From an invoice photo</Button>
          <Button variant="secondary" size="sm" onClick={() => setCreating(true)}>+ Order</Button>
        </div>
      ) : undefined}
      pad={false}
    >
      {!orders ? (
        <div className="py-12 flex justify-center"><Spinner /></div>
      ) : orders.length === 0 ? (
        <EmptyState icon={<Truck size={24} strokeWidth={2.25} />} title="No purchase orders" />
      ) : (
        <Table head={['Order', 'Status', 'Lines', 'Total cost', '']}>
          {orders.map((o) => (
            <tr key={o.id}>
              <td className="px-3 py-2.5">
                <p className="font-semibold text-ink text-sm tabular">{o.number}</p>
                <p className="text-xs text-ink-subtle">{o.supplierName} · {fmtDate(o.createdAt)}</p>
              </td>
              <td className="px-3 py-2.5">
                <StatusPill status={o.status === 'RECEIVED' ? 'paid' : o.status === 'PENDING' ? 'pending' : 'void'} label={o.status} />
              </td>
              <td className="px-3 py-2.5 tabular text-ink-muted">{o.items.length}</td>
              <td className="px-3 py-2.5 font-bold tabular text-ink">{formatMoney(o.subtotalCents)}</td>
              <td className="px-3 py-2.5 text-right whitespace-nowrap">
                <span className="inline-flex items-center gap-1">
                  <Button size="sm" variant="ghost" onClick={() => setViewing(o)}>View</Button>
                  {manage && o.status === 'PENDING' && <Button size="sm" variant="primary" onClick={() => receive(o)}>Receive</Button>}
                </span>
              </td>
            </tr>
          ))}
        </Table>
      )}
      {fromPhoto && <InvoicePhotoModal onClose={() => setFromPhoto(false)} onAdded={load} />}
      <Modal open={creating} onClose={() => setCreating(false)} title="New purchase order" size="lg">
        <POForm onDone={() => { setCreating(false); load() }} />
      </Modal>
      <Modal open={viewing !== null} onClose={() => setViewing(null)} title={viewing ? `Order ${viewing.number}` : 'Order'} size="lg"
        footer={viewing && manage && viewing.status === 'PENDING'
          ? <><Button variant="ghost" onClick={() => setViewing(null)}>Close</Button><Button variant="primary" onClick={() => receive(viewing)}>Receive stock</Button></>
          : undefined}
      >
        {viewing?.note && <p className="mb-3 text-sm text-ink-muted">{viewing.note}</p>}
        {viewing && (
          <Table head={['Item', 'Qty', 'Unit cost', 'Line total']}>
            {viewing.items.map((i) => (
              <tr key={i.id}>
                <td className="px-3 py-2">
                  <p className="font-semibold text-ink text-sm">{i.name}</p>
                  <p className="text-xs text-ink-subtle">{i.sku}</p>
                  {(i.expiryDate || i.batchNo) && (
                    <p className="text-xs text-ink-muted">
                      lot {i.batchNo || '-'}{i.expiryDate ? ` · exp ${i.expiryDate}` : ''}
                    </p>
                  )}
                </td>
                <td className="px-3 py-2 tabular">
                  {fmtQty(i.qtyMilli)}
                  {i.unitName && i.unitFactorMilli ? <span className="block text-xs text-ink-subtle">{fmtQty((i.qtyMilli / i.unitFactorMilli) * 1000)} × {packLabel({ name: i.unitName, factorMilli: i.unitFactorMilli })}</span> : null}
                </td>
                <td className="px-3 py-2 tabular text-ink-muted">{formatMoney(i.costCents)}</td>
                <td className="px-3 py-2 tabular font-semibold">{formatMoney(i.lineTotalCents)}</td>
              </tr>
            ))}
          </Table>
        )}
      </Modal>
    </Card>
  )
}

function POForm({ onDone }: { onDone: () => void }) {
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [products, setProducts] = useState<Product[]>([])
  const [supplierId, setSupplierId] = useState('')
  const [note, setNote] = useState('')
  // v1.8.0: qty is typed in UNITS (decimals for weighed products) and sent
  // as qtyMilli; batch-tracked lines capture expiryDate/batchNo so the
  // received goods become a dated lot.
  const [lines, setLines] = useState<{ productId: string; qty: string; cost: string; expiryDate: string; batchNo: string; unitId: string }[]>([
    { productId: '', qty: '', cost: '', expiryDate: '', batchNo: '', unitId: '' },
  ])
  const [busy, setBusy] = useState(false)
  // v1.15: pack sizes, so a line can be bought by the crate or bale.
  const [units, setUnits] = useState<ProductUnit[]>([])

  useEffect(() => {
    (async () => {
      try {
        const [s, p] = await Promise.all([
          api.get<Supplier[]>('/api/v1/suppliers?search='),
          api.get<Product[]>('/api/v1/products'),
        ])
        setSuppliers(s.filter((x) => x.active))
        setProducts(p.filter((x) => x.active))
        api.get<ProductUnit[]>('/api/v1/product-units').then((u) => setUnits(Array.isArray(u) ? u : [])).catch(() => setUnits([]))
      } catch (e: any) {
        toast.error('Load failed', e?.message)
      }
    })()
  }, [])

  const lineProduct = (l: { productId: string }): Product | undefined =>
    products.find((p) => p.id === Number(l.productId))

  const setLine = (i: number, patch: Partial<{ productId: string; qty: string; cost: string; expiryDate: string; batchNo: string; unitId: string }>) =>
    setLines((ls) => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)))

  const save = async () => {
    const items = lines
      .filter((l) => l.productId && Number(l.qty) > 0)
      .map((l) => {
        const prod = lineProduct(l)
        // l.cost is an AMOUNT (KES) — ×100 to cents. The fallback is
        // prod.costCents, already in cents: multiplying it again priced
        // every unit-cost line at a hundredfold (KES 50 stock entered
        // as KES 5,000 on the purchase order). A typed "0" means zero.
        const costCents = l.cost.trim() !== ''
          ? Math.max(0, Math.round(Number(l.cost) * 100))
          : Math.max(0, Math.round(Number(prod?.costCents || 0)))
        const qtyMilli = Math.round(Number(l.qty) * 1000)
        return {
          productId: Number(l.productId),
          qtyMilli,
          costCents,
          // Bought by the pack: qty counts packs, cost is per pack.
          ...(l.unitId ? { unitId: Number(l.unitId) } : {}),
          // Lot metadata rides along for batch-tracked products only.
          ...(prod?.trackBatches ? { expiryDate: l.expiryDate, batchNo: l.batchNo.trim() } : {}),
        }
      })
    if (!supplierId || items.length === 0) {
      toast.error('Pick a supplier and at least one line with quantity')
      return
    }
    setBusy(true)
    try {
      await api.post('/api/v1/purchase-orders', { supplierId: Number(supplierId), items, note: note.trim() })
      toast.success('Purchase order created')
      onDone()
    } catch (e: any) {
      toast.error('Save failed', e?.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      <Field label="Supplier">
        <Select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
          <option value="">Choose…</option>
          {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </Select>
      </Field>
      {lines.map((l, i) => {
        const prod = lineProduct(l)
        const packs = prod ? units.filter((u) => u.productId === prod.id) : []
        const pack = packs.find((u) => u.id === Number(l.unitId))
        return (
          <div key={i} className="border border-line rounded-input p-2.5 space-y-2">
            <div className="grid grid-cols-[1fr_84px_110px_auto] gap-2 items-end">
              <Field label={i === 0 ? 'Product' : ''}>
                <Select value={l.productId} onChange={(e) => setLine(i, { productId: e.target.value, unitId: '', cost: String((products.find((p) => p.id === Number(e.target.value))?.costCents ?? 0) / 100) })}>
                  <option value="">Choose…</option>
                  {products.map((p) => <option key={p.id} value={p.id}>{p.name} ({formatMoney(p.costCents)})</option>)}
                </Select>
              </Field>
              <Field label={i === 0 ? (pack ? 'Packs' : 'Qty') : ''}>
                <Input
                  value={l.qty}
                  onChange={(e) => setLine(i, { qty: e.target.value.replace(/[^\d.]/g, '') })}
                  inputMode="decimal"
                  placeholder={prod?.allowFraction && !pack ? '0.5' : '0'}
                />
              </Field>
              <Field label={i === 0 ? (pack ? 'Cost per pack' : 'Unit cost') : ''}>
                <Input value={l.cost} onChange={(e) => setLine(i, { cost: e.target.value.replace(/[^\d.]/g, '') })} inputMode="decimal" placeholder="0.00" />
              </Field>
              <Button size="sm" variant="ghost" onClick={() => setLines((ls) => ls.filter((_, j) => j !== i))} aria-label="Remove line"><X size={15} strokeWidth={2.25} aria-hidden /></Button>
            </div>
            {packs.length > 0 && prod && (
              <Field label="Buy as">
                <Select
                  value={l.unitId}
                  onChange={(e) => {
                    const u = packs.find((x) => x.id === Number(e.target.value))
                    const perPack = u ? Math.round((prod.costCents * u.factorMilli) / 1000) : prod.costCents
                    setLine(i, { unitId: e.target.value, cost: String(perPack / 100) })
                  }}
                >
                  <option value="">Single {unitLabel(prod.unit)}s</option>
                  {packs.map((u) => <option key={u.id} value={u.id}>{packLabel(u)}</option>)}
                </Select>
              </Field>
            )}
            {prod?.trackBatches && (
              <div className="grid grid-cols-[1fr_1fr] gap-2 bg-surface-muted border border-line rounded-input p-2">
                <Field label={i === 0 ? 'Expiry date (optional)' : ''} hint="Becomes the received lot">
                  <DateField label="Expiry date" value={l.expiryDate} onChange={(v) => setLine(i, { expiryDate: v })} className="w-full border border-line-strong rounded-input min-h-11" />
                </Field>
                <Field label={i === 0 ? 'Batch no. (optional)' : ''} hint="Defaults to the PO number">
                  <Input value={l.batchNo} onChange={(e) => setLine(i, { batchNo: e.target.value })} placeholder="e.g. LOT-2409B" />
                </Field>
              </div>
            )}
          </div>
        )
      })}
      <Button size="sm" variant="secondary" onClick={() => setLines((ls) => [...ls, { productId: '', qty: '', cost: '', expiryDate: '', batchNo: '', unitId: '' }])}>+ Line</Button>
      <Field label="Note (optional)"><Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Invoice no, delivery date…" /></Field>
      <Button variant="primary" size="lg" className="w-full" onClick={save} disabled={busy}>
        {busy ? <Spinner /> : 'Create order'}
      </Button>
    </div>
  )
}

function TakeList({ manage }: { manage: boolean }) {
  const [takes, setTakes] = useState<StockTake[] | null>(null)
  const [viewing, setViewing] = useState<StockTake | null>(null)
  const [counts, setCounts] = useState<Record<number, string>>({})
  const [busy, setBusy] = useState(false)

  const load = async () => {
    try {
      setTakes(await api.get<StockTake[]>('/api/v1/stock-takes'))
    } catch (e: any) {
      toast.error('Load failed', e?.message)
    }
  }
  useEffect(() => { load() }, [])

  const openTake = async (t: StockTake) => {
    try {
      const full = await api.get<StockTake>(`/api/v1/stock-takes/${t.id}`)
      setViewing(full)
      // The input holds UNITS (decimals OK); the wire takes MILLI.
      const c: Record<number, string> = {}
      full.items.forEach((i) => { c[i.productId] = i.countedQtyMilli === 0 ? '0' : String(i.countedQtyMilli / 1000) })
      setCounts(c)
    } catch (e: any) {
      toast.error('Load failed', e?.message)
    }
  }

  const create = async () => {
    try {
      const t = await api.post<StockTake>('/api/v1/stock-takes', { note: '' })
      toast.success('Count started', `${t.number}, ${t.items.length} lines`)
      load()
      openTake(t)
    } catch (e: any) {
      toast.error('Create failed', e?.message)
    }
  }

  const saveCounts = async () => {
    if (!viewing) return
    const payload: Record<string, number> = {}
    viewing.items.forEach((i) => {
      const v = counts[i.productId]
      payload[String(i.productId)] = v === undefined || v === '' ? i.countedQtyMilli : Math.max(0, Math.round(Number(v) * 1000) || 0)
    })
    setBusy(true)
    try {
      const updated = await api.post<StockTake>(`/api/v1/stock-takes/${viewing.id}/count`, { counts: payload })
      setViewing(updated)
      const c: Record<number, string> = {}
      updated.items.forEach((i) => { c[i.productId] = i.countedQtyMilli === 0 ? '0' : String(i.countedQtyMilli / 1000) })
      setCounts(c)
      toast.success('Counts saved')
    } catch (e: any) {
      toast.error('Save failed', e?.message)
    } finally {
      setBusy(false)
    }
  }

  const apply = async () => {
    if (!viewing) return
    setBusy(true)
    try {
      await saveCountsSilent()
      await api.post(`/api/v1/stock-takes/${viewing.id}/apply`, {})
      toast.success('Stock updated', 'Counted quantities are now live stock')
      setViewing(null)
      load()
    } catch (e: any) {
      toast.error('Apply failed', e?.message)
    } finally {
      setBusy(false)
    }
  }

  const saveCountsSilent = async () => {
    if (!viewing) return
    const payload: Record<string, number> = {}
    viewing.items.forEach((i) => {
      const v = counts[i.productId]
      payload[String(i.productId)] = v === undefined || v === '' ? i.countedQtyMilli : Math.max(0, Math.round(Number(v) * 1000) || 0)
    })
    const updated = await api.post<StockTake>(`/api/v1/stock-takes/${viewing.id}/count`, { counts: payload })
    setViewing(updated)
  }

  return (
    <Card
      title="Stock takes"
      sub="Count what is on the shelves, then update stock to match"
      actions={manage ? <Button variant="primary" size="sm" onClick={create}>+ Start count</Button> : undefined}
      pad={false}
    >
      {!takes ? (
        <div className="py-12 flex justify-center"><Spinner /></div>
      ) : takes.length === 0 ? (
        <EmptyState icon={<Truck size={24} strokeWidth={2.25} />} title="No stock takes" />
      ) : (
        <Table head={['Take', 'Status', 'Lines', '']}>
          {takes.map((t) => (
            <tr key={t.id}>
              <td className="px-3 py-2.5">
                <p className="font-semibold text-ink text-sm tabular">{t.number}</p>
                <p className="text-xs text-ink-subtle">{fmtDate(t.createdAt)}</p>
              </td>
              <td className="px-3 py-2.5">
                <StatusPill status={t.status === 'APPLIED' ? 'paid' : t.status === 'OPEN' ? 'pending' : 'void'} label={t.status} />
              </td>
              <td className="px-3 py-2.5 tabular text-ink-muted">{t.itemCount}</td>
              <td className="px-3 py-2.5 text-right">
                <Button size="sm" variant="ghost" onClick={() => openTake(t)}>Open</Button>
              </td>
            </tr>
          ))}
        </Table>
      )}
      <Modal open={viewing !== null} onClose={() => setViewing(null)} title={viewing ? `Count ${viewing.number}` : 'Count'} size="lg"
        footer={viewing && manage && viewing.status === 'OPEN'
          ? <><Button variant="ghost" onClick={() => setViewing(null)}>Close</Button><Button variant="secondary" onClick={saveCounts} disabled={busy}>{busy ? <Spinner /> : 'Save counts'}</Button><Button variant="primary" onClick={apply} disabled={busy}>Apply to stock</Button></>
          : undefined}
      >
        {viewing && (
          <Table head={['Item', 'Expected', 'Counted', 'Variance']}>
            {viewing.items.map((i) => {
              // Drafts are UNITS text; the stored line is MILLI.
              const draft = counts[i.productId]
              const countedMilli = draft === undefined || draft === '' ? i.countedQtyMilli : Math.round(Number(draft) * 1000) || 0
              const varianceMilli = countedMilli - i.expectedQtyMilli
              return (
                <tr key={i.id}>
                  <td className="px-3 py-2"><p className="font-semibold text-ink text-sm">{i.name}</p><p className="text-xs text-ink-subtle">{i.sku}</p></td>
                  <td className="px-3 py-2 tabular text-ink-muted">{fmtQty(i.expectedQtyMilli)}</td>
                  <td className="px-3 py-2">
                    {manage && viewing.status === 'OPEN' ? (
                      <Input value={counts[i.productId] ?? ''} onChange={(e) => setCounts((c) => ({ ...c, [i.productId]: e.target.value.replace(/[^\d.]/g, '') }))} inputMode="decimal" className="w-20" />
                    ) : (
                      <span className="tabular">{fmtQty(i.countedQtyMilli)}</span>
                    )}
                  </td>
                  <td className={`px-3 py-2 tabular font-semibold ${varianceMilli === 0 ? 'text-ink-muted' : varianceMilli > 0 ? 'text-paid-text' : 'text-danger-text'}`}>
                    {varianceMilli === 0 ? '-' : varianceMilli > 0 ? `+${fmtQty(varianceMilli)}` : fmtQty(varianceMilli)}
                  </td>
                </tr>
              )
            })}
          </Table>
        )}
      </Modal>
    </Card>
  )
}

