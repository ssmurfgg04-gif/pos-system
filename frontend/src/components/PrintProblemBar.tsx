// PrintProblemBar — v1.17: when a receipt doesn't print, every screen of
// the shop says so in plain words ("Receipt ORD-… didn't print: the
// printer is out of paper") with Print again, until the cashier fixes it
// or closes the bar. Before, a failed receipt was only written to a log.

import { useEffect, useState } from 'react'
import { Printer, X } from 'lucide-react'
import { api } from '../lib/api'
import { errText } from '../lib/errors'
import { onWsEvent } from '../ws/client'
import { toast } from '../stores/toasts'
import { Button } from './ui'

interface PrintProblem {
  kind: 'failed' | 'moved'
  orderId?: number
  orderNumber?: string
  message: string
}

export function PrintProblemBar() {
  const [problem, setProblem] = useState<PrintProblem | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => onWsEvent('PRINT_PROBLEM', (p: PrintProblem) => {
    if (!p) return
    if (p.kind === 'moved') {
      toast.info('Receipt printer found again', p.message)
      return
    }
    setProblem(p)
  }), [])
  if (!problem) return null
  const again = async () => {
    if (!problem.orderId || busy) return
    setBusy(true)
    try {
      await api.post(`/api/v1/orders/${problem.orderId}/print`)
      toast.success('Printing again', `Receipt ${problem.orderNumber ?? ''}`.trim())
      setProblem(null)
    } catch (e) {
      toast.error("The receipt didn't print", errText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div
      role="alert"
      data-testid="print-problem-bar"
      className="w-full min-h-11 px-3 sm:px-4 py-2 text-sm flex flex-wrap items-center gap-2 border-b bg-danger-bg text-danger-text border-danger-text/30 print:hidden"
    >
      <Printer size={16} aria-hidden />
      <span className="flex-1 min-w-0 font-semibold">
        {problem.orderNumber ? `Receipt ${problem.orderNumber} didn't print. ` : ''}
        <span className="font-normal">{problem.message}</span>
      </span>
      {problem.orderId ? (
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => void again()}>
          {busy ? 'Printing…' : 'Print again'}
        </Button>
      ) : null}
      <Button size="sm" variant="ghost" aria-label="Close" onClick={() => setProblem(null)}>
        <X size={16} aria-hidden />
      </Button>
    </div>
  )
}
