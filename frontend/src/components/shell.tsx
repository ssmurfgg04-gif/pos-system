import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../stores/auth'
import { useBranding } from '../stores/branding'
import { usePosSearch } from '../stores/search'
import { navigate } from '../lib/router'
import { Spinner, Modal } from './ui'
import { useT, type MsgKey } from '../lib/i18n'
import { parseModulesOff, type ModuleId } from '../lib/modules'
import { OfflineBar } from './OfflineBar'
import { PrintProblemBar } from './PrintProblemBar'
import { LanguageSwitch } from './LanguageSwitch'
import { startHeartbeat, flushQueue } from '../offline/heartbeat'
import { connectWs, disconnectWs, onWsEvent, onWsReconnect } from '../ws/client'
import { toast } from '../stores/toasts'
import { isOwnSale } from '../lib/ownSales'
import { askConfirm, askText } from '../stores/dialogs'
import { useNet } from '../offline/heartbeat'
import { backendMode, isDemoSync, getDesktopStatus, api, type DesktopStatus, setToken } from '../lib/api'
import { BrandMark } from './BrandMark'
import { firstName, initials, shopName } from '../lib/brand'
import {
  ShoppingCart, ReceiptText, Palette, Package, Coins, BarChart3, Users, Settings,
  LogOut, RefreshCw, FlaskConical, Power, PowerOff, BookUser, Truck, Search, AlertTriangle, FileText, LifeBuoy, Wallet,
  Clock, ArrowRightLeft, BookOpen, Megaphone, Menu, ShieldCheck, PackageCheck,
} from 'lucide-react'

// Phone bottom bar (< 768px): the four places a shop uses all day. The
// rest of the menu lives behind "More" (switched-off modules hidden).
const BOTTOM: { to: string; key: MsgKey; perm: string; icon: typeof ShoppingCart }[] = [
  { to: '/', key: 'nav.sell', perm: 'pos.sell', icon: ShoppingCart },
  { to: '/orders', key: 'nav.salesToday', perm: 'orders.view', icon: ReceiptText },
  { to: '/inventory', key: 'nav.stock', perm: 'products.view', icon: Package },
]

// Nav items: shown strictly by permission (server enforces regardless).
// Lucide icons (shadcn's icon set) — no emoji anywhere in the chrome.
// perm '' = visible to every signed-in user (the Help page is operational
// knowledge, not a privilege). `module` marks an optional module the owner
// can switch off in Settings (v1.16, shop setting modules_off); switching
// one off only hides it from the menu.
type NavItem = { to: string; label: string; perm: string; icon: typeof ShoppingCart; module?: ModuleId }

// v1.16: the desktop rail is grouped. A group with no heading sits at the
// bottom of the rail (Settings, Help).
const NAV_GROUPS: { heading: string; items: NavItem[] }[] = [
  {
    heading: 'Sell',
    items: [
      { to: '/', label: 'Sell', perm: 'pos.sell', icon: ShoppingCart },
      { to: '/orders', label: 'Orders', perm: 'orders.view', icon: ReceiptText },
      { to: '/quotes', label: 'Quotes', perm: 'quotes.view', icon: FileText, module: 'quotes' },
      { to: '/laybys', label: 'Lay-by', perm: 'pos.sell', icon: PackageCheck, module: 'laybys' },
    ],
  },
  {
    heading: 'Stock',
    items: [
      { to: '/inventory', label: 'Inventory', perm: 'products.view', icon: Package },
      { to: '/suppliers', label: 'Suppliers', perm: 'suppliers.view', icon: Truck },
      { to: '/transfers', label: 'Transfers', perm: 'transfers.manage', icon: ArrowRightLeft, module: 'transfers' },
      { to: '/design', label: 'Design', perm: 'design.view', icon: Palette, module: 'design' },
    ],
  },
  {
    heading: 'Money',
    items: [
      { to: '/shifts', label: 'Shifts', perm: 'shifts.manage', icon: Coins },
      { to: '/mpesa-check', label: 'M-Pesa check', perm: 'payments.reconcile', icon: ShieldCheck },
      { to: '/expenses', label: 'Expenses', perm: 'expenses.view', icon: Wallet },
      { to: '/books', label: 'Books', perm: 'accounting.export', icon: BookOpen, module: 'books' },
      { to: '/reports', label: 'Reports', perm: 'reports.view', icon: BarChart3 },
    ],
  },
  {
    heading: 'People',
    items: [
      { to: '/customers', label: 'Customers', perm: 'customers.view', icon: BookUser },
      { to: '/users', label: 'People', perm: 'users.manage', icon: Users },
      { to: '/time', label: 'Time', perm: '', icon: Clock, module: 'time' },
      { to: '/promotions', label: 'Promotions', perm: 'marketing.send', icon: Megaphone, module: 'promotions' },
    ],
  },
  {
    heading: '',
    items: [
      { to: '/settings', label: 'Settings', perm: 'settings.manage', icon: Settings },
      { to: '/help', label: 'Help', perm: '', icon: LifeBuoy },
    ],
  },
]

