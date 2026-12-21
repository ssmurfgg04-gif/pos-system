// LEDGER component kit — professional retail primitives.
// Spec notes: primary = brand bg + white ink (8.6:1); press = tone shift
// (no translate — POS equipment, not toys); targets ≥44px; status pills
// always carry text (never color-only); toasts bottom-center above modals.

import React, { useEffect, useId, useRef, useState } from 'react'
import { useToasts } from '../stores/toasts'
import { useDialogs, type DialogRequest } from '../stores/dialogs'
import { X, Check, AlertTriangle, Info, Ellipsis, CalendarDays } from 'lucide-react'
import { fmtDayNum } from '../lib/when'

// ---- Button ----

type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost'
type ButtonSize = 'sm' | 'md' | 'lg'

const buttonBase =
  'inline-flex items-center justify-center gap-2 font-semibold select-none ' +
  'border transition-colors duration-100 ' +
  'disabled:opacity-55 disabled:pointer-events-none rounded-input'

const buttonVariants: Record<ButtonVariant, string> = {
  primary: 'bg-brand border-brand text-white shadow-brand hover:bg-brand-strong active:bg-brand-strong',
  secondary: 'bg-surface border-line-strong text-ink hover:bg-surface-muted active:bg-surface-muted',
  danger: 'bg-danger border-danger text-white hover:brightness-95 active:brightness-95',
  ghost: 'bg-transparent text-ink-muted border-transparent hover:bg-surface-muted hover:text-ink',
}

const buttonSizes: Record<ButtonSize, string> = {
  sm: 'min-h-11 md:min-h-9 px-3 text-sm',
  md: 'min-h-11 px-4 text-base',
  lg: 'min-h-14 px-6 text-xl',
}

export function Button({
  variant = 'secondary',
  size = 'md',
  className = '',
  type = 'button',
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: ButtonSize }) {
  return (
    <button
      type={type}
      className={`${buttonBase} ${buttonVariants[variant]} ${buttonSizes[size]} ${className}`}
      {...rest}
    />
  )
}

// ---- Card ----

export function Card({
  title,
  sub,
  actions,
  children,
  className = '',
  pad = true,
}: {
  title?: React.ReactNode
  sub?: React.ReactNode
  actions?: React.ReactNode
  children?: React.ReactNode
  className?: string
  pad?: boolean
}) {
  return (
    <section className={`bg-surface border border-line rounded-card ${className}`}>
      {(title || actions) && (
        <header className="flex items-start justify-between gap-3 px-4 pt-4 pb-2 sm:px-5">
          <div>
            <h2 className="text-base font-semibold text-ink leading-tight">{title}</h2>
            {sub && <p className="text-sm text-ink-muted mt-0.5">{sub}</p>}
          </div>
          {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
        </header>
      )}
      <div className={pad ? 'px-4 pb-4 sm:px-5 sm:pb-5' : ''}>{children}</div>
    </section>
  )
}

// ---- PageHeader ----
// The one page header: title, an optional one-line subtitle, actions on the
// right. Every back-office page uses it; no icon tiles, no second style.

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: React.ReactNode
  subtitle?: React.ReactNode
  actions?: React.ReactNode
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-xl font-bold text-ink leading-tight">{title}</h1>
        {subtitle && <p className="text-sm text-ink-muted mt-0.5">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  )
}

// ---- Modal ----

type ModalSize = 'sm' | 'md' | 'lg' | 'xl' | 'full'

const modalSizes: Record<ModalSize, string> = {
  sm: 'max-w-sm',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
  full: 'max-w-6xl',
}

