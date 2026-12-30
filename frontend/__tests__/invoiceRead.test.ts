// v1.19: the cloud side of reading an invoice photo (supabase/functions/
// _shared/invoice_read.ts) with a stand-in for the reading model.
import { describe, expect, it, vi } from 'vitest'
import { buildRequest, checkPages, DEFAULT_MODEL, imageType, readInvoice, SCHEMA } from '../../supabase/functions/_shared/invoice_read'

const jpg = '/9j/4AAQ'
const pages = [{ media_type: 'image/jpeg', data: jpg }]
const line = { description: 'Sugar', barcode: '', qty: 1, pack_size: null, unit_price: 10, line_total: 10, vat_percent: null, unsure: false }
const answer = (body: unknown, stop = 'end_turn') => ({
  stop_reason: stop, usage: { input_tokens: 100, output_tokens: 10 },
  content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: typeof body === 'string' ? body : JSON.stringify(body) }],
})
const good = { is_invoice: true, supplier_name: 'M', lines: [line] }
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => undefined)

describe('photos', () => {
  it('goes by the bytes, not the label', () => {
    expect(imageType(jpg)).toBe('image/jpeg')
    expect(imageType(btoa('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp')
    expect(imageType(btoa('RIFF\0\0\0\0WAVEfmt '))).toBe('')
    expect(checkPages([{ media_type: 'image/jpeg', data: btoa('<svg onload=x>') }])).toHaveProperty('error')
    expect(checkPages([{ media_type: 'text/html', data: jpg }])).toEqual({ pages })
  })
  it('refuses none, too many, too big and non-base64', () => {
    for (const bad of [undefined, [], Array(5).fill(pages[0]), [{ data: jpg + 'A'.repeat(3 << 20) }], [{ data: jpg + '"}' }]]) {
      expect(checkPages(bad)).toHaveProperty('error')
    }
  })
})

describe('the request', () => {
  it('sends every page, gives the model no tools and pins the answer to the fields', () => {
    const r = buildRequest([...pages, ...pages], DEFAULT_MODEL) as any
    expect(r.messages[0].content.filter((c: any) => c.type === 'image')).toHaveLength(2)
    expect(r.tools).toBeUndefined()
    expect(r.output_config.format.schema).toBe(SCHEMA)
    expect(r.fallbacks).toBe('default')
    expect((buildRequest(pages, 'claude-haiku-5-5') as any).fallbacks).toBeUndefined()
  })
  it('asks for every field it lists', () => {
    expect([...SCHEMA.required].sort()).toEqual(Object.keys(SCHEMA.properties).sort())
    const l = SCHEMA.properties.lines.items
    expect([...l.required].sort()).toEqual(Object.keys(l.properties).sort())
  })
})

describe('reading', () => {
  it('hands back the lines and what it used', async () => {
    const r = await readInvoice(async () => answer(good), pages)
    expect(r).toMatchObject({ ok: true, invoice: { supplier_name: 'M', lines: [line] }, usage: { input: 100, output: 10 } })
    expect((r as any).invoice.is_invoice).toBeUndefined()
  })
  it('tries once more when the answer never fitted or the service was busy', async () => {
    quiet()
    const seen = [answer('', 'schema_enforcement_failed'), answer(good)]
    expect(await readInvoice(async () => seen.shift(), pages)).toMatchObject({ ok: true, usage: { input: 200, output: 20 } })
    const busy = vi.fn().mockRejectedValueOnce({ status: 529 }).mockResolvedValueOnce(answer(good))
    expect((await readInvoice(busy, pages)).ok).toBe(true)
  })
  it('does not retry a bad key, nor when there is no time left', async () => {
    quiet()
    const badKey = vi.fn().mockRejectedValue({ status: 401 })
    expect(await readInvoice(badKey, pages)).toMatchObject({ ok: false, status: 503 })
    expect(badKey).toHaveBeenCalledTimes(1)
    let t = 0
    const slow = vi.fn(async () => { t += 100_000; throw { status: 500 } })
    expect((await readInvoice(slow, pages, DEFAULT_MODEL, () => t)).ok).toBe(false)
    expect(slow).toHaveBeenCalledTimes(1)
  })
  it('says so plainly when there is nothing to read', async () => {
    quiet()
    for (const a of [answer({ ...good, is_invoice: false }), answer({ ...good, lines: [] }), answer(good, 'refusal'), answer('{"lines":[', 'max_tokens')]) {
      const r = await readInvoice(async () => a, pages)
      expect(r).toMatchObject({ ok: false, status: 422 })
      expect((r as any).error).toMatch(/type the items in/)
    }
  })
})
