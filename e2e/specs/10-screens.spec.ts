import { expect, test } from '@playwright/test'
import AxeBuilder from '@axe-core/playwright'
import fs from 'node:fs'
import path from 'node:path'
import { OUT, signIn, shot, watch, Role } from './helpers'

const ROUTES = ['/', '/orders', '/quotes', '/laybys', '/customers', '/design', '/inventory', '/suppliers', '/shifts',
  '/time', '/transfers', '/reports', '/mpesa-check', '/expenses', '/books', '/promotions', '/users', '/settings', '/help']
const VIEWPORTS = [
  { name: 'desk1366', width: 1366, height: 768 },
  { name: 'till1024', width: 1024, height: 768 },
  { name: 'tab800', width: 800, height: 1280 },
  { name: 'phone390', width: 390, height: 844 },
]

// Objective signals of a generic / unpolished UI, measured in the page.
async function measure(page: import('@playwright/test').Page, phone: boolean) {
  return page.evaluate((phone) => {
    const vis = (el: Element) => {
      const r = (el as HTMLElement).getBoundingClientRect()
      const cs = getComputedStyle(el)
      return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'
    }
    const all = Array.from(document.querySelectorAll('body *')).filter(vis)
    const fontSizes = new Map<string, number>(), radii = new Set<string>(), shadows = new Set<string>(), weights = new Set<string>()
    let tinyText = 0
    const tinySamples: string[] = []
    for (const el of all) {
      const cs = getComputedStyle(el)
      const ownText = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent!.trim().length > 1)
      if (ownText) {
        fontSizes.set(cs.fontSize, (fontSizes.get(cs.fontSize) || 0) + 1)
        weights.add(cs.fontWeight)
        if (parseFloat(cs.fontSize) < 12) { tinyText++; if (tinySamples.length < 6) tinySamples.push(`${cs.fontSize} "${(el.textContent || '').trim().slice(0, 40)}"`) }
      }
      if (cs.borderRadius && cs.borderRadius !== '0px') radii.add(cs.borderRadius)
      if (cs.boxShadow && cs.boxShadow !== 'none') shadows.add(cs.boxShadow)
    }
    const targets = Array.from(document.querySelectorAll('button, a[href], input, select, textarea, [role=button], [role=tab]')).filter(vis)
    const minH = phone ? 44 : 36
    const small = targets.filter((t) => {
      const r = (t as HTMLElement).getBoundingClientRect()
      const type = (t as HTMLInputElement).type
      if (type === 'checkbox' || type === 'radio' || type === 'hidden') return false
      return r.height < minH
    })
    const text = document.body.innerText || ''
    const emoji = (text.match(/\p{Extended_Pictographic}/gu) || []).length
    const arrows = (text.match(/[→←↗✓✔✕×·…]/g) || []).length
    const doc = document.documentElement
    const btnLabels = targets.filter((t) => t.tagName === 'BUTTON').map((t) => (t.textContent || '').trim()).filter(Boolean)
    return {
      overflowX: doc.scrollWidth > window.innerWidth + 1,
      scrollH: doc.scrollHeight,
      fontSizes: Object.fromEntries([...fontSizes.entries()].sort((a, b) => parseFloat(a[0]) - parseFloat(b[0]))),
      distinctFontSizes: fontSizes.size,
      distinctWeights: weights.size,
      distinctRadii: radii.size,
      radii: [...radii].slice(0, 12),
      distinctShadows: shadows.size,
      tinyText, tinySamples,
      targets: targets.length,
      smallTargets: small.length,
      smallSamples: small.slice(0, 6).map((t) => `${Math.round((t as HTMLElement).getBoundingClientRect().height)}px "${((t as HTMLElement).innerText || (t as HTMLElement).getAttribute('aria-label') || (t as HTMLInputElement).placeholder || t.tagName).trim().slice(0, 30)}"`),
      emoji, arrows,
      headings: Array.from(document.querySelectorAll('h1,h2,h3')).filter(vis).map((h) => `${h.tagName}:${(h.textContent || '').trim().slice(0, 50)}`).slice(0, 15),
      buttons: btnLabels.slice(0, 60),
      words: text.split(/\s+/).length,
    }
  }, phone)
}

