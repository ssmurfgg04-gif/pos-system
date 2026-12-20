// v1.17: the Settings sections an owner uses most, in plain words, each
// with the fields that belong together (the old Store tab mixed six
// topics). Every field writes into the page's unsaved values; the page's
// one Save button saves them.

import React from 'react'
import { Field, Input, Select, Textarea } from './ui'
import { VAT_CHOICES, trimPct } from '../lib/vat'

export type SetFn = (k: string, v: string) => void
type Values = Record<string, string>

const cents = (v: string | undefined, fallback = 0) => Math.round((Number(v ?? fallback) || 0) / 100)
const toCents = (typed: string) => String((Number(typed.replace(/\D/g, '')) || 0) * 100)
const digits = (typed: string) => typed.replace(/\D/g, '')
const on = (v: string | undefined, dflt = true) => (v === undefined || v === '' ? dflt : v === 'true')

export function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="sm:col-span-2 border-t border-line pt-4 first:border-t-0 first:pt-0">
      <h3 className="text-base font-semibold text-ink">{title}</h3>
      {hint && <p className="text-sm text-ink-muted mt-0.5 mb-3 max-w-2xl">{hint}</p>}
      <div className={`grid sm:grid-cols-2 gap-3 ${hint ? '' : 'mt-3'}`}>{children}</div>
    </section>
  )
}

export function Check({ label, hint, checked, onChange, disabled, testId }: {
  label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; testId?: string
}) {
  return (
    <label className="sm:col-span-2 flex items-start gap-3 min-h-11 py-1 cursor-pointer">
      <input
        type="checkbox"
        className="mt-1 w-5 h-5 accent-[var(--color-brand)]"
        checked={checked}
        disabled={disabled}
        data-testid={testId}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span>
        <span className="block text-sm font-semibold text-ink">{label}</span>
        {hint && <span className="block text-xs text-ink-subtle mt-0.5">{hint}</span>}
      </span>
    </label>
  )
}

/** Field errors from the server (400 with field), shown under the field. */
export function FieldError({ msg }: { msg?: string }) {
  if (!msg) return null
  return <span role="alert" className="block text-sm font-semibold text-danger-text mt-1">{msg}</span>
}

/**
 * VAT the way most Kenyan shops need it: shops under KRA's KES 5 million a
 * year limit don't charge VAT at all; VAT-registered shops charge 16% on
 * most goods, with some products zero-rated or exempt. The owner decides:
 * VAT on or off for the shop, the rate, whether prices include it, the
 * default for new products, and each product's own VAT (product form).
 */
export function VatSettings({ values, set, errors }: { values: Values; set: SetFn; errors: Record<string, string> }) {
  const pct = Number(values.tax_percent ?? '16') || 0
  const charges = pct > 0
  const toggle = (want: boolean) => {
    if (want) {
      set('tax_percent', values.vat_off_rate && Number(values.vat_off_rate) > 0 ? values.vat_off_rate : '16')
    } else {
      if (pct > 0) set('vat_off_rate', String(pct))
      set('tax_percent', '0')
    }
  }
  return (
    <Section
      title="VAT"
      hint="Only shops registered for VAT with KRA charge it (registration is needed once sales pass KES 5 million a year). You can change any product's VAT on its page in Products."
    >
      <Check
        label="This shop charges VAT"
        hint={charges ? 'VAT is worked out on every sale and shown on receipts.' : 'No VAT is added or shown on any sale. Turn this on once the shop is VAT registered.'}
        checked={charges}
        onChange={toggle}
        testId="vat-on"
      />
      {charges && (
        <>
          <Field label="VAT rate (%)" hint="Kenya's standard rate is 16%.">
            <Input
              value={values.tax_percent ?? '16'}
              onChange={(e) => set('tax_percent', e.target.value.replace(/[^\d.]/g, ''))}
              inputMode="decimal"
              aria-label="VAT rate"
            />
            <FieldError msg={errors.tax_percent} />
          </Field>
          <Field label="Prices you type in Products" hint="Most Kenyan shops put the VAT inside the price on the shelf.">
            <Select value={values.tax_included ?? 'true'} onChange={(e) => set('tax_included', e.target.value)} aria-label="Prices and VAT">
              <option value="true">Already include VAT</option>
              <option value="false">Don't include VAT (added at the till)</option>
            </Select>
          </Field>
          <Field
            label="VAT on products that don't choose their own"
            hint={VAT_CHOICES.find((c) => c.code === (values.etims_default_tax || 'B'))?.hint}
          >
            <Select value={values.etims_default_tax || 'B'} onChange={(e) => set('etims_default_tax', e.target.value === 'B' ? '' : e.target.value)} aria-label="Default VAT for products">
              {VAT_CHOICES.filter((c) => c.code !== 'E' || values.etims_default_tax === 'E').map((c) => (
                <option key={c.code} value={c.code}>{c.code === 'B' ? `Standard VAT (${trimPct(pct)}%)` : c.label}</option>
              ))}
            </Select>
            <FieldError msg={errors.etims_default_tax} />
          </Field>
        </>
      )}
    </Section>
  )
}

