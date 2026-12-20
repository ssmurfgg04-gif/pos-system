// EtimsPurchases — v1.15 eTIMS supplier invoices, customs imports and KRA
// notices. KRA lists every eTIMS invoice suppliers issued to this shop's
// PIN; the owner matches each line to a product and accepts (so the input
// VAT counts) or rejects it. Imports work the same way, one customs line
// at a time. Accepting does not receive stock: that is still a purchase
// order.

import { useEffect, useState } from 'react'
import { api, EtimsNotice, EtimsRefreshResult, ImportItem, Product, SupplierInvoice } from '../lib/api'
import { formatMoney } from '../lib/money'
import { kraDate } from '../lib/kraDate'
import { Button, Card, EmptyState, Modal, Select, Spinner, StatusPill, Table } from './ui'
import { toast } from '../stores/toasts'
import { Bell, FileCheck2, PackageOpen, RefreshCw } from 'lucide-react'

function useProducts() {
  const [products, setProducts] = useState<Product[]>([])
  useEffect(() => {
    api.get<Product[]>('/api/v1/products').then(setProducts).catch(() => setProducts([]))
  }, [])
  return products
}

function ProductSelect({ value, onChange, products, label }: { value: number; onChange: (id: number) => void; products: Product[]; label: string }) {
  return (
    <Select value={value || ''} onChange={(e) => onChange(Number(e.target.value) || 0)} aria-label={label} className="min-w-44">
      <option value="">Pick a product…</option>
      {products.map((p) => <option key={p.id} value={p.id}>{p.name}{p.sku ? ` (${p.sku})` : ''}</option>)}
    </Select>
  )
}

const pillFor = (s: string) => (s === 'accepted' ? 'paid' : s === 'rejected' ? 'void' : 'pending') as 'paid' | 'void' | 'pending'
const labelFor = (s: string) => (s === 'accepted' ? 'Accepted' : s === 'rejected' ? 'Rejected' : 'To decide')

