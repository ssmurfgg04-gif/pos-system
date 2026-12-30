// POS terminal — the money screen. Desktop is a deliberately designed
// three-zone layout: app chrome (header + dark nav rail live in shell.tsx),
// the product workspace (search → categories → toolbar → 5-column grid with
// photos, stock badges and dedicated + buttons), and the 430px checkout rail
// (CheckoutRail) that owns cart + payment — including in-rail STK/Paystack
// feedback, so nothing ever opens in an external window or tab.
//
// Barcode entry works two ways: focused typing into the search box (exact
// match auto-adds) AND a global HID listener so hardware USB/Bluetooth
// scanners fire straight into the cart with no input focused at all.
//
// Under 1024px the checkout rail becomes a bottom sheet with the SAME
// component — one checkout experience everywhere.

import { useEffect, useMemo, useRef, useState } from 'react'
import { api, Category, Product, ProductUnit } from '../lib/api'
import { findByBarcode, packBaseMilli } from '../lib/packs'
import { findScaleLabel, useScale, type ScaleConfig } from '../lib/scaleLabels'
import { useCart } from '../stores/cart'
import { useBranding } from '../stores/branding'
import { useAuth } from '../stores/auth'
import { usePosSearch } from '../stores/search'
import { formatMoney, formatMoneyCompact } from '../lib/money'
import { useT } from '../lib/i18n'
import { fmtQty, isFractionUnit, parseQtyInput, unitLabel } from '../lib/qty'
import { tierPriceCents } from '../lib/pricing'
import { lowStockAt } from '../lib/stock'
import { Button, EmptyState, Input, Modal, Spinner, ErrorBoundary } from '../components/ui'
import { ProductPhoto } from '../components/ProductPhoto'
import { CameraScanner } from '../components/CameraScanner'
import { cameraScanSupported } from '../lib/cameraScan'
import { VariantPicker } from '../components/VariantPicker'
import { groupStockMilli, isOut, priceRange, shelfItems, type ShelfItem } from '../lib/variants'
import { CheckoutRail } from '../components/CheckoutRail'
import { HeldSalesDrawer } from '../components/HeldSalesDrawer'
import { holdLocally, isNetworkError, localHeldSales, pushLocalHeld } from '../offline/held'
import { useNet } from '../offline/heartbeat'
import { ReceiptModal } from '../components/Receipt'
import { toast } from '../stores/toasts'
import { beep } from '../lib/beep'
import { navigate } from '../lib/router'
import { onWsEvent, onWsReconnect } from '../ws/client'
import type { WsEvent } from '../ws/client'
import { Order } from '../lib/api'
import {
  ShoppingCart, Search, Plus, Minus, LayoutGrid, List, ArrowUpDown, Scale, Camera,
} from 'lucide-react'

type SortKey = 'featured' | 'name' | 'price-asc' | 'price-desc'

