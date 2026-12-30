// Onboarding — guided first run for admins: store → logo → receipt →
// printer → staff. Every step saves through the same endpoints Settings
// uses. Finishing flips onboarding_done; the rotation gate stays as backup.

import { formatModulesOff, parseModulesOff } from '../lib/modules'
import { useEffect, useRef, useState } from 'react'
import { useLang, LANGS } from '../lib/i18n'
import { api, Role, setToken } from '../lib/api'
import { navigate } from '../lib/router'
import { useAuth } from '../stores/auth'
import { useBranding } from '../stores/branding'
import { Button, Card, Field, Input, Select, Spinner } from '../components/ui'
import { toast } from '../stores/toasts'
import { errText } from '../lib/errors'
import { Check, ChevronLeft, ChevronRight, Store } from 'lucide-react'

const STEPS = ['Your shop', 'Logo', 'Receipts', 'Printer', 'Staff'] as const

export function Onboarding({ onDone }: { onDone: () => void }) {
  const user = useAuth((s) => s.user)
  const [step, setStep] = useState(0)
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<boolean[]>([false, false, false, false, false])
  const mark = (i: number) => setDone((d) => d.map((v, j) => (j === i ? true : v)))

  const saveSettings = async (values: Record<string, string>) => {
    setBusy(true)
    try {
      await api.put('/api/v1/settings', { values })
      return true
    } catch (e: any) {
      toast.error('Save failed', errText(e))
      return false
    } finally {
      setBusy(false)
    }
  }

  const finish = async () => {
    setBusy(true)
    try {
      await api.put('/api/v1/settings', { values: { onboarding_done: 'true' } })
      await useBranding.getState().load()
      // v1.9: this shop gets its OWN space in LedgerPOS Cloud (it used to
      // queue under whichever business owned the cloud's only store).
      // Offline is fine: the shop works, and Settings → Payments / Team
      // can connect it later.
      let cloudNote = ''
      try {
        await api.post('/api/v1/team-sync/register-business', {})
      } catch (e: any) {
        const msg = String(e?.message || '')
        if (!/already connected/i.test(msg)) cloudNote = ' You can connect the shop to LedgerPOS online later in Settings.'
      }
      toast.success('Shop ready', 'Karibu. Next, add your first products in Inventory. Help shows the steps after that.' + cloudNote)
      // Continue means CONTINUE: land on the main page immediately instead of
      // waiting for a second click on the success banner.
      onDone()
    } catch (e: any) {
      toast.error('Finish failed', errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="min-h-dvh bg-surface-muted flex items-center justify-center p-4">
      <Card
        title="Set up your shop"
        sub={`Step ${step + 1} of ${STEPS.length}: ${STEPS[step]}`}
        pad
      >
        <div className="min-w-80 max-w-md">
          <ol className="flex gap-1.5 mb-5" aria-label="Setup progress">
            {STEPS.map((s, i) => (
              <li
                key={s}
                title={s}
                className={`h-2 flex-1 rounded-full ${i < step || done[i] ? 'bg-paid-text' : i === step ? 'bg-brand' : 'bg-line'}`}
              />
            ))}
          </ol>

          {step === 0 && (
            <>
              <StoreStep onSave={saveSettings} onNext={() => { mark(0); setStep(1) }} busy={busy} />
              {/* Only on the first step: once someone is setting up a new
                  shop, the join-link route no longer applies. */}
              <p className="mt-5 pt-4 border-t border-line text-xs text-ink-subtle text-center">
                Setting up a second till for a shop that already runs LedgerPOS?{' '}
                <button type="button" onClick={() => navigate('/join')} className="font-semibold underline decoration-line hover:decoration-ink">
                  Use a team join link instead
                </button>. No setup needed, the shop comes in by itself.
              </p>
            </>
          )}
          {step === 1 && <LogoStep onNext={() => { mark(1); setStep(2) }} onBack={() => setStep(0)} />}
          {step === 2 && <ReceiptStep onSave={saveSettings} onNext={() => { mark(2); setStep(3) }} onBack={() => setStep(1)} busy={busy} />}
          {step === 3 && <PrinterStep onSave={saveSettings} onNext={() => { mark(3); setStep(4) }} onBack={() => setStep(2)} busy={busy} />}
          {step === 4 && <StaffStep
            adminId={user?.id ?? 0}
            onNext={() => { mark(4); finish() }}
            onBack={() => setStep(3)}
            busy={busy}
            setBusy={setBusy}
          />}
        </div>
      </Card>
    </div>
  )
}

function Nav({ onBack, onNext, nextLabel, disabled }: { onBack?: () => void; onNext: () => void; nextLabel: string; disabled?: boolean }) {
  return (
    <div className="flex gap-2 mt-4">
      {onBack && <Button variant="ghost" onClick={onBack}><ChevronLeft size={15} strokeWidth={2.25} aria-hidden />Back</Button>}
      <Button variant="primary" className="flex-1" onClick={onNext} disabled={disabled}>
        {nextLabel}<ChevronRight size={15} strokeWidth={2.25} aria-hidden />
      </Button>
    </div>
  )
}

function StoreStep({ onSave, onNext, busy }: { onSave: (v: Record<string, string>) => Promise<boolean>; onNext: () => void; busy: boolean }) {
  const [name, setName] = useState('')
  const [address, setAddress] = useState('')
  const [phone, setPhone] = useState('')
  // v1.17: what kind of shop, so print-shop pages (Quotes, Design) only
  // show where they're used, and whether the shop charges VAT.
  const [kind, setKind] = useState('general')
  const [prevPct, setPrevPct] = useState(16)
  const [vat, setVat] = useState('yes')
  const [modulesOff, setModulesOff] = useState('')
  useEffect(() => {
    api.get<Record<string, string>>('/api/v1/settings').then((s) => {
      setModulesOff(s.modules_off || '')
      setPrevPct(Number(s.tax_percent ?? 16) || 0)
      if (Number(s.tax_percent) === 0) setVat('no')
      if (!name && s.store_name && !/^my store$/i.test(s.store_name.trim())) setName(s.store_name)
      if (!address && s.store_address) setAddress(s.store_address)
      if (!phone && s.store_phone) setPhone(s.store_phone)
    }).catch(() => undefined)
  }, [])
  return (
    <div className="space-y-3">
      <LanguagePicker />
      <Field label="Shop name" hint="Printed on receipts and shown at the top.">
        <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus placeholder="e.g. Zawadi Prints" />
      </Field>
      <Field label="Address"><Input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Street, town" /></Field>
      <Field label="Phone"><Input value={phone} onChange={(e) => setPhone(e.target.value)} inputMode="tel" placeholder="07XX XXX XXX" /></Field>
      <Field label="What kind of shop is it?" hint="Print shops get the Quotes and Design pages. You can change this later in Settings, Shop, Menu.">
        <Select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Kind of shop">
          <option value="general">General shop or duka</option>
          <option value="print">Print shop or branding</option>
          <option value="supermarket">Supermarket or minimart</option>
          <option value="hardware">Hardware</option>
          <option value="chemist">Chemist or beauty shop</option>
          <option value="clothes">Clothes and shoes</option>
          <option value="other">Something else</option>
        </Select>
      </Field>
      <Field label="Is the shop registered for VAT with KRA?" hint="Shops with sales over KES 5 million a year must register. If you're not sure, ask your accountant; you can change it later in Settings, Money and VAT.">
        <Select value={vat} onChange={(e) => setVat(e.target.value)} aria-label="VAT registered">
          <option value="yes">Yes, add 16% VAT to sales</option>
          <option value="no">No, don't charge VAT</option>
        </Select>
      </Field>
      <Nav nextLabel={busy ? 'Saving…' : 'Save & continue'} disabled={busy || !name.trim()} onNext={async () => {
        const off = new Set(modulesOff.split(',').map((x) => x.trim()).filter(Boolean))
        if (kind === 'print') { off.delete('quotes'); off.delete('design') } else { off.add('quotes'); off.add('design') }
        const values: Record<string, string> = {
          store_name: name.trim(), store_address: address.trim(), store_phone: phone.trim(),
          modules_off: formatModulesOff(parseModulesOff([...off].join(','))),
        }
        // Yes keeps a rate the shop already has; no switches VAT off and
        // remembers the rate for when it is switched back on.
        if (vat === 'no') { values.tax_percent = '0'; values.vat_off_rate = String(prevPct > 0 ? prevPct : 16) } else if (prevPct <= 0) values.tax_percent = '16'
        if (await onSave(values)) onNext()
      }} />
    </div>
  )
}

function LogoStep({ onNext, onBack }: { onNext: () => void; onBack: () => void }) {
  const reloadBranding = useBranding((s) => s.load)
  const fileRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const upload = async (file: File) => {
    setBusy(true)
    try {
      const form = new FormData()
      form.append('logo', file)
      await api.form('/api/v1/settings/logo', form)
      await reloadBranding()
      toast.success('Logo uploaded')
    } catch (e: any) {
      toast.error('Upload failed', errText(e))
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }
  return (
    <div className="space-y-3">
      <p className="text-sm text-ink-muted flex items-center gap-2"><Store size={15} strokeWidth={2.25} aria-hidden />Shown on login, the topbar, and (optionally) printed receipts. PNG or JPEG.</p>
      <div className="flex gap-2">
        <Button variant="secondary" onClick={() => fileRef.current?.click()} disabled={busy}>
          {busy ? <Spinner /> : 'Upload logo'}
        </Button>
        <Button variant="ghost" onClick={onNext}>Skip for now</Button>
      </div>
      <input ref={fileRef} type="file" accept="image/png,image/jpeg" className="hidden" aria-label="Brand logo file"
        onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
      <Nav onBack={onBack} nextLabel="Continue" onNext={onNext} />
    </div>
  )
}

function ReceiptStep({ onSave, onNext, onBack, busy }: { onSave: (v: Record<string, string>) => Promise<boolean>; onNext: () => void; onBack: () => void; busy: boolean }) {
  // Kenyan defaults: KES and 16% VAT. A shop that is not VAT-registered
  // ticks one box instead of typing a percentage; other currencies and
  // rates stay in Settings.
  const [footer, setFooter] = useState('Thank you for your business!')
  const [vat, setVat] = useState(true)
  return (
    <div className="space-y-3">
      <Field label="Message at the bottom of receipts"><Input value={footer} onChange={(e) => setFooter(e.target.value)} /></Field>
      <p className="text-sm text-ink">Prices are in <strong>KES</strong>. You can change this later in Settings.</p>
      <label className="min-h-11 flex items-center gap-2.5 text-base text-ink cursor-pointer">
        <input type="checkbox" checked={!vat} onChange={(e) => setVat(!e.target.checked)} className="w-5 h-5 accent-[#0047AB]" />
        My shop is not VAT-registered
      </label>
      <p className="text-sm text-ink-muted">{vat ? 'Prices include 16% VAT, shown on each receipt.' : 'No VAT is added or shown on receipts.'}</p>
      <Nav onBack={onBack} nextLabel={busy ? 'Saving…' : 'Save & continue'} disabled={busy} onNext={async () => {
        if (await onSave({ receipt_footer: footer, currency_code: 'KES', currency_symbol: 'KES', tax_percent: vat ? '16' : '0' })) onNext()
      }} />
    </div>
  )
}

function PrinterStep({ onSave, onNext, onBack, busy }: { onSave: (v: Record<string, string>) => Promise<boolean>; onNext: () => void; onBack: () => void; busy: boolean }) {
  // No printer address up front (UI review #6): most phone shops share
  // receipts on WhatsApp. The printer address lives in Settings → Printer.
  const [width, setWidth] = useState('80')
  return (
    <div className="space-y-3">
      <p className="text-sm text-ink">Receipts can go to the customer on WhatsApp. No printer needed.</p>
      <Button variant="primary" className="w-full" disabled={busy} onClick={async () => {
        if (await onSave({ printer_target: '' })) onNext()
      }}>
        Skip: share receipts on WhatsApp
      </Button>
      <details className="border border-line rounded-input p-3">
        <summary className="min-h-11 flex items-center text-sm font-semibold text-ink cursor-pointer">I have a receipt printer</summary>
        <div className="space-y-3 pt-2">
          <Field label="Paper width">
            <Select value={width} onChange={(e) => setWidth(e.target.value)}>
              <option value="80">80mm (wide)</option>
              <option value="58">58mm (narrow)</option>
            </Select>
          </Field>
          <p className="text-sm text-ink-muted">Connect the printer later in Settings → Printer.</p>
          <Button variant="secondary" disabled={busy} onClick={async () => {
            if (await onSave({ printer_width: width })) onNext()
          }}>Save & continue</Button>
        </div>
      </details>
      <Nav onBack={onBack} nextLabel="Continue" onNext={onNext} />
    </div>
  )
}

function StaffStep({ adminId, onNext, onBack, busy, setBusy }: { adminId: number; onNext: () => void; onBack: () => void; busy: boolean; setBusy: (b: boolean) => void }) {
  const user = useAuth((s) => s.user)
  const [password, setPassword] = useState('')
  const [pin, setPin] = useState('')
  const [cashierName, setCashierName] = useState('')
  const [cashierPin, setCashierPin] = useState('')
  const [roles, setRoles] = useState<Role[]>([])
  useEffect(() => {
    api.get<Role[]>('/api/v1/roles').then(setRoles).catch(() => setRoles([]))
  }, [])
  const mustRotate = !!user?.mustRotate
  const cashierRole = roles.find((r) => r.name === 'Cashier')?.id

  const save = async () => {
    if (mustRotate && (password.length < 6 || !/^\d{4}$/.test(pin))) {
      toast.error('Set a 6+ character password and a 4-digit PIN for yourself')
      return
    }
    setBusy(true)
    try {
      if (mustRotate) {
        // Take over the seeded admin account (clears rotation by construction).
        // The password save kills this session by design, so re-login before
        // setting the PIN.
        const me = await api.get<{ username: string }>('/api/v1/me')
        await api.put(`/api/v1/users/${adminId}/password`, { password })
        const res = await api.post<{ token: string }>('/api/v1/auth/login', {
          username: me.username,
          password,
        })
        setToken(res.token)
        await api.put(`/api/v1/users/${adminId}/pin`, { pin })
        const fresh = await api.post<{ token: string }>('/api/v1/auth/login', {
          username: me.username,
          password,
        })
        setToken(fresh.token)
      }
      if (cashierName.trim() && cashierRole) {
        await api.post('/api/v1/users', {
          username: cashierName.trim().toLowerCase().replace(/\s+/g, ''),
          fullName: cashierName.trim(),
          password: `temp-${Date.now().toString(36)}`,
          pin: /^\d{4}$/.test(cashierPin) ? cashierPin : '0000',
          roleId: cashierRole,
        })
        toast.success('Cashier created', 'They set their own password on first login.')
      }
      onNext()
    } catch (e: any) {
      toast.error('Save failed', errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-3">
      {mustRotate ? (
        <>
          <p className="text-sm text-ink-muted">
            You're signed in as <strong className="text-ink">{user?.username}</strong>, set your own password + PIN:
          </p>
          <div className="grid grid-cols-2 gap-2">
            <Field label="Admin password"><Input value={password} onChange={(e) => setPassword(e.target.value)} type="password" autoFocus placeholder="6+ characters" /></Field>
            <Field label="Admin PIN"><Input value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))} inputMode="numeric" placeholder="4 digits" /></Field>
          </div>
        </>
      ) : (
        <p className="text-sm text-ink-muted">
          Signed in as <strong className="text-ink">{user?.username}</strong>, you're all set. Add your first cashier below, or open the shop now.
        </p>
      )}
      <p className="text-sm text-ink-muted pt-1">First cashier (optional, they set their own password on first login):</p>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Name"><Input value={cashierName} onChange={(e) => setCashierName(e.target.value)} placeholder="e.g. Brian" /></Field>
        <Field label="PIN"><Input value={cashierPin} onChange={(e) => setCashierPin(e.target.value.replace(/\D/g, '').slice(0, 4))} inputMode="numeric" placeholder="4 digits" /></Field>
      </div>
      <div className="flex gap-2 mt-4">
        <Button variant="ghost" onClick={onBack}><ChevronLeft size={15} strokeWidth={2.25} aria-hidden />Back</Button>
        <Button variant="primary" className="flex-1" onClick={save} disabled={busy}>
          {busy ? <Spinner /> : <span className="inline-flex items-center gap-2"><Check size={15} strokeWidth={2.5} aria-hidden />Open shop</span>}
        </Button>
      </div>
    </div>
  )
}

function LanguagePicker() {
  const lang = useLang((s) => s.lang)
  const setLang = useLang((s) => s.setLang)
  return (
    <div className="flex gap-2" role="group" aria-label="Language / Lugha">
      {LANGS.map((l) => (
        <button key={l.code} type="button" aria-pressed={lang === l.code} onClick={() => setLang(l.code)}
          className={`flex-1 min-h-11 rounded-input border text-base font-semibold ${lang === l.code ? 'bg-brand-soft border-brand text-brand' : 'border-line-strong text-ink'}`}>
          {l.label}
        </button>
      ))}
    </div>
  )
}