export function Modal({
  open,
  onClose,
  title,
  size = 'md',
  children,
  footer,
}: {
  open: boolean
  onClose: () => void
  title?: React.ReactNode
  size?: ModalSize
  children: React.ReactNode
  footer?: React.ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null
  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-6"
      role="dialog"
      aria-modal="true"
    >
      <div className="absolute inset-0 bg-ink/45 anim-backdrop" onClick={onClose} aria-hidden />
      <div
        ref={ref}
        className={`relative w-full ${modalSizes[size]} bg-surface border border-line rounded-card shadow-card anim-modal max-h-[92vh] flex flex-col`}
      >
        {title && (
          <header className="flex items-center justify-between gap-3 px-5 pt-4 pb-3 border-b border-line">
            <h2 className="text-xl font-semibold text-ink">{title}</h2>
            <button
              onClick={onClose}
              aria-label="Close"
              className="min-w-11 min-h-11 -mr-2 flex items-center justify-center text-ink-muted hover:text-ink rounded-input hover:bg-surface-muted"
            >
              <X size={20} strokeWidth={2.5} aria-hidden />
            </button>
          </header>
        )}
        <div className="px-5 py-4 overflow-y-auto">{children}</div>
        {footer && <footer className="px-5 py-4 border-t border-line flex flex-wrap justify-end gap-3 bg-surface-muted">{footer}</footer>}
      </div>
    </div>
  )
}

// ---- Inputs ----

export function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="block text-sm font-semibold text-ink-muted mb-1">{label}</span>
      {children}
      {hint && <span className="block text-xs text-ink-subtle mt-1">{hint}</span>}
    </label>
  )
}

const inputCls =
  'w-full min-h-11 px-3 bg-surface border border-line-strong rounded-input text-ink ' +
  'placeholder:text-ink-subtle focus:outline-none focus-visible:outline-2 ' +
  'focus-visible:outline-brand focus-visible:-outline-offset-0 disabled:bg-surface-muted'

export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  function Input(props, ref) {
    return <input ref={ref} {...props} className={`${inputCls} ${props.className || ''}`} />
  },
)

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={`${inputCls} ${props.className || ''}`} />
}

export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={`${inputCls} min-h-20 py-2 ${props.className || ''}`} />
}

/** Money input: cents value in/out, numeric keyboard.
 *
 * Editing works on RAW TEXT while the field is focused (string state), so
 * natural typing survives: "250" → "250." → "250.0" → "250.00". The old
 * cents-normalizing onChange truncated every keystroke to 2 decimals,
 * which made trailing zeros impossible to type (the client's complaint).
 * The text is parsed to cents live for the parent state, and canonicalized
 * on blur. */
