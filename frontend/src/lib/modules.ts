// v1.16: optional modules an owner can switch off in Settings. Stored as the
// shop setting `modules_off` (comma-separated ids, empty = everything on).
// The server keeps the same ids in settings.OptionalModules and rejects any
// other. Switching a module off only hides it from the menu; every route and
// permission check stays as it was.

export type ModuleId = 'quotes' | 'design' | 'laybys' | 'transfers' | 'promotions' | 'time' | 'books'

export const OPTIONAL_MODULES: { id: ModuleId; label: string }[] = [
  { id: 'quotes', label: 'Quotes (print shops)' },
  { id: 'design', label: 'Design board (print shops)' },
  { id: 'laybys', label: 'Lay-by' },
  { id: 'transfers', label: 'Stock transfers between shops' },
  { id: 'promotions', label: 'Promotions (SMS and WhatsApp offers)' },
  { id: 'time', label: 'Time clock for staff' },
  { id: 'books', label: 'Books (accounting export)' },
]

const KNOWN = new Set<string>(OPTIONAL_MODULES.map((m) => m.id))

/** The switched-off module ids in a `modules_off` value; unknown ids are ignored. */
export function parseModulesOff(v: string | undefined | null): Set<ModuleId> {
  const out = new Set<ModuleId>()
  for (const part of (v || '').split(',')) {
    const id = part.trim()
    if (KNOWN.has(id)) out.add(id as ModuleId)
  }
  return out
}

/** The `modules_off` value for a set of ids, in a stable order. */
export function formatModulesOff(off: Set<ModuleId>): string {
  return OPTIONAL_MODULES.filter((m) => off.has(m.id)).map((m) => m.id).join(',')
}

const PATH_MODULE: [string, ModuleId][] = [
  ['/quotes', 'quotes'], ['/design', 'design'], ['/laybys', 'laybys'], ['/transfers', 'transfers'],
  ['/promotions', 'promotions'], ['/time', 'time'], ['/books', 'books'],
]

/** v1.17: the switched-off module a page belongs to, or null. A switched-
 *  off page sends the user back to Sell (it used to still open by its
 *  address). */
export function offModuleForPath(path: string, modulesOff: string | undefined | null): ModuleId | null {
  const off = parseModulesOff(modulesOff)
  for (const [prefix, id] of PATH_MODULE) {
    if ((path === prefix || path.startsWith(prefix + '/')) && off.has(id)) return id
  }
  return null
}