function RefreshButton({ path, what, onDone }: { path: string; what: string; onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  return (
    <Button size="sm" variant="secondary" disabled={busy} onClick={async () => {
      setBusy(true)
      try {
        const r = await api.post<EtimsRefreshResult>(path, {})
        toast.success(r.new ? `${r.new} new ${what}` : `No new ${what}`, 'Read from KRA eTIMS')
        onDone()
      } catch (e: any) {
        toast.error('KRA could not be read', e?.message)
      } finally {
        setBusy(false)
      }
    }}>
      {busy ? <Spinner /> : <RefreshCw size={14} strokeWidth={2.5} aria-hidden />} Check KRA
    </Button>
  )
}

export function SupplierInvoicesTab({ manage }: { manage: boolean }) {
  const [list, setList] = useState<SupplierInvoice[] | null>(null)
  const [open, setOpen] = useState<SupplierInvoice | null>(null)
  const load = async () => {
    try {
      setList(await api.get<SupplierInvoice[]>('/api/v1/etims/supplier-invoices'))
    } catch (e: any) {
      setList([])
      toast.error('Could not load supplier invoices', e?.message)
    }
  }
  useEffect(() => { load() }, [])
  return (
    <Card
      title="Supplier invoices from KRA"
      sub="Accept the ones you received so their VAT counts as input VAT"
      actions={manage ? <RefreshButton path="/api/v1/etims/supplier-invoices/refresh" what="supplier invoices" onDone={load} /> : undefined}
      pad={false}
    >
      {!list ? (
        <div className="py-12 flex justify-center"><Spinner /></div>
      ) : list.length === 0 ? (
        <EmptyState icon={<FileCheck2 size={24} strokeWidth={2.25} />} title="No supplier invoices yet" body="Check KRA to read the eTIMS invoices suppliers sent to your PIN." />
      ) : (
        <Table head={['Supplier', 'Date', 'Total', 'VAT', 'Status', '']}>
          {list.map((v) => (
            <tr key={v.id}>
              <td className="px-3 py-2.5">
                <p className="font-bold text-ink text-[13px]">{v.supplierName || v.supplierTin}</p>
                <p className="text-[11px] text-ink-subtle tabular">{v.supplierTin} · invoice {v.supplierInvoiceNo}</p>
              </td>
              <td className="px-3 py-2.5 text-ink-muted">{kraDate(v.salesDate)}</td>
              <td className="px-3 py-2.5 font-bold tabular text-ink">{formatMoney(v.totalCents)}</td>
              <td className="px-3 py-2.5 tabular text-ink-muted">{formatMoney(v.taxCents)}</td>
              <td className="px-3 py-2.5"><StatusPill status={pillFor(v.status)} label={labelFor(v.status)} /></td>
              <td className="px-3 py-2.5 text-right">
                <Button size="sm" variant={v.status === 'new' && manage ? 'primary' : 'ghost'} onClick={() => setOpen(v)}>
                  {v.status === 'new' && manage ? 'Review' : 'View'}
                </Button>
              </td>
            </tr>
          ))}
        </Table>
      )}
      {open && <SupplierInvoiceModal inv={open} manage={manage} onClose={() => setOpen(null)} onDone={() => { setOpen(null); load() }} />}
    </Card>
  )
}

function SupplierInvoiceModal({ inv, manage, onClose, onDone }: { inv: SupplierInvoice; manage: boolean; onClose: () => void; onDone: () => void }) {
  const products = useProducts()
  const [map, setMap] = useState<Record<number, number>>(() => Object.fromEntries(inv.lines.map((l) => [l.seq, l.productId])))
  const [busy, setBusy] = useState(false)
  const deciding = manage && inv.status === 'new'
  const unmatched = inv.lines.filter((l) => !map[l.seq]).length
  const decide = async (decision: 'accept' | 'reject') => {
    setBusy(true)
    try {
      await api.post(`/api/v1/etims/supplier-invoices/${inv.id}/decide`, { decision, lines: map })
      toast.success(decision === 'accept' ? 'Accepted with KRA' : 'Rejected with KRA', `${inv.supplierName || inv.supplierTin}, invoice ${inv.supplierInvoiceNo}`)
      onDone()
    } catch (e: any) {
      toast.error('KRA did not take it', e?.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal open onClose={onClose} title={`${inv.supplierName || inv.supplierTin} · invoice ${inv.supplierInvoiceNo}`} size="lg"
      footer={deciding ? (
        <>
          <Button variant="ghost" onClick={() => decide('reject')} disabled={busy || unmatched > 0}>Reject</Button>
          <Button variant="primary" onClick={() => decide('accept')} disabled={busy || unmatched > 0}>
            {busy ? <Spinner /> : null} Accept
          </Button>
        </>
      ) : undefined}
    >
      <div className="space-y-3">
        {inv.error && <p className="text-[12.5px] text-danger-text">Last try: {inv.error}</p>}
        {deciding && (
          <p className="text-[12.5px] text-ink-muted">
            KRA needs each line matched to one of your products. Lines with a matching barcode or name are matched already.
            {unmatched > 0 && <b> {unmatched} line(s) still need a product.</b>}
          </p>
        )}
        {inv.status !== 'new' && (
          <p className="text-[12.5px] text-ink-muted">
            {labelFor(inv.status)} by {inv.decidedBy}{inv.purchaseNo ? `, KRA purchase number ${inv.purchaseNo}` : ''}.
          </p>
        )}
        <Table head={['Supplier line', 'Qty', 'Total', 'Your product']}>
          {inv.lines.map((l) => (
            <tr key={l.seq}>
              <td className="px-3 py-2">
                <p className="text-[13px] text-ink">{l.name}</p>
                <p className="text-[11px] text-ink-subtle tabular">{l.barcode || l.itemCode} · tax {l.taxType}</p>
              </td>
              <td className="px-3 py-2 tabular text-ink-muted">{l.qty} {l.unit}</td>
              <td className="px-3 py-2 tabular font-bold text-ink">{formatMoney(l.totalCents)}</td>
              <td className="px-3 py-2">
                {deciding
                  ? <ProductSelect value={map[l.seq] || 0} onChange={(id) => setMap((m) => ({ ...m, [l.seq]: id }))} products={products} label={`Product for ${l.name}`} />
                  : <span className="text-ink-muted text-[12.5px]">{products.find((p) => p.id === (map[l.seq] || 0))?.name ?? '-'}</span>}
              </td>
            </tr>
          ))}
        </Table>
        <p className="text-[11.5px] text-ink-subtle">Accepting tells KRA you received this invoice. To add the goods to stock, receive a purchase order as usual.</p>
      </div>
    </Modal>
  )
}

export function ImportsTab({ manage }: { manage: boolean }) {
  const [list, setList] = useState<ImportItem[] | null>(null)
  const [choice, setChoice] = useState<Record<number, number>>({})
  const [busy, setBusy] = useState(0)
  const products = useProducts()
  const load = async () => {
    try {
      const l = await api.get<ImportItem[]>('/api/v1/etims/imports')
      setList(l)
      setChoice(Object.fromEntries(l.map((i) => [i.id, i.productId])))
    } catch (e: any) {
      setList([])
      toast.error('Could not load imports', e?.message)
    }
  }
  useEffect(() => { load() }, [])
  const decide = async (it: ImportItem, decision: 'accept' | 'reject') => {
    setBusy(it.id)
    try {
      await api.post(`/api/v1/etims/imports/${it.id}/decide`, { decision, productId: choice[it.id] || 0 })
      toast.success(decision === 'accept' ? 'Import accepted with KRA' : 'Import rejected with KRA', it.name)
      load()
    } catch (e: any) {
      toast.error('KRA did not take it', e?.message)
    } finally {
      setBusy(0)
    }
  }
  return (
    <Card
      title="Customs imports from KRA"
      sub="Confirm each imported line against one of your products"
      actions={manage ? <RefreshButton path="/api/v1/etims/imports/refresh" what="import lines" onDone={load} /> : undefined}
      pad={false}
    >
      {!list ? (
        <div className="py-12 flex justify-center"><Spinner /></div>
      ) : list.length === 0 ? (
        <EmptyState icon={<PackageOpen size={24} strokeWidth={2.25} />} title="No imports" body="Only shops that import goods themselves see lines here." />
      ) : (
        <Table head={['Import line', 'Qty', 'Value', 'Your product', '']}>
          {list.map((it) => (
            <tr key={it.id}>
              <td className="px-3 py-2.5">
                <p className="font-bold text-ink text-[13px]">{it.name}</p>
                <p className="text-[11px] text-ink-subtle tabular">
                  {it.declarationNo || it.taskCode} · {kraDate(it.declarationDate)} · HS {it.hsCode}{it.origin ? ` · from ${it.origin}` : ''}
                </p>
                {it.error && <p className="text-[11px] text-danger-text">{it.error}</p>}
              </td>
              <td className="px-3 py-2.5 tabular text-ink-muted">{it.qty} {it.unit}</td>
              <td className="px-3 py-2.5 tabular text-ink-muted">{it.amount ? `${it.currency} ${it.amount.toLocaleString()}` : '-'}</td>
              <td className="px-3 py-2.5">
                {it.status === 'new' && manage
                  ? <ProductSelect value={choice[it.id] || 0} onChange={(id) => setChoice((c) => ({ ...c, [it.id]: id }))} products={products} label={`Product for ${it.name}`} />
                  : <StatusPill status={pillFor(it.status)} label={labelFor(it.status)} />}
              </td>
              <td className="px-3 py-2.5 text-right whitespace-nowrap">
                {it.status === 'new' && manage && (
                  <span className="inline-flex gap-1">
                    <Button size="sm" variant="ghost" disabled={busy === it.id} onClick={() => decide(it, 'reject')}>Reject</Button>
                    <Button size="sm" variant="primary" disabled={busy === it.id || !choice[it.id]} onClick={() => decide(it, 'accept')}>Accept</Button>
                  </span>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </Card>
  )
}

export function EtimsNotices() {
  const [list, setList] = useState<EtimsNotice[] | null>(null)
  const [open, setOpen] = useState<EtimsNotice | null>(null)
  const load = async () => {
    try {
      setList(await api.get<EtimsNotice[]>('/api/v1/etims/notices'))
    } catch {
      setList([])
    }
  }
  useEffect(() => { load() }, [])
  const unread = (list ?? []).filter((n) => !n.readAt).length
  const read = async (n: EtimsNotice) => {
    setOpen(n)
    if (!n.readAt) {
      await api.post(`/api/v1/etims/notices/${n.id}/read`, {}).catch(() => undefined)
      load()
    }
  }
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h4 className="font-bold text-ink text-[14px] inline-flex items-center gap-1.5">
          <Bell size={15} strokeWidth={2.25} aria-hidden /> Notices from KRA{unread > 0 ? ` (${unread} new)` : ''}
        </h4>
        <RefreshButton path="/api/v1/etims/notices/refresh" what="notices" onDone={load} />
      </div>
      {!list ? <Spinner /> : list.length === 0 ? (
        <p className="text-[12.5px] text-ink-muted">No notices. KRA uses these for maintenance windows and rule changes.</p>
      ) : (
        <ul className="rounded-input border border-line divide-y divide-line">
          {list.slice(0, 20).map((n) => (
            <li key={n.id}>
              <button type="button" onClick={() => read(n)} className="w-full text-left p-2.5 hover:bg-surface-muted">
                <p className={`text-[13px] ${n.readAt ? 'text-ink-muted' : 'font-bold text-ink'}`}>{n.title || `Notice ${n.noticeNo}`}</p>
                <p className="text-[11px] text-ink-subtle">{kraDate(n.date)}</p>
              </button>
            </li>
          ))}
        </ul>
      )}
      <Modal open={open !== null} onClose={() => setOpen(null)} title={open?.title || 'KRA notice'}>
        {open && (
          <div className="space-y-2 text-[13px] text-ink">
            <p className="text-[11px] text-ink-subtle">{kraDate(open.date)} · notice {open.noticeNo}</p>
            <p className="whitespace-pre-wrap">{open.body}</p>
            {open.url && <a className="text-brand underline" href={open.url} target="_blank" rel="noreferrer noopener">Open on KRA's site</a>}
          </div>
        )}
      </Modal>
    </section>
  )
}