// Every pull request: each screen opens for the owner, on a computer and on a
// phone, without a script error or an empty page.
test('every screen opens', async ({ page }) => {
  test.setTimeout(180_000)
  await signIn(page, 'admin')
  const broken: string[] = []
  let at = ''
  page.on('pageerror', (e) => broken.push(`${at}: ${String(e).slice(0, 200)}`))
  for (const vp of [VIEWPORTS[0], VIEWPORTS[3]]) {
    await page.setViewportSize({ width: vp.width, height: vp.height })
    for (const r of ROUTES) {
      at = `${vp.name} ${r}`
      await page.goto(r)
      await page.waitForLoadState('networkidle').catch(() => undefined)
      if (new URL(page.url()).pathname !== r) broken.push(`${at}: went to ${page.url()}`)
      if ((await page.locator('main').first().innerText().catch(() => '')).trim().length < 10) broken.push(`${at}: empty`)
    }
  }
  expect(broken).toEqual([])
})

// The full look-over, for a person to read (AUDIT=1, see e2e.yml).
for (const role of ['admin', 'cashier'] as Role[]) {
  test(`screens as ${role}`, async ({ page }) => {
    test.skip(!process.env.AUDIT, 'only when asked for')
    test.setTimeout(900_000)
    await signIn(page, role)
    const rows: any[] = []
    for (const vp of VIEWPORTS) {
      if (role === 'cashier' && (vp.name === 'till1024' || vp.name === 'tab800')) continue
      await page.setViewportSize({ width: vp.width, height: vp.height })
      for (const r of (vp.name === 'tab800' ? ['/', '/orders', '/inventory', '/shifts'] : ROUTES)) {
        const w = watch(page, `${role} ${vp.name} ${r}`)
        await page.goto(r)
        await page.waitForLoadState('networkidle').catch(() => undefined)
        await page.waitForTimeout(600)
        const label = `${role}-${vp.name}${r === '/' ? '-sell' : r.replace(/\//g, '-')}`
        await shot(page, label)
        if (vp.name === 'desk1366' && role === 'admin') await shot(page, label + '-full', true)
        const m = await measure(page, vp.name === 'phone390')
        let axe: any = null
        if (vp.name === 'desk1366' && role === 'admin') {
          try {
            const res = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze()
            axe = res.violations.map((v) => ({ id: v.id, impact: v.impact, n: v.nodes.length, help: v.help, sample: v.nodes[0]?.target?.join(' ') }))
          } catch (e) { axe = String(e) }
        }
        rows.push({ role, vp: vp.name, route: r, errors: [...w.errs], ...m, axe })
        w.flush()
      }
      // Settings sub-sections: click through every tab-like control and screenshot.
      if (role === 'admin' && (vp.name === 'desk1366' || vp.name === 'phone390')) {
        await page.goto('/settings')
        await page.waitForLoadState('networkidle').catch(() => undefined)
        const tabs = page.locator('[role=tab], [role=tablist] button, nav[aria-label*="ettings"] button')
        const n = await tabs.count()
        for (let i = 0; i < Math.min(n, 30); i++) {
          const t = tabs.nth(i)
          const name = ((await t.innerText().catch(() => '')) || `tab${i}`).trim().slice(0, 30)
          if (!(await t.isVisible().catch(() => false))) continue
          await t.click().catch(() => undefined)
          await page.waitForTimeout(500)
          await shot(page, `${role}-${vp.name}-settings-tab-${i}-${name}`)
          rows.push({ role, vp: vp.name, route: `/settings#${name}`, ...(await measure(page, vp.name === 'phone390')) })
        }
      }
    }
    fs.appendFileSync(path.join(OUT, 'screens.jsonl'), rows.map((x) => JSON.stringify(x)).join('\n') + '\n')
  })
}