export function MoneyInput({
  value,
  onCents,
  className = '',
  ...rest
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> & {
  value: number
  onCents: (cents: number) => void
}) {
  const [text, setText] = React.useState<string | null>(null)
  const canonical = value === 0 ? '' : (value / 100).toFixed(2)
  const display = text ?? canonical
  const parseCents = (raw: string): number | null => {
    const cleaned = raw.replace(/[^0-9.]/g, '')
    if (!/^\d*(\.\d*)?$/.test(cleaned) || cleaned === '' || cleaned === '.') return null
    const [w = '0', f = ''] = cleaned.split('.')
    const frac = (f + '00').slice(0, 2)
    return Math.max(0, Number(w || '0') * 100 + Number(frac))
  }
  return (
    <input
      {...rest}
      inputMode="decimal"
      className={`${inputCls} tabular text-right ${className}`}
      value={display}
      onFocus={() => setText(display)}
      onChange={(e) => {
        const raw = e.target.value.replace(/[^0-9.]/g, '')
        setText(raw)
        const cents = parseCents(raw)
        if (cents !== null) onCents(cents)
      }}
      onBlur={() => setText(null)}
    />
  )
}

// ---- StatusPill (text + dot, never color-only) ----

export type PillStatus = 'paid' | 'pending' | 'review' | 'void' | 'danger' | 'info' | 'queued' | 'progress' | 'ready' | 'delivered'

const pillMap: Record<PillStatus, { label: string; cls: string }> = {
  paid: { label: 'Paid', cls: 'bg-paid-bg text-paid-text' },
  pending: { label: 'Waiting', cls: 'bg-pending-bg text-pending-text' },
  // Amber: money came in but something needs a look (amount mismatch).
  review: { label: 'Check amount', cls: 'bg-pending-bg text-pending-text' },
  void: { label: 'Cancelled', cls: 'bg-void-bg text-void-text' },
  danger: { label: 'Failed', cls: 'bg-danger-bg text-danger-text' },
  info: { label: 'Info', cls: 'bg-info-bg text-info-text' },
  queued: { label: 'Queued', cls: 'bg-void-bg text-void-text' },
  progress: { label: 'In progress', cls: 'bg-pending-bg text-pending-text' },
  ready: { label: 'Ready', cls: 'bg-paid-bg text-paid-text' },
  delivered: { label: 'Delivered', cls: 'bg-void-bg text-void-text' },
}

const pillDot: Record<PillStatus, string> = {
  paid: 'bg-paid-text', pending: 'bg-pending-text', review: 'bg-pending-text', void: 'bg-void-text',
  danger: 'bg-danger-text', info: 'bg-info-text', queued: 'bg-void-text',
  progress: 'bg-pending-text', ready: 'bg-paid-text', delivered: 'bg-void-text',
}

// Raw database statuses ("PENDING", "COMPLETED") said the way a shop owner would.
const RAW_STATUS: Record<string, string> = {
  PENDING: 'Waiting', PROCESSING: 'Waiting', COMPLETED: 'Paid', PAID: 'Paid', FAILED: 'Failed',
  VOIDED: 'Cancelled', CANCELLED: 'Cancelled', CANCELED: 'Cancelled', SUPERSEDED: 'Replaced',
  RECEIVED: 'Received', APPLIED: 'Done', OPEN: 'Open', CLOSED: 'Closed', DRAFT: 'Draft',
  REFUNDED: 'Refunded', PARTIAL: 'Part paid', EXPIRED: 'Expired', SENT: 'Sent',
}

/** Turns a raw upper-case status into everyday words; other labels pass through. */
export function plainStatus(label: string): string {
  if (!/^[A-Z_]+$/.test(label)) return label
  return RAW_STATUS[label] ?? label.charAt(0) + label.slice(1).toLowerCase().replace(/_/g, ' ')
}

export function StatusPill({ status, label: rawLabel }: { status: PillStatus; label?: string }) {
  const label = rawLabel === undefined ? undefined : plainStatus(rawLabel)
  const m = pillMap[status]
  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-pill text-xs font-semibold whitespace-nowrap ${m.cls}`}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${pillDot[status]}`} aria-hidden />
      {label ?? m.label}
    </span>
  )
}

// ---- Table ----

