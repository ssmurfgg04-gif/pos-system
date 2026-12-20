// Persistent offline / unsent-sales bar (every screen, under the header).
// "Offline – 3 sales waiting to send · 1 needs attention". Tap it to see
// the sales saved on this phone; sales the server refused (H3) can be sent
// again or removed here — the only way a queued sale ever leaves without
// being recorded is the owner's explicit, confirmed "Remove".

import { useEffect, useState } from 'react'
import { WifiOff, AlertTriangle, RefreshCw } from 'lucide-react'
import { useNet, flushQueue } from '../offline/heartbeat'
import { drainQueue, removeFromQueue, clearNeedsAttention, type QueuedCheckout } from '../offline/queue'
import { useT } from '../lib/i18n'
import { formatMoney } from '../lib/money'
import { Modal, Button } from './ui'
import { askConfirm } from '../stores/dialogs'
import { plainError } from '../lib/errors'

export function OfflineBar() {
  const { online, pending, attention } = useNet()
  const tr = useT()
  const [open, setOpen] = useState(false)
  if (online && pending === 0 && attention === 0) return null
  const waiting = Math.max(0, pending - attention)
  const waitingText = waiting === 0 ? tr('offline.none') : waiting === 1 ? tr('offline.waiting1') : tr('offline.waiting', { n: waiting })
  const lead = online ? (waiting > 0 ? tr('offline.sending', { n: waiting }) : '') : `${tr('offline.title')} – ${waitingText}`
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        role="status"
        className={`w-full min-h-11 px-3 sm:px-4 py-2 text-sm font-semibold flex items-center gap-2 border-b text-left ${
          attention > 0 && online
            ? 'bg-danger-bg text-danger-text border-danger-text/30'
            : 'bg-pending-bg text-pending-text border-pending-text/30'
        }`}
        data-testid="offline-bar"
      >
        {online ? <RefreshCw size={16} aria-hidden /> : <WifiOff size={16} aria-hidden />}
        <span className="flex-1 min-w-0">
          {lead}
          {attention > 0 && (
            <span className="inline-flex items-center gap-1 ml-2 px-2 py-0.5 rounded-pill bg-danger-bg text-danger-text border border-danger-text/40">
              <AlertTriangle size={13} aria-hidden />
              {tr('offline.attention', { n: attention })}
            </span>
          )}
        </span>
        <span className="underline shrink-0">{tr('offline.view')}</span>
      </button>
      <QueueSheet open={open} onClose={() => setOpen(false)} />
    </>
  )
}

function QueueSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const tr = useT()
  const online = useNet((s) => s.online)
  const [items, setItems] = useState<QueuedCheckout[]>([])
  const reload = async () => {
    try { setItems(await drainQueue()) } catch { setItems([]) }
    await useNet.getState().refreshPending()
  }
  useEffect(() => { if (open) void reload() }, [open])

  const attention = items.filter((q) => q.needsAttention)
  const waiting = items.filter((q) => !q.needsAttention)
  const total = (q: QueuedCheckout) =>
    q.request.items.reduce((s, it) => s + Math.round(((it.unitPriceCents || 0) * it.qtyMilli) / 1000), 0) - (q.request.discountCents || 0)
  const row = (q: QueuedCheckout) => (
    <li key={q.clientUuid} className="border border-line rounded-input p-3 space-y-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-bold text-ink tabular">{formatMoney(total(q))}</span>
        <span className="text-sm text-ink-muted">{new Date(q.queuedAt).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}</span>
      </div>
      <p className="text-sm text-ink-muted">
        {q.request.mpesaReceipt ? tr('queue.mpesaCode', { code: q.request.mpesaReceipt }) : tr('queue.cash')}
        {' · '}
        {q.request.items.length} {q.request.items.length === 1 ? 'item' : 'items'}
        {!q.needsAttention && (q.attempts || 0) > 0 && <> · {tr('queue.retrying', { n: q.attempts || 0 })}</>}
      </p>
      {q.needsAttention && (
        <>
          <p className="text-sm font-semibold text-danger-text">{plainError(q.lastError)}</p>
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="primary"
              disabled={!online}
              onClick={async () => { await clearNeedsAttention(q.clientUuid); await flushQueue(); await reload() }}
            >
              {tr('queue.sendAgain')}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              onClick={async () => {
                if (!(await askConfirm({ title: tr('queue.removeTitle'), body: tr('queue.removeConfirm'), confirmLabel: tr('queue.remove'), danger: true }))) return
                await removeFromQueue(q.clientUuid)
                await reload()
              }}
            >
              {tr('queue.remove')}
            </Button>
          </div>
        </>
      )}
    </li>
  )
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={tr('queue.title')}
      footer={
        <div className="flex gap-2 justify-end">
          {online && waiting.length > 0 && (
            <Button variant="primary" onClick={async () => { await flushQueue(); await reload() }}>{tr('offline.sendNow')}</Button>
          )}
          <Button variant="secondary" onClick={onClose}>{tr('queue.close')}</Button>
        </div>
      }
    >
      {items.length === 0 ? (
        <p className="text-ink-muted text-sm">{tr('queue.empty')}</p>
      ) : (
        <div className="space-y-4">
          {attention.length > 0 && (
            <section className="space-y-2">
              <p className="text-sm text-ink">{tr('queue.attentionHelp')}</p>
              <ul className="space-y-2">{attention.map(row)}</ul>
            </section>
          )}
          {waiting.length > 0 && (
            <section className="space-y-2">
              <p className="text-sm text-ink-muted">{tr('queue.waitingHelp')}</p>
              <ul className="space-y-2">{waiting.map(row)}</ul>
            </section>
          )}
        </div>
      )}
    </Modal>
  )
}
