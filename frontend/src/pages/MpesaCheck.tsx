// Check M-Pesa codes (v40): hand-typed M-Pesa codes checked against the
// shop's M-Pesa statement. Owner/Admin only (payments.reconcile). Phone
// first: stacked rows, 44px targets, plain words in English + Kiswahili.
import { useEffect, useRef, useState } from 'react'
import { ShieldCheck, Upload, AlertTriangle } from 'lucide-react'
import { api } from '../lib/api'
import { Button, Card, EmptyState, Spinner, PageHeader } from '../components/ui'
import { formatMoney } from '../lib/money'
import { fmtDateTime } from '../lib/when'
import { useT, MsgKey } from '../lib/i18n'
import { toast } from '../stores/toasts'

export type MpesaCodeStatus = 'matched' | 'amount_mismatch' | 'wrong_time' | 'already_used' | 'not_found' | 'pending'

export interface MpesaCheckItem {
  paymentId: number
  orderId: number
  orderNumber: string
  cashier: string
  receipt: string
  amountCents: number
  at: string
  status: MpesaCodeStatus
  note: string
  statementCents: number
  statementAt: string
  statementDetails: string
}
export interface MpesaCashierSummary {
  cashier: string
  codes: number
  matched: number
  pending: number
  problems: number
  problemCents: number
}
export interface MpesaImportInfo {
  id: number
  filename: string
  totalRows: number
  newRows: number
  periodFrom: string
  periodTo: string
  importedBy: string
  createdAt: string
}
export interface MpesaCheckReport {
  items: MpesaCheckItem[]
  cashiers: MpesaCashierSummary[]
  imports: MpesaImportInfo[]
  counts: Record<string, number>
}

const PROBLEM: MpesaCodeStatus[] = ['amount_mismatch', 'wrong_time', 'already_used', 'not_found']

export function MpesaCheck() {
  const t = useT()
  const [rep, setRep] = useState<MpesaCheckReport | null>(null)
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const load = async () => {
    try {
      setRep(await api.get<MpesaCheckReport>('/api/v1/mpesa-check'))
    } catch (e: any) {
      toast.error(t('mc.title'), e?.message)
      setRep({ items: [], cashiers: [], imports: [], counts: {} })
    }
  }
  useEffect(() => { load() }, [])

  const onFile = async (f: File | undefined) => {
    if (!f) return
    setBusy(true)
    try {
      const fd = new FormData()
      fd.append('file', f)
      const r = await api.form<{ totalRows: number; newRows: number }>('/api/v1/mpesa-check/import', fd)
      toast.success(t('mc.import'), t('mc.imported', { n: r.totalRows, new: r.newRows }))
      await load()
    } catch (e: any) {
      toast.error(t('mc.import'), e?.message)
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const problems = (rep?.items ?? []).filter((i) => PROBLEM.includes(i.status))
  const waiting = (rep?.items ?? []).filter((i) => i.status === 'pending')
  const total = Object.values(rep?.counts ?? {}).reduce((a, b) => a + b, 0)
  const last = rep?.imports[0]

  return (
    <div className="space-y-4">
      <PageHeader title={t('mc.title')}
        subtitle={t('mc.sub')}
        actions={
          <>
            <input
              ref={fileRef}
              type="file"
              accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              className="sr-only"
              aria-label={t('mc.import')}
              data-testid="mc-file"
              onChange={(e) => onFile(e.target.files?.[0])}
            />
            <Button variant="primary" disabled={busy} onClick={() => fileRef.current?.click()}>
              {busy ? <Spinner className="w-4 h-4" /> : <Upload size={16} strokeWidth={2.5} aria-hidden />}
              {busy ? t('mc.importing') : t('mc.import')}
            </Button>
          </>
        }
      />
      <Card>
        <p className="text-sm text-ink-muted">{t('mc.importHelp')}</p>
        <p className="text-sm text-ink mt-2 font-semibold" data-testid="mc-last">
          {last ? t('mc.lastImport', { from: fmtDateTime(last.periodFrom), to: fmtDateTime(last.periodTo) }) : t('mc.noImport')}
        </p>
      </Card>

      {!rep ? (
        <div className="py-12 flex justify-center"><Spinner /></div>
      ) : total === 0 ? (
        <Card><EmptyState icon={<ShieldCheck size={24} strokeWidth={2.25} />} title={t('mc.noCodes')} /></Card>
      ) : (
        <>
          {rep.cashiers.length > 0 && (
            <Card title={t('mc.byCashier')} pad={false}>
              <ul className="divide-y divide-line">
                {rep.cashiers.map((c) => (
                  <li key={c.cashier} className="px-4 py-3 flex flex-wrap items-center gap-x-4 gap-y-1 min-h-11" data-testid="mc-cashier">
                    <span className="font-semibold text-ink flex-1 min-w-32">{c.cashier || '-'}</span>
                    <span className="text-sm text-ink-muted tabular">{t('mc.codes')}: {c.codes}</span>
                    <span className="text-sm text-ink-muted tabular">{t('mc.ok')}: {c.matched}</span>
                    <span className={`text-sm tabular font-bold ${c.problems ? 'text-danger-text' : 'text-ink-muted'}`}>{t('mc.bad')}: {c.problems}</span>
                    {c.problemCents > 0 && (
                      <span className="text-sm tabular font-bold text-danger-text">{t('mc.atRisk')}: {formatMoney(c.problemCents)}</span>
                    )}
                  </li>
                ))}
              </ul>
            </Card>
          )}

          <Card title={t('mc.problems')} sub={problems.length === 0 ? t('mc.allGood') : undefined} pad={false}>
            {problems.length > 0 && <ItemList items={problems} />}
          </Card>

          {waiting.length > 0 && (
            <Card title={t('mc.waiting')} pad={false}>
              <ItemList items={waiting} />
            </Card>
          )}
        </>
      )}
    </div>
  )
}

function ItemList({ items }: { items: MpesaCheckItem[] }) {
  const t = useT()
  return (
    <ul className="divide-y divide-line">
      {items.map((i) => {
        const bad = PROBLEM.includes(i.status)
        return (
          <li key={i.paymentId} className="px-4 py-3" data-testid="mc-item">
            <div className="flex flex-wrap items-center gap-2">
              {bad && <AlertTriangle size={16} strokeWidth={2.5} className="text-danger-text" aria-hidden />}
              <span className={`text-sm font-semibold ${bad ? 'text-danger-text' : 'text-ink-muted'}`}>
                {t(`mc.status.${i.status}` as MsgKey)}
              </span>
              <span className="font-mono font-semibold text-ink">{i.receipt}</span>
              <span className="text-sm text-ink-muted">{t('mc.sale')} <b className="text-ink">{i.orderNumber}</b></span>            </div>
            <div className="mt-1 grid grid-cols-1 sm:grid-cols-2 gap-x-4 text-sm text-ink-muted">
              <span>{t('mc.cashier')}: <b className="text-ink">{i.cashier || '-'}</b></span>
              <span>{t('mc.amount')}: <b className="text-ink tabular">{formatMoney(i.amountCents)}</b></span>
              <span>{t('mc.when')}: {fmtDateTime(i.at)}</span>
              <span>
                {t('mc.statementSays')}:{' '}
                {i.statementAt
                  ? <b className="text-ink tabular">{formatMoney(i.statementCents)} · {fmtDateTime(i.statementAt)}</b>
                  : <b className="text-ink">{i.status === 'pending' ? '-' : t('mc.notOnStatement')}</b>}
              </span>
            </div>
          </li>
        )
      })}
    </ul>
  )
}
