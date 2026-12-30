// Settings — the white-label control panel. Every string the customer sees
// lives here. Secrets are masked (__SET__ keeps the stored value). Includes
// Paystack + M-Pesa payments, team sync (multi-till linking), void reason
// admin, printer target + test print, the audit log, and System (backups
// + demo data reset).

import { LanguageSwitch } from '../components/LanguageSwitch'
import { useEffect, useRef, useState } from 'react'
import { AndroidTillPanel } from '../components/AndroidTillPanel'
import {
  api,
  AuditEntry,
  BackupResult,
  OffsiteStatus,
  PaymentConfig,
  PinResetRow,
  Role,
  TeamDevice,
  TeamInviteCreated,
  TeamSyncStatus,
  UpdateStatus,
  VerifyVerdict,
  VoidReason,
  WhatsappJob,
  backendMode, SystemHealth, ApiError,
} from '../lib/api'
import { resetDemo } from '../demo/backend'
import { useBranding } from '../stores/branding'
import { useAuth } from '../stores/auth'
import { Button, Card, EmptyState, Field, Input, Select, Spinner, StatusPill, Table, Tabs, PageHeader } from '../components/ui'
import { toast } from '../stores/toasts'
import { askConfirm } from '../stores/dialogs'
import { EtimsPanel } from '../components/EtimsPanel'
import { PaymentProfilePanel } from '../components/PaymentProfilePanel'
import { SafaricomCheckPanel } from '../components/SafaricomCheckPanel'
import { AddonsPanel } from '../components/AddonsPanel'
import { OwnerChecksRow } from '../components/OwnerChecks'
import { PrinterPanel } from '../components/PrinterPanel'
import { centsToAmount } from '../lib/money'
import { DatabaseBackup, HardDriveDownload, RotateCcw, RefreshCw, MonitorSmartphone, Cloud, AlertTriangle, ShieldCheck, Store, UserPlus, Trash2, Copy, Check, Link2, CircleCheck, Undo2, LifeBuoy, KeyRound, Smartphone } from 'lucide-react'
import { fmtDate, fmtDateTime } from '../lib/when'
import { errText, plainError } from '../lib/errors'
import { SITE_URL } from '../lib/site'
import { parseFormats } from '../lib/scaleLabels'
import { OPTIONAL_MODULES, formatModulesOff, parseModulesOff } from '../lib/modules'
import { setLeaveGuard } from '../lib/router'
import { CustomerSettings, FieldError, MoneyLimits, ReceiptFields, Section, StaffHoursSettings, VatSettings } from '../components/SettingsSections'

type SettingsMap = Record<string, string>

type SettingsTab = 'store' | 'receipts' | 'money' | 'people' | 'payments' | 'etims' | 'printer' | 'whatsapp' | 'team' | 'addons' | 'system' | 'audit'

/** Which tab holds a setting (v1.17: a refused save opens it). */
function tabOfSetting(key: string): SettingsTab | null {
  if (['store_name', 'store_address', 'store_phone', 'kra_pin', 'brand_color', 'modules_off', 'app_name'].includes(key)) return 'store'
  if (['receipt_footer', 'currency_symbol', 'receipt_logo'].includes(key)) return 'receipts'
  if (key.startsWith('tax_') || key === 'vat_off_rate' || key === 'etims_default_tax' || key.endsWith('_cap_cents') || key.endsWith('_cap_pct') || key === 'cashup_variance_limit_cents' || key === 'low_stock_threshold') return 'money'
  if (key.startsWith('loyalty_') || key.startsWith('timecard_') || key === 'layby_min_deposit_pct' || key === 'credit_enabled' || key === 'crm_auto_capture') return 'people'
  if (key.startsWith('printer_') || key.startsWith('scale_')) return 'printer'
  if (key.startsWith('whatsapp_')) return 'whatsapp'
  if (key.startsWith('backup_') || key.startsWith('offsite_')) return 'system'
  return null
}

// Secret values are echoed masked by the API; sending the mask back keeps
// the stored secret. An empty field never clears a configured secret —
// removal is the explicit "Remove saved key" button (sends __CLEAR__).

/**
 * SecretField — a credential input that never shows (or pre-fills) the
 * stored value. Configured shows a status pill; typing replaces; blank
 * keeps; "Remove saved key" clears explicitly with a confirmation.
 */
function SecretField({
  label, hint, storeKey, values, set, placeholder,
}: {
  label: string
  hint?: string
  storeKey: string
  values: SettingsMap
  set: (k: string, v: string) => void
  placeholder?: string
}) {
  const configured = values[storeKey] === '__SET__'
  return (
    <Field
      label={label}
      hint={configured
        ? 'Saved securely on this machine. Leave blank to keep it, type a new one to replace it.'
        : hint}
    >
      <div className="space-y-1.5">
        {configured && (
          <div className="flex items-center gap-2">
            <StatusPill status="paid" label="Configured ✓" />
            <Button
              size="sm"
              variant="ghost"
              className="text-danger-text"
              onClick={async () => {
                if (!(await askConfirm({
                  title: `Remove the saved ${label.toLowerCase()}?`,
                  body: 'Things that depend on it will stop working until a new one is entered.',
                  confirmLabel: 'Remove',
                  danger: true,
                }))) return
                set(storeKey, '__CLEAR__')
              }}
            >
              <Trash2 size={13} strokeWidth={2.5} aria-hidden />
              Remove saved key
            </Button>
          </div>
        )}
        <Input
          value={configured ? '' : (values[storeKey] ?? '')}
          onChange={(e) => set(storeKey, e.target.value)}
          type="password"
          autoComplete="new-password"
          placeholder={configured ? 'Leave blank to keep the saved key' : (placeholder || 'Paste the key here')}
          className="font-mono"
        />
      </div>
    </Field>
  )
}