export function Pos() {
  const { user } = useAuth()
  const cart = useCart()
  const [cameraOpen, setCameraOpen] = useState(false)
  const canCamera = useMemo(() => cameraScanSupported(), [])
  const branding = useBranding((s) => s.branding)
  const [products, setProducts] = useState<Product[] | null>(null)
  // v1.15 pack sizes on sale (a crate, a bale): their barcodes and prices.
  const [units, setUnits] = useState<ProductUnit[]>([])
  const [categories, setCategories] = useState<Category[]>([])
  const search = usePosSearch((s) => s.query)
  const setSearch = usePosSearch((s) => s.setQuery)
  const [cat, setCat] = useState<number | 'all'>('all')
  const [sort, setSort] = useState<SortKey>('featured')
  const [view, setView] = useState<'grid' | 'list'>('grid')
  const [sheetOpen, setSheetOpen] = useState(false)
  const [payNonce, setPayNonce] = useState(0)
  const tr = useT()
  const [receiptFor, setReceiptFor] = useState<Order | null>(null)
  const [payConfig, setPayConfig] = useState<import('../lib/api').PaymentConfig | null>(null)
  const [heldOpen, setHeldOpen] = useState(false)
  // A payment in flight (or an open receipt/park modal inside the rail) must
  // keep the mobile sheet mounted: closing it kills the poll timers while
  // the cart survives — the cashier would re-charge the same basket.
  const [railBusy, setRailBusy] = useState(false)
  const [heldCount, setHeldCount] = useState(0)
  const searchRef = useRef<HTMLInputElement>(null)

  const canHold = !!user?.permissions.includes('pos.hold')

  const loadingRef = useRef(false)
  const load = async () => {
    // In-flight guard: a WS reconnect landing during the post-payment
    // load() used to stack two full-catalog refetches on the same render.
    if (loadingRef.current) return
    loadingRef.current = true
    try {
      const [p, c] = await Promise.all([
        api.get<Product[]>('/api/v1/products'),
        api.get<Category[]>('/api/v1/categories'),
      ])
      setProducts(p)
      setCategories(c)
      // An older server has no packs; the till still sells pieces.
      api.get<ProductUnit[]>('/api/v1/product-units')
        .then((u) => setUnits(Array.isArray(u) ? u : []))
        .catch(() => setUnits([]))
      // v1.15 scale labels; an older server has none (keep what we had).
      api.get<ScaleConfig>('/api/v1/scale/config')
        .then((c) => useScale.getState().set(c && Array.isArray(c.formats) ? c : null))
        .catch(() => {})
    } catch (e: any) {
      // Offline is an expected, non-alarming state (banner handles it).
      if (navigator.onLine) toast.error('Could not load products', e?.message)
    } finally {
      loadingRef.current = false
    }
  }

  useEffect(() => {
    load()
    // Barcode/keyboard focus shortcut.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F2') {
        e.preventDefault()
        searchRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // The socket reconnecting means we were cut off — other tills may have
  // changed prices/stock during the gap. Refetch once (cheap; this page
  // previously sold at stale prices after every reconnect).
  useEffect(() => onWsReconnect(load), [])

  // Tender capabilities (Paystack switch, credit & loyalty programs).
  useEffect(() => {
    api.get<import('../lib/api').PaymentConfig>('/api/v1/payments/config')
      .then((c) => setPayConfig(c && !Array.isArray(c) ? c : null))
      .catch(() => setPayConfig(null))
  }, [])

  const online = useNet((s) => s.online)
  // Parked-sale count — refreshes on WS pushes and local park/resume.
  useEffect(() => {
    if (!canHold) return
    const refreshHeld = () => {
      // v1.15: sales parked on this till while offline count too; send
      // them to the server first whenever it answers.
      pushLocalHeld((body) => api.post('/api/v1/held-sales', body))
        .catch(() => 0)
        .then(() => api.get<import('../lib/api').HeldSale[]>('/api/v1/held-sales'))
        .then((l) => setHeldCount((Array.isArray(l) ? l.length : 0) + localHeldSales().length))
        .catch(() => setHeldCount(localHeldSales().length)) // offline — the banner already explains
    }
    refreshHeld()
    // Static demo builds have no socket; count refreshes on local actions.
    return onWsEvent('HELD_SALES_UPDATED' as WsEvent, refreshHeld)
    // `online` re-runs this on reconnect so sales parked here get sent.
  }, [canHold, online])

  // Global HID barcode scanner listener — no input focus required.
  useEffect(() => {
    let buf = ''
    let lastKey = 0
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      const inInput = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)
      if (inInput) {
        buf = '' // the focused search box handles scanners itself
        return
      }
      if (e.key === 'Enter') {
        const burst = buf.length >= 4 && Date.now() - lastKey < 150
        const code = buf
        buf = ''
        if (burst && products) {
          const hit = findByBarcode(products, units, code)
          if (hit) {
            if (hit.unit) addPack(hit.product, hit.unit)
            else addToCart(hit.product)
            if (navigator.vibrate) navigator.vibrate(15)
          } else if (!addScaleLabel(code)) {
            unknownBarcode(code)
          }
          e.preventDefault()
        }
        return
      }
      if (e.key.length === 1) {
        if (Date.now() - lastKey > 150) buf = '' // too slow — human typing
        buf += e.key
        lastKey = Date.now()
      } else if (e.key !== 'Shift') {
        buf = ''
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [products, units])

  const filtered = useMemo(() => {
    if (!products) return []
    const q = search.trim().toLowerCase()
    const list = products.filter((p) => {
      if (!p.active) return false
      if (cat !== 'all' && p.categoryId !== cat) return false
      if (q && !p.name.toLowerCase().includes(q) && !p.sku.toLowerCase().includes(q) && !p.barcode.includes(q)) return false
      return true
    })
    switch (sort) {
      case 'name': return [...list].sort((a, b) => a.name.localeCompare(b.name))
      case 'price-asc': return [...list].sort((a, b) => a.priceCents - b.priceCents)
      case 'price-desc': return [...list].sort((a, b) => b.priceCents - a.priceCents)
      default: return list
    }
  }, [products, search, cat, sort])

  // v1.19: a product in several sizes and colours is one tile; a tap asks
  // which one. The picker holds the group's key, not its rows, so stock on
  // it stays live while it is open.
  const shelf = useMemo(
    () => shelfItems(filtered, (products ?? []).filter((p) => p.active), search.trim() !== ''),
    [filtered, products, search],
  )
  const [picking, setPicking] = useState<string | null>(null)
  const pickItem = useMemo(() => {
    const items = picking ? (products ?? []).filter((p) => p.active && p.variantGroup === picking) : []
    return items.length ? shelfItems(items, items)[0] : null
  }, [picking, products])
  const tapItem = (it: ShelfItem) => (it.grouped ? setPicking(it.key) : addToCart(it.items[0]))

  // Barcode exact-match auto-add (scanner "types" the code + Enter into the focused search).
  useEffect(() => {
    const q = search.trim()
    if (!q || !products) return
    const hit = findByBarcode(products, units, q)
    if (hit) {
      if (hit.unit) addPack(hit.product, hit.unit)
      else addWithTier(hit.product)
      setSearch('')
    } else if (addScaleLabel(q)) {
      setSearch('')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, products, units])

  const totals = cart.totals()

  /** Live quantity of a product in the shared cart in MILLI (0 when absent) —
   *  drives the quantity-aware product card controls. */
  const cartQty = (productId: number) =>
    cart.lines.find((l) => l.productId === productId && !l.unitId)?.qtyMilli ?? 0

  // v1.6.3 wholesale tier: every cart add goes through here so a wholesale
  // customer on the sale starts new lines at the product's wholesale price
  // (products without one stay at retail — tierPriceCents is the rule).
  // Only a line still at the catalog retail price follows the tier; a
  // manually overridden price is never touched.
  const addWithTier = (p: Product, qtyMilli = 1000) => {
    cart.add(p, qtyMilli)
    const target = tierPriceCents(p, useCart.getState().priceTier)
    if (target === p.priceCents) return
    const line = useCart.getState().lines.find((l) => l.productId === p.id && !l.unitId)
    if (line && line.unitPriceCents === p.priceCents) cart.setUnitPrice(p.id, target)
  }

  /** v1.15: one more pack (a crate, a bale) at the pack price. */
  const addPack = (p: Product, u: ProductUnit) => {
    const inCart = useCart.getState().lines
      .filter((l) => l.productId === p.id)
      .reduce((n, l) => n + (l.unitFactorMilli ? packBaseMilli(l.qtyMilli, l.unitFactorMilli) : l.qtyMilli), 0)
    if (p.trackStock && inCart + u.factorMilli > p.stockQtyMilli) {
      toast.error('Not enough stock', `${p.name}: ${fmtQty(p.stockQtyMilli)} ${unitLabel(p.unit)} on the shelf`)
      return
    }
    cart.add(p, 1000, u)
  }

  const addToCart = (p: Product) => {
    if (p.trackStock && p.stockQtyMilli <= 0) {
      toast.error('Out of stock', p.name)
      return
    }
    addWithTier(p, 1000)
    if (navigator.vibrate) navigator.vibrate(10)
  }

  /** v1.15: a shop-scale label (weight or price in the barcode). True when
   *  the code was a scale label, whether or not it could be sold. */
  const addScaleLabel = (code: string): boolean => {
    if (!products) return false
    const sh = findScaleLabel(products, useScale.getState().config, code)
    if (!sh) return false
    if ('error' in sh) {
      toast.error('Scale label', sh.error)
      return true
    }
    addToCartMilli(sh.product, sh.qtyMilli)
    toast.success(`${sh.product.name}, ${fmtQty(sh.qtyMilli)} ${unitLabel(sh.product.unit)}`, 'Added from the scale label')
    return true
  }

  /** A scanned code from the phone camera (v1.15): the same lookup as a
   *  handheld scanner. Returns a short line for the camera screen. */
  const scanCode = (code: string): string => {
    if (!products) return 'Products are still loading'
    const hit = findByBarcode(products, units, code)
    if (hit) {
      if (hit.unit) {
        addPack(hit.product, hit.unit)
        return `Added ${hit.product.name}, ${hit.unit.name}`
      }
      addToCart(hit.product)
      return `Added ${hit.product.name}`
    }
    if (addScaleLabel(code)) return 'Read a scale label'
    unknownBarcode(code)
    return `Barcode ${code} not found`
  }

  /** v1.16: an unknown scan used to only filter the grid to nothing. Beep,
   *  say so, and clear the box for the next scan. */
  const unknownBarcode = (code: string) => {
    beep()
    toast.error('Barcode not found', `${code} isn't on any product. Add it in Inventory, or search by name.`)
  }

  /** Enter in the search box: an unknown barcode beeps and clears; a
   *  search with exactly one product adds it. */
  const onSearchEnter = () => {
    const q = search.trim()
    if (!q || !products) return
    if (findByBarcode(products, units, q) || addScaleLabel(q)) { setSearch(''); return }
    if (/^\d{6,}$/.test(q)) {
      unknownBarcode(q)
      setSearch('')
      return
    }
    if (shelf.length === 1) {
      tapItem(shelf[0])
      setSearch('')
    }
  }

  /** Fraction-aware add: the cashier typed "0.5" on a weighed product. */
  const addToCartMilli = (p: Product, qtyMilli: number) => {
    if (p.trackStock && qtyMilli > p.stockQtyMilli) {
      toast.error('Not enough stock', `${p.name}: ${fmtQty(p.stockQtyMilli)} ${unitLabel(p.unit)} on the shelf`)
      return
    }
    addWithTier(p, qtyMilli)
    if (navigator.vibrate) navigator.vibrate(10)
  }

  // Rehydrate a parked cart: match held productIds against the loaded
  // catalog (deleted products are skipped with a warning), restore the
  // customer + note. The drawer deletes the hold only after this succeeds.
  const resumeHeld = async (sale: import('../lib/api').HeldSale) => {
    if (!products) throw new Error('Products are still loading, try again in a second')
    // A hold IS a sale: resuming replaces whatever is in the cart instead of
    // merging (two merged baskets under one customer is a money bug, not a
    // convenience). The replaced basket is auto-held so nothing is lost.
    if (useCart.getState().lines.length > 0) {
      const replaced = useCart.getState().lines.map((l) => ({ productId: l.productId, qtyMilli: l.qtyMilli, unitId: l.unitId }))
      const name = useCart.getState().customerName || 'Replaced basket'
      const hold = { refName: name, cart: { items: replaced, paymentMethod: 'cash' as const } }
      try {
        await api.post('/api/v1/held-sales', hold)
        toast.info('Previous cart held', 'It moved to Held sales, resume or discard it there')
      } catch (e) {
        // v1.15: offline, keep it on this till instead.
        let kept = false
        if (isNetworkError(e)) {
          try {
            holdLocally(hold, useAuth.getState().user?.username || '')
            kept = true
            toast.info('Previous cart held on this till', 'It moved to Held sales, resume or discard it there')
          } catch {
            /* storage full */
          }
        }
        if (!kept) {
          toast.error('Cart not empty', 'Clear or hold the current cart before resuming a held sale')
          return
        }
      }
    }
    useCart.getState().clear()
    let missing = 0
    for (const it of sale.items) {
      const p = products.find((x) => x.id === it.productId)
      if (!p) {
        missing++
        continue
      }
      // Held items carry no prices — they come back at catalog retail
      // (the tier was reset with the clear above; re-picking the customer
      // re-applies it via the rail's picker).
      const u = it.unitId ? units.find((x) => x.id === it.unitId && x.active && x.priceCents > 0) : undefined
      if (it.unitId && !u) {
        missing++ // the pack was removed since the sale was held
        continue
      }
      cart.add(p, it.qtyMilli, u)
    }
    if (sale.customerName) cart.setCustomerName(sale.customerName)
    if (sale.note) cart.setNote(sale.note)
    if (missing > 0) {
      toast.error('Some items skipped', `${missing} product(s) no longer exist in the catalog, check the cart`)
    }
  }

  const rail = (
    <ErrorBoundary label="checkout-rail" compact>
      <CheckoutRail
        products={products}
        units={units}
        payConfig={payConfig}
        onOrderPaid={(o) => {
          if (!o) { cart.clear(); setSheetOpen(false); return } // offline-queued sale — start fresh
          try {
            // Verified success: reset the workspace NOW so product cards
            // stop showing "IN CART" badges for items that just sold. The
            // Paid panel + receipt are order-driven and stay put.
            cart.clear()
            load()
            toast.success(`Sale complete, ${o.number}`, formatMoney(o.totalCents))
            setReceiptFor(o)
          } catch (e) {
            // A toast/receipt hiccup must never take the POS down after money moved.
            console.error('post-payment UI error', e)
          }
        }}
        onOrderVoided={(o) => {
          load()
          toast.success(`Sale ${o.number} cancelled`, o.voidReason || undefined)
        }}
        canHold={canHold}
        heldCount={heldCount}
        onOpenHeld={() => setHeldOpen(true)}
        onBusyChange={setRailBusy}
        openPayNonce={payNonce}
      />
    </ErrorBoundary>
  )

  return (
    <div className="h-full flex min-h-0">
      {/* ── Product workspace ─────────────────────────────────────────── */}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col">
        {/* Search + mobile cart button */}
        <div className="flex gap-2 items-center shrink-0">
          <div className="relative flex-1">
            <Search size={16} strokeWidth={2.5} className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-subtle pointer-events-none" aria-hidden />
            <Input
              ref={searchRef as any}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Scan barcode or search products… (F2)"
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); onSearchEnter() } }}
              className="h-11 text-sm pl-9"
              autoFocus
            />
          </div>
          {canCamera && (
            <Button variant="ghost" onClick={() => setCameraOpen(true)} className="h-11 shrink-0" aria-label="Scan with camera" title="Scan with camera">
              <Camera size={17} strokeWidth={2.25} aria-hidden />
            </Button>
          )}
          <div className="hidden md:block lg:hidden shrink-0">
            <Button variant="primary" onClick={() => setSheetOpen(true)} disabled={cart.lines.length === 0} className="h-11 relative">
              <ShoppingCart size={17} strokeWidth={2.25} aria-hidden />
              {formatMoneyCompact(totals.total)}
              {cart.lines.length > 0 && (
                <span className="absolute -top-2 -right-2 min-w-5 h-5 px-1 rounded-pill bg-danger text-white text-sm font-semibold flex items-center justify-center border border-surface tabular">
                  {fmtQty(totals.count * 1000)}
                </span>
              )}
            </Button>
          </div>
        </div>

        {/* Categories */}
        <div className="pt-2.5 pb-2 flex gap-2 overflow-x-auto shrink-0" role="tablist" aria-label="Categories">
          <CategoryChip active={cat === 'all'} onClick={() => setCat('all')}>{tr('sell.all')}</CategoryChip>
          {categories.map((c) => (
            <CategoryChip key={c.id} active={cat === c.id} onClick={() => setCat(c.id)}>{c.name}</CategoryChip>
          ))}
        </div>

        {/* Toolbar: count + sort + view toggle */}
        <div className="pb-2.5 flex items-center gap-2 shrink-0">
          <h1 className="hidden min-[480px]:block text-base font-semibold text-ink whitespace-nowrap truncate min-w-0">
            {cat === 'all' ? tr('sell.allProducts') : categories.find((c) => c.id === cat)?.name || tr('sell.products')}
            <span className="text-ink-subtle font-normal"> ({shelf.length})</span>
          </h1>
          <div className="ml-auto flex items-center gap-2">
            <div className="relative">
              <ArrowUpDown size={14} strokeWidth={2.5} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-subtle pointer-events-none" aria-hidden />
              <select
                value={sort}
                onChange={(e) => setSort(e.target.value as SortKey)}
                aria-label="Sort products"
                className="min-h-11 md:min-h-9 pl-8 pr-7 bg-surface border border-line-strong rounded-input text-sm text-ink appearance-none"
              >
                <option value="featured">{tr('sell.sortFeatured')}</option>
                <option value="name">{tr('sell.sortName')}</option>
                <option value="price-asc">{tr('sell.sortPriceUp')}</option>
                <option value="price-desc">{tr('sell.sortPriceDown')}</option>
              </select>
            </div>
            <div className="flex bg-surface border border-line-strong rounded-input overflow-hidden" role="group" aria-label="View">
              <button
                onClick={() => setView('grid')}
                aria-pressed={view === 'grid'}
                title="Grid view"
                className={`w-11 h-11 md:w-9 md:h-9 flex items-center justify-center ${view === 'grid' ? 'bg-brand-soft text-brand' : 'text-ink-subtle hover:text-ink'}`}
              >
                <LayoutGrid size={15} strokeWidth={2.25} aria-hidden />
              </button>
              <button
                onClick={() => setView('list')}
                aria-pressed={view === 'list'}
                title="List view"
                className={`w-11 h-11 md:w-9 md:h-9 flex items-center justify-center ${view === 'list' ? 'bg-brand-soft text-brand' : 'text-ink-subtle hover:text-ink'}`}
              >
                <List size={15} strokeWidth={2.25} aria-hidden />
              </button>
            </div>
          </div>
        </div>

        {/* Products */}
        <div className="flex-1 min-h-0 overflow-y-auto bg-surface border border-line rounded-card p-2.5">
          {!products ? (
            <div className="py-16 flex justify-center"><Spinner className="w-7 h-7 border-4" /></div>
          ) : filtered.length === 0 ? (
            <EmptyState
              title={search ? `Nothing matches “${search}”` : 'No products yet'}
              body={search ? 'Check the spelling, or scan the barcode again.' : user?.permissions.includes('products.manage') ? 'Add the ten things you sell most. You can add the rest when the shop is quiet.' : 'Ask the shop owner or a manager to add products, then start selling.'}
              action={!search ? (user?.permissions.includes('products.manage') && (
                <div className="flex flex-wrap justify-center gap-2">
                  <Button variant="primary" onClick={() => navigate('/inventory')}>Add products</Button>
                  {user.permissions.includes('settings.manage') && <Button variant="secondary" onClick={() => navigate('/help')}>See the first steps</Button>}
                </div>
              )) : <Button variant="secondary" onClick={() => setSearch('')}>Clear search</Button>}
            />
          ) : view === 'grid' ? (
            <div className="grid grid-cols-2 min-[480px]:grid-cols-3 md:grid-cols-[repeat(auto-fill,minmax(148px,1fr))] gap-2">
              {shelf.map((it) => it.grouped ? (
                <GroupCard key={it.key} item={it} qty={it.items.reduce((n, p) => n + cartQty(p.id), 0)} onOpen={() => tapItem(it)} />
              ) : it.items.map((p) => (
                <ProductCard
                  key={p.id}
                  p={p}
                  qty={cartQty(p.id)}
                  onAdd={() => addToCart(p)}
                  onInc={() => addToCart(p)}
                  onDec={() => cart.setQty(p.id, cartQty(p.id) - 1000)}
                  onAddMilli={(m) => addToCartMilli(p, m)}
                />
              )))}
            </div>
          ) : (
            <div className="space-y-1.5">
              {shelf.map((it) => it.grouped ? (
                <GroupRow key={it.key} item={it} qty={it.items.reduce((n, p) => n + cartQty(p.id), 0)} onOpen={() => tapItem(it)} />
              ) : it.items.map((p) => (
                <ProductRow
                  key={p.id}
                  p={p}
                  qty={cartQty(p.id)}
                  onAdd={() => addToCart(p)}
                  onInc={() => addToCart(p)}
                  onDec={() => cart.setQty(p.id, cartQty(p.id) - 1000)}
                  onAddMilli={(m) => addToCartMilli(p, m)}
                />
              )))}
            </div>
          )}
        </div>

        {/* Phone: total + Charge always in thumb reach (UI review #5).
            Opens the sheet straight on the payment step. */}
        {cart.lines.length > 0 && (
          <div className="md:hidden shrink-0 pt-2" data-testid="charge-bar">
            <button
              type="button"
              onClick={() => { setPayNonce((n) => n + 1); setSheetOpen(true) }}
              className="w-full min-h-14 px-4 rounded-input bg-brand text-white font-semibold flex items-center gap-3 shadow-brand active:bg-brand-strong"
            >
              <span className="flex flex-col items-start leading-tight">
                <span className="text-sm font-semibold opacity-90">{tr('cart.items', { n: fmtQty(totals.count * 1000) })}</span>
                <span className="text-xl tabular">{formatMoney(totals.total)}</span>
              </span>
              <span className="ml-auto text-base inline-flex items-center gap-1">{tr('cart.charge')} →</span>
            </button>
            <button
              type="button"
              onClick={() => setSheetOpen(true)}
              className="w-full min-h-11 text-sm font-semibold text-brand underline"
            >
              {tr('cart.title')} ({fmtQty(totals.count * 1000)})
            </button>
          </div>
        )}
      </div>

      {/* ── Checkout rail (desktop) ───────────────────────────────────── */}
      <aside className="hidden lg:flex lg:flex-col w-[380px] shrink-0 ml-3 min-h-0 bg-surface border border-line rounded-card">
        {rail}
      </aside>

      {/* Mobile checkout sheet, the same rail in a modal */}
      <Modal
        open={sheetOpen}
        onClose={() => {
          if (railBusy) {
            toast.info('Payment in progress', 'Wait for the payment to finish or cancel it first')
            return
          }
          setSheetOpen(false)
        }}
        title={tr('cart.title')}
        size="md"
      >
        <div className="h-[80vh] sm:h-[70vh] -mx-5 -my-4">
          {rail}
        </div>
      </Modal>

      {pickItem && (
        <VariantPicker
          item={pickItem}
          cartQty={cartQty}
          onPick={(p) => { addToCart(p); setPicking(null) }}
          onClose={() => setPicking(null)}
        />
      )}
      <CameraScanner open={cameraOpen} onClose={() => setCameraOpen(false)} onCode={scanCode} />
      <HeldSalesDrawer
        open={heldOpen}
        onClose={() => setHeldOpen(false)}
        onResume={resumeHeld}
        onChanged={() => {
          api.get<import('../lib/api').HeldSale[]>('/api/v1/held-sales')
            .then((l) => setHeldCount((Array.isArray(l) ? l.length : 0) + localHeldSales().length))
            .catch(() => setHeldCount(localHeldSales().length))
        }}
      />

      <ReceiptModal
        open={!!receiptFor}
        order={receiptFor!}
        branding={branding}
        onClose={() => setReceiptFor(null)}
        justPaid
      />
    </div>
  )
}