export function MoneyLimits({ values, set }: { values: Values; set: SetFn }) {
  return (
    <Section title="Limits" hint="Supervisor PINs keep big mistakes and big favours in check. 0 means no limit.">
      <Field label="Cash-up limit (KES)" hint="A drawer over or short by more than this needs a supervisor's PIN.">
        <Input value={String(cents(values.cashup_variance_limit_cents))} onChange={(e) => set('cashup_variance_limit_cents', toCents(e.target.value))} inputMode="numeric" />
      </Field>
      <Field
        label="Discount limit (%)"
        hint="Cashiers and supervisors need a supervisor's PIN for a discount bigger than this. The owner and admins are never limited. A cashier can only give a discount if their role allows it (People, Roles)."
      >
        <Input value={String(Number(values.discount_cap_pct) || 0)} onChange={(e) => set('discount_cap_pct', String(Math.min(100, Number(digits(e.target.value)) || 0)))} inputMode="numeric" />
      </Field>
      <Field label="Write-off limit (KES)" hint="Recording a loss worth more than this at cost needs a supervisor's PIN.">
        <Input value={String(cents(values.writeoff_cap_cents))} onChange={(e) => set('writeoff_cap_cents', toCents(e.target.value))} inputMode="numeric" />
      </Field>
      <Field label="Pay later with no internet (KES)" hint="With no internet, a customer can take up to this much on their tab. 0 turns pay later off while offline.">
        <Input value={String(cents(values.offline_tab_cap_cents, 200000))} onChange={(e) => set('offline_tab_cap_cents', toCents(e.target.value))} inputMode="numeric" />
      </Field>
      <Field label="Low stock warning (units)" hint="Products at or under this many show as low.">
        <Input value={values.low_stock_threshold ?? '5'} onChange={(e) => set('low_stock_threshold', digits(e.target.value))} inputMode="numeric" />
      </Field>
    </Section>
  )
}

/** Loyalty points, store credit and saving customers (v1.17: these were
 *  live on every sale with no switch anywhere on screen). */
export function CustomerSettings({ values, set, errors }: { values: Values; set: SetFn; errors: Record<string, string> }) {
  const loyalty = on(values.loyalty_enabled)
  const perPoint = cents(values.loyalty_earn_per_cents, 10000)
  const pointValue = (Number(values.loyalty_point_cents ?? 100) || 0) / 100
  const giveBack = perPoint > 0 ? (pointValue / perPoint) * 100 : 0
  return (
    <>
      <Section title="Loyalty points" hint="Customers with a saved number earn points on what they pay, and spend them like money on a later sale.">
        <Check
          label="Give loyalty points"
          hint={loyalty ? `Right now a customer gets back about ${trimPct(giveBack)}% of what they spend.` : 'No points are given or spent. Points customers already have are kept.'}
          checked={loyalty}
          onChange={(v) => set('loyalty_enabled', String(v))}
          testId="loyalty-on"
        />
        {loyalty && (
          <>
            <Field label="Spend this much for 1 point (KES)">
              <Input value={String(perPoint)} onChange={(e) => set('loyalty_earn_per_cents', toCents(e.target.value))} inputMode="numeric" />
              <FieldError msg={errors.loyalty_earn_per_cents} />
            </Field>
            <Field label="1 point takes off (KES)">
              <Input value={String(pointValue)} onChange={(e) => set('loyalty_point_cents', String(Math.round((Number(e.target.value.replace(/[^\d.]/g, '')) || 0) * 100)))} inputMode="decimal" />
              <FieldError msg={errors.loyalty_point_cents} />
            </Field>
            <Field label="Most of a bill points can pay (%)">
              <Input value={values.loyalty_max_percent ?? '50'} onChange={(e) => set('loyalty_max_percent', String(Math.min(100, Number(digits(e.target.value)) || 0)))} inputMode="numeric" />
              <FieldError msg={errors.loyalty_max_percent} />
            </Field>
          </>
        )}
      </Section>
      <Section title="Customers and credit">
        <Check
          label="Let customers pay with store credit"
          hint="Store credit is money a customer has left with the shop, for example from a refund."
          checked={on(values.credit_enabled)}
          onChange={(v) => set('credit_enabled', String(v))}
        />
        <Check
          label="Save a customer from the phone number typed at checkout"
          hint="Their sales then show on their page in Customers. Turn off to only save customers you add yourself."
          checked={on(values.crm_auto_capture)}
          onChange={(v) => set('crm_auto_capture', String(v))}
        />
        <Field label="Smallest lay-by deposit (%)" hint="A lay-by needs at least this share of the total paid at the start.">
          <Input value={values.layby_min_deposit_pct ?? '20'} onChange={(e) => set('layby_min_deposit_pct', String(Math.min(100, Number(digits(e.target.value)) || 0)))} inputMode="numeric" aria-label="Smallest lay-by deposit" />
          <FieldError msg={errors.layby_min_deposit_pct} />
        </Field>
      </Section>
    </>
  )
}

