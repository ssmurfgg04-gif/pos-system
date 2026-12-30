// @vitest-environment jsdom
// Payment reminders: what the owner sees before anything is sent, and that
// opening or closing a window never sends.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'
;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

const get = vi.fn()
const post = vi.fn()
const put = vi.fn()
const askConfirm = vi.fn()
let perms = ['marketing.send', 'settings.money', 'settings.manage']
vi.mock('../src/lib/api', () => ({
  api: { get: (...a: unknown[]) => get(...a), post: (...a: unknown[]) => post(...a), put: (...a: unknown[]) => put(...a), del: vi.fn() },
}))
vi.mock('../src/stores/auth', () => ({ useAuth: () => ({ can: (p: string) => perms.includes(p) }) }))
vi.mock('../src/stores/dialogs', async (orig) => ({ ...(await orig<object>()), askConfirm: (...a: unknown[]) => askConfirm(...a) }))

import { ReminderModal, ReminderSettingsModal } from '../src/components/DebtReminders'

let box: HTMLDivElement
let root: Root
const tick = (ms = 0) => act(async () => { await new Promise((r) => setTimeout(r, ms)) })
async function mount(el: React.ReactElement) {
  box = document.createElement('div')
  document.body.appendChild(box)
  root = createRoot(box)
  await act(async () => { root.render(el) })
  await tick()
}
const btn = (label: string) => Array.from(box.querySelectorAll('button')).find((b) => b.textContent?.includes(label))!
const click = (el: HTMLElement) => act(async () => { el.click() })

beforeEach(() => { [get, post, put, askConfirm].forEach((f) => f.mockReset()); perms = ['marketing.send', 'settings.money', 'settings.manage'] })
afterEach(() => { act(() => root.unmount()); box.remove() })

const one = {
  customerId: 7, name: 'Wanjiku', phone: '254722111222', phoneOk: true, balanceCents: 120000, oldestDays: 40,
  message: 'Hi Wanjiku, you still have KES 1,200 to pay us.', parts: 1, lastAt: '', off: false, providerSet: true,
  quietNow: false, quietStart: '20:00', quietEnd: '08:00',
}
const preview = { body: 'Hi Wanjiku', parts: 1, due: [{ customerId: 7, name: 'Wanjiku', phone: '254722111222', balanceCents: 120000, oldestDays: 40 }], dueCount: 1, noPhone: 2 }
const setup = {
  config: { message: 'Hi {name}', afterDays: 30, everyDays: 7, maxTimes: 3 }, defaultMessage: 'Hi {name}', auto: 'off', autoNote: '',
  providerSet: true, quietNow: false, quietStart: '20:00', quietEnd: '08:00', preview, recent: [],
}

describe('Send reminder window', () => {
  const open = () => mount(React.createElement(ReminderModal, { customerId: 7, onClose: vi.fn(), onSent: vi.fn(), onSetup: vi.fn() }))

  test('shows the message first and sends only on the button', async () => {
    get.mockResolvedValue(one)
    post.mockResolvedValue(one)
    await open()
    expect(box.querySelector('textarea')!.value).toBe(one.message)
    expect(post).not.toHaveBeenCalled()
    await click(btn('Send SMS'))
    expect(post).toHaveBeenCalledTimes(1)
    expect(post).toHaveBeenCalledWith('/api/v1/customers/7/reminder', { message: one.message })
  })

  test.each([
    ['quiet hours', { quietNow: true }, 'You can send after 08:00'],
    ['no mobile number', { phoneOk: false, phone: '' }, 'Save a Kenyan mobile number'],
    ['no SMS account', { providerSet: false }, "can't send SMS yet"],
    ['paid already', { balanceCents: 0 }, 'owes nothing now'],
  ])('%s: says why and will not send', async (_n, over, says) => {
    get.mockResolvedValue({ ...one, ...over })
    await open()
    expect(box.textContent).toContain(says)
    expect(btn('Send SMS').disabled).toBe(true)
  })
})

describe('Payment reminders screen', () => {
  const open = () => mount(React.createElement(ReminderSettingsModal, { onClose: vi.fn(), onSetup: vi.fn() }))
  const box1 = () => box.querySelector<HTMLInputElement>('[data-testid=reminders-auto]')!

  test('automatic starts off; turning it on names who gets a message and can be refused', async () => {
    get.mockResolvedValue(setup)
    post.mockResolvedValue(preview)
    askConfirm.mockResolvedValue(false)
    await open()
    expect(box1().checked).toBe(false)
    expect(box.textContent).toContain("2 more can't get SMS")
    await click(box1())
    await click(btn('Save'))
    expect(askConfirm.mock.calls[0][0].body).toContain('Wanjiku')
    expect(put).not.toHaveBeenCalled()
    askConfirm.mockResolvedValue(true)
    put.mockResolvedValue({ ...setup, auto: 'here' })
    await click(btn('Save'))
    expect(put).toHaveBeenCalledWith('/api/v1/debt-reminders', { ...setup.config, auto: true })
    expect(box.textContent).toContain('This till sends the reminders')
  })

  test('another till sends: saving the message does not move the sending here', async () => {
    get.mockResolvedValue({ ...setup, auto: 'elsewhere' })
    put.mockResolvedValue({ ...setup, auto: 'elsewhere' })
    await open()
    expect(box.textContent).toContain('Another till in your shop sends them')
    await click(btn('Save'))
    expect(put).toHaveBeenCalledWith('/api/v1/debt-reminders', setup.config)
    expect(askConfirm).not.toHaveBeenCalled()
  })

  test('held up: the owner sees why; a non-owner can look but not change', async () => {
    perms = ['marketing.send']
    get.mockResolvedValue({ ...setup, auto: 'here', autoNote: 'your SMS account has run out of credit' })
    await open()
    expect(box.textContent).toContain('run out of credit')
    expect(btn('Save')).toBeUndefined()
    expect(box.querySelector('fieldset')!.disabled).toBe(true)
  })
})
