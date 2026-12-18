// v1.15 customer statement: a printable page the shop can hand over or
// save as PDF. Plain HTML in a new window (like barcode labels).
import type { CustomerStatement } from './api'
import { formatMoney } from './money'

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export function statementHtml(st: CustomerStatement, shop: string): string {
  const rows = st.lines
    .map(
      (l) => `<tr><td>${esc(l.at.slice(0, 10))}</td><td>${esc(l.description)}</td>` +
        `<td class="n">${l.chargeCents ? esc(formatMoney(l.chargeCents)) : ''}</td>` +
        `<td class="n">${l.paidCents ? esc(formatMoney(l.paidCents)) : ''}</td>` +
        `<td class="n">${esc(formatMoney(l.balanceCents))}</td></tr>`,
    )
    .join('')
  const a = st.ageing
  return `<!doctype html><html><head><meta charset="utf-8"><title>Statement ${esc(st.customer.name)}</title>
<style>
body{font-family:system-ui,sans-serif;margin:24px;color:#111}
h1{font-size:20px;margin:0}h2{font-size:15px;margin:16px 0 6px}
table{width:100%;border-collapse:collapse;font-size:13px}
td,th{border-bottom:1px solid #ddd;padding:6px 4px;text-align:left}
.n{text-align:right;white-space:nowrap}.muted{color:#666;font-size:12px}
.sum td{font-weight:700;border-top:2px solid #111}
</style></head><body>
<h1>${esc(shop || 'Statement')}</h1>
<p class="muted">Statement for <b>${esc(st.customer.name)}</b>${st.customer.phone ? ' · ' + esc(st.customer.phone) : ''}<br>
${esc(st.from)} to ${esc(st.to)}</p>
<table><thead><tr><th>Date</th><th>Details</th><th class="n">Charged</th><th class="n">Paid</th><th class="n">Balance</th></tr></thead>
<tbody><tr><td>${esc(st.from)}</td><td>Balance brought forward</td><td></td><td></td><td class="n">${esc(formatMoney(st.openingCents))}</td></tr>
${rows}
<tr class="sum"><td></td><td>Balance due</td><td class="n">${esc(formatMoney(st.chargesCents))}</td><td class="n">${esc(formatMoney(st.paymentsCents))}</td><td class="n">${esc(formatMoney(st.closingCents))}</td></tr>
</tbody></table>
<h2>How old the balance is</h2>
<table><tr><th>0 to 30 days</th><th>31 to 60 days</th><th>61 to 90 days</th><th>Over 90 days</th></tr>
<tr><td>${esc(formatMoney(a.current))}</td><td>${esc(formatMoney(a.d31to60))}</td><td>${esc(formatMoney(a.d61to90))}</td><td>${esc(formatMoney(a.over90))}</td></tr></table>
<script>window.addEventListener('load',function(){setTimeout(function(){window.print()},300)})</script>
</body></html>`
}

export function printStatement(st: CustomerStatement, shop: string): boolean {
  const w = window.open('', '_blank', 'width=840,height=680')
  if (!w) return false
  w.document.write(statementHtml(st, shop))
  w.document.close()
  return true
}
