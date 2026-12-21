// @vitest-environment jsdom
// v1.17.2: owner-only actions that the cloud refuses open the Owner
// password dialog, get the owner pass and are tried once more.
import { describe, expect, test, vi, beforeEach } from 'vitest'

const ask = vi.fn()
vi.mock('../stores/dialogs', () => ({ askOwnerLogin: (...a: any[]) => ask(...a) }))

import { api, OWNER_CANCELLED_TEXT, OWNER_SETUP_TEXT } from './api'
import './ownerApproval'

type Call = { method: string; path: string; body: any }
let calls: Call[] = []
let routes: Record<string, (body: any, n: number) => { status: number; json: any }> = {}

function reply(status: number, json: any) {
  return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } })
}

beforeEach(() => {
  calls = []
  routes = {}
  ask.mockReset()
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '')
    if (path.startsWith('/api/v1/health')) return reply(200, { ok: true })
    const method = init?.method || 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method, path, body })
    const n = calls.filter((c) => c.path === path).length
    const r = routes[`${method} ${path}`]
    if (!r) return reply(404, { error: 'no route' })
    const { status, json } = r(body, n)
    return reply(status, json)
  }))
})

const gate = { status: 403, json: { error: 'Only the shop owner can do this.', code: 'owner_approval_required', ownerSetupNeeded: false } }

describe('owner password dialog', () => {
  test('asks, gets the owner pass, retries the action once', async () => {
    routes['POST /api/v1/team-sync/invites'] = (_b, n) => (n === 1 ? gate : { status: 200, json: { data: { token: 'abc' } } })
    routes['POST /api/v1/team-sync/owner-approval'] = () => ({ status: 200, json: { data: { owner: 'owner' } } })
    ask.mockResolvedValueOnce({ username: 'owner', password: 'pw' })
    const out = await api.post<{ token: string }>('/api/v1/team-sync/invites', { roleName: 'Cashier' })
    expect(out.token).toBe('abc')
    expect(ask).toHaveBeenCalledTimes(1)
    expect(calls.map((c) => c.path)).toEqual(['/api/v1/team-sync/invites', '/api/v1/team-sync/owner-approval', '/api/v1/team-sync/invites'])
    expect(calls[1].body).toEqual({ username: 'owner', password: 'pw' })
  })

  test('a wrong password shows the message and asks again', async () => {
    routes['POST /api/v1/team-sync/approve'] = (_b, n) => (n === 1 ? gate : { status: 200, json: { data: { saved: true } } })
    routes['POST /api/v1/team-sync/owner-approval'] = (b) =>
      b.password === 'right' ? { status: 200, json: { data: {} } } : { status: 422, json: { error: 'those owner credentials were not recognized for this store' } }
    ask.mockResolvedValueOnce({ username: 'owner', password: 'wrong' }).mockResolvedValueOnce({ username: 'owner', password: 'right' })
    await api.post('/api/v1/team-sync/approve', { deviceId: 'd1' })
    expect(ask).toHaveBeenCalledTimes(2)
    expect(ask.mock.calls[1][0].error).toMatch(/not recognized/i)
    expect(ask.mock.calls[1][0].initialUsername).toBe('owner')
  })

  test('cancel stops with a plain message, no retry', async () => {
    routes['PUT /api/v1/payments/profile'] = () => gate
    ask.mockResolvedValueOnce(null)
    await expect(api.put('/api/v1/payments/profile', {})).rejects.toThrow(OWNER_CANCELLED_TEXT)
    expect(calls.filter((c) => c.path === '/api/v1/payments/profile').length).toBe(1)
  })

  test('no owner login yet: points to Owner checks, no dialog', async () => {
    routes['POST /api/v1/etims/connect'] = () => ({ status: 403, json: { ...gate.json, ownerSetupNeeded: true } })
    await expect(api.post('/api/v1/etims/connect', {})).rejects.toThrow(OWNER_SETUP_TEXT)
    expect(ask).not.toHaveBeenCalled()
  })

  test('still refused after the pass: no second dialog, no loop', async () => {
    routes['POST /api/v1/team-sync/remove'] = () => gate
    routes['POST /api/v1/team-sync/owner-approval'] = () => ({ status: 200, json: { data: {} } })
    ask.mockResolvedValue({ username: 'owner', password: 'pw' })
    await expect(api.post('/api/v1/team-sync/remove', { deviceId: 'x' })).rejects.toThrow()
    expect(ask).toHaveBeenCalledTimes(1)
    expect(calls.filter((c) => c.path === '/api/v1/team-sync/remove').length).toBe(2)
  })
})