export function Table({ head, children, className = '' }: { head: React.ReactNode[]; children: React.ReactNode; className?: string }) {
  return (
    <div className={`overflow-x-auto ${className}`}>
      <table className="w-full text-sm border-collapse">
        <thead>
          <tr className="border-b border-line-strong bg-surface-muted sticky top-0 z-10">
            {head.map((h, i) => (
              <th key={i} className="text-left px-3 py-2.5 text-sm font-semibold text-ink-muted whitespace-nowrap">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">{children}</tbody>
      </table>
    </div>
  )
}

// ---- Tabs ----

export function Tabs<T extends string>({ tabs, value, onChange, compact = false }: { tabs: { key: T; label: string; icon?: React.ReactNode }[]; value: T; onChange: (t: T) => void; compact?: boolean }) {
  return (
    <div role="tablist" className={`flex gap-1 p-1 bg-surface-muted rounded-input overflow-x-auto ${compact ? 'shrink-0' : ''}`}>
      {tabs.map((t) => (
        <button
          key={t.key}
          role="tab"
          aria-selected={value === t.key}
          onClick={() => onChange(t.key)}
          className={`${compact ? 'min-h-9 px-2.5' : 'min-h-9 px-3.5'} rounded-[7px] text-sm font-semibold whitespace-nowrap transition-colors inline-flex items-center gap-1.5 ${
            value === t.key ? 'bg-surface text-ink shadow-card-sm' : 'text-ink-muted hover:text-ink'
          }`}
        >
          {t.icon}
          {t.label}
        </button>
      ))}
    </div>
  )
}

// ---- RowMenu (one "More" button per table row) ----
// Secondary row actions live here so a row keeps a single visible button.
// The menu is position:fixed so a table's overflow box never clips it.

export interface RowMenuItem {
  label: string
  onSelect: () => void
  danger?: boolean
  disabled?: boolean
  /** Shown as the item's tooltip, e.g. why it is disabled. */
  hint?: string
}

export function RowMenu({
  items,
  label = 'More',
  ariaLabel,
}: {
  items: (RowMenuItem | false | null | undefined)[]
  label?: string
  /** Names the row for screen readers: "More actions for Wanjiku". */
  ariaLabel?: string
}) {
  const shown = items.filter(Boolean) as RowMenuItem[]
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<React.CSSProperties>({})
  const btnRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuId = useId()

  const close = (refocus = true) => {
    setOpen(false)
    if (refocus) btnRef.current?.focus()
  }

  const toggle = () => {
    if (open) return close()
    const r = btnRef.current?.getBoundingClientRect()
    if (r) {
      const right = Math.max(8, window.innerWidth - r.right)
      const roomBelow = window.innerHeight - r.bottom
      const estimate = shown.length * 44 + 12
      setPos(roomBelow < estimate && r.top > roomBelow
        ? { position: 'fixed', right, bottom: window.innerHeight - r.top + 4 }
        : { position: 'fixed', right, top: r.bottom + 4 })
    }
    setOpen(true)
  }

  useEffect(() => {
    if (!open) return
    const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')
    first?.focus()
    const onDown = (e: MouseEvent | TouchEvent) => {
      const t = e.target as Node
      if (menuRef.current?.contains(t) || btnRef.current?.contains(t)) return
      close(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); close() }
    }
    const onScroll = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node)) return
      close(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('touchstart', onDown)
    document.addEventListener('keydown', onKey, true)
    window.addEventListener('resize', onScroll)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('touchstart', onDown)
      document.removeEventListener('keydown', onKey, true)
      window.removeEventListener('resize', onScroll)
      window.removeEventListener('scroll', onScroll, true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const onMenuKey = (e: React.KeyboardEvent) => {
    const els = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? [])]
    if (els.length === 0) return
    const i = els.indexOf(document.activeElement as HTMLButtonElement)
    if (e.key === 'ArrowDown') { e.preventDefault(); els[(i + 1) % els.length].focus() }
    else if (e.key === 'ArrowUp') { e.preventDefault(); els[(i - 1 + els.length) % els.length].focus() }
    else if (e.key === 'Home') { e.preventDefault(); els[0].focus() }
    else if (e.key === 'End') { e.preventDefault(); els[els.length - 1].focus() }
    else if (e.key === 'Tab') close(false)
  }

  if (shown.length === 0) return null
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={ariaLabel}
        onClick={toggle}
        className="inline-flex items-center gap-1 min-h-11 md:min-h-9 px-2.5 rounded-input border border-transparent text-sm font-semibold text-ink-muted hover:bg-surface-muted hover:text-ink whitespace-nowrap"
      >
        <Ellipsis size={16} strokeWidth={2.25} aria-hidden />
        {label}
      </button>
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          onKeyDown={onMenuKey}
          style={pos}
          className="z-50 min-w-44 py-1 bg-surface border border-line rounded-input shadow-card text-left"
        >
          {shown.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              disabled={it.disabled}
              title={it.hint}
              onClick={() => { close(); it.onSelect() }}
              className={`block w-full text-left px-3 min-h-11 md:min-h-9 text-sm whitespace-nowrap hover:bg-surface-muted focus:bg-surface-muted focus:outline-none disabled:opacity-55 ${it.danger ? 'text-danger-text' : 'text-ink'}`}
            >
              {it.label}
            </button>
          ))}
        </div>
      )}
    </>
  )
}

// ---- DateField (day-first date picker) ----
// The native date input renders mm/dd/yyyy on US-locale browsers. This
// keeps the native picker (value stays YYYY-MM-DD) but shows the chosen
// day as dd/mm/yyyy on a button that opens it.

