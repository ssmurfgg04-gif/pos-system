// @vitest-environment jsdom
// Help page: first steps for owners, and the message to pass on.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'
;(React as any).actEnvironment = true

const get = vi.fn()
vi.mock('../src/lib/api', async (orig) => ({ ...(await orig<object>()), api: { get: (...a: unknown[]) => get(...a) } }))

import { Help } from '../src/pages/Help'
import { useAuth } from '../src/stores/auth'
import { SHARE_MESSAGE, SITE_URL } from '../src/lib/site'
import { FIRST_STEPS } from '../src/components/FirstSteps'

let root: Root
let host: HTMLDivElement
const show = async (permissions: string[]) => {
  useAuth.setState({ user: { id: 1, username: 'x', permissions } as any })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => { root.render(<Help />) })
}
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent?.includes(label))

beforeEach(() => { get.mockReset() })
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = '' })

describe('First steps', () => {
  test('open for an owner whose shop has no products yet', async () => {
    get.mockResolvedValue([])
    await show(['settings.manage'])
    expect(button('First steps')!.getAttribute('aria-expanded')).toBe('true')
    for (const s of FIRST_STEPS) expect(host.textContent).toContain(s.title)
  })

  test('folded once there are products, and opens on a press', async () => {
    get.mockResolvedValue([{ id: 1 }])
    await show(['settings.manage'])
    expect(button('First steps')!.getAttribute('aria-expanded')).toBe('false')
    act(() => button('First steps')!.click())
    expect(host.textContent).toContain(FIRST_STEPS[0].title)
  })

  test('not shown to a cashier', async () => {
    await show(['pos.sell'])
    expect(button('First steps')).toBeUndefined()
    expect(get).not.toHaveBeenCalled()
  })
})

describe('Tell another shop owner', () => {
  test('copies the message as edited', async () => {
    get.mockResolvedValue([])
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }))
    await show(['pos.sell'])
    await act(async () => { button('Copy message')!.click() })
    expect(writeText).toHaveBeenCalledWith(SHARE_MESSAGE)
    expect(host.querySelector('[role=status]')!.textContent).toContain('Copied')
    vi.unstubAllGlobals()
  })

  test('the message links to the site, with no prices or rewards', () => {
    expect(SHARE_MESSAGE).toContain(SITE_URL)
    expect(SHARE_MESSAGE).not.toMatch(/\bfree\b|\bKES\b|\bKSh\b|reward|discount|\brefer|\u2014/i)
  })
})
