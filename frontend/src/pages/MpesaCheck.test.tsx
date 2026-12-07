// @vitest-environment jsdom
import { describe, expect, test, vi, beforeEach, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'

const get = vi.fn()
const form = vi.fn()
vi.mock('../lib/api', () => ({ api: { get: (...a: any[]) => get(...a), form: (...a: any[]) => form(...a) } }))
vi.mock('../stores/toasts', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { MpesaCheck, MpesaCheckReport } from './MpesaCheck'
import { useLang, missingKeys } from '../lib/i18n'

;(React as any).actEnvironment = true

const report: MpesaCheckReport = {
  counts: { matched: 3, amount_mismatch: 1, not_found: 1, pending: 1 },
  imports: [{ id: 1, filename: 's.csv', totalRows: 10, newRows: 10, periodFrom: '2026-12-01T00:00:00.000Z', periodTo: '2026-12-06T00:00:00.000Z', importedBy: 'owner', createdAt: '' }],
  cashiers: [{ cashier: 'Wanjiku', codes: 5, matched: 3, pending: 1, problems: 2, problemCents: 250000 }],
  items: [
    { paymentId: 1, orderId: 1, orderNumber: 'S-1', cashier: 'Wanjiku', receipt: 'TLA1B2C3D4', amountCents: 150000, at: '2026-12-02T10:00:00.000Z', status: 'amount_mismatch', note: '', statementCents: 50000, statementAt: '2026-12-02T09:59:00.000Z', statementDetails: '' },
    { paymentId: 2, orderId: 2, orderNumber: 'S-2', cashier: 'Wanjiku', receipt: 'TLA1B2C3D5', amountCents: 100000, at: '2026-12-02T11:00:00.000Z', status: 'not_found', note: '', statementCents: 0, statementAt: '', statementDetails: '' },
    { paymentId: 3, orderId: 3, orderNumber: 'S-3', cashier: 'Otieno', receipt: 'TLA1B2C3D6', amountCents: 20000, at: '2026-12-07T11:00:00.000Z', status: 'pending', note: '', statementCents: 0, statementAt: '', statementDetails: '' },
  ],
}

let root: Root | null = null
let host: HTMLDivElement
async function mount() {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => { root!.render(<MpesaCheck />) })
  await act(async () => { await Promise.resolve() })
}

beforeEach(() => { get.mockReset(); form.mockReset(); useLang.getState().setLang('en') })
afterEach(() => { act(() => root?.unmount()); host.remove(); root = null })

describe('Check M-Pesa codes', () => {
  test('shows problems, waiting codes and the per-cashier view', async () => {
    get.mockResolvedValue(report)
    await mount()
    expect(get).toHaveBeenCalledWith('/api/v1/mpesa-check')
    const items = host.querySelectorAll('[data-testid="mc-item"]')
    expect(items.length).toBe(3)
    expect(items[0].textContent).toContain('Wrong amount')
    expect(items[0].textContent).toContain('TLA1B2C3D4')
    expect(items[1].textContent).toContain('Code not found')
    expect(items[1].textContent).toContain('Not on statement')
    expect(items[2].textContent).toContain('Not checked yet')
    const cs = host.querySelector('[data-testid="mc-cashier"]')!
    expect(cs.textContent).toContain('Wanjiku')
    expect(cs.textContent).toContain('Problems: 2')
    expect(host.querySelector('[data-testid="mc-last"]')!.textContent).toContain('Last statement')
  })

  test('imports a statement then reloads', async () => {
    get.mockResolvedValue({ ...report, items: [], counts: { matched: 1 } })
    form.mockResolvedValue({ totalRows: 4, newRows: 4 })
    await mount()
    expect(host.textContent).toContain('Every typed code matches')
    const input = host.querySelector('[data-testid="mc-file"]') as HTMLInputElement
    const file = new File(['Receipt No.,Completion Time,Paid In\n'], 's.csv', { type: 'text/csv' })
    Object.defineProperty(input, 'files', { value: [file] })
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => { await Promise.resolve() })
    expect(form).toHaveBeenCalledTimes(1)
    expect(form.mock.calls[0][0]).toBe('/api/v1/mpesa-check/import')
    expect((form.mock.calls[0][1] as FormData).get('file')).toBeTruthy()
    expect(get).toHaveBeenCalledTimes(2)
  })

  test('speaks Kiswahili, and every key is translated', async () => {
    useLang.getState().setLang('sw')
    get.mockResolvedValue(report)
    await mount()
    expect(host.textContent).toContain('Kagua namba za M-Pesa')
    expect(host.textContent).toContain('Kiasi si sahihi')
    expect(missingKeys('sw').filter((k) => k.startsWith('mc.'))).toEqual([])
  })

  test('import button is a 44px target', async () => {
    get.mockResolvedValue(report)
    await mount()
    const btn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes('Import'))!
    expect(btn.className).toContain('min-h-11')
  })
})