export function DateField({
  value,
  onChange,
  label,
  placeholder,
  min,
  max,
  className = '',
}: {
  value: string
  onChange: (v: string) => void
  /** Accessible name, also used for the native input ("From date"). */
  label: string
  /** Text on the button while no date is chosen. */
  placeholder?: string
  min?: string
  max?: string
  className?: string
}) {
  const ref = useRef<HTMLInputElement>(null)
  const shown = fmtDayNum(value)
  const openPicker = () => {
    const el = ref.current as (HTMLInputElement & { showPicker?: () => void }) | null
    if (!el) return
    try {
      if (el.showPicker) { el.showPicker(); return }
    } catch { /* not allowed here: fall back to focusing the input */ }
    el.focus()
    el.click()
  }
  return (
    <span className={`relative inline-flex ${className}`}>
      <input
        ref={ref}
        type="date"
        aria-label={label}
        tabIndex={-1}
        value={value}
        min={min}
        max={max}
        onChange={(e) => onChange(e.target.value)}
        className="absolute inset-0 w-full h-full opacity-0 pointer-events-none"
      />
      <button
        type="button"
        onClick={openPicker}
        aria-label={`${label}: ${shown || 'not set'}`}
        className="relative inline-flex w-full items-center gap-1.5 min-h-9 px-2 rounded-input text-sm tabular whitespace-nowrap text-ink hover:bg-surface-muted"
      >
        <CalendarDays size={15} strokeWidth={2.25} className="text-ink-muted" aria-hidden />
        {shown || <span className="text-ink-subtle">{placeholder ?? 'dd/mm/yyyy'}</span>}
      </button>
    </span>
  )
}

// ---- Empty / Spinner ----

/** v1.16: one quiet empty state. Say what to do next and offer it as an
 *  action; no icon box (the same grey box on 10 screens read as a template).
 *  `icon` is still accepted so older callers compile, but not drawn. */
export function EmptyState({ title, body, action }: { icon?: React.ReactNode; title: string; body?: string; action?: React.ReactNode }) {
  return (
    <div className="py-10 px-6 text-center">
      <p className="text-base font-semibold text-ink">{title}</p>
      {body && <p className="text-sm text-ink-muted mt-1 max-w-sm mx-auto">{body}</p>}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  )
}

export function Spinner({ className = '' }: { className?: string }) {
  return (
    <span
      className={`inline-block w-5 h-5 border-[3px] border-line border-t-brand rounded-full anim-spin ${className}`}
      role="status"
      aria-label="Loading"
    />
  )
}

// ---- Keypad (3×4, POS PIN entry) ----

export function Keypad({ onDigit, onBack, onClear }: { onDigit: (d: string) => void; onBack: () => void; onClear?: () => void }) {
  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', onClear ? 'C' : '', '0', '⌫']
  return (
    <div className="grid grid-cols-3 gap-2 max-w-[260px] mx-auto" data-keypad>
      {keys.map((k, i) =>
        k === '' ? (
          <span key={i} />
        ) : (
          <button
            key={i}
            onClick={() => (k === '⌫' ? onBack() : k === 'C' ? onClear?.() : onDigit(k))}
            className="min-h-14 min-w-14 text-xl font-semibold bg-surface border border-line-strong rounded-input shadow-card-sm
              hover:bg-surface-muted active:bg-surface-muted transition-colors duration-75"
            aria-label={k === '⌫' ? 'Backspace' : k === 'C' ? 'Clear' : k}
          >
            {k}
          </button>
        ),
      )}
    </div>
  )
}

// ---- Confirm / text dialogs (replace window.confirm / window.prompt) ----
// Driven by askConfirm / askText in stores/dialogs. Sits above other modals
// (z-55) so it can be raised from inside one; toasts (z-60) stay on top.

export function DialogHost() {
  const current = useDialogs((s) => s.current)
  if (!current) return null
  if (current.kind === 'owner') return <OwnerDialogView key={current.id} req={current} />
  return <DialogView key={current.id} req={current} />
}