export function Settings() {
  const reloadBranding = useBranding((s) => s.load)
  const [tab, setTab] = useState<SettingsTab>('store')
  // v1.17: what the server said is wrong with a typed value, by setting key.
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [values, setValues] = useState<SettingsMap | null>(null)
  const [busy, setBusy] = useState(false)
  const [payConfig, setPayConfig] = useState<PaymentConfig | null>(null)
  // Infrastructure config (Supabase endpoint, service keys) is dev-only.
  // Even the Admin role does not see it unless this browser session was
  // opened with the ?infra unlock — the values themselves arrive from the
  // cloud vault, so normal shops never need this screen.
  const infraUnlocked =
    useAuth((s) => s.user?.roleName === 'Admin') &&
    new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '').has('infra')
  const [checkingPay, setCheckingPay] = useState(false)
  // v1.18: the key that locks every off-till copy. The owner keeps it
  // somewhere safe: a copy cannot be opened on a new till without it.
  const showBackupKey = async () => {
    try {
      const r = await api.get<{ key: string }>('/api/v1/system/offsite/key')
      await askConfirm({
        title: 'Backup key',
        body: `${r.key}\n\nWrite this down and keep it somewhere safe. You need it to open a backup on a new till.`,
        confirmLabel: 'Done',
        cancelLabel: 'Close',
      })
    } catch (e: any) {
      toast.error('Could not show the backup key', errText(e))
    }
  }
  const [audit, setAudit] = useState<AuditEntry[] | null>(null)
  const [backups, setBackups] = useState<BackupResult[] | null>(null)
  const [health, setHealth] = useState<SystemHealth | null>(null)
  const [backing, setBacking] = useState(false)
  const [offsite, setOffsite] = useState<OffsiteStatus | null>(null)
  const [update, setUpdate] = useState<UpdateStatus | null>(null)
  const [updating, setUpdating] = useState(false)
  const [undoing, setUndoing] = useState(false)
  const [demo, setDemo] = useState(false)

  useEffect(() => {
    let alive = true
    backendMode().then((m) => { if (alive) setDemo(m === 'demo') }).catch(() => undefined)
    return () => { alive = false }
  }, [])

  // Snapshot of what the server last returned, so the save bar can say
  // whether anything is waiting to be saved.
  const [savedJson, setSavedJson] = useState('')
  const load = async () => {
    try {
      const next = await api.get<SettingsMap>('/api/v1/settings')
      setValues(next)
      setSavedJson(JSON.stringify(next))
    } catch (e: any) {
      toast.error('Load failed', errText(e))
    }
  }
  useEffect(() => { load() }, [])

  const checkPayConfig = async () => {
    setCheckingPay(true)
    try {
      setPayConfig(await api.get<PaymentConfig>('/api/v1/payments/config'))
    } catch { /* demo backend or offline, hint simply stays hidden */ }
    finally { setCheckingPay(false) }
  }

  useEffect(() => {
    if (tab === 'audit' && !audit) {
      api.get<AuditEntry[]>('/api/v1/audit').then(setAudit).catch(() => setAudit([]))
    }
    if (tab === 'system' && !health) {
      api.get<SystemHealth>('/api/v1/system/health').then(setHealth).catch(() => setHealth(null))
    }
    if (tab === 'system' && !backups) {
      api.get<BackupResult[]>('/api/v1/system/backups').then(setBackups).catch(() => setBackups([]))
    }
    if (tab === 'system' && !offsite) {
      api.get<OffsiteStatus>('/api/v1/system/offsite').then(setOffsite).catch(() => setOffsite(null))
    }
    if (tab === 'system' && !update) {
      api.get<UpdateStatus>('/api/v1/system/update').then(setUpdate).catch(() => setUpdate(null))
    }
    if (tab === 'payments' && !payConfig) checkPayConfig()
  }, [tab])

  const set = (k: string, v: string) => {
    setValues((s) => (s ? { ...s, [k]: v } : s))
    setErrors((e) => (e[k] ? { ...e, [k]: '' } : e))
  }
  const dirty = !!values && JSON.stringify(values) !== savedJson

  // v1.17: leaving Settings with unsaved changes asks first (it used to
  // throw the changes away without a word).
  useEffect(() => {
    if (!dirty) return
    setLeaveGuard(() => askConfirm({
      title: 'Leave without saving?',
      body: 'Some changes on this page are not saved yet. Stay to save them, or leave and lose them.',
      confirmLabel: 'Leave without saving',
      cancelLabel: 'Stay',
      danger: true,
    }))
    const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', onUnload)
    return () => { setLeaveGuard(null); window.removeEventListener('beforeunload', onUnload) }
  }, [dirty])

  // v1.17: save a few keys at once (the printer picked in Find printers),
  // keeping any other unsaved edits on screen as they are.
  const saveKeys = async (kv: Record<string, string>): Promise<boolean> => {
    try {
      const next = await api.put<SettingsMap>('/api/v1/settings', { values: kv })
      setValues((cur) => (cur ? { ...cur, ...Object.fromEntries(Object.keys(kv).map((k) => [k, next[k]])) } : next))
      setSavedJson((j) => {
        try {
          const saved = JSON.parse(j || '{}')
          for (const k of Object.keys(kv)) saved[k] = next[k]
          return JSON.stringify(saved)
        } catch { return JSON.stringify(next) }
      })
      return true
    } catch (e: any) {
      toast.error('Save failed', errText(e))
      return false
    }
  }

  const save = async () => {
    if (!values) return
    setBusy(true)
    try {
      const next = await api.put<SettingsMap>('/api/v1/settings', { values })
      setValues(next)
      setSavedJson(JSON.stringify(next))
      setErrors({})
      await reloadBranding()
      toast.success('Settings saved')
    } catch (e: any) {
      const field = e instanceof ApiError ? e.body?.field : undefined
      if (field) {
        setErrors({ [field]: e.message })
        const where = tabOfSetting(field)
        if (where) setTab(where)
        toast.error('Not saved', e.message)
      } else {
        toast.error('Save failed', errText(e))
      }
    } finally {
      setBusy(false)
    }
  }

  if (!values) {
    return <div className="py-16 flex justify-center"><Spinner className="w-7 h-7 border-4" /></div>
  }

  return (
    <div className="space-y-4">
      <PageHeader title="Settings" />
      <Card pad={false}>
        <div className="px-4 py-3 flex flex-wrap gap-2 items-center justify-between">
          <Tabs
            tabs={[
              { key: 'store' as const, label: 'Shop' },
              { key: 'receipts' as const, label: 'Receipts' },
              { key: 'money' as const, label: 'Money and VAT' },
              { key: 'people' as const, label: 'Customers and staff' },
              { key: 'payments' as const, label: 'Payments' },
              { key: 'etims' as const, label: 'KRA eTIMS' },
              { key: 'printer' as const, label: 'Printer and scale' },
              { key: 'whatsapp' as const, label: 'WhatsApp' },
              { key: 'team' as const, label: 'Team' },
              { key: 'addons' as const, label: 'Add-ons' },
              { key: 'system' as const, label: 'System' },
              { key: 'audit' as const, label: 'Audit log' },
            ]}
            value={tab}
            onChange={setTab}
          />
        </div>

        {tab === 'system' && <AndroidTillPanel />}
        {tab === 'store' && (
          <div className="px-4 pb-4 sm:px-5 grid sm:grid-cols-2 gap-4">
            <Section title="Shop details" hint="These show on receipts, the sign-in page and the top bar.">
              <div className="sm:col-span-2"><LanguageSwitch /></div>
              <Field label="Shop name" hint="Printed at the top of every receipt">
                <Input value={values.store_name ?? ''} onChange={(e) => set('store_name', e.target.value)} aria-label="Shop name" />
                <FieldError msg={errors.store_name} />
              </Field>
              <Field label="Address">
                <Input value={values.store_address ?? ''} onChange={(e) => set('store_address', e.target.value)} />
              </Field>
              <Field label="Phone">
                <Input value={values.store_phone ?? ''} onChange={(e) => set('store_phone', e.target.value)} />
              </Field>
              <Field label="Business KRA PIN" hint="Prints on receipts. To send sales to KRA, connect in the KRA eTIMS tab.">
                <Input
                  value={values.kra_pin ?? ''}
                  onChange={(e) => set('kra_pin', e.target.value.toUpperCase().replace(/\s/g, ''))}
                  placeholder="P051234567X"
                  className="font-mono"
                  aria-label="Business KRA PIN"
                />
                <FieldError msg={errors.kra_pin} />
              </Field>
              <Field label="Shop colour" hint="Buttons and highlights across the app">
                <div className="flex gap-2">
                  <input
                    type="color"
                    value={/^#[0-9a-fA-F]{6}$/.test(values.brand_color ?? '') ? values.brand_color : '#0047AB'}
                    onChange={(e) => set('brand_color', e.target.value)}
                    className="w-14 h-11 border border-line-strong rounded-input cursor-pointer bg-surface"
                    aria-label="Shop colour"
                  />
                  <Input value={values.brand_color ?? ''} onChange={(e) => set('brand_color', e.target.value)} className="flex-1" aria-label="Shop colour code" />
                </div>
                <FieldError msg={errors.brand_color} />
              </Field>
            </Section>

            <ModulesSettings value={values.modules_off ?? ''} onChange={(v) => set('modules_off', v)} />

            <VoidReasonsAdmin />

            <details className="sm:col-span-2 border border-line rounded-input px-3 py-2">
              <summary className="cursor-pointer text-sm font-semibold text-ink-muted">More</summary>
              <div className="mt-3 grid sm:grid-cols-2 gap-3">
                <Field label="Browser tab name" hint="The name shown on the browser tab. Leave as it is unless you have a reason to change it.">
                  <Input value={values.app_name ?? ''} onChange={(e) => set('app_name', e.target.value)} />
                </Field>
              </div>
            </details>
          </div>
        )}

        {tab === 'receipts' && (
          <div className="px-4 pb-4 sm:px-5 grid sm:grid-cols-2 gap-3">
            <ReceiptFields values={values} set={set} errors={errors} logoField={<BrandLogoField />} />
          </div>
        )}

        {tab === 'money' && (
          <div className="px-4 pb-4 sm:px-5 grid sm:grid-cols-2 gap-4">
            <VatSettings values={values} set={set} errors={errors} />
            <MoneyLimits values={values} set={set} />
          </div>
        )}

        {tab === 'people' && (
          <div className="px-4 pb-4 sm:px-5 grid sm:grid-cols-2 gap-4">
            <CustomerSettings values={values} set={set} errors={errors} />
            <StaffHoursSettings values={values} set={set} errors={errors} />
          </div>
        )}

        {tab === 'payments' && (
          <div className="px-4 pb-4 sm:px-5 grid sm:grid-cols-2 gap-3">
            <div className="sm:col-span-2 flex flex-wrap items-start justify-between gap-2 bg-surface-muted border border-line rounded-input p-3 text-sm text-ink-muted">
              <p className="min-w-56 flex-1">
                <strong className="text-ink inline-flex items-center gap-1.5"><Smartphone size={15} strokeWidth={2.25} aria-hidden />M-Pesa payments.</strong>{' '}
                Every shop is paid on its own numbers. Set them below; nothing secret is stored on this machine.
              </p>
              <div className="flex items-center gap-2">
                {payConfig ? (
                  <StatusPill
                    status={payConfig.mpesa.route === 'buni' ? 'paid' : 'pending'}
                    label={
                      payConfig.mpesa.route === 'buni'
                        ? 'M-Pesa requests on, ready at checkout'
                        : payConfig.mpesa.route === 'manual' ? 'Customers pay your till, cashier types the code' : 'M-Pesa test mode'
                    }
                  />
                ) : (
                  <StatusPill status="info" label="Not checked yet" />
                )}
                <Button size="sm" variant="ghost" onClick={checkPayConfig} disabled={checkingPay}>
                  {checkingPay ? <Spinner className="border-t-brand-ink" /> : <RefreshCw size={13} strokeWidth={2.5} aria-hidden />}
                  Check
                </Button>
              </div>
            </div>

            <PaymentProfilePanel
              paymentMode={values.payment_mode ?? 'auto'}
              onSaved={(mode) => {
                // Saved with the numbers by the panel's one Save button.
                setValues((v) => (v ? { ...v, payment_mode: mode } : v))
                setSavedJson((j) => { try { const o = JSON.parse(j || '{}'); o.payment_mode = mode; return JSON.stringify(o) } catch { return j } })
                void reloadBranding()
              }}
            />
            <SafaricomCheckPanel />
          </div>
        )}

        {tab === 'printer' && (
          <>
            <PrinterPanel values={values} set={set} saveKeys={saveKeys} />
            <div className="px-4 pb-4 sm:px-5 grid sm:grid-cols-2 gap-3">
              <ScaleSettings values={values} set={set} />
            </div>
          </>
        )}

        {tab === 'whatsapp' && <WhatsappPanel values={values} set={set} />}

        {tab === 'team' && <TeamSyncPanel />}
        {tab === 'addons' && <div className="px-4 pb-5"><AddonsPanel /></div>}
        {tab === 'etims' && <div className="px-4 pb-5"><EtimsPanel kraPin={values.kra_pin} /></div>}

        {tab === 'system' && (
          <div className="px-4 pb-4 sm:px-5 grid sm:grid-cols-2 gap-3">
            <div className="sm:col-span-2 bg-surface-muted border border-line rounded-input p-3 text-sm text-ink-muted">
              <p><strong className="text-ink">Backups.</strong> A full copy of the shop's data is saved in the
              <code className="font-mono text-ink"> backups/</code> folder every day at 02:00. It is safe to do while you sell.
              Copy the folder to a flash disk or Google Drive so you have a copy outside the shop.</p>
            </div>
            <Field label="Automatic daily backup">
              <Select value={values.backup_auto ?? 'true'} onChange={(e) => set('backup_auto', e.target.value)}>
                <option value="true">Enabled, daily at 02:00</option>
                <option value="false">Disabled</option>
              </Select>
            </Field>
            <Field label="How many backups to keep">
              <Input value={values.backup_keep ?? '7'} onChange={(e) => set('backup_keep', e.target.value.replace(/\D/g, ''))} inputMode="numeric" />
            </Field>
            <div className="sm:col-span-2 flex flex-wrap gap-2">
              <Button
                variant="primary"
                disabled={backing}
                onClick={async () => {
                  setBacking(true)
                  try {
                    const res = await api.post<BackupResult>('/api/v1/system/backup')
                    toast.success('Backup created', `${res.file} (${(res.bytes / 1024).toFixed(0)} KB)`)
                    setBackups(await api.get<BackupResult[]>('/api/v1/system/backups'))
                  } catch (e: any) {
                    toast.error('Backup failed', e?.message)
                  } finally {
                    setBacking(false)
                  }
                }}
              >
                {backing ? <Spinner className="border-t-brand-ink" /> : <DatabaseBackup size={15} strokeWidth={2.5} aria-hidden />}
                Back up now
              </Button>
              {demo && (
                <Button
                  variant="ghost"
                  className="text-danger-text border border-danger-text/40 hover:bg-danger-bg ml-2"
                  onClick={async () => {
                    if (!(await askConfirm({
                      title: 'Reset the demo data?',
                      body: 'The demo goes back to the seeded shop. Your demo orders and changes will be lost.',
                      confirmLabel: 'Reset',
                      danger: true,
                    }))) return
                    resetDemo()
                    toast.success('Demo data reset', 'Reloading…')
                    window.setTimeout(() => location.reload(), 700)
                  }}
                >
                  <RotateCcw size={15} strokeWidth={2.5} aria-hidden />
                  Reset demo data
                </Button>
              )}
            </div>
            {/* v1.17: one plain line for the owner; the details are for
                LedgerPOS support, behind a closed panel. */}
            <div className="sm:col-span-2">
              <p className="text-sm font-semibold text-ink-muted mb-1.5">Health check</p>
              {!health ? (
                <div className="py-4 flex justify-center"><Spinner /></div>
              ) : (() => {
                const problems: string[] = []
                if (!health.indexesOk) problems.push('Some lists may be slow. Restart the app; if it stays slow, call LedgerPOS support.')
                if (health.outboxFailed > 0 || health.deadLetters > 0) problems.push('Some sales could not be sent to your other tills yet. Check the internet; it keeps trying by itself.')
                if (health.customerDriftCount > 0) problems.push(`${health.customerDriftCount} customer balance(s) don't add up. Call LedgerPOS support before changing them.`)
                if (health.stockDriftCount > 0) problems.push(`${health.stockDriftCount} stock count(s) don't add up. A stock take fixes them.`)
                if (!health.lastBackupFile) problems.push('No backup yet. Press Back up now.')
                return (
                  <div data-testid="health-line" className={`rounded-input border p-3 text-sm ${problems.length ? 'border-danger-text/40 bg-danger-bg text-danger-text' : 'border-line bg-surface-muted text-ink'}`}>
                    {problems.length === 0
                      ? <p className="font-semibold inline-flex items-center gap-1.5"><ShieldCheck size={15} strokeWidth={2.5} className="text-paid-text" aria-hidden />Everything checks out.</p>
                      : <ul className="list-disc pl-5 space-y-1 font-semibold">{problems.map((p) => <li key={p}>{p}</li>)}</ul>}
                  </div>
                )
              })()}
              {health && (
                <details className="mt-2 text-sm">
                  <summary className="cursor-pointer text-ink-subtle">Details for LedgerPOS support</summary>
                  <div className="mt-2 border border-line rounded-input overflow-hidden text-xs">
                    <div className="flex gap-3 px-3 py-1.5"><span className="flex-1 text-ink-muted">Data version</span><span className="tabular">v{health.schemaVersion} ({health.migrationsApplied} updates)</span></div>
                    <div className="flex gap-3 px-3 py-1.5 bg-surface-muted"><span className="flex-1 text-ink-muted">Indexes</span><span className="tabular">{health.indexesFound.length} found, {health.indexesMissing.length} missing</span></div>
                    <div className="flex gap-3 px-3 py-1.5"><span className="flex-1 text-ink-muted">Waiting to send to other tills</span><span className="tabular">{health.outboxPending} waiting, {health.outboxFailed} failing, {health.deadLetters} stuck</span></div>
                    <div className="flex gap-3 px-3 py-1.5 bg-surface-muted"><span className="flex-1 text-ink-muted">Customer balances / stock counts checked</span><span className="tabular">{health.customersChecked} / {health.stockChecked}</span></div>
                    <div className="flex gap-3 px-3 py-1.5"><span className="flex-1 text-ink-muted">Latest backup</span><span className="font-mono truncate max-w-48">{health.lastBackupFile || 'none yet'}</span></div>
                    {(health.customerDriftCount > 0 || health.stockDriftCount > 0) && (
                      <div className="px-3 py-1.5 bg-danger-bg text-danger-text whitespace-pre-wrap">
                        {[...(health.customerDrift ?? []), ...(health.stockDrift ?? [])].slice(0, 8).join('\n')}
                      </div>
                    )}
                  </div>
                </details>
              )}
            </div>
            <div className="sm:col-span-2">
              <p className="text-sm font-semibold text-ink-muted mb-1.5">Saved backups</p>
              {!backups ? (
                <div className="py-6 flex justify-center"><Spinner /></div>
              ) : backups.length === 0 ? (
                <p className="text-sm text-ink-muted">No backups yet. Make one now, or wait for the one at night.</p>
              ) : (
                <Table head={['Backup', 'Size', 'When']}>
                  {backups.map((b) => (
                    <tr key={b.file}>
                      <td className="px-3 py-2 font-mono text-xs text-ink">{b.file}</td>
                      <td className="px-3 py-2 tabular text-ink-muted">{(b.bytes / 1024).toFixed(0)} KB</td>
                      <td className="px-3 py-2 text-xs text-ink-subtle">{fmtDateTime(b.at)}</td>
                    </tr>
                  ))}
                </Table>
              )}
            </div>
            <p className="sm:col-span-2 text-xs text-ink-subtle flex items-start gap-1.5">
              <HardDriveDownload size={13} strokeWidth={2.5} className="shrink-0 mt-0.5" aria-hidden />
              Each backup is a full copy of the shop. Copy the backups folder anywhere, and LedgerPOS can bring the shop back from it.
            </p>
            <div className="sm:col-span-2 border-t border-line pt-3">
              <p className="text-sm font-semibold text-ink-muted mb-1.5">Software updates</p>
              <p className="text-xs text-ink-subtle mb-2 flex items-start gap-1.5">
                <ShieldCheck size={13} strokeWidth={2.5} className="shrink-0 mt-0.5 text-paid-text" aria-hidden />
                Updating only changes the app. Every sale, product and setting on this computer stays
                exactly as it is. Nothing to type again.
              </p>
              {!update ? (
                <div className="py-4 flex justify-center"><Spinner /></div>
              ) : update.updateAvailable ? (
                <div className="space-y-2">
                  <p className="text-sm font-semibold text-pending-text">Version {update.latest} is ready (this till has {update.current || 'a test version'}).</p>
                  {update.notes && <p className="text-xs text-ink-muted whitespace-pre-wrap">{update.notes.slice(0, 500)}</p>}
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="primary" disabled={updating} onClick={async () => {
                      setUpdating(true)
                      try {
                        await api.post('/api/v1/system/update/download')
                        setUpdate(await api.get<UpdateStatus>('/api/v1/system/update'))
                        toast.success('Update downloaded', 'Install when the till is quiet.')
                      } catch (e: any) {
                        toast.error('Download failed', e?.message)
                      } finally {
                        setUpdating(false)
                      }
                    }}>
                      {updating ? <Spinner /> : 'Download'}
                    </Button>
                    {update.staged && (
                      <Button size="sm" variant="secondary" disabled={updating} onClick={async () => {
                        if (!(await askConfirm({
                          title: 'Install the update now?',
                          body: 'The app will close to finish installing. Finish the current sale first.',
                          confirmLabel: 'Install',
                        }))) return
                        setUpdating(true)
                        try {
                          await api.post('/api/v1/system/update/install')
                          toast.success('Installing', 'The app is closing to finish the update.')
                        } catch (e: any) {
                          toast.error('Install failed', e?.message)
                        } finally {
                          setUpdating(false)
                        }
                      }}>
                        Install now
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" disabled={updating} onClick={async () => {
                      setUpdating(true)
                      try {
                        setUpdate(await api.post<UpdateStatus>('/api/v1/system/update/refresh'))
                      } catch (e: any) {
                        toast.error('Check failed', e?.message)
                      } finally {
                        setUpdating(false)
                      }
                    }}>
                      Check again
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-2">
                  <p className="text-sm text-ink-muted">Up to date{update.latest ? ` (${update.latest})` : ''}.</p>
                  <Button size="sm" variant="ghost" disabled={updating} onClick={async () => {
                    setUpdating(true)
                    try {
                      setUpdate(await api.post<UpdateStatus>('/api/v1/system/update/refresh'))
                    } catch (e: any) {
                      toast.error('Check failed', e?.message)
                    } finally {
                      setUpdating(false)
                    }
                  }}>
                    Check again
                  </Button>
                </div>
              )}
              {update && update.lastError && <p className="text-xs text-danger-text mt-1">Last check problem: {plainError(update.lastError)}</p>}
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <Button size="sm" variant="ghost" disabled={undoing} onClick={async () => {
                  if (!(await askConfirm({
                    title: 'Undo the last update?',
                    body: 'The app will restore the pre-update databases and the previous build. It restarts by itself.',
                    confirmLabel: 'Undo update',
                    danger: true,
                  }))) return
                  setUndoing(true)
                  try {
                    let res: { keptAt?: string; ordersSince?: number }
                    try {
                      res = await api.post('/api/v1/system/update/undo')
                    } catch (e: any) {
                      // Sales since the update: the server names the count and
                      // waits for an explicit second confirmation.
                      if (!(e instanceof ApiError) || !e.body?.needsConfirm) throw e
                      if (!(await askConfirm({
                        title: 'Undo anyway?',
                        body: `${e.message}\n\nThose sales will no longer show in reports or the drawer after the undo.`,
                        confirmLabel: 'Undo update',
                        danger: true,
                      }))) return
                      res = await api.post('/api/v1/system/update/undo', { confirm: true })
                    }
                    toast.success('Rolling back', res?.ordersSince
                      ? `Sales since the update were saved to ${res.keptAt}. The app is restarting.`
                      : 'The app is restoring the previous version and restarting.')
                  } catch (e: any) {
                    toast.error('Undo failed', e?.message)
                  } finally {
                    setUndoing(false)
                  }
                }}>
                  {undoing ? <Spinner /> : <><Undo2 size={14} strokeWidth={2.5} aria-hidden />Undo last update</>}
                </Button>
                <span className="text-xs text-ink-subtle">Puts back the app and the data from the copy saved just before the update.</span>
              </div>
            </div>
            <div className="sm:col-span-2 border-t border-line pt-3">
              <p className="text-sm font-semibold text-ink-muted mb-1.5">Off-site backup (encrypted, automatic)</p>
              <p className="text-sm text-ink-muted mb-3">
                Every backup is locked with a password on this computer before it leaves the shop, and it
                tries again by itself if the internet drops. Nobody has to be around.
                {infraUnlocked
                  ? <> Configure the destination below. Use one project per shop, so a leaked key only ever opens that shop.
                     <strong className="text-danger-text"> Keep the passphrase somewhere safe: without it the copies cannot be opened.</strong></>
                  : <> A locked copy is saved online through LedgerPOS after every backup. Nothing for staff to enter.</>}
              </p>
            </div>
            <Field label="Save a locked copy online" hint="Uses this till's LedgerPOS online link. No keys to type.">
              <Select value={values.offsite_cloud_enabled ?? 'true'} onChange={(e) => set('offsite_cloud_enabled', e.target.value)}>
                <option value="true">On (recommended)</option>
                <option value="false">Off</option>
              </Select>
            </Field>
            {infraUnlocked ? (
              <>
                <Field label="Off-site backup">
                  <Select value={values.offsite_enabled ?? 'false'} onChange={(e) => set('offsite_enabled', e.target.value)}>
                    <option value="false">Disabled</option>
                    <option value="true">On, send a copy after every backup</option>
                  </Select>
                </Field>
                <Field label="Keep last N remote copies">
                  <Input value={values.offsite_keep ?? '14'} onChange={(e) => set('offsite_keep', e.target.value.replace(/\D/g, ''))} inputMode="numeric" />
                </Field>
                <Field label="Project URL">
                  <Input value={values.offsite_endpoint ?? ''} onChange={(e) => set('offsite_endpoint', e.target.value.trim())} placeholder="https://xyzcompany.supabase.co" className="font-mono" />
                </Field>
                <Field label="Bucket">
                  <Input value={values.offsite_bucket ?? ''} onChange={(e) => set('offsite_bucket', e.target.value.trim())} placeholder="ledgerpos" className="font-mono" />
                </Field>
                <Field label="Key prefix">
                  <Input value={values.offsite_prefix ?? ''} onChange={(e) => set('offsite_prefix', e.target.value.trim())} placeholder="Defaults to this machine's name" className="font-mono" />
                </Field>
                <Field label="Service role key">
                  <SecretField label="Service role key" storeKey="offsite_secret_key" values={values} set={set} placeholder="eyJhbGciOi... (the service role key)" />
                </Field>
                <Field label="Backup passphrase" hint="Encrypts every copy. Write it down somewhere safe, without it the backups cannot be opened.">
                  <SecretField label="Backup passphrase" storeKey="offsite_passphrase" values={values} set={set} placeholder="A long phrase only you know" />
                </Field>
              </>
            ) : null}
            <div className="sm:col-span-2">
              <p className="text-sm font-semibold text-ink-muted mb-1.5">Upload status</p>
              {!offsite ? (
                <div className="py-4 flex justify-center"><Spinner /></div>
              ) : !offsite.enabled ? (
                <p className="text-sm text-ink-muted">{infraUnlocked ? 'Off-site is off. Turn it on above and save.' : 'Off-till backup is off. It turns on by itself once this till is connected to LedgerPOS online (Settings → Team), unless it is switched off above.'}</p>
              ) : (
                <div className="text-sm space-y-1">
                  {offsite.mode === 'online' && (
                    <p className={offsite.lastAt ? 'text-paid-text font-semibold' : 'text-ink-muted'} data-testid="offsite-line">
                      {offsite.lastAt
                        ? <>Off-till backup: last saved {fmtDateTime(offsite.lastAt)}</>
                        : <>Off-till backup: nothing saved yet. The first copy goes online after the next backup.</>}
                    </p>
                  )}
                  {offsite.pending > 0 && <p className="font-semibold text-pending-text">{offsite.pending} upload(s) queued, retrying automatically.</p>}
                  {offsite.mode !== 'online' && offsite.lastOk && <p className="text-paid-text">Last upload: <span className="font-mono text-xs">{offsite.lastOk}</span> ({offsite.lastAt ? fmtDateTime(offsite.lastAt) : ''})</p>}
                  {offsite.lastError && <p className="text-danger-text font-semibold">Last problem: {plainError(offsite.lastError)}</p>}
                  {!offsite.lastOk && !offsite.lastError && offsite.pending === 0 && <p className="text-ink-muted">No uploads yet, take a backup above.</p>}
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="ghost" onClick={() => api.get<OffsiteStatus>('/api/v1/system/offsite').then(setOffsite).catch(() => undefined)}>Refresh status</Button>
                    {offsite.hasKey && (
                      <Button size="sm" variant="ghost" onClick={showBackupKey}>
                        <KeyRound size={14} strokeWidth={2.5} aria-hidden /> Show backup key
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {tab === 'audit' && (
          !audit ? (
            <div className="py-12 flex justify-center"><Spinner /></div>
          ) : audit.length === 0 ? (
            <p className="px-4 pb-4 text-sm text-ink-muted">No audit entries yet.</p>
          ) : (
            <Table head={['When', 'Who', 'Action', 'Entity', 'Details']}>
              {audit.map((a) => (
                <tr key={a.id}>
                  <td className="px-3 py-2 text-xs text-ink-subtle whitespace-nowrap">{fmtDateTime(a.createdAt)}</td>
                  <td className="px-3 py-2 text-sm font-semibold text-ink">{a.username || 'system'}</td>
                  <td className="px-3 py-2"><span className="font-mono text-xs bg-surface-muted border border-line rounded px-1.5 py-0.5">{a.action}</span></td>
                  <td className="px-3 py-2 text-xs text-ink-muted">{a.entity}{a.entityId ? ` #${a.entityId}` : ''}</td>
                  <td className="px-3 py-2 text-xs text-ink-muted max-w-64 truncate">{a.details}</td>
                </tr>
              ))}
            </Table>
          )
        )}

        {tab !== 'audit' && tab !== 'team' && tab !== 'etims' && tab !== 'addons' && tab !== 'payments' && (
          <div className="sticky bottom-0 z-20 flex flex-wrap items-center justify-end gap-3 px-4 py-3 sm:px-5 border-t border-line bg-surface rounded-b-card">
            <span className="text-sm text-ink-muted" role="status">
              {dirty ? 'You have unsaved changes.' : 'All changes saved.'}
            </span>
            <Button variant="primary" onClick={save} disabled={busy}>
              {busy ? <Spinner className="border-t-brand-ink" /> : 'Save changes'}
            </Button>
          </div>
        )}
      </Card>
    </div>
  )
}

// Brand logo upload (Store tab). PNG/JPEG ≤2 MB; preview busts cache per
// upload so the new mark shows immediately. Server validates magic bytes.
// v1.16: optional modules the owner can switch off. Unticked modules leave
// the menu for everyone in this shop (the pages and permissions stay).
function ModulesSettings({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const off = parseModulesOff(value)
  const toggle = (id: (typeof OPTIONAL_MODULES)[number]['id'], on: boolean) => {
    const next = new Set(off)
    if (on) next.delete(id)
    else next.add(id)
    onChange(formatModulesOff(next))
  }
  return (
    <fieldset className="sm:col-span-2 border border-line rounded-card p-4">
      <legend className="px-1 text-base font-semibold text-ink">Modules</legend>
      <p className="text-sm text-ink-muted mb-2">
        Untick what your shop does not use. It leaves the menu for everyone here. Your records stay, and you can switch it back on at any time.
      </p>
      <div className="grid sm:grid-cols-2 gap-x-4">
        {OPTIONAL_MODULES.map((m) => (
          <label key={m.id} className="flex items-center gap-2 min-h-11 text-sm font-semibold text-ink">
            <input
              type="checkbox"
              checked={!off.has(m.id)}
              onChange={(e) => toggle(m.id, e.target.checked)}
              className="w-5 h-5 accent-brand"
            />
            {m.label}
          </label>
        ))}
      </div>
    </fieldset>
  )
}

function BrandLogoField() {
  const branding = useBranding((s) => s.branding)
  const reloadBranding = useBranding((s) => s.load)
  const [busy, setBusy] = useState(false)
  const [tick, setTick] = useState(0)
  const fileRef = useRef<HTMLInputElement>(null)
  const url = branding.brand_logo_url ? `${branding.brand_logo_url}?t=${tick}` : ''
  const upload = async (file: File) => {
    setBusy(true)
    try {
      const form = new FormData()
      form.append('logo', file)
      await api.form('/api/v1/settings/logo', form)
      await reloadBranding()
      setTick((t) => t + 1)
      toast.success('Brand logo updated')
    } catch (e: any) {
      toast.error('Logo upload failed', e?.message)
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }
  const remove = async () => {
    setBusy(true)
    try {
      await api.del('/api/v1/settings/logo')
      await reloadBranding()
      setTick((t) => t + 1)
      toast.success('Brand logo removed')
    } catch (e: any) {
      toast.error('Remove failed', e?.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex items-center gap-3">
      <div className="w-14 h-14 rounded-input bg-surface-muted border border-line-strong flex items-center justify-center overflow-hidden shrink-0">
        {url
          ? <img src={url} alt="Brand logo" className="w-full h-full object-contain" />
          : <span className="text-ink-subtle text-xs font-semibold">none</span>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={() => fileRef.current?.click()} disabled={busy}>
          Upload
        </Button>
        {url && (
          <Button variant="secondary" size="sm" onClick={remove} disabled={busy}>
            Remove
          </Button>
        )}
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg"
          className="hidden"
          aria-label="Brand logo file"
          onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])}
        />
      </div>
    </div>
  )
}

// ---- Void reasons admin (Store tab) ----
// The catalogue cashiers pick from when voiding an order. Lives in the
// settings API (syncs to every till), add / rename / toggle, no delete so
// audit-trail labels never disappear from old orders.

function VoidReasonsAdmin() {
  const [reasons, setReasons] = useState<VoidReason[] | null>(null)
  const [label, setLabel] = useState('')
  const [editingId, setEditingId] = useState<number | null>(null)
  const [editLabel, setEditLabel] = useState('')
  const [busy, setBusy] = useState(false)

  const load = async () => {
    try {
      setReasons(await api.get<VoidReason[]>('/api/v1/void-reasons?all=true'))
    } catch (e: any) {
      setReasons([])
      toast.error('Could not load the cancel reasons', e?.message)
    }
  }
  useEffect(() => { load() }, [])

  const add = async () => {
    const v = label.trim()
    if (!v) return
    setBusy(true)
    try {
      await api.post('/api/v1/void-reasons', { label: v })
      toast.success('Reason added', v)
      setLabel('')
      await load()
    } catch (e: any) {
      toast.error('Add failed', e?.message)
    } finally {
      setBusy(false)
    }
  }

  const rename = async (r: VoidReason) => {
    const v = editLabel.trim()
    if (!v) return
    setBusy(true)
    try {
      await api.put(`/api/v1/void-reasons/${r.id}`, { label: v, active: r.active })
      toast.success('Reason renamed', `${r.label} → ${v}`)
      setEditingId(null)
      await load()
    } catch (e: any) {
      toast.error('Rename failed', e?.message)
    } finally {
      setBusy(false)
    }
  }

  const toggle = async (r: VoidReason) => {
    setBusy(true)
    try {
      await api.put(`/api/v1/void-reasons/${r.id}`, { label: r.label, active: !r.active })
      toast.success(r.active ? 'Reason hidden' : 'Reason shown', r.label)
      await load()
    } catch (e: any) {
      toast.error('Update failed', e?.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="sm:col-span-2 border-t border-line pt-3 mt-1">
      <p className="text-base font-semibold text-ink mb-1">Reasons for cancelling a sale</p>
      <p className="text-sm text-ink-muted mb-3">
        The list cashiers pick from when cancelling a sale. Switched-off reasons stay on past sales but
        can&apos;t be chosen at the till. <strong className="text-ink">Changes here save straight away</strong> (no need to press Save) and reach every connected till.
      </p>
      {!reasons ? (
        <div className="py-4 flex justify-center"><Spinner /></div>
      ) : reasons.length === 0 ? (
        <p className="text-sm text-ink-muted mb-3">No reasons yet, add the first one below.</p>
      ) : (
        <Table head={['Reason', 'Status', '']}>
          {reasons.map((r) => (
            <tr key={r.id} className={r.active ? '' : 'opacity-60'}>
              <td className="px-3 py-2">
                {editingId === r.id ? (
                  <Input
                    value={editLabel}
                    onChange={(e) => setEditLabel(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') rename(r); if (e.key === 'Escape') setEditingId(null) }}
                    autoFocus
                    aria-label={`Rename reason ${r.label}`}
                  />
                ) : (
                  <span className="text-sm font-semibold text-ink">{r.label}</span>
                )}
              </td>
              <td className="px-3 py-2">
                <StatusPill status={r.active ? 'paid' : 'void'} label={r.active ? 'Active' : 'Hidden'} />
              </td>
              <td className="px-3 py-2 text-right whitespace-nowrap">
                {editingId === r.id ? (
                  <span className="inline-flex items-center gap-1">
                    <Button size="sm" variant="primary" onClick={() => rename(r)} disabled={busy || !editLabel.trim()}>Save</Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditingId(null)}>Cancel</Button>
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1">
                    <Button size="sm" variant="ghost" onClick={() => { setEditingId(r.id); setEditLabel(r.label) }}>Rename</Button>
                    <Button size="sm" variant="ghost" onClick={() => toggle(r)} disabled={busy}>
                      {r.active ? 'Hide' : 'Show'}
                    </Button>
                  </span>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
      <form
        className="flex flex-wrap gap-2 mt-3"
        onSubmit={(e) => { e.preventDefault(); add() }}
      >
        <Input
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="e.g. Wrong item scanned, Customer changed mind…"
          className="flex-1 min-w-56"
          aria-label="New void reason"
        />
        <Button type="submit" variant="primary" disabled={busy || !label.trim()}>Add reason</Button>
      </form>
    </div>
  )
}

// ---- WhatsApp receipts (WhatsApp tab) ----
// v1.5.0 policy: automatic-only. One gateway (whapi.cloud), one setup
// step (paste the token), zero cashier steps — every paid sale enqueues
// one branded receipt image (shop logo + sale details + thank-you) to the
// customer's number, delivered with bounded retries in the background.
// Failed sends land in the list below; nothing ever blocks a sale and no
// key means no sends at all — sales complete normally either way.

function WhatsappPanel({ values, set }: { values: SettingsMap; set: (k: string, v: string) => void }) {
  // v1.17: "__SET__" is the server's mask for a saved token.
  const connected = (values.whatsapp_api_key ?? '') === '__SET__'
  const autoOn = (values.whatsapp_auto_send ?? 'true') === 'true'
  const [jobs, setJobs] = useState<WhatsappJob[] | null>(null)
  const [testOk, setTestOk] = useState(false)
  // Sending by itself can be switched on once a test (or a real receipt)
  // has gone through; it stays switchable for shops already using it.
  const canAuto = connected && (testOk || autoOn || !!jobs?.some((j) => j.status === 'SENT'))
  const [testPhone, setTestPhone] = useState('')
  const [testing, setTesting] = useState(false)
  const [busyJob, setBusyJob] = useState(0)
  // Verify a receipt (v1.6.0): the customer's "proof" image goes in, the
  // invisible watermark verdict comes out. Owners settle "but I sent the
  // money" arguments with this instead of guesswork.
  const [verifyFile, setVerifyFile] = useState<File | null>(null)
  const [verifying, setVerifying] = useState(false)
  const [verdict, setVerdict] = useState<VerifyVerdict | null>(null)
  const [verdictError, setVerdictError] = useState('')

  const loadJobs = async () => {
    try {
      const r = await api.get<{ jobs: WhatsappJob[] }>('/api/v1/whatsapp/jobs?limit=50')
      setJobs(r.jobs ?? [])
    } catch {
      setJobs([])
    }
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { loadJobs() }, [])

  const sendTest = async () => {
    if (!testPhone.trim() || testing) return
    setTesting(true)
    try {
      const r = await api.post<{ sent: boolean; phone: string }>('/api/v1/whatsapp/test', { phone: testPhone.trim() })
      setTestOk(true)
      toast.success('Test sent', `WhatsApp accepted the message for ${r.phone}. Check the phone for the "connected" note.`)
    } catch (e: any) {
      toast.error('Test failed', e?.message)
    } finally {
      setTesting(false)
    }
  }

  const retry = async (j: WhatsappJob) => {
    if (busyJob) return
    setBusyJob(j.id)
    try {
      await api.post(`/api/v1/whatsapp/jobs/${j.id}/retry`, {})
      toast.success('Sending again', `Receipt ${j.orderNumber} will be sent again shortly.`)
      await loadJobs()
    } catch (e: any) {
      toast.error('Could not try again', e?.message)
    } finally {
      setBusyJob(0)
    }
  }

  const verifyReceipt = async () => {
    if (!verifyFile || verifying) return
    setVerifying(true)
    setVerdict(null)
    setVerdictError('')
    try {
      const form = new FormData()
      form.append('file', verifyFile)
      setVerdict(await api.form<VerifyVerdict>('/api/v1/whatsapp/verify-receipt', form))
    } catch (e: any) {
      setVerdictError(errText(e, 'Could not verify this image'))
    } finally {
      setVerifying(false)
    }
  }

  return (
    <div className="px-4 pb-4 sm:px-5 grid sm:grid-cols-2 gap-3">
      <div className="sm:col-span-2 bg-surface-muted border border-line rounded-input p-3 text-sm text-ink-muted">
        <p className="text-ink font-semibold mb-1">Send receipts to customers on WhatsApp by themselves</p>
        <ol className="list-decimal pl-5 space-y-0.5">
          <li>Make a whapi.cloud account and link the shop's WhatsApp number there.</li>
          <li>Copy your whapi.cloud token and paste it below, then press Save changes.</li>
          <li>Send a test to your own phone. When it arrives, switch on sending by itself.</li>
        </ol>
        <p className="mt-1">Without this, cashiers can still send any receipt by hand from the receipt screen.</p>
      </div>
      <Field label="whapi.cloud token" hint={connected ? 'A token is saved. Paste a new one only to replace it.' : 'Paste your whapi.cloud token'}>
        <Input
          type="password"
          value={values.whatsapp_api_key === '__SET__' ? '' : (values.whatsapp_api_key ?? '')}
          onChange={(e) => set('whatsapp_api_key', e.target.value)}
          placeholder={connected ? 'Saved (hidden)' : 'Paste your whapi.cloud token'}
          autoComplete="off"
          aria-label="whapi.cloud token"
        />
      </Field>
      <Field label="Send a test to" hint="Usually your own number. It shows the token and the linked number work.">
        <div className="flex gap-2">
          <Input value={testPhone} onChange={(e) => setTestPhone(e.target.value)} inputMode="tel" placeholder="0712 345 678" />
          <Button variant="ghost" onClick={sendTest} disabled={!connected || !testPhone.trim() || testing} title={connected ? 'Send the test message' : 'Save a token first'}>
            {testing ? '…' : 'Send test'}
          </Button>
        </div>
      </Field>
      <label className={`flex items-start gap-2 min-h-11 text-sm font-semibold sm:col-span-2 ${canAuto ? 'text-ink' : 'text-ink-subtle'}`}>
        <input
          type="checkbox"
          checked={autoOn && connected}
          disabled={!canAuto}
          onChange={(e) => set('whatsapp_auto_send', String(e.target.checked))}
          className="w-5 h-5 accent-brand mt-0.5"
          data-testid="wa-auto-send"
        />
        <span>
          Send the receipt picture by itself when a sale is paid
          <span className="block text-xs font-normal text-ink-subtle">
            {!connected
              ? 'Save a token and send a test first.'
              : canAuto
                ? 'Each paid sale with a customer number sends one receipt, and tries up to 5 times. Problems show below.'
                : 'Send a test first. You can switch this on once it arrives.'}
          </span>
        </span>
      </label>
      <Field label="Note on 'ready to collect' messages" hint="An extra line added when you tell a customer their order is ready, like your opening hours.">
        <Input value={values.whatsapp_ready_note ?? ''} onChange={(e) => set('whatsapp_ready_note', e.target.value)} placeholder="Open 8am to 7pm, Monday to Saturday" />
      </Field>
      <div className="sm:col-span-2">
        <p className="text-sm font-semibold text-ink-subtle mb-1">Verify a receipt image</p>
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            onChange={(e) => { setVerifyFile(e.target.files?.[0] ?? null); setVerdict(null); setVerdictError('') }}
            className="text-sm text-ink-muted file:mr-2 file:py-1.5 file:px-3 file:rounded-input file:border file:border-line file:bg-surface file:text-xs file:font-semibold file:text-ink"
            aria-label="Receipt image to verify"
          />
          <Button variant="secondary" disabled={!verifyFile || verifying} onClick={verifyReceipt}>
            <ShieldCheck size={15} strokeWidth={2.25} aria-hidden /> {verifying ? 'Checking…' : 'Verify'}
          </Button>
        </div>
        {verdictError && (
          <p className="mt-2 rounded-input border border-danger-text/30 bg-danger-bg px-3 py-2 text-xs font-semibold text-danger-text">
            Not verified: {verdictError}
          </p>
        )}
        {verdict && (
          <div className={`mt-2 rounded-input border px-3 py-2 text-sm ${verdict.usable && verdict.totalMatchesOrder ? 'border-paid-text/40 bg-paid-bg' : 'border-pending-text/40 bg-pending-bg'}`}>
            <p className="font-semibold text-ink">
              {verdict.usable && verdict.totalMatchesOrder ? 'Genuine: issued by this shop, unmodified' : 'Genuine mark, but check the details below'}
            </p>
            <p className="text-ink-muted">
              Receipt <strong className="text-ink">{verdict.number || `#${verdict.orderId}`}</strong>
              {' '}· issued {verdict.issuedAt.slice(0, 16).replace('T', ' ')}
              {verdict.totalCents !== undefined && <> · watermarked total <strong className="text-ink">KES {centsToAmount(verdict.totalCents)}</strong></>}
              {' '}· read via the {verdict.layer === 'block' ? 're-encoded-safe' : 'exact'} layer
            </p>
            {verdict.note && <p className="mt-1 font-semibold text-ink">{verdict.note}</p>}
          </div>
        )}
      </div>
      <div className="sm:col-span-2">
        <div className="flex items-center justify-between mb-1">
          <p className="text-sm font-semibold text-ink-subtle">Recent sends</p>
          <Button variant="ghost" onClick={loadJobs} title="Refresh"><RefreshCw size={13} strokeWidth={2.25} aria-hidden /> Refresh</Button>
        </div>
        {!jobs ? (
          <div className="py-6 flex justify-center"><Spinner /></div>
        ) : jobs.length === 0 ? (
          <p className="text-sm text-ink-subtle py-2">Nothing sent yet. Receipts show here once paid sales have a customer phone number.</p>
        ) : (
          <Table head={['Phone', 'Receipt', 'Status', 'When', '']}>
            {jobs.map((j) => (
              <tr key={j.id}>
                <td className="px-3 py-2 text-sm font-semibold text-ink">{j.phone}</td>
                <td className="px-3 py-2 text-sm text-ink-muted">{j.orderNumber}</td>
                <td className="px-3 py-2 text-xs font-semibold">
                  {j.status === 'SENT' && <span className="text-paid-text">Sent</span>}
                  {j.status === 'PENDING' && <span className="text-pending-text">Sending{j.attempts > 0 ? ` (retry ${j.attempts})` : ''}</span>}
                  {j.status === 'FAILED' && <span className="text-danger-text" title={plainError(j.lastError)}>Failed: {plainError(j.lastError).slice(0, 60)}</span>}
                </td>
                <td className="px-3 py-2 text-xs text-ink-subtle">{(j.sentAt || j.createdAt).slice(0, 16).replace('T', ' ')}</td>
                <td className="px-3 py-2 text-right">
                  {j.status === 'FAILED' && (
                    <Button variant="ghost" disabled={busyJob === j.id} onClick={() => retry(j)}>Retry</Button>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </div>
    </div>
  )
}

// ---- Team sync (Team tab) ----
// Links this till to its team through the cloud database: catalogues,
// customers, orders and settings flow between tills automatically. Identity
// is zero-config, the till finds its team in the cloud bootstrap row, no
// keys are ever typed in.

function TeamSyncPanel() {
  const [status, setStatus] = useState<TeamSyncStatus | null>(null)
  const [loadError, setLoadError] = useState('')
  const [enabled, setEnabled] = useState(false)
  const [busy, setBusy] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [switching, setSwitching] = useState(false)
  // Multi-store owner controls: add a store, assign a pending till to one.
  const [newStoreName, setNewStoreName] = useState('')
  const [addingStore, setAddingStore] = useState(false)
  const [assignPick, setAssignPick] = useState<Record<string, string>>({})
  const [workingDevice, setWorkingDevice] = useState('')
  // Join-link invites: pick a role, mint the link, show it once.
  const [roles, setRoles] = useState<Role[]>([])
  const [inviteRole, setInviteRole] = useState('')
  const [inviteNote, setInviteNote] = useState('')
  const [inviteBusy, setInviteBusy] = useState(false)
  const [invite, setInvite] = useState<TeamInviteCreated | null>(null)
  const [copied, setCopied] = useState(false)
  const [workingInvite, setWorkingInvite] = useState(0)
  // Forgot-PIN recovery: open requests from locked tills across the team.
  // Approve = type the new 4-digit PIN once: the cloud keeps only its hash,
  // the locked till collects it by itself, the worker just types the PIN
  // they were given. No code, no password challenge — the till being signed
  // in IS the owner authority (v1.3.6).
  const [pinResets, setPinResets] = useState<PinResetRow[]>([])
  const [pinResetsError, setPinResetsError] = useState('')
  const [workingReset, setWorkingReset] = useState(0)
  const [resetPins, setResetPins] = useState<Record<number, string>>({})
  const [approvedCode, setApprovedCode] = useState<{ code: string; username: string; deviceName: string; delivered?: boolean } | null>(null)
  const [grantedTo, setGrantedTo] = useState<{ username: string; deviceName: string } | null>(null)

  const load = async () => {
    try {
      const s = await api.get<TeamSyncStatus>('/api/v1/team-sync')
      setStatus(s)
      setEnabled(s.enabled)
      setLoadError('')
    } catch (e: any) {
      setStatus(null)
      setLoadError(errText(e, 'Could not load the team status'))
    }
    // PIN reset requests are best-effort, an offline cloud shouldn't hide
    // the rest of the panel, but a failure must be VISIBLE (a swallowed
    // error read as "no requests" while a worker sat locked out).
    api.get<PinResetRow[]>('/api/v1/team-sync/pin-resets')
      .then((r) => { setPinResets(r); setPinResetsError('') })
      .catch((e) => { setPinResets([]); setPinResetsError(errText(e, 'Could not load PIN reset requests')) })
  }

  // v1.18: the cloud again answers 'owner approval required' for owner
  // actions. lib/api.ts + lib/ownerApproval.ts handle it for every call
  // (Owner password dialog, then one retry), so the actions here stay
  // plain api calls; errors still surface as toasts.
  useEffect(() => {
    load()
    api.get<Role[]>('/api/v1/roles').then((rs) => {
      setRoles(rs)
      const fallback = rs.find((r) => r.name === 'Cashier') || rs[0]
      setInviteRole((cur) => cur || fallback?.name || '')
    }).catch(() => undefined)
  }, [])

  const toggleSync = async (next: boolean) => {
    setBusy(true)
    try {
      await api.put('/api/v1/team-sync', { enabled: next })
      toast.success('Saved', next ? 'Sharing with other tills is on' : 'Sharing with other tills is off')
      await load()
    } catch (e: any) {
      toast.error('Save failed', e?.message)
    } finally {
      setBusy(false)
    }
  }

  const syncNow = async () => {
    setSyncing(true)
    try {
      const res = await api.post<{ pushed: number; applied: number }>('/api/v1/team-sync/now')
      toast.success('Up to date', `${res.pushed} sent, ${res.applied} received`)
      await load()
    } catch (e: any) {
      toast.error('Could not share with the other tills', e?.message)
    } finally {
      setSyncing(false)
    }
  }

  const retryFailed = async () => {
    setSyncing(true)
    try {
      const res = await api.post<{ recovered: number }>('/api/v1/team-sync/retry-failed')
      if (res.recovered > 0) {
        toast.success('Fixed', `${res.recovered} stuck change${res.recovered === 1 ? '' : 's'} saved.`)
      } else {
        toast.info('Nothing fixed yet', 'Stuck changes are tried again by themselves every few minutes.')
      }
      await load()
    } catch (e: any) {
      toast.error('Could not try again', e?.message)
    } finally {
      setSyncing(false)
    }
  }

  const recoverRestore = async () => {
    setSyncing(true)
    try {
      const res = await api.post<{ applied: Record<string, number>; orders: number; skipped: number; failed: number }>(
        '/api/v1/team-sync/recover-restore')
      const total = Object.values(res.applied || {}).reduce((a, b) => a + b, 0)
      toast.success('Recovery finished',
        `${res.orders} sale${res.orders === 1 ? '' : 's'} brought back, ${total} change${total === 1 ? '' : 's'} saved again` +
        (res.failed > 0 ? `, ${res.failed} waiting to retry` : ''))
      await load()
    } catch (e: any) {
      toast.error('Recovery stopped, run it again to resume', e?.message)
    } finally {
      setSyncing(false)
    }
  }

  // Revert a hand-configured till to the automatic cloud identity
  // (no project URL / service key / team code needed on this device).
  const switchToCloud = async () => {
    setSwitching(true)
    try {
      await api.post('/api/v1/team-sync/use-cloud')
      toast.success('Switched to LedgerPOS online', 'This till now finds its team by itself.')
      await load()
    } catch (e: any) {
      toast.error('Could not switch to LedgerPOS online', e?.message)
    } finally {
      setSwitching(false)
    }
  }

  // Add a store under this owner's cloud project. The team code is minted
  // by the database, the till never invents one.
  const addStore = async () => {
    const name = newStoreName.trim()
    if (name.length < 2) {
      toast.error('Name the store first', 'Two characters or more.')
      return
    }
    setAddingStore(true)
    try {
      const st = await api.post<{ slug: string; name: string; teamCode: string }>('/api/v1/team-sync/stores', { name })
      toast.success('Store added', `${st.name}, team code ${st.teamCode}. Assign tills to it from the pending list.`)
      setNewStoreName('')
      await load()
    } catch (e: any) {
      toast.error('Could not add the store', e?.message)
    } finally {
      setAddingStore(false)
    }
  }

  const assignDevice = async (d: TeamDevice) => {
    const teamCode = assignPick[d.deviceId]
    if (!teamCode) {
      toast.error('Pick a store first', 'Choose which store this till belongs to.')
      return
    }
    setWorkingDevice(d.deviceId)
    try {
      await api.post('/api/v1/team-sync/assign', { deviceId: d.deviceId, teamCode })
      toast.success('Till assigned', `${d.deviceName || d.deviceId.slice(0, 8)} joins ${status?.stores?.find((s) => s.teamCode === teamCode)?.name || 'the store'} the next time it checks in.`)
      await load()
    } catch (e: any) {
      toast.error('Could not assign the till', e?.message)
    } finally {
      setWorkingDevice('')
    }
  }

  const removeDevice = async (d: TeamDevice) => {
    const label = d.deviceName || d.deviceId.slice(0, 8)
    if (!(await askConfirm({
      title: `Revoke ${label}?`,
      body: 'It loses access to the shop right away. It can only come back with a new join link from you (Settings, Team) or your owner sign-in. Nothing on that till can undo this.',
      confirmLabel: 'Revoke',
      danger: true,
    }))) return
    setWorkingDevice(d.deviceId)
    try {
      await api.post('/api/v1/team-sync/remove', { deviceId: d.deviceId })
      toast.success('Till removed', `${label} can no longer see this shop's data.`)
      await load()
    } catch (e: any) {
      toast.error('Could not revoke the till', e?.message)
    } finally {
      setWorkingDevice('')
    }
  }

  const approveDevice = async (d: TeamDevice) => {
    const label = d.deviceName || d.deviceId.slice(0, 8)
    setWorkingDevice(d.deviceId)
    try {
      await api.post('/api/v1/team-sync/approve', { deviceId: d.deviceId })
      // Approve on a revoked till un-revokes it (owner consent, cloud-side).
      if (d.revoked) {
        toast.success('Till allowed back', `${label} is back on the team and gets updates again the next time it is online.`)
      } else {
        toast.success('Till approved', `${label} joins the team the next time it is online.`)
      }
      await load()
    } catch (e: any) {
      toast.error('Could not approve the till', e?.message)
    } finally {
      setWorkingDevice('')
    }
  }

  const createInvite = async () => {
    const role = roles.find((r) => r.name === inviteRole)
    if (!role) {
      toast.error('Pick a role first', 'The link carries the role the worker gets.')
      return
    }
    setInviteBusy(true)
    setCopied(false)
    try {
      const inv = await api.post<TeamInviteCreated>('/api/v1/team-sync/invites', {
        roleName: role.name,
        permissions: role.permissions || [],
        note: inviteNote.trim(),
      })
      setInvite(inv)
      setInviteNote('')
      await load()
    } catch (e: any) {
      toast.error('Could not create the invite', e?.message)
    } finally {
      setInviteBusy(false)
    }
  }

  const copyInvite = async () => {
    if (!invite) return
    try {
      await navigator.clipboard.writeText(joinLinkFor(invite))
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2500)
    } catch {
      toast.error('Copy failed', 'Select the link text and copy it manually.')
    }
  }

  const revokeInvite = async (id: number) => {
    if (!(await askConfirm({ title: 'Revoke this join link?', body: 'Nobody will be able to use it.', confirmLabel: 'Revoke', danger: true }))) return
    setWorkingInvite(id)
    try {
      await api.post('/api/v1/team-sync/invites/revoke', { id })
      toast.success('Invite revoked')
      await load()
    } catch (e: any) {
      toast.error('Could not revoke the invite', e?.message)
    } finally {
      setWorkingInvite(0)
    }
  }

  // Approve a locked till's reset: type the new 4-digit PIN once. The cloud
  // stores only its hash, bound to that one till; the till collects it by
  // itself and the worker types the PIN they were given. Leave the PIN box
  // empty to fall back to the single-use 8-digit code (read-aloud).
  // No password challenge: the owner is already signed in on their own till.
  const approvePinReset = async (id: number) => {
    const pin = (resetPins[id] || '').trim()
    if (pin && !/^\d{4}$/.test(pin)) {
      toast.error('The new PIN is 4 digits', 'Type the 4 digits you want them to sign in with.')
      return
    }
    setWorkingReset(id)
    setApprovedCode(null)
    setGrantedTo(null)
    try {
      const r = await api.post<{ code: string; granted?: boolean; username: string; deviceName: string; expiresMins: number; delivered?: boolean }>('/api/v1/team-sync/pin-resets/approve', { requestId: id, newPin: pin })
      if (r.granted) {
        setGrantedTo({ username: r.username, deviceName: r.deviceName })
      } else {
        setApprovedCode({ code: r.code, username: r.username, deviceName: r.deviceName, delivered: !!r.delivered })
      }
      setResetPins((m) => ({ ...m, [id]: '' }))
      await load()
    } catch (e: any) {
      toast.error('Could not approve the reset', e?.message)
    } finally {
      setWorkingReset(0)
    }
  }

  if (loadError && !status) {
    return (
      <div className="px-4 pb-4 sm:px-5">
        <EmptyState
          icon={<MonitorSmartphone size={24} strokeWidth={2.25} />}
          title="Team status not available"
          body={loadError}
          action={<Button variant="secondary" size="sm" onClick={load}>Try again</Button>}
        />
      </div>
    )
  }

  return (
    <div className="px-4 pb-4 sm:px-5 space-y-4">
      {status && status.cloudReady === false && status.source !== 'manual' && (
        <div className="bg-pending-bg border border-pending-text/30 rounded-input p-3 text-sm text-pending-text" role="status">
          <p className="flex items-start gap-2">
            <AlertTriangle size={15} strokeWidth={2.5} className="mt-0.5 shrink-0" aria-hidden />
            <span>
              <strong>No online service is set up in this copy.</strong> Selling, stock and reports all
              work on this till. To share between tills, this copy needs its own Supabase project:
              follow <em>Run your own cloud</em> in the README that came with the source code, then
              start LedgerPOS with <code>LEDGERPOS_CLOUD_URL</code> and <code>LEDGERPOS_CLOUD_ANON_KEY</code> set.
            </span>
          </p>
        </div>
      )}
      <div className="bg-surface-muted border border-line rounded-input p-3 text-sm text-ink-muted">
        <p><strong className="text-ink">Many shops, many tills, one team.</strong> Every till joins the team
        by itself through LedgerPOS online as soon as it has internet. No codes to send,
        no keys to paste. Running more than one shop? Add each shop below. Every shop keeps its own
        products, sales and tills, and a till can only ever see its own shop.</p>
      </div>

      <div>
        <p className="text-sm font-semibold text-ink-muted mb-1.5">Status</p>
        {!status ? (
          <div className="py-6 flex justify-center"><Spinner /></div>
        ) : (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill status={status.enabled ? 'paid' : 'pending'} label={status.enabled ? 'Sharing on' : 'Sharing off'} />
              {status.pending > 0 && (
                <StatusPill status="info" label={`${status.pending} change${status.pending === 1 ? '' : 's'} waiting to send`} />
              )}
              {!!status.failedEvents && status.failedEvents > 0 && (
                <StatusPill status="pending" label={`${status.failedEvents} change${status.failedEvents === 1 ? '' : 's'} stuck (trying again)`} />
              )}
              {!!status.outboxFailures && status.outboxFailures > 0 && (
                <StatusPill status="pending" label={`${status.outboxFailures} change${status.outboxFailures === 1 ? '' : 's'} not saved yet (fixing itself)`} />
              )}
              {status.source === 'cloud' && (
                <span className="inline-flex flex-col gap-1">
                  <StatusPill status="paid" label="LedgerPOS online, automatic" />
                  <span className="text-xs text-ink-muted">This till found its team through LedgerPOS online. No codes, no keys.</span>
                </span>
              )}
              {status.source === 'manual' && (
                <span className="inline-flex flex-col gap-1">
                  <StatusPill status="pending" label="Set up by hand" />
                  <span>
                    <Button size="sm" variant="secondary" onClick={switchToCloud} disabled={switching} title="Stop using the typed keys and let this till find its team by itself">
                      {switching ? <Spinner className="border-t-brand-ink" /> : <Cloud size={14} strokeWidth={2.5} aria-hidden />}
                      Switch to LedgerPOS online (automatic)
                    </Button>
                  </span>
                </span>
              )}
              {status.teamCode && (
                <span className="text-xs text-ink-muted">
                  Team code <span className="font-mono font-semibold text-ink tracking-wider">{status.teamCode}</span>
                </span>
              )}
            </div>
            {status.storePending && (
              <div className="flex items-start gap-2 bg-pending-bg border border-pending-text/30 rounded-input p-3 text-sm font-semibold text-pending-text">
                <AlertTriangle size={15} strokeWidth={2.5} className="shrink-0 mt-0.5" aria-hidden />
                <span>
                  This till is waiting for the owner to pick its shop. It joins
                  by itself as soon as the owner does that. Nothing to type here.
                </span>
              </div>
            )}
            {status.registered && !status.approved && !status.storePending && (
              <div className="flex items-start gap-2 bg-pending-bg border border-pending-text/30 rounded-input p-3 text-sm font-semibold text-pending-text">
                <AlertTriangle size={15} strokeWidth={2.5} className="shrink-0 mt-0.5" aria-hidden />
                <span>
                  This till is waiting for the owner to approve it. It joins the team on its own the moment an
                  approved till accepts it{status.autoApprove ? ' (automatic approval is on, so this clears soon)' : ''}. Nothing to type here.
                </span>
              </div>
            )}
            <div className="grid sm:grid-cols-2 gap-x-4 gap-y-1 text-xs text-ink-muted">
              <span>Last sent: <span className="tabular text-ink">{status.lastPush ? fmtDateTime(status.lastPush) : 'never'}</span></span>
              <span>Last received: <span className="tabular text-ink">{status.lastPull ? fmtDateTime(status.lastPull) : 'never'}</span></span>
            </div>
            {/* The awaiting-approval box above already explains this state calmly; showing
                the raw sync error in red too read as "something is broken" (VLM round). */}
            {status.lastError && status.approved && (
              <p className="text-xs font-semibold text-danger-text">Last problem: {plainError(status.lastError)}</p>
            )}
            {status.restoreRecoveryPending && (
              <div className="rounded-input border border-danger-text/30 bg-danger-bg p-3 flex items-center justify-between gap-2">
                <p className="text-xs font-semibold text-danger-text">
                  This till was put back from a backup. Sales it made after that backup are still saved online.
                </p>
                <Button size="sm" variant="secondary" onClick={recoverRestore} disabled={syncing}>
                  {syncing ? <Spinner /> : <RefreshCw size={14} strokeWidth={2.5} aria-hidden />}
                  Recover sales made after the backup
                </Button>
              </div>
            )}
            {!!status.failed && status.failed.length > 0 && (
              <div className="rounded-input border border-danger-text/30 bg-danger-bg p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-danger-text">
                    {status.failedEvents} change{status.failedEvents === 1 ? '' : 's'} could not be saved or sent. They are
                    kept and tried again by themselves. Nothing is lost.
                  </p>
                  <Button size="sm" variant="secondary" onClick={retryFailed} disabled={syncing}>
                    {syncing ? <Spinner /> : <RefreshCw size={14} strokeWidth={2.5} aria-hidden />}
                    Try again now
                  </Button>
                </div>
                <ul className="text-xs text-ink-muted space-y-1">
                  {status.failed.map((f, i) => (
                    <li key={i} className="truncate">
                      <span className="font-semibold text-ink">{f.direction === 'push' ? 'Sending' : 'Receiving'} {f.entity}</span>
                      {', '}{plainError(f.error)} <span className="text-ink-subtle">({f.attempts} attempt{f.attempts === 1 ? '' : 's'})</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {status.devices.length > 0 && (
              <Table head={['Till', 'Version', 'Last seen', 'Approval', '']}>
                {status.devices.map((d) => (
                  <tr key={d.deviceId} className={d.thisDevice ? 'bg-brand-soft' : ''}>
                    <td className="px-3 py-2">
                      <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-ink">
                        <MonitorSmartphone size={14} strokeWidth={2.25} aria-hidden />
                        {d.deviceName || d.deviceId.slice(0, 8)}
                      </span>
                    </td>
                    <td className="px-3 py-2 font-mono text-xs text-ink-muted">{d.appVersion || '-'}</td>
                    <td className="px-3 py-2 text-xs text-ink-subtle tabular">
                      {d.lastSeen ? fmtDateTime(d.lastSeen) : 'never'}
                    </td>
                    <td className="px-3 py-2">
                      {d.revoked
                        ? <StatusPill status="void" label="Removed" />
                        : <StatusPill status={d.approved ? 'paid' : 'pending'} label={d.approved ? 'Approved' : 'Waiting'} />}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        {d.revoked ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => approveDevice(d)}
                            disabled={workingDevice === d.deviceId}
                            title="Let this till back in. It rejoins the team and gets updates again"
                          >
                            {workingDevice === d.deviceId ? <Spinner /> : <Undo2 size={14} strokeWidth={2.5} aria-hidden />}
                            Let back in
                          </Button>
                        ) : !d.approved && (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => approveDevice(d)}
                            disabled={workingDevice === d.deviceId}
                            title="Approve this till. It joins the team the next time it is online."
                          >
                            {workingDevice === d.deviceId ? <Spinner /> : <CircleCheck size={14} strokeWidth={2.5} aria-hidden />}
                            Approve
                          </Button>
                        )}
                        {d.thisDevice ? <StatusPill status="info" label="This till" /> : !d.revoked && (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => removeDevice(d)}
                            disabled={workingDevice === d.deviceId}
                            title="Remove this till. It loses access to the shop right away"
                          >
                            {workingDevice === d.deviceId ? <Spinner /> : <Trash2 size={14} strokeWidth={2.25} aria-hidden />}
                            Revoke
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </Table>
            )}

            {/* v1.18: owner checks (owner login online on/off). */}
            {status.source === 'cloud' && status.approved && (
              <div className="pt-4">
                <OwnerChecksRow />
              </div>
            )}

            {/* Stores under this owner's cloud project (multi-store view). */}
            {(status.stores?.length ?? 0) > 0 && (
              <div className="pt-4">
                <p className="text-sm font-semibold text-ink-muted mb-1.5 flex items-center gap-1.5">
                  <Store size={13} strokeWidth={2.5} aria-hidden /> Your shops
                </p>
                <Table head={['Store', 'Team code', 'Tills', '']}>
                  {status.stores!.map((st) => (
                    <tr key={st.teamCode} className={st.teamCode === status.teamCode ? 'bg-brand-soft' : ''}>
                      <td className="px-3 py-2 text-sm font-semibold text-ink">
                        {st.name}
                        {st.teamCode === status.teamCode && (
                          <span className="ml-2 text-xs font-semibold text-ink-muted">this store</span>
                        )}
                      </td>
                      <td className="px-3 py-2 font-mono text-xs text-ink-muted tracking-wider">{st.teamCode}</td>
                      <td className="px-3 py-2 text-xs text-ink-muted tabular">{st.devices}</td>
                      <td className="px-3 py-2 text-right text-xs text-ink-subtle">
                        {st.slug === 'main' ? 'default store' : ''}
                      </td>
                    </tr>
                  ))}
                </Table>
                <div className="flex flex-wrap items-end gap-2 mt-2">
                  <div className="w-56">
                    <Field label="Add a store">
                      <Input
                        value={newStoreName}
                        onChange={(e) => setNewStoreName(e.target.value)}
                        placeholder="e.g. Ruiru branch"
                        onKeyDown={(e) => { if (e.key === 'Enter') addStore() }}
                      />
                    </Field>
                  </div>
                  <Button size="sm" onClick={addStore} disabled={addingStore} title="Adds the shop to LedgerPOS online and gives it a team code">
                    {addingStore ? <Spinner /> : <Store size={15} strokeWidth={2.5} aria-hidden />}
                    Add store
                  </Button>
                </div>
                <p className="text-xs text-ink-subtle mt-1.5">
                  Each shop keeps its own products, sales and tills. New tills join by themselves while there is
                  only one shop. With more than one, you pick the shop for each till below. A till never sees another shop's data.
                </p>
              </div>
            )}

            {/* Registered tills waiting for a store assignment (owner view). */}
            {(status.pendingDevices?.length ?? 0) > 0 && (
              <div className="pt-4">
                <p className="text-sm font-semibold text-ink-muted mb-1.5 flex items-center gap-1.5">
                  <UserPlus size={13} strokeWidth={2.5} aria-hidden /> New tills waiting for a store
                </p>
                <Table head={['Till', 'Version', 'Assign to', '']}>
                  {status.pendingDevices!.map((d) => (
                    <tr key={d.deviceId}>
                      <td className="px-3 py-2">
                        <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-ink">
                          <MonitorSmartphone size={14} strokeWidth={2.25} aria-hidden />
                          {d.deviceName || d.deviceId.slice(0, 8)}
                        </span>
                      </td>
                      <td className="px-3 py-2 font-mono text-xs text-ink-muted">{d.appVersion || '-'}</td>
                      <td className="px-3 py-2">
                        <Select
                          className="w-44 text-xs"
                          value={assignPick[d.deviceId] || ''}
                          onChange={(e) => setAssignPick((m) => ({ ...m, [d.deviceId]: e.target.value }))}
                        >
                          <option value="">Choose a store…</option>
                          {status.stores?.map((st) => (
                            <option key={st.teamCode} value={st.teamCode}>{st.name}</option>
                          ))}
                        </Select>
                      </td>
                      <td className="px-3 py-2 text-right">
                        <Button size="sm" variant="secondary" onClick={() => assignDevice(d)} disabled={workingDevice === d.deviceId}>
                          {workingDevice === d.deviceId ? <Spinner /> : <UserPlus size={14} strokeWidth={2.5} aria-hidden />}
                          Assign
                        </Button>
                      </td>
                    </tr>
                  ))}
                </Table>
              </div>
            )}
            {/* Forgot-PIN recovery: locked tills waiting for an owner code. */}
            {status.approved && (
              <div className="pt-4">
                <p className="text-sm font-semibold text-ink-muted mb-1.5 flex items-center gap-1.5">
                  <LifeBuoy size={13} strokeWidth={2.5} aria-hidden /> PIN reset requests
                </p>
                {grantedTo && (
                  <div className="mb-2 rounded-input border border-paid-text/40 bg-paid-bg p-3">
                    <p className="text-xs font-semibold text-paid-text">
                      Done. {grantedTo.username}{grantedTo.deviceName ? ` on ${grantedTo.deviceName}` : ''} now signs in with the PIN you typed. Tell them, and they are back in. Nothing to type on their till first.
                    </p>
                  </div>
                )}
                {approvedCode && (
                  <div className="mb-2 rounded-input border border-paid-text/40 bg-paid-bg p-3">
                    <p className="text-xs font-semibold text-paid-text mb-1">
                      Code for <span className="font-semibold">{approvedCode.username}</span>
                      {approvedCode.deviceName ? ` on ${approvedCode.deviceName}` : ''}, works 15 minutes, this till only:
                    </p>
                    <p className="text-2xl font-mono font-semibold tracking-[0.3em] text-paid-text text-center select-all py-1">
                      {approvedCode.code}
                    </p>
                    <p className="text-xs text-ink-subtle mt-1">
                      {approvedCode.delivered
                        ? 'Sent straight to that till over the WiFi as well, they only type their new PIN. Shown here too, just in case.'
                        : 'Read it to them, they type it on the PIN screen under “Forgot PIN?”. Shown only once, tap New code on the row for a fresh one.'}
                    </p>
                  </div>
                )}
                {pinResetsError ? (
                  <div className="rounded-input border border-danger-text/30 bg-danger-bg p-2.5 flex items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-danger-text">{pinResetsError}</p>
                    <Button size="sm" variant="secondary" onClick={load}>Retry</Button>
                  </div>
                ) : pinResets.length === 0 ? (
                  <p className="text-xs text-ink-subtle">
                    None right now. When someone forgets their PIN, they tap “Forgot PIN?” on their till and it shows up here.
                  </p>
                ) : (
                  <Table head={['Who', 'Till', 'Requested', 'New PIN', '']}>
                    {pinResets.map((r) => (
                      <tr key={r.id}>
                        <td className="px-3 py-2 text-sm font-semibold text-ink">
                          {r.username}
                          {r.status === 'approved' && (
                            <span className="ml-2 text-xs font-semibold text-pending-text">waiting for them</span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-xs text-ink-muted">{r.deviceName || r.deviceId.slice(0, 8)}</td>
                        <td className="px-3 py-2 text-xs text-ink-subtle tabular">{fmtDateTime(r.createdAt)}</td>
                        <td className="px-3 py-2">
                          <Input
                            value={resetPins[r.id] ?? ''}
                            onChange={(e) => setResetPins((m) => ({ ...m, [r.id]: e.target.value.replace(/\D/g, '').slice(0, 4) }))}
                            inputMode="numeric"
                            placeholder="4 digits"
                            className="w-24"
                            aria-label={`New PIN for ${r.username}`}
                          />
                        </td>
                        <td className="px-3 py-2 text-right">
                          <Button size="sm" variant="secondary" onClick={() => approvePinReset(r.id)} disabled={workingReset === r.id}
                            title={r.status === 'approved' ? 'Set the PIN again (replaces the last one)' : 'Type the 4 digits they should sign in with, then tap'}>
                            {workingReset === r.id ? <Spinner /> : <KeyRound size={14} strokeWidth={2.5} aria-hidden />}
                            {r.status === 'approved' ? 'Set again' : 'Approve'}
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </Table>
                )}
                <p className="text-xs text-ink-subtle mt-1.5">
                  Type the 4-digit PIN you want them to use and tap Approve. Their till picks it up by itself. Leave the box empty to hand out a one-time code instead.
                </p>
              </div>
            )}
            {/* Join-link invites: the owner mints, the worker pastes on a new machine. */}
            {status.approved && (
              <div className="pt-4">
                <p className="text-sm font-semibold text-ink-muted mb-1.5 flex items-center gap-1.5">
                  <Link2 size={13} strokeWidth={2.5} aria-hidden /> Invite a worker with a join link
                </p>
                <div className="flex flex-wrap items-end gap-2">
                  <div className="w-48">
                    <Field label="Role">
                      <Select value={inviteRole} onChange={(e) => setInviteRole(e.target.value)}>
                        {roles.map((r) => <option key={r.id} value={r.name}>{r.name}</option>)}
                      </Select>
                    </Field>
                  </div>
                  <div className="w-60">
                    <Field label="Note (optional)">
                      <Input value={inviteNote} onChange={(e) => setInviteNote(e.target.value)} placeholder="e.g. Brian, front counter" />
                    </Field>
                  </div>
                  <Button size="sm" onClick={createInvite} disabled={inviteBusy || !inviteRole} title="Makes a single-use link that expires in 7 days">
                    {inviteBusy ? <Spinner /> : <UserPlus size={15} strokeWidth={2.5} aria-hidden />}
                    Create join link
                  </Button>
                </div>
                {invite && (
                  <div className="mt-2 rounded-input border border-paid-text/40 bg-paid-bg p-3">
                    <p className="text-xs font-semibold text-paid-text mb-1.5">
                      Join link for a {invite.roleName}, shown once, expires in 7 days. Send it to the worker:
                    </p>
                    <div className="flex gap-2 items-center">
                      <code className="flex-1 min-w-0 text-xs font-mono bg-surface border border-line rounded-input px-2 py-1.5 truncate text-ink">{joinLinkFor(invite)}</code>
                      <Button size="sm" variant="secondary" onClick={copyInvite}>
                        {copied ? <Check size={14} strokeWidth={2.5} aria-hidden /> : <Copy size={14} strokeWidth={2.5} aria-hidden />}
                        {copied ? 'Copied' : 'Copy'}
                      </Button>
                    </div>
                    <p className="text-xs text-ink-subtle mt-1.5">
                      The worker installs the app on their machine and pastes this on the login screen, they pick a name + PIN and are selling in a minute, no admin setup.
                    </p>
                  </div>
                )}
                {(status.invites?.length ?? 0) > 0 && (
                  <div className="mt-3">
                    <Table head={['Role', 'Note', 'Created', 'Status', '']}>
                      {status.invites!.map((inv) => {
                        const expired = new Date(inv.expiresAt).getTime() < Date.now()
                        const state = inv.revoked ? 'revoked' : inv.usedBy ? 'used' : expired ? 'expired' : 'active'
                        return (
                          <tr key={inv.id}>
                            <td className="px-3 py-2 text-sm font-semibold text-ink">{inv.roleName}</td>
                            <td className="px-3 py-2 text-xs text-ink-muted">{inv.note || '-'}</td>
                            <td className="px-3 py-2 text-xs text-ink-subtle tabular">{fmtDate(inv.createdAt)}</td>
                            <td className="px-3 py-2">
                              <StatusPill status={state === 'active' ? 'paid' : state === 'used' ? 'info' : 'pending'}
                                label={state === 'active' ? 'Waiting' : state === 'used' ? 'Used' : state} />
                            </td>
                            <td className="px-3 py-2 text-right">
                              {state === 'active' && (
                                <Button size="sm" variant="ghost" onClick={() => revokeInvite(inv.id)} disabled={workingInvite === inv.id}>
                                  {workingInvite === inv.id ? <Spinner /> : <Trash2 size={14} strokeWidth={2.25} aria-hidden />}
                                  Revoke
                                </Button>
                              )}
                            </td>
                          </tr>
                        )
                      })}
                    </Table>
                  </div>
                )}
                <p className="text-xs text-ink-subtle mt-1.5">
                  The link carries the role: whoever opens it gets that role on their own till, without touching the owner's setup. Each link works only once.
                </p>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="border-t border-line pt-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="flex items-center gap-2 min-h-11 text-sm font-semibold text-ink">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => { setEnabled(e.target.checked); toggleSync(e.target.checked) }}
              className="w-5 h-5 accent-brand"
            />
            Share with the other tills
          </label>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={syncNow} disabled={syncing}>
              {syncing ? <Spinner /> : <RefreshCw size={15} strokeWidth={2.5} aria-hidden />}
              Send and get updates now
            </Button>
            <Button variant="ghost" onClick={load} disabled={syncing || busy}>Refresh status</Button>
          </div>
        </div>
      </div>

      <div className="bg-surface-muted border border-line rounded-input p-3 text-sm text-ink-muted">
        <p>
          Changes to products, prices, customers, sales, cancel reasons and shop settings reach every
          connected till by themselves. No reinstalling. New versions of the app still come through Settings → Updates.
        </p>
        <p className="mt-2 text-xs text-ink-subtle">
          For safety, there are no secret keys to type into a till. Every till finds its team
          through LedgerPOS online on its own.
        </p>
      </div>

    </div>
  )
}

// joinLinkFor builds the invite URL the worker receives: team code, role and
// the single-use token ONLY, in the URL fragment (never a server log). No
// username, ever, joining must not require or expose the inviter's name.
export const joinLinkFor = (t: TeamInviteCreated) =>
  `${SITE_URL}/join#t=${encodeURIComponent(t.teamCode)}&r=${encodeURIComponent(t.roleName)}&k=${encodeURIComponent(t.token)}`

/** v1.15 shop scales: labels with the weight or price in the barcode, and
 *  a scale wired to this till. */
function ScaleSettings({ values, set }: { values: Record<string, string>; set: (k: string, v: string) => void }) {
  const [testing, setTesting] = useState(false)
  const formatsError = parseFormats(values.scale_label_formats ?? '').error
  const test = async () => {
    setTesting(true)
    try {
      const r = await api.get<{ weightMilli: number; stable: boolean; raw: string }>('/api/v1/scale/read')
      toast.success(`The scale reads ${(r.weightMilli / 1000).toFixed(3)} kg`, r.stable ? 'Steady' : 'Still moving')
    } catch (e: any) {
      toast.error('Couldn’t read the scale', e?.message)
    } finally {
      setTesting(false)
    }
  }
  return (
    <>
      <div className="sm:col-span-2 pt-3 mt-1 border-t border-line">
        <p className="text-sm font-semibold text-ink">Shop scale</p>
        <p className="text-sm text-ink-muted">
          Scale labels: the till reads the item and its weight or price from labels your scale prints. In the format, each symbol is one digit:
          digits are your prefix, <code className="font-mono">I</code> the item code (a product&apos;s barcode or item code),{' '}
          <code className="font-mono">W</code> the weight in grams, <code className="font-mono">P</code> the price,{' '}
          <code className="font-mono">X</code> a digit to skip and <code className="font-mono">C</code> the check digit.
        </p>
      </div>
      <label className="flex items-center gap-2 min-h-11 text-sm font-semibold text-ink sm:col-span-2">
        <input
          type="checkbox"
          checked={(values.scale_labels_enabled ?? 'false') === 'true'}
          onChange={(e) => set('scale_labels_enabled', String(e.target.checked))}
          className="w-5 h-5 accent-brand"
        />
        Read scale labels at the till
      </label>
      <Field label="Label formats" hint={formatsError ?? 'Separate several with commas, like 21IIIIIWWWWWC,22IIIIIPPPPPC'}>
        <Input
          value={values.scale_label_formats ?? ''}
          onChange={(e) => set('scale_label_formats', e.target.value.toUpperCase())}
          placeholder="21IIIIIWWWWWC,22IIIIIPPPPPC"
          className="font-mono"
        />
      </Field>
      <Field label="Price on the label">
        <Select value={values.scale_label_price_decimals ?? '0'} onChange={(e) => set('scale_label_price_decimals', e.target.value)}>
          <option value="0">Whole shillings (00450 is KES 450)</option>
          <option value="2">With cents (45000 is KES 450.00)</option>
        </Select>
      </Field>
      <Field label="Scale port on this till" hint="Only for a scale wired to this computer, like COM3 on Windows or /dev/ttyUSB0 on Linux. Leave blank if none.">
        <Input value={values.scale_port ?? ''} onChange={(e) => set('scale_port', e.target.value.trim())} placeholder="COM3" className="font-mono" />
      </Field>
      <Field label="Scale speed (baud)">
        <Select value={values.scale_baud ?? '9600'} onChange={(e) => set('scale_baud', e.target.value)}>
          {['1200', '2400', '4800', '9600', '19200', '38400', '57600', '115200'].map((b) => <option key={b} value={b}>{b}</option>)}
        </Select>
      </Field>
      <Field label="Weight request" hint="What the till sends to ask for a weight, like W\r. Leave blank if the scale sends its weight all the time.">
        <Input value={values.scale_request ?? ''} onChange={(e) => set('scale_request', e.target.value)} placeholder="W\r" className="font-mono" />
      </Field>
      <div className="flex items-end">
        <Button size="sm" variant="ghost" onClick={test} disabled={testing || !values.scale_port}>
          Test the scale (save first)
        </Button>
      </div>
    </>
  )
}
