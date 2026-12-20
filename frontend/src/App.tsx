import { useEffect, useState } from 'react'
import { useRoute, homeFor, withBase, navigate } from './lib/router'
import { useAuth } from './stores/auth'
import { useBranding } from './stores/branding'
import { offModuleForPath } from './lib/modules'
import { AppShell, Booting } from './components/shell'
import { ConnectScreen, useConnectGate } from './components/ConnectGate'
import { useAndroidGate } from './components/AndroidGate'
import { Lock } from 'lucide-react'

import { api, User } from './lib/api'
import { Login } from './pages/Login'
import { Pin } from './pages/Pin'
import { Rotate } from './pages/Rotate'
import { Signup } from './pages/Signup'
import { Join } from './pages/Join'
import { Onboarding } from './pages/Onboarding'
import { Pos } from './pages/Pos'
import { Customers } from './pages/Customers'
import { Inventory } from './pages/Inventory'
import { Suppliers } from './pages/Suppliers'
import { Orders } from './pages/Orders'
import { Quotes } from './pages/Quotes'
import { Laybys } from './pages/Laybys'
import { DesignBoard } from './pages/DesignBoard'
import { Shifts } from './pages/Shifts'
import { Reports } from './pages/Reports'
import { Expenses } from './pages/Expenses'
import { MpesaCheck } from './pages/MpesaCheck'
import { Timecards } from './pages/Timecards'
import { Transfers } from './pages/Transfers'
import { Books } from './pages/Books'
import { Promotions } from './pages/Promotions'
import { Users } from './pages/Users'
import { Settings } from './pages/Settings'
import { Help } from './pages/Help'
import { deniedMessage } from './lib/permissions'

export function App() {
  const [path] = useRoute()
  const { user, ready, refresh } = useAuth()
  const { loaded, load } = useBranding()
  // Android client: gate on till connectivity BEFORE anything else mounts
  // (auth refresh would just error-loop against an unreachable server).
  const needsConnect = useConnectGate()
  // Android phone till: mode choice + wait for the bundled till to start.
  const androidGate = useAndroidGate()

  useEffect(() => {
    refresh()
    load()
  }, [])

  if (androidGate) return androidGate
  if (needsConnect) return <ConnectScreen onConnected={() => window.location.reload()} />
  if (!ready || !loaded) return <Booting />

  // Public routes.
  if (!user) {
    if (path === '/join') return <Join />
    if (path === '/pin') return <Pin />
    if (path === '/signup') return <Signup />
    return <Login />
  }

  // Seeded defaults stop here until rotated (server enforces the same gate).
  if (user.mustRotate) return <Rotate onDone={refresh} />

  return <GatedApp path={path} user={user} />
}