// v1.17.2: the shared "Owner password" dialog. Plain words, two boxes.
function OwnerDialogView({ req }: { req: Extract<DialogRequest, { kind: 'owner' }> }) {
  const [username, setUsername] = useState(req.initialUsername ?? '')
  const [password, setPassword] = useState('')
  const done = useRef(false)
  const formId = useId()
  const blocked = username.trim() === '' || password === ''
  const finish = (ok: boolean) => {
    if (done.current) return
    done.current = true
    useDialogs.getState().close(req.id)
    req.resolve(ok ? { username: username.trim(), password } : null)
  }
  return (
    <div
      className="relative z-[55]"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          finish(false)
        }
      }}
    >
      <Modal
        open
        size="sm"
        onClose={() => finish(false)}
        title={req.title}
        footer={
          <>
            <Button variant="secondary" onClick={() => finish(false)}>
              {req.cancelLabel || 'Cancel'}
            </Button>
            <Button type="submit" form={formId} variant="primary" disabled={blocked}>
              {req.confirmLabel || 'Continue'}
            </Button>
          </>
        }
      >
        {req.body && <p className="text-base text-ink-muted whitespace-pre-line">{req.body}</p>}
        {req.error && (
          <p role="alert" className="mt-2 text-sm font-semibold text-danger-text">{req.error}</p>
        )}
        <form
          id={formId}
          className="mt-3 space-y-3"
          onSubmit={(e) => {
            e.preventDefault()
            if (!blocked) finish(true)
          }}
        >
          <Field label="Owner's username">
            <Input
              autoFocus={!req.initialUsername}
              autoComplete="username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </Field>
          <Field label="Owner's password">
            <Input
              autoFocus={!!req.initialUsername}
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
        </form>
      </Modal>
    </div>
  )
}

function DialogView({ req }: { req: Exclude<DialogRequest, { kind: 'owner' }> }) {
  const [value, setValue] = useState(req.kind === 'text' ? req.initial ?? '' : '')
  const done = useRef(false)
  const formId = useId()

  const finish = (ok: boolean) => {
    if (done.current) return
    done.current = true
    useDialogs.getState().close(req.id)
    if (req.kind === 'confirm') req.resolve(ok)
    else req.resolve(ok ? value : null)
  }

  const blocked = req.kind === 'text' && !!req.required && value.trim() === ''
  const danger = req.kind === 'confirm' && !!req.danger
  const confirmLabel = req.confirmLabel || 'OK'

  return (
    <div
      className="relative z-[55]"
      onKeyDown={(e) => {
        // Handle Escape here so a modal underneath does not close too.
        if (e.key === 'Escape') {
          e.stopPropagation()
          finish(false)
        }
      }}
    >
      <Modal
        open
        size="sm"
        onClose={() => finish(false)}
        title={req.title}
        footer={
          <>
            <Button variant="secondary" onClick={() => finish(false)}>
              {req.cancelLabel || 'Cancel'}
            </Button>
            {req.kind === 'text' ? (
              <Button type="submit" form={formId} variant="primary" disabled={blocked}>
                {confirmLabel}
              </Button>
            ) : (
              <Button autoFocus variant={danger ? 'danger' : 'primary'} onClick={() => finish(true)}>
                {confirmLabel}
              </Button>
            )}
          </>
        }
      >
        {req.body && <p className="text-base text-ink-muted whitespace-pre-line">{req.body}</p>}
        {req.kind === 'text' && (
          <form
            id={formId}
            className={req.body ? 'mt-3' : ''}
            onSubmit={(e) => {
              e.preventDefault()
              if (!blocked) finish(true)
            }}
          >
            <Field label={req.label || (req.password ? 'Password' : 'Answer')}>
              <Input
                autoFocus
                type={req.password ? 'password' : 'text'}
                autoComplete={req.password ? 'current-password' : 'off'}
                placeholder={req.placeholder}
                value={value}
                onChange={(e) => setValue(e.target.value)}
              />
            </Field>
          </form>
        )}
      </Modal>
    </div>
  )
}

