// @vitest-environment jsdom
// v1.15 add-ons: webhook status words, the assistant address, and the demo
// backend's webhook and assistant-token routes (they mirror the server's rules).
import { beforeEach, describe, expect, it } from 'vitest'
import { mcpAddress, webhookState, type Webhook } from '../src/components/AddonsPanel'
import { demoRequest, resetDemo } from '../src/demo/backend'

const hook = (over: Partial<Webhook>): Webhook => ({
  id: 1, url: 'https://a.example/h', events: ['sale.completed'], active: true, createdAt: '',
  lastStatus: '', lastError: '', lastAt: '', pending: 0, ...over,
})

describe('add-on helpers', () => {
  it('describes a webhook in plain words', () => {
    expect(webhookState(hook({ active: false, lastStatus: 'failing' })).label).toBe('Paused')
    expect(webhookState(hook({ lastStatus: 'failing', pending: 3 })).label).toBe('Not reaching it, 3 waiting')
    expect(webhookState(hook({ lastStatus: 'failing' })).tone).toBe('danger')
    expect(webhookState(hook({ lastStatus: 'ok' })).label).toBe('Working')
    expect(webhookState(hook({})).label).toBe('Nothing sent yet')
  })
  it('builds the assistant address from the till address', () => {
    expect(mcpAddress('https://till.local:8080/')).toBe('https://till.local:8080/api/mcp')
    expect(mcpAddress('http://192.168.1.5:8080')).toBe('http://192.168.1.5:8080/api/mcp')
  })
})

describe('demo add-ons', () => {
  beforeEach(async () => {
    resetDemo()
    localStorage.clear()
    const res = await demoRequest<{ token: string }>('POST', '/api/v1/auth/login', { username: 'admin', password: '0000' })
    localStorage.setItem('pos_token', res.token)
  })

  it('keeps the same address and event rules as the till', async () => {
    const bad = async (body: unknown) => demoRequest('POST', '/api/v1/webhooks', body).then(() => '', (e: Error) => e.message)
    expect(await bad({ url: 'ftp://x.example', events: ['sale.completed'] })).toMatch(/https/)
    expect(await bad({ url: 'http://addon.example.com/h', events: ['sale.completed'] })).toMatch(/own network/)
    expect(await bad({ url: 'https://u:p@addon.example.com/h', events: ['sale.completed'] })).toMatch(/full web address/)
    expect(await bad({ url: 'https://addon.example.com/h', events: [] })).toMatch(/at least one event/)
    expect(await bad({ url: 'https://addon.example.com/h', events: ['sale.paid'] })).toMatch(/unknown event/)
  })

  it('adds, pauses, re-keys and removes a webhook; the secret shows once', async () => {
    const w = await demoRequest<Webhook>('POST', '/api/v1/webhooks', { url: 'http://192.168.1.20/hook', events: ['stock.low', 'sale.completed', 'stock.low'] })
    expect(w.secret).toMatch(/^whsec_[0-9a-f]{64}$/)
    expect(w.events).toEqual(['sale.completed', 'stock.low'])
    let list = await demoRequest<Webhook[]>('GET', '/api/v1/webhooks')
    expect(list).toHaveLength(1)
    expect(list[0].secret).toBeUndefined()
    await demoRequest('PUT', `/api/v1/webhooks/${w.id}`, { active: false })
    list = await demoRequest<Webhook[]>('GET', '/api/v1/webhooks')
    expect(list[0].active).toBe(false)
    const fresh = await demoRequest<Webhook>('POST', `/api/v1/webhooks/${w.id}/secret`, {})
    expect(fresh.secret).not.toBe(w.secret)
    expect(await demoRequest('POST', `/api/v1/webhooks/${w.id}/test`, {})).toEqual({ queued: true })
    await demoRequest('DELETE', `/api/v1/webhooks/${w.id}`)
    expect(await demoRequest<Webhook[]>('GET', '/api/v1/webhooks')).toHaveLength(0)
  })

  it('makes and revokes assistant tokens', async () => {
    const err = await demoRequest('POST', '/api/v1/api-tokens', { name: '  ' }).then(() => '', (e: Error) => e.message)
    expect(err).toMatch(/short name/)
    const t = await demoRequest<{ id: number; token?: string; prefix: string }>('POST', '/api/v1/api-tokens', { name: 'Claude on my laptop' })
    expect(t.token).toMatch(/^lpk_/)
    expect(t.token!.startsWith(t.prefix)).toBe(true)
    let list = await demoRequest<{ id: number; token?: string }[]>('GET', '/api/v1/api-tokens')
    expect(list).toHaveLength(1)
    expect(list[0].token).toBeUndefined()
    await demoRequest('DELETE', `/api/v1/api-tokens/${t.id}`)
    list = await demoRequest('GET', '/api/v1/api-tokens')
    expect(list).toHaveLength(0)
  })
})
