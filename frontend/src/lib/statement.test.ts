import { describe, expect, it } from 'vitest'
import { statementHtml } from './statement'
import type { CustomerStatement } from './api'

const st = {
  customer: { id: 1, name: 'Mama <Njeri>', phone: '0711000111' },
  from: '2026-11-18', to: '2026-12-18',
  openingCents: 60000, chargesCents: 60000, paymentsCents: 30000, closingCents: 90000,
  lines: [
    { at: '2026-12-01T10:00:00.000Z', kind: 'charge', description: 'Sale on account ORD1', chargeCents: 60000, paidCents: 0, balanceCents: 120000 },
    { at: '2026-12-02T10:00:00.000Z', kind: 'payment', description: 'Payment', chargeCents: 0, paidCents: 30000, balanceCents: 90000 },
  ],
  ageing: { current: 60000, d31to60: 0, d61to90: 30000, over90: 0 },
  openTabs: [],
} as unknown as CustomerStatement

describe('customer statement page', () => {
  it('escapes names and shows the balance due', () => {
    const html = statementHtml(st, 'Duka & Co')
    expect(html).toContain('Mama &lt;Njeri&gt;')
    expect(html).toContain('Duka &amp; Co')
    expect(html).not.toContain('<Njeri>')
    expect(html).toContain('Balance due')
    expect(html).toContain('61 to 90 days')
  })
})