// ---- Toasts (bottom-center, z-60 above modals) ----

export function ToastHost() {
  const { toasts, dismiss } = useToasts()
  if (toasts.length === 0) return null
  return (
    <div className="fixed bottom-5 left-1/2 -translate-x-1/2 z-[60] flex flex-col gap-2 items-center w-full max-w-md px-4" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          role="status"
          className={`w-full flex items-start gap-3 px-4 py-3 border border-line rounded-card shadow-card anim-toast bg-surface ${
            t.kind === 'success' ? 'border-l-4 border-l-paid-text' : t.kind === 'error' ? 'border-l-4 border-l-danger-text' : ''
          }`}
          onClick={() => dismiss(t.id)}
        >
          <span className={`shrink-0 leading-none mt-0.5 ${t.kind === 'success' ? 'text-paid-text' : t.kind === 'error' ? 'text-danger-text' : 'text-info-text'}`} aria-hidden>
            {t.kind === 'success' ? <Check size={18} strokeWidth={2.5} /> : t.kind === 'error' ? <AlertTriangle size={18} strokeWidth={2.5} /> : <Info size={18} strokeWidth={2.5} />}
          </span>
          <div className="min-w-0">
            <p className="font-semibold text-ink text-sm">{t.title}</p>
            {t.body && <p className="text-sm text-ink-muted break-words">{t.body}</p>}
          </div>
        </div>
      ))}
    </div>
  )
}

// ---- ErrorBoundary — a render crash must NEVER white-screen the POS ----
// A cashier mid-sale cannot "refresh and lose everything". Any uncaught
// render error inside this boundary renders a recovery card; the rest of
// the app (and the sale in progress) stays untouched where possible.

interface ErrorBoundaryState {
  error: Error | null
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode; label?: string; compact?: boolean },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // eslint-disable-next-line no-console
    console.error(`[ErrorBoundary${this.props.label ? ':' + this.props.label : ''}]`, error, info.componentStack)
  }

  reset = () => this.setState({ error: null })

  render() {
    const { error } = this.state
    if (!error) return this.props.children
    if (this.props.compact) {
      return (
        <div className="h-full flex flex-col items-center justify-center gap-3 p-6 text-center bg-surface">
          <span className="w-12 h-12 rounded-full bg-danger-bg border border-danger-text/40 text-danger-text flex items-center justify-center" aria-hidden>
            <AlertTriangle size={22} strokeWidth={2.25} />
          </span>
          <div>
            <p className="font-semibold text-ink">This part of the screen stopped working</p>
            <p className="text-xs text-ink-muted mt-1 max-w-[280px]">{error.message || 'Unexpected error'}</p>
            <p className="text-xs text-ink-subtle mt-1">The rest of the POS keeps working, your cart is safe.</p>
          </div>
          <div className="flex gap-2">
            <Button size="sm" variant="primary" onClick={this.reset}>Try again</Button>
            <Button size="sm" variant="secondary" onClick={() => window.location.reload()}>Reload app</Button>
          </div>
        </div>
      )
    }
    return (
      <div className="min-h-screen bg-shell flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-surface border border-line rounded-card p-6 text-center space-y-4">
          <span className="w-14 h-14 mx-auto rounded-full bg-danger-bg border border-danger-text/40 text-danger-text flex items-center justify-center" aria-hidden>
            <AlertTriangle size={26} strokeWidth={2.25} />
          </span>
          <div>
            <p className="font-semibold text-ink text-xl">Something went wrong</p>
            <p className="text-sm text-ink-muted mt-1">{error.message || 'An unexpected error occurred.'}</p>
            <p className="text-xs text-ink-subtle mt-2">
              Completed sales are safe on the server. If this keeps happening, note the message above and reload.
            </p>
          </div>
          <div className="flex gap-2 justify-center">
            <Button variant="primary" onClick={this.reset}>Try again</Button>
            <Button variant="secondary" onClick={() => window.location.reload()}>Reload app</Button>
          </div>
        </div>
      </div>
    )
  }
}