function CategoryChip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className={`min-h-11 md:min-h-9 px-4 rounded-pill border font-semibold text-sm whitespace-nowrap transition-colors ${
        active ? 'bg-brand border-brand text-white' : 'bg-surface text-ink-muted border-line hover:text-ink hover:border-line-strong'
      }`}
    >
      {children}
    </button>
  )
}

/** Fraction-aware qty entry for weighed goods (allowFraction): the cashier
 *  types "0.5" and the parsed MILLI quantity rides into the cart. */
function FractionQtyInput({ p, onAddMilli }: { p: Product; onAddMilli: (milli: number) => void }) {
  const [val, setVal] = useState('')
  // v1.15: a scale wired to this till fills the weight in.
  const scaleSet = useScale((s) => !!s.config?.scaleSet)
  const [weighing, setWeighing] = useState(false)
  const weigh = async () => {
    setWeighing(true)
    try {
      const r = await api.get<{ weightMilli: number; stable: boolean }>('/api/v1/scale/read')
      const q = p.unit === 'g' || p.unit === 'ml' ? r.weightMilli * 1000 : r.weightMilli
      if (!(q > 0)) {
        toast.error('Nothing on the scale', 'Put the item on the scale and press Weigh again')
        return
      }
      setVal(fmtQty(q))
      if (!r.stable) toast.error('The scale is still moving', 'Check the weight, or press Weigh again once it settles')
    } catch (e: any) {
      toast.error('Couldn’t read the scale', e?.message)
    } finally {
      setWeighing(false)
    }
  }
  const submit = () => {
    const m = parseQtyInput(val)
    if (m === null) {
      toast.error('Enter a quantity', `Type ${p.unit || 'pc'}s like 0.5 or 2`)
      return
    }
    onAddMilli(m)
    setVal('')
  }
  return (
    <div className="flex items-center gap-1 h-11 md:h-9 rounded-input border border-line-strong bg-surface px-1.5" role="group" aria-label={`Weigh ${p.name} into the cart`}>
      <input
        type="text"
        inputMode="decimal"
        value={val}
        onChange={(e) => setVal(e.target.value.replace(/[^\d.]/g, ''))}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit() } }}
        placeholder="0.5"
        aria-label={`${p.name} quantity in ${unitLabel(p.unit)}`}
        className="w-14 min-w-0 bg-transparent text-center font-semibold text-sm tabular text-ink placeholder:text-ink-subtle/50 outline-none"
      />
      <span className="text-sm font-semibold text-ink-subtle shrink-0">{unitLabel(p.unit)}</span>
      {scaleSet && (
        <button
          onClick={weigh}
          disabled={weighing}
          aria-label={`Weigh ${p.name} on the scale`}
          title="Weigh on the scale"
          className="w-11 h-11 md:w-7 md:h-7 rounded-full border border-line-strong text-ink flex items-center justify-center shrink-0 hover:bg-surface-muted disabled:opacity-50"
        >
          <Scale size={13} strokeWidth={2.5} aria-hidden />
        </button>
      )}
      <button
        onClick={submit}
        aria-label={`Add ${p.name} by weight`}
        className="w-11 h-11 md:w-7 md:h-7 rounded-full bg-brand text-white flex items-center justify-center shrink-0 hover:brightness-110"
      >
        <Plus size={13} strokeWidth={3} aria-hidden />
      </button>
    </div>
  )
}

