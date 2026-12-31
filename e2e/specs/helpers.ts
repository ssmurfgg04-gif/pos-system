import { APIRequestContext, Page, request, TestInfo } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'

export const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000'
export const FRESH = process.env.FRESH_URL || 'http://127.0.0.1:3001'
export const OUT = path.resolve(__dirname, '../out')
export const SHOTS = path.join(OUT, 'shots')
fs.mkdirSync(SHOTS, { recursive: true })

// Credentials after setup rotates the seeded defaults.
export const CREDS = {
  admin: { username: 'admin', password: 'Audit#Admin2026', pin: '4826' },
  cashier: { username: 'cashier', password: 'Audit#Cash2026', pin: '7391' },
}

export type Role = keyof typeof CREDS

export async function apiCtx(base = BASE, token?: string): Promise<APIRequestContext> {
  return request.newContext({
    baseURL: base,
    extraHTTPHeaders: token ? { Authorization: `Bearer ${token}` } : {},
  })
}

export async function loginToken(username: string, password: string, base = BASE): Promise<{ token: string; user: any }> {
  const ctx = await apiCtx(base)
  const r = await ctx.post('/api/v1/auth/login', { data: { username, password } })
  const raw = await r.json().catch(() => ({}))
  if (!r.ok()) throw new Error(`login ${username}: ${r.status()} ${JSON.stringify(raw)}`)
  return raw?.data ?? raw
}

export async function api(token: string, method: string, url: string, data?: unknown, base = BASE) {
  const ctx = await apiCtx(base, token)
  const r = await ctx.fetch(url, { method, data: data as any })
  let body: any = null
  try { body = await r.json() } catch { body = await r.text().catch(() => null) }
  // The API wraps every success in {"data": ...}.
  if (body && typeof body === 'object' && 'data' in body) body = body.data
  return { status: r.status(), ok: r.ok(), body }
}

/** Sign the page in by planting the token the SPA reads (pos_token). */
export async function signIn(page: Page, role: Role) {
  const c = CREDS[role]
  const { token } = await loginToken(c.username, c.password)
  await page.goto('/__blank_for_storage__').catch(() => undefined)
  await page.evaluate((t) => localStorage.setItem('pos_token', t), token)
  return token
}

let shotN = 0
export async function shot(page: Page, name: string, fullPage = false) {
  shotN++
  const file = path.join(SHOTS, `${String(shotN).padStart(3, '0')}-${name.replace(/[^a-z0-9._-]+/gi, '_')}.png`)
  await page.screenshot({ path: file, fullPage }).catch(() => undefined)
  return file
}

/** Append one finding to out/findings.jsonl (the audit page is built from this). */
export function finding(kind: 'bug' | 'gap' | 'rough' | 'pass', flow: string, detail: string, extra: Record<string, unknown> = {}) {
  fs.appendFileSync(path.join(OUT, 'findings.jsonl'), JSON.stringify({ kind, flow, detail, ...extra, at: new Date().toISOString() }) + '\n')
}

/** Record console errors, page errors and failed API calls for a page. */
export function watch(page: Page, label: string) {
  const errs: string[] = []
  page.on('console', (m) => { if (m.type() === 'error') errs.push(`console: ${m.text().slice(0, 300)}`) })
  page.on('pageerror', (e) => errs.push(`pageerror: ${String(e).slice(0, 300)}`))
  page.on('response', (r) => {
    const u = r.url()
    if (u.includes('/api/') && r.status() >= 400) errs.push(`http ${r.status()} ${r.request().method()} ${u.replace(/^https?:\/\/[^/]+/, '')}`)
  })
  return {
    errs,
    flush(extra = '') {
      if (errs.length) fs.appendFileSync(path.join(OUT, 'page-errors.jsonl'), JSON.stringify({ label: label + extra, errs: [...errs] }) + '\n')
      errs.length = 0
    },
  }
}

/** Run a flow step; on failure screenshot + record a bug, then keep going. */
export async function step(page: Page, flow: string, name: string, fn: () => Promise<void>) {
  try {
    await fn()
    return true
  } catch (e: any) {
    const f = await shot(page, `FAIL-${flow}-${name}`)
    finding('bug', flow, `${name}: ${String(e?.message || e).split('\n').slice(0, 10).join(' | ')}`, { shot: path.basename(f) })
    return false
  }
}
