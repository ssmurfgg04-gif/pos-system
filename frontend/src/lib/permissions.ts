// Plain names for the screens a permission key opens, so a cashier who
// lands on an owner page reads a sentence instead of "settings.manage".

const PAGE_FOR_PERM: Record<string, string> = {
  'pos.sell': 'the Sell screen',
  'orders.view': 'Orders',
  'quotes.view': 'Quotes',
  'customers.view': 'Customers',
  'design.view': 'the Design board',
  'products.view': 'Inventory',
  'suppliers.view': 'Suppliers',
  'shifts.manage': 'Shifts',
  'reports.view': 'Reports',
  'payments.reconcile': 'M-Pesa check',
  'expenses.view': 'Expenses',
  'transfers.manage': 'Stock transfers',
  'accounting.export': 'Books',
  'marketing.send': 'Promotions and reminders',
  'users.manage': 'People',
  'settings.manage': 'Settings',
}

/** "Settings" for settings.manage; a readable fallback for unknown keys. */
export function pageForPerm(perm: string): string {
  return PAGE_FOR_PERM[perm] ?? 'this screen'
}

/** The sentence on the "not for your role" screen. */
export function deniedMessage(perm: string): string {
  const page = pageForPerm(perm)
  const what = page === 'this screen' ? 'this screen' : page
  return `Only the shop owner or a manager can open ${what}. Ask them to give your role access in People.`
}