/** v1.19: one tile for a product in several sizes and colours. */
function GroupCard({ item, qty, onOpen }: { item: ShelfItem; qty: number; onOpen: () => void }) {
  const tr = useT()
  const out = item.items.every(isOut)
  const [low, high] = priceRange(item.items)
  const inCart = qty > 0
  return (
    <button
      onClick={onOpen}
      disabled={out}
      aria-label={out ? `${item.name}, out of stock` : `Choose size or colour of ${item.name}`}
      className={`relative text-left flex flex-col rounded-input border overflow-hidden transition-colors focus-visible:outline-2 focus-visible:outline-brand focus-visible:-outline-offset-2 ${
        out ? 'border-line bg-surface opacity-60' : inCart ? 'border-brand bg-brand-soft/40' : 'border-line bg-surface hover:border-line-strong'
      }`}
    >
      <div className="h-16 w-full bg-surface-muted overflow-hidden shrink-0">
        <ProductPhoto p={item.items.find((p) => p.hasImage) ?? item.items[0]} name={item.name} />
      </div>
      <div className="w-full flex-1 min-h-0 px-2 pt-1.5 pb-2 flex flex-col gap-1">
        <p className="text-sm leading-snug text-ink line-clamp-2 min-h-[2.5em]" title={item.name}>{item.name}</p>
        <div className="flex flex-wrap items-baseline justify-between gap-x-1">
          <span className={`text-base font-bold tabular whitespace-nowrap ${inCart ? 'text-brand' : 'text-ink'}`}>
            {low === high ? formatMoneyCompact(low) : tr('variant.from', { price: formatMoneyCompact(low) })}
          </span>
          <span className={`text-sm whitespace-nowrap ${out ? 'text-danger-text' : 'text-ink-muted'}`}>
            {out ? tr('variant.out') : tr('variant.choose', { n: item.items.length })}
          </span>
        </div>
        {inCart && <span className="text-sm font-semibold text-brand tabular">{tr('variant.inCart', { n: fmtQty(qty) })}</span>}
      </div>
    </button>
  )
}