// The rail goes icon-only (64px) on the Sell screen and below 1280px, so a
// 1024px touch till keeps room for the products next to the cart.
const WIDE_RAIL_QUERY = '(min-width: 1280px)'
function useWideViewport() {
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(WIDE_RAIL_QUERY).matches)
  useEffect(() => {
    const mq = window.matchMedia?.(WIDE_RAIL_QUERY)
    if (!mq) return
    const on = () => setWide(mq.matches)
    on()
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return wide
}

// Desktop composition: 72px header on top; below it a dark navigation rail,
// 190px with labels or 64px icon-only (light workspace starts after it) — the POS adds the 430px checkout
// rail on the right. The zones never collapse or overlap at desktop sizes.
export function AppShell({ current, children }: { current: string; children: React.ReactNode }) {
  const { user, logout } = useAuth()
  const branding = useBranding((s) => s.branding)
  const net = useNet()
  const search = usePosSearch((s) => s.query)
  const setSearch = usePosSearch((s) => s.setQuery)
  const [demo, setDemo] = useState(isDemoSync())
  const [desk, setDesk] = useState<DesktopStatus | null>(null)
  const [stopping, setStopping] = useState(false)
  const [updateNote, setUpdateNote] = useState<{ latest: string } | null>(null)
  const [shops, setShops] = useState<{ id: string; name: string }[] | null>(null)
  const [clock, setClock] = useState(() => new Date())
  useEffect(() => {
    const t = window.setInterval(() => setClock(new Date()), 20000)
    return () => window.clearInterval(t)
  }, [])
  useEffect(() => {
    if (!user) return
    let live = true
    api.get<{ id: string; name: string }[]>('/api/v1/shops').then((list) => {
      if (live && list.length > 1) setShops(list)
    }).catch(() => undefined)
    return () => { live = false }
  }, [user?.id])
  useEffect(() => {
    if (!user?.permissions.includes('settings.manage')) return
    let live = true
    api.get<{ updateAvailable: boolean; latest: string }>('/api/v1/system/update')
      .then((s) => { if (live && s.updateAvailable) setUpdateNote({ latest: s.latest }) })
      .catch(() => undefined)
    return () => { live = false }
  }, [user?.id])

  useEffect(() => {
    startHeartbeat()
    connectWs()
    let mounted = true
    backendMode().then((m) => { if (mounted) setDemo(m === 'demo') })
    getDesktopStatus().then((d) => { if (mounted) setDesk(d) }).catch(() => undefined)
    const off = onWsEvent('SETTINGS_UPDATED', () => useBranding.getState().load())
    const offPaid = onWsEvent('ORDER_PAID', (o: any) => {
      // Another terminal completed a sale: surface it. The notice can beat
      // this screen's own checkout answer, so wait a moment before deciding.
      window.setTimeout(() => {
        if (!isOwnSale(o?.number)) toast.success(`Order ${o?.number} paid`)
      }, 1500)
    })
    const offOffline = onWsEvent('ORDER_CREATED', () => undefined)
    // Socket back after a gap: pages may have missed broadcasts — tell them
    // to reload their data, and refresh the offline-queue badge.
    const offReconnect = onWsReconnect(() => {
      useNet.getState().refreshPending()
      window.dispatchEvent(new CustomEvent('ws-reconnected'))
    })
    return () => {
      mounted = false
      off()
      offPaid()
      offOffline()
      offReconnect()
      disconnectWs()
    }
  }, [])

  const doLogout = () => {
    logout()
    disconnectWs()
    navigate('/login')
  }

  // Desktop app: admin can stop the whole local app from the toolbar.
  const canQuit = !!(desk?.desktop && (desk as { platform?: string }).platform !== 'android' && user?.permissions.includes('settings.manage'))
  const quitApp = async () => {
    if (stopping) return
    if (!(await askConfirm({
      title: `Quit ${branding.app_name || 'the app'}?`,
      body: 'LedgerPOS will close on this computer. Your data is saved here.',
      confirmLabel: 'Quit',
    }))) return
    setStopping(true)
    try { await api.post('/api/v1/system/quit') } catch { /* server is going away, expected */ }
    logout()
    disconnectWs()
  }

  const modulesOff = parseModulesOff(branding.modules_off)
  const visible = (n: NavItem) => (!n.perm || !!user?.permissions.includes(n.perm)) && !(n.module && modulesOff.has(n.module))
  const groups = NAV_GROUPS.map((g) => ({ heading: g.heading, items: g.items.filter(visible) })).filter((g) => g.items.length > 0)
  const items = groups.flatMap((g) => g.items)
  const wide = useWideViewport()
  const compact = current === '/' || !wide
  const tr = useT()
  const [moreOpen, setMoreOpen] = useState(false)
  const bottom = BOTTOM.filter((n) => !n.perm || user?.permissions.includes(n.perm))
  const moreItems = items.filter((n) => !bottom.some((b) => b.to === n.to))
  const active = (to: string) => (to === '/' ? current === '/' : current.startsWith(to))

  // Below lg the nav is a horizontal strip that scrolls; keep the current
  // page's tab visible instead of leaving it off-screen to the right.
  const navRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const nav = navRef.current
    if (!nav || nav.scrollWidth <= nav.clientWidth) return
    const tab = nav.querySelector<HTMLElement>('[aria-current="page"]')
    if (!tab) return
    const left = tab.offsetLeft - (nav.clientWidth - tab.offsetWidth) / 2
    nav.scrollTo({ left: Math.max(0, left), behavior: 'auto' })
  }, [current])

  return (
    <div className="h-full flex flex-col bg-shell">
      {updateNote && (
        <button
          onClick={() => navigate('/settings')}
          className="bg-pending-bg border-b border-pending-text/30 px-3 py-2 text-sm font-semibold text-pending-text text-center hover:underline"
        >
          Update {updateNote.latest} is ready. Install it in Settings, System.
        </button>
      )}
      {/* Header, 72px, logo left, global search centered, status right */}
      <header className="bg-surface border-b border-line h-[72px] px-2 sm:px-4 flex items-center gap-2 sm:gap-4 shrink-0 overflow-hidden">
        <div className="flex items-center gap-2.5 min-w-0 w-auto max-w-52 md:max-w-96 shrink">
          {/* Logo, or the LedgerPOS wordmark. On a phone with no logo the
              shop's own name is the more useful thing to show. */}
          <BrandMark className={!branding.brand_logo_url && shopName(branding) ? 'hidden sm:inline' : ''} />
          {shopName(branding) && (
            <p className="min-w-0 text-ink font-semibold text-sm truncate leading-tight" title={shopName(branding)}>
              {shopName(branding)}
            </p>
          )}
        </div>
        {shops && shops.length > 1 && (
          <select
            value={user?.shopId || ''}
            onChange={async (e) => {
              const sid = e.target.value
              if (!sid || sid === user?.shopId) return
              const name = shops.find((s) => s.id === sid)?.name || 'that shop'
              const go = async (password?: string) => {
                const res = await api.post<{ token: string }>('/api/v1/auth/switch', password ? { shopId: sid, password } : { shopId: sid })
                setToken(res.token)
                location.reload()
              }
              try {
                // Branches proved at sign-in open without the password again.
                await go()
              } catch (first: any) {
                if (first?.status !== 401) {
                  e.target.value = user?.shopId || ''
                  toast.error('Switch failed', first?.message)
                  return
                }
                const password = await askText({
                  title: `Switch to ${name}`,
                  body: `Enter your password to open ${name}.`,
                  label: 'Password',
                  password: true,
                  required: true,
                  confirmLabel: 'Switch shop',
                })
                if (!password) {
                  e.target.value = user?.shopId || ''
                  return
                }
                try {
                  await go(password)
                } catch (err: any) {
                  e.target.value = user?.shopId || ''
                  toast.error('Switch failed', err?.message)
                }
              }
            }}
            className="hidden sm:block min-h-9 px-2 rounded-input bg-surface text-ink text-xs font-semibold border border-line-strong"
            title="Switch shop"
          >
            {shops.map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </select>
        )}

        {/* Global catalog search, drives the Sell screen filter. Hidden ON the
            Sell screen: it shares state with that screen's own scan box, so
            showing both put two mirrored search fields on one page. */}
        <div className={`${current === '/' ? 'hidden' : 'hidden md:block'} flex-1 max-w-xl mx-auto`}>
          <div className="relative">
            <Search size={15} strokeWidth={2.5} className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-subtle pointer-events-none" aria-hidden />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') navigate('/') }}
              placeholder="Search products…"
              aria-label="Search products"
              className="w-full min-h-10 pl-9 pr-3 bg-surface-muted border border-line rounded-input text-ink text-sm placeholder:text-ink-subtle focus:outline-none focus-visible:outline-2 focus-visible:outline-brand focus-visible:-outline-offset-1"
            />
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0 ml-auto">
          <span className="hidden lg:block text-xs font-semibold text-ink-muted tabular whitespace-nowrap" title="Local time">
            {clock.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </span>
          {demo && (
            <span
              className="min-h-8 px-2.5 rounded-pill bg-info-bg text-info-text border border-info-text/40 text-sm font-semibold inline-flex items-center gap-1.5 whitespace-nowrap"
              title="Demo: data stays in this browser and there are 3 sample roles. The real app has the full role model."
            >
              <FlaskConical size={12} aria-hidden />
              Demo sandbox
            </span>
          )}
          {net.pending > 0 && (
            <button
              onClick={() => flushQueue()}
              title={
                net.failed > 0
                  ? `${net.pending} sale(s) saved on this device are waiting to send. ${net.failed} had a problem and will keep trying. Click to send now.`
                  : 'Send the sales saved on this device'
              }
              className={`min-h-9 px-2.5 rounded-input text-xs font-semibold border inline-flex items-center gap-1.5 ${
                net.failed > 0
                  ? 'bg-danger-bg text-danger-text border-danger-text/40'
                  : 'bg-pending-bg text-pending-text border-pending-text/40'
              }`}
            >
              <RefreshCw size={13} aria-hidden />
              {net.pending}
              {net.failed > 0 && <AlertTriangle size={12} aria-label="Some saved sales had a problem sending" />}
            </button>
          )}
          <div className="hidden md:flex flex-col items-end leading-tight mr-1">
            <span className="text-ink text-sm font-semibold">{user?.fullName || user?.username}</span>
            <span className="text-ink-subtle text-sm">{user?.roleName}</span>
          </div>
          {/* Phones: who is signed in, as a first name (or initials when long). */}
          {user && (
            <span
              className="md:hidden max-w-24 truncate text-sm font-semibold text-ink"
              title={`${user.fullName || user.username}, ${user.roleName}`}
            >
              {(() => {
                const f = firstName(user.fullName) || user.username
                return f.length > 10 ? initials(user.fullName || user.username) : f
              })()}
            </span>
          )}
          <button
            onClick={doLogout}
            className="min-h-11 min-w-11 md:min-h-10 md:min-w-10 rounded-input text-ink-muted hover:text-ink hover:bg-surface-muted flex items-center justify-center"
            aria-label="Log out"
            title="Log out"
          >
            <LogOut size={17} aria-hidden />
          </button>
          {canQuit && (
            <button
              onClick={quitApp}
              className="min-h-10 min-w-10 rounded-input text-ink-muted hover:text-danger-text hover:bg-danger-bg flex items-center justify-center"
              aria-label="Quit application"
              title={`Quit ${branding.app_name || 'app'} (stops the local app)`}
            >
              <Power size={17} aria-hidden />
            </button>
          )}
        </div>
      </header>

      <OfflineBar />
      <PrintProblemBar />

      <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
        {/* Dark navigation rail at desktop: grouped with headings at 190px,
            or icon-only at 64px (Sell screen, or below 1280px) with thin
            dividers between the groups. Below lg it is a horizontally
            scrolling strip ABOVE the content (the wrapper stacks as a column —
            as a row, the unshrinkable strip pushed the page ~1000px wide) */}
        <nav
          ref={navRef}
          className={`bg-sidebar hidden md:flex lg:flex-col items-center lg:items-stretch gap-1 p-2 w-full shrink-0 overflow-x-auto lg:overflow-y-auto lg:overflow-x-hidden ${
            compact ? 'lg:w-16' : 'lg:w-[190px] lg:p-2.5'
          }`}
          aria-label="Main"
        >
          {groups.map((g, gi) => (
            <div
              key={g.heading || 'bottom'}
              role="group"
              aria-label={g.heading || 'Settings and help'}
              className={`flex lg:flex-col items-center lg:items-stretch gap-1 shrink-0 ${g.heading ? '' : 'lg:mt-auto'}`}
            >
              {(compact || !g.heading) && gi > 0 && (
                <span className="shrink-0 bg-sidebar-line w-px h-6 mx-1 lg:w-auto lg:h-px lg:mx-1 lg:my-1" aria-hidden />
              )}
              {!compact && g.heading && (
                <p className={`hidden lg:block px-3.5 pb-1 text-xs font-semibold text-sidebar-muted ${gi > 0 ? 'pt-3' : 'pt-1'}`} aria-hidden>
                  {g.heading}
                </p>
              )}
              {g.items.map((n) => {
                const Icon = n.icon
                const isActive = active(n.to)
                return (
                  <button
                    key={n.to}
                    onClick={() => navigate(n.to)}
                    aria-current={isActive ? 'page' : undefined}
                    aria-label={compact ? n.label : undefined}
                    title={compact ? n.label : undefined}
                    className={`min-h-11 lg:min-h-12 rounded-input text-sm font-semibold whitespace-nowrap transition-colors inline-flex items-center relative shrink-0 focus-visible:outline-2 focus-visible:outline-sidebar-ink focus-visible:-outline-offset-2 ${
                      compact ? 'min-w-11 lg:min-w-12 justify-center px-0' : 'gap-2.5 px-3 lg:px-3.5'
                    } ${
                      isActive
                        ? 'bg-sidebar-raised text-sidebar-ink'
                        : 'text-sidebar-muted hover:text-sidebar-ink hover:bg-sidebar-raised'
                    }`}
                  >
                    {isActive && <span className="absolute left-0 top-1/2 -translate-y-1/2 hidden lg:block w-1 h-6 rounded-pill bg-brand" aria-hidden />}
                    <Icon size={compact ? 20 : 17} strokeWidth={2.25} aria-hidden />
                    {compact ? <span className="sr-only">{n.label}</span> : n.label}
                  </button>
                )
              })}
            </div>
          ))}
        </nav>

        {/* Content canvas, light workspace, full bleed at desktop */}
        <main className="flex-1 min-w-0 min-h-0 overflow-y-auto bg-shell">
          <div className={`p-4 lg:p-5 ${current === '/' ? 'h-full' : 'max-w-7xl mx-auto'}`}>{children}</div>
        </main>
      </div>

      {/* Phone bottom navigation */}
      <nav className="md:hidden shrink-0 bg-surface border-t border-line grid grid-flow-col auto-cols-fr h-16" aria-label="Main">
        {bottom.map((n) => {
          const Icon = n.icon
          const on = active(n.to)
          return (
            <button
              key={n.to}
              onClick={() => navigate(n.to)}
              aria-current={on ? 'page' : undefined}
              className={`flex flex-col items-center justify-center gap-0.5 text-sm font-semibold ${on ? 'text-brand' : 'text-ink-muted'}`}
            >
              <Icon size={22} strokeWidth={2.25} aria-hidden />
              {tr(n.key)}
            </button>
          )
        })}
        <button
          onClick={() => setMoreOpen(true)}
          aria-haspopup="dialog"
          className={`flex flex-col items-center justify-center gap-0.5 text-sm font-semibold ${moreItems.some((n) => active(n.to)) ? 'text-brand' : 'text-ink-muted'}`}
        >
          <Menu size={22} strokeWidth={2.25} aria-hidden />
          {tr('nav.more')}
        </button>
      </nav>
      <Modal open={moreOpen} onClose={() => setMoreOpen(false)} title={tr('nav.menu')}>
        <div className="mb-3"><LanguageSwitch /></div>
        <div className="grid grid-cols-2 gap-2">
          {moreItems.map((n) => {
            const Icon = n.icon
            return (
              <button
                key={n.to}
                onClick={() => { setMoreOpen(false); navigate(n.to) }}
                aria-current={active(n.to) ? 'page' : undefined}
                className="min-h-14 px-3 rounded-input border border-line bg-surface text-ink text-base font-semibold inline-flex items-center gap-2.5 hover:bg-surface-muted"
              >
                <Icon size={18} strokeWidth={2.25} aria-hidden />
                {n.label}
              </button>
            )
          })}
          <button
            onClick={() => { setMoreOpen(false); doLogout() }}
            className="min-h-14 px-3 rounded-input border border-line bg-surface text-ink text-base font-semibold inline-flex items-center gap-2.5 hover:bg-surface-muted"
          >
            <LogOut size={18} strokeWidth={2.25} aria-hidden />
            Log out
          </button>
        </div>
      </Modal>

      {/* Desktop app stopped, safe-to-close takeover */}
      {stopping && (
        <div className="fixed inset-0 z-70 bg-shell flex items-center justify-center p-4" role="status">
          <div className="bg-surface border border-line rounded-card p-6 max-w-sm w-full text-center">
            <div className="w-12 h-12 mx-auto rounded-input bg-surface-muted border border-line flex items-center justify-center mb-3 text-ink-subtle">
              <PowerOff size={22} aria-hidden />
            </div>
            <h2 className="text-ink font-semibold text-xl">
              {branding.app_name || 'The app'} has stopped
            </h2>
            <p className="text-ink-muted text-sm mt-1.5">
              All sales are saved on this machine. You can close this browser tab, start the app again from its shortcut whenever you need it.
            </p>
          </div>
        </div>
      )}
    </div>
  )
}

export function Booting() {
  return (
    <div className="h-full flex flex-col items-center justify-center gap-3 bg-shell">
      <Spinner className="w-7 h-7 border-4 border-line border-t-brand" />
      <p className="text-ink-muted text-sm">Loading…</p>
    </div>
  )
}