export function StaffHoursSettings({ values, set, errors }: { values: Values; set: SetFn; errors: Record<string, string> }) {
  return (
    <Section title="Staff time clock" hint="Used for the hours and overtime figures on the Time clock page.">
      <Field label="Normal hours in a week" hint="Kenya's general rule is 52 hours.">
        <Input value={values.timecard_weekly_hours ?? '52'} onChange={(e) => set('timecard_weekly_hours', digits(e.target.value))} inputMode="numeric" />
        <FieldError msg={errors.timecard_weekly_hours} />
      </Field>
      <Field label="Overtime pay (times the normal rate)" hint="Kenya's Employment Act says at least 1.5.">
        <Input value={values.timecard_overtime_rate ?? '1.5'} onChange={(e) => set('timecard_overtime_rate', e.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" />
        <FieldError msg={errors.timecard_overtime_rate} />
      </Field>
    </Section>
  )
}

/**
 * A live look at the paper receipt with the fields above, before saving
 * (v1.17). It follows the printer's layout: shop name, address, phone, KRA
 * PIN, title, a sample line, VAT and the footer.
 */
export function ReceiptPreview({ values }: { values: Values }) {
  const narrow = Number(values.printer_width ?? 80) <= 58
  const cols = narrow ? 32 : 48
  const pct = Number(values.tax_percent ?? 16) || 0
  const incl = (values.tax_included ?? 'true') === 'true'
  const sym = values.currency_symbol || 'KES'
  const pad = (l: string, r: string) => {
    const space = cols - l.length - r.length
    return space < 1 ? (l + ' ' + r).slice(0, cols) : l + ' '.repeat(space) + r
  }
  const center = (s: string) => {
    const t = s.slice(0, cols)
    const left = Math.max(0, Math.floor((cols - t.length) / 2))
    return ' '.repeat(left) + t
  }
  const wrap = (s: string) => {
    const out: string[] = []
    let line = ''
    for (const w of s.split(/\s+/).filter(Boolean)) {
      if (!line) line = w
      else if (line.length + 1 + w.length <= cols) line += ' ' + w
      else { out.push(line); line = w }
    }
    if (line) out.push(line)
    return out
  }
  const price = 1160
  const vat = pct > 0 ? (incl ? (price * pct) / (100 + pct) : (price * pct) / 100) : 0
  const total = incl ? price : price + vat
  const money = (n: number) => n.toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  const lines: string[] = []
  lines.push(...wrap((values.store_name || 'My Store').toUpperCase()).map(center))
  if (values.store_address) lines.push(...wrap(values.store_address).map(center))
  if (values.store_phone) lines.push(center('Tel: ' + values.store_phone))
  if (values.kra_pin) lines.push(center('KRA PIN: ' + values.kra_pin))
  lines.push(center('SALES RECEIPT'))
  lines.push('-'.repeat(cols))
  lines.push(pad('Receipt no:', 'ORD202612200001'))
  lines.push(pad('Date:', '20/12/2026 10:30'))
  lines.push('-'.repeat(cols))
  lines.push('Sample item')
  lines.push(pad('  2 x 580.00', '1,160.00'))
  lines.push('-'.repeat(cols))
  lines.push('2 items')
  lines.push(pad('Subtotal', `${sym} ${money(price)}`))
  if (pct > 0) lines.push(pad(`VAT (${trimPct(pct)}%${incl ? ', incl.' : ''})`, `${sym} ${money(vat)}`))
  lines.push(pad('TOTAL', `${sym} ${money(total)}`))
  lines.push('-'.repeat(cols))
  lines.push(pad('Paid by cash', money(total)))
  lines.push('')
  for (const l of (values.receipt_footer || '').split('\n')) lines.push(...wrap(l).map(center))
  return (
    <div className="sm:col-span-2">
      <p className="text-sm font-semibold text-ink-muted mb-1">How the paper receipt will look ({narrow ? '58' : '80'} mm)</p>
      <pre
        data-testid="receipt-preview"
        className="bg-white text-black border border-line rounded-input p-3 text-[11px] leading-tight font-mono overflow-x-auto w-fit max-w-full"
      >
        {lines.join('\n')}
      </pre>
    </div>
  )
}

export function ReceiptFields({ values, set, errors, logoField }: {
  values: Values; set: SetFn; errors: Record<string, string>; logoField: React.ReactNode
}) {
  return (
    <>
      <Field label="Receipt footer" hint="Printed at the bottom of every receipt, like your return policy.">
        <Textarea value={values.receipt_footer ?? ''} onChange={(e) => set('receipt_footer', e.target.value)} />
      </Field>
      <Field label="Money sign" hint="Shown before amounts on receipts and screens, like KES or Ksh.">
        <Input value={values.currency_symbol ?? ''} onChange={(e) => set('currency_symbol', e.target.value)} />
        <FieldError msg={errors.currency_symbol} />
      </Field>
      <Check
        label="Print the shop logo at the top of receipts"
        checked={on(values.receipt_logo)}
        onChange={(v) => set('receipt_logo', String(v))}
      />
      <Field label="Shop logo" hint="PNG or JPEG, 2 MB at most. Shown on the sign-in page, the top bar, receipts and WhatsApp pictures.">
        {logoField}
      </Field>
      <ReceiptPreview values={values} />
    </>
  )
}
