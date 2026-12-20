// Diagnosis run only (diag/** branches, .github/workflows/diag.yml): give
// the main till real shop details and point it at the fake network
// printer on 127.0.0.1:9100, so every sale in the flows prints and the
// paper bytes are captured.
import { test, expect, request } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { CREDS, loginToken, api, OUT, BASE } from './helpers'

test.skip(!process.env.DIAG, 'diagnosis run only')

test('diag setup: shop details, logo, capture printer', async () => {
  const { token } = await loginToken(CREDS.admin.username, CREDS.admin.password)
  const values = {
    store_name: 'Mama Njeri Duka',
    store_address: 'Shop 14, Kenyatta Market, Nairobi',
    store_phone: '0722 123 456',
    kra_pin: 'P051234567X',
    receipt_footer: 'Asante! Karibu tena.\nExchange within 7 days with this receipt.',
    printer_target: 'tcp://127.0.0.1:9100',
    printer_width: '80',
    auto_print_receipts: 'true',
    receipt_logo: 'true',
    loyalty_enabled: 'true',
  }
  const r = await api(token, 'PUT', '/api/v1/settings', { values })
  fs.mkdirSync(path.join(OUT, 'diag'), { recursive: true })
  fs.writeFileSync(path.join(OUT, 'diag', 'setup-settings.json'), JSON.stringify(r, null, 2))
  expect(r.ok, JSON.stringify(r.body)).toBeTruthy()
  const logo = process.env.DIAG_LOGO
  if (logo && fs.existsSync(logo)) {
    const ctx = await request.newContext({ baseURL: BASE, extraHTTPHeaders: { Authorization: `Bearer ${token}` } })
    const up = await ctx.post('/api/v1/settings/logo', { multipart: { logo: { name: 'logo.png', mimeType: 'image/png', buffer: fs.readFileSync(logo) } } })
    fs.writeFileSync(path.join(OUT, 'diag', 'setup-logo.json'), JSON.stringify({ status: up.status(), body: await up.text() }))
  }
})