function GroupRow({ item, qty, onOpen }: { item: ShelfItem; qty: number; onOpen: () => void }) {
  const tr = useT()
  const out = item.items.every(isOut)
  const stock = groupStockMilli(item.items)
  const [low, high] = priceRange(item.items)
  return (
    <button
      onClick={onOpen}
      disabled={out}
      aria-label={out ? `${item.name}, out of stock` : `Choose size or colour of ${item.name}`}
      className={`w-full text-left flex items-center gap-3 p-2 rounded-input border ${out ? 'bg-surface border-line opacity-60' : qty > 0 ? 'bg-brand-soft border-brand/50' : 'bg-surface border-line hover:border-line-strong'}`}
    >
      <span className="w-11 h-11 rounded-input overflow-hidden bg-surface-muted border border-line shrink-0 p-0.5">
        <ProductPhoto p={item.items.find((p) => p.hasImage) ?? item.items[0]} name={item.name} />
      </span>
      <span className="flex-1 min-w-0">
        <span className="block font-semibold text-sm text-ink leading-snug truncate">{item.name}</span>
        <span className="block text-sm text-ink-muted">{tr('variant.choose', { n: item.items.length })}{qty > 0 ? `, ${tr('variant.inCart', { n: fmtQty(qty) })}` : ''}</span>
      </span>
      {stock !== null && (
        <span className={`text-sm font-semibold tabular whitespace-nowrap ${out ? 'text-danger-text' : 'text-ink-muted'}`}>
          {out ? tr('variant.out') : tr('variant.left', { n: fmtQty(stock) })}
        </span>
      )}
      <span className="font-bold text-sm tabular whitespace-nowrap text-ink">
        {low === high ? formatMoneyCompact(low) : tr('variant.from', { price: formatMoneyCompact(low) })}
      </span>
    </button>
  )
}