function GatedApp({ path, user }: { path: string; user: User }) {
  const [onboarded, setOnboarded] = useState<boolean | null>(null)
  const isAdmin = user.permissions.includes('users.manage')
  const branding = useBranding((s) => s.branding)

  useEffect(() => {
    if (!isAdmin) {
      setOnboarded(true)
      return
    }
    let live = true
    api.get<Record<string, string>>('/api/v1/settings')
      .then((s) => { if (live) setOnboarded(s.onboarding_done === 'true') })
      .catch(() => { if (live) setOnboarded(true) })
    return () => { live = false }
  }, [isAdmin])

  // Guided first run for admins; everyone else (and errors) skips it.
  if (isAdmin && onboarded === false) {
    return (
      <Onboarding
        onDone={() => {
          setOnboarded(true)
          // Onboarding can be entered straight from a PIN sign-in (a fresh
          // store opens with the PIN pad). Public routes are not real
          // authenticated pages, so finishing there would reveal a 404:
          // land on the shop floor instead.
          if (['/pin', '/login', '/join', '/signup'].includes(path)) navigate('/')
        }}
      />
    )
  }
  if (isAdmin && onboarded === null) return <Booting />

  const page = (() => {
    switch (true) {
      case path === '/':
        return user.permissions.includes('pos.sell') ? <Pos /> : <NoPerm perm="pos.sell" />
      case path.startsWith('/orders'):
        return user.permissions.includes('orders.view') ? <Orders /> : <NoPerm perm="orders.view" />
      case path.startsWith('/laybys'):
        return user.permissions.includes('pos.sell') ? <Laybys /> : <NoPerm perm="pos.sell" />
      case path.startsWith('/quotes'):
        return user.permissions.includes('quotes.view') ? <Quotes /> : <NoPerm perm="quotes.view" />
      case path.startsWith('/customers'):
        return user.permissions.includes('customers.view') ? <Customers /> : <NoPerm perm="customers.view" />
      case path.startsWith('/design'):
        return user.permissions.includes('design.view') ? <DesignBoard /> : <NoPerm perm="design.view" />
      case path.startsWith('/inventory'):
        return user.permissions.includes('products.view') ? <Inventory /> : <NoPerm perm="products.view" />
      case path.startsWith('/suppliers'):
        return user.permissions.includes('suppliers.view') ? <Suppliers /> : <NoPerm perm="suppliers.view" />
      case path.startsWith('/shifts'):
        return user.permissions.includes('shifts.manage') ? <Shifts /> : <NoPerm perm="shifts.manage" />
      case path.startsWith('/reports'):
        return user.permissions.includes('reports.view') ? <Reports /> : <NoPerm perm="reports.view" />
      case path.startsWith('/mpesa-check'):
        return user.permissions.includes('payments.reconcile') ? <MpesaCheck /> : <NoPerm perm="payments.reconcile" />
      case path.startsWith('/expenses'):
        return user.permissions.includes('expenses.view') ? <Expenses /> : <NoPerm perm="expenses.view" />
      case path.startsWith('/time'):
        return <Timecards />
      case path.startsWith('/transfers'):
        return user.permissions.includes('transfers.manage') ? <Transfers /> : <NoPerm perm="transfers.manage" />
      case path.startsWith('/books'):
        return user.permissions.includes('accounting.export') ? <Books /> : <NoPerm perm="accounting.export" />
      case path.startsWith('/promotions'):
        return user.permissions.includes('marketing.send') ? <Promotions /> : <NoPerm perm="marketing.send" />
      case path.startsWith('/users'):
        return user.permissions.includes('users.manage') ? <Users /> : <NoPerm perm="users.manage" />
      case path.startsWith('/settings'):
        return user.permissions.includes('settings.manage') ? <Settings /> : <NoPerm perm="settings.manage" />
      case path.startsWith('/help'):
        return <Help />
      default:
        return <NotFound />
    }
  })()

  // v1.17: a page whose module the owner switched off goes back to the
  // till's home page (it used to open by its address anyway).
  if (offModuleForPath(path, branding.modules_off)) {
    const home = homeFor(user)
    if (home !== path) return <Redirect to={home} />
  }

  // Users without the sell permission (e.g. a pure designer) never sit on
  // a "not available" screen — redirect to their role's home instead.
  if (path === '/' && !user.permissions.includes('pos.sell')) {
    const home = homeFor(user)
    if (home !== '/') return <Redirect to={home} />
  }

  return <AppShell current={path}>{page}</AppShell>
}

function NoPerm({ perm }: { perm: string }) {
  return (
    <div className="bg-surface border border-line rounded-card p-8 text-center">
      <div className="w-14 h-14 mx-auto rounded-card border border-line bg-surface-muted flex items-center justify-center text-ink-muted mb-3" aria-hidden>
        <Lock size={26} strokeWidth={2.25} />
      </div>
      <h2 className="text-xl font-semibold text-ink">Not available for your role</h2>
      <p className="text-sm text-ink-muted mt-1 max-w-md mx-auto">{deniedMessage(perm)}</p>
    </div>
  )
}

function Redirect({ to }: { to: string }) {
  useEffect(() => {
    history.replaceState({}, '', withBase(to))
    window.dispatchEvent(new PopStateEvent('popstate'))
  }, [to])
  return <Booting />
}

function NotFound() {
  return (
    <div className="bg-surface border border-line rounded-card p-8 text-center">
      <h2 className="text-xl font-semibold text-ink">Page not found</h2>
    </div>
  )
}