function ProductCard({ p, qty, onAdd, onInc, onDec, onAddMilli }: {
  p: Product
  /** qty in MILLI. */
  qty: number
  onAdd: () => void
  onInc: () => void
  onDec: () => void
  onAddMilli: (milli: number) => void
}) {
  // v1.16: tap the tile to add. No "+ Add" button, no SKU line and no
  // stock badge over the photo, so 12 to 15 products fit at 1366px.
  const out = p.trackStock && p.stockQtyMilli <= 0
  const low = p.trackStock && !out && p.stockQtyMilli <= lowStockAt(p) * 1000
  const inCart = qty > 0
  const unit = unitLabel(p.unit)
  return (
    <div
      className={`relative flex flex-col rounded-input border overflow-hidden transition-colors ${
        out ? 'border-line bg-surface opacity-60' : inCart ? 'border-brand bg-brand-soft/40' : 'border-line bg-surface hover:border-line-strong'
      }`}
    >
      <button
        onClick={onAdd}
        disabled={out}
        aria-label={out ? `${p.name}, out of stock` : `Add ${p.name} to cart`}
        className="text-left flex flex-col flex-1 min-h-0 focus-visible:outline-2 focus-visible:outline-brand focus-visible:-outline-offset-2"
      >
        <div className="h-16 w-full bg-surface-muted overflow-hidden shrink-0">
          <ProductPhoto p={p} />
        </div>
        <div className="flex-1 min-h-0 px-2 pt-1.5 pb-2 flex flex-col gap-1">
          <p className="text-sm leading-snug text-ink line-clamp-2 min-h-[2.5em]" title={p.name}>{p.name}</p>
          <div className="flex items-baseline justify-between gap-1">
            <span className={`text-base font-bold tabular whitespace-nowrap ${inCart ? 'text-brand' : 'text-ink'}`}>{formatMoneyCompact(p.priceCents)}</span>
            {out ? (
              <span className="text-sm text-danger-text whitespace-nowrap">Out of stock</span>
            ) : low ? (
              <span className="text-sm text-pending-text tabular whitespace-nowrap">{fmtQty(p.stockQtyMilli)} left</span>
            ) : null}
          </div>
        </div>
      </button>
      {inCart && (
        // Once the item is in the sale the tile shows its count (− qty +),
        // so the cashier never has to hunt through the cart to adjust it.
        <div className="flex items-stretch border-t border-brand/30 h-11 md:h-9" role="group" aria-label={`${p.name} quantity in cart`}>
          <button
            onClick={onDec}
            aria-label={qty === 1000 ? `Remove ${p.name} from cart` : `Decrease ${p.name} quantity`}
            className="w-11 md:w-10 text-brand hover:bg-brand/10 flex items-center justify-center"
          >
            <Minus size={15} strokeWidth={2.5} aria-hidden />
          </button>
          <span className="flex-1 text-center font-semibold text-brand text-sm tabular flex items-center justify-center" aria-live="polite">{fmtQty(qty)}{isFractionUnit(p.unit) ? ` ${unit}` : ''} in cart</span>
          <button
            onClick={onInc}
            aria-label={`Increase ${p.name} quantity`}
            disabled={out || (p.trackStock && qty >= p.stockQtyMilli)}
            className="w-11 md:w-10 text-brand hover:bg-brand/10 disabled:opacity-55 flex items-center justify-center"
          >
            <Plus size={15} strokeWidth={2.5} aria-hidden />
          </button>
        </div>
      )}
      {/* Weighed goods: a decimal qty entry under the tile. */}
      {!!p.allowFraction && !out && <div className="px-2 pb-2"><FractionQtyInput p={p} onAddMilli={onAddMilli} /></div>}
    </div>
  )
}

function ProductRow({ p, qty, onAdd, onInc, onDec, onAddMilli }: {
  p: Product
  /** qty in MILLI. */
  qty: number
  onAdd: () => void
  onInc: () => void
  onDec: () => void
  onAddMilli: (milli: number) => void
}) {
  const out = p.trackStock && p.stockQtyMilli <= 0
  const inCart = qty > 0
  return (
    <div className={`flex items-center gap-3 p-2 rounded-input border ${out ? 'bg-surface border-line opacity-60' : inCart ? 'bg-brand-soft border-brand/50' : 'bg-surface border-line'}`}>
      <div className="w-11 h-11 rounded-input overflow-hidden bg-surface-muted border border-line shrink-0 p-0.5">
        <ProductPhoto p={p} />
      </div>
      <button onClick={onAdd} disabled={out} className="flex-1 min-w-0 text-left">
        <p className="font-semibold text-sm text-ink leading-snug truncate">{p.name}</p>
        <p className="text-sm text-ink-subtle">{p.sku || p.categoryName}</p>
      </button>
      {p.trackStock && (
        <span className={`text-sm font-semibold tabular whitespace-nowrap px-1.5 py-0.5 rounded-pill ${out ? 'bg-danger-bg text-danger-text' : p.stockQtyMilli <= lowStockAt(p) * 1000 ? 'bg-pending-bg text-pending-text' : 'bg-surface-muted text-ink-subtle'}`}>
          {out ? 'OUT' : `${fmtQty(p.stockQtyMilli)}${p.unit ? ` ${p.unit}` : ''} left`}
        </span>
      )}
      <span className={`font-bold text-sm tabular whitespace-nowrap ${inCart ? 'text-brand' : 'text-ink'}`}>{formatMoneyCompact(p.priceCents)}</span>
      {inCart ? (
        <div className="flex items-center rounded-pill border border-brand overflow-hidden h-11 md:h-8 bg-brand-soft shrink-0" role="group" aria-label={`${p.name} quantity in cart`}>
          <button
            onClick={onDec}
            aria-label={qty === 1000 ? `Remove ${p.name} from cart` : `Decrease ${p.name} quantity`}
            className="w-11 md:w-7 h-full font-semibold text-brand hover:bg-brand/10 flex items-center justify-center"
          >
            <Minus size={13} strokeWidth={3} aria-hidden />
          </button>
          <span className="w-10 text-center font-semibold text-brand text-sm tabular" aria-live="polite">{fmtQty(qty)}</span>
          <button
            onClick={onInc}
            aria-label={`Increase ${p.name} quantity`}
            disabled={out || (p.trackStock && qty >= p.stockQtyMilli)}
            className="w-11 md:w-7 h-full font-semibold text-brand hover:bg-brand/10 disabled:opacity-55 flex items-center justify-center"
          >
            <Plus size={13} strokeWidth={3} aria-hidden />
          </button>
        </div>
      ) : (
        <button
          onClick={onAdd}
          disabled={out}
          aria-label={`Add ${p.name} to cart`}
          className={`w-11 h-11 md:w-8 md:h-8 rounded-full flex items-center justify-center shrink-0 ${
            out ? 'bg-surface-muted text-ink-subtle cursor-not-allowed' : 'bg-brand text-white hover:brightness-110'
          }`}
        >
          <Plus size={16} strokeWidth={2.75} aria-hidden />
        </button>
      )}
      {/* Weighed goods: decimal qty entry sits inline on the row. */}
      {!!p.allowFraction && !out && (
        <div className="w-28 shrink-0 [&>div]:h-8">
          <FractionQtyInput p={p} onAddMilli={onAddMilli} />
        </div>
      )}
    </div>
  )
}
