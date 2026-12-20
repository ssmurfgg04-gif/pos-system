// @vitest-environment jsdom
// RowMenu: the one "More" button per table row. Opens a role=menu of
// role=menuitem buttons; Escape and a click outside close it.
import { describe, expect, test, vi, afterEach } from 'vitest'
import React, { act } from 'react'
import { createRoot, Root } from 'react-dom/client'
;(React as any).actEnvironment = true

import { RowMenu, DateField } from '../src/components/ui'

let root: Root | null = null
let host: HTMLDivElement
function mount(el: React.ReactElement) {
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  act(() => { root!.render(el) })
}
afterEach(() => {
  if (root) act(() => root!.unmount())
  root = null
  document.body.innerHTML = ''
})

describe('RowMenu', () => {
  test('opens a menu, runs an item and closes', () => {
    const edit = vi.fn()
    const pin = vi.fn()
    mount(<RowMenu ariaLabel="More actions for Asha" items={[{ label: 'Edit', onSelect: edit }, false, { label: 'Set PIN', onSelect: pin }]} />)
    const btn = host.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement
    expect(btn).toBeTruthy()
    expect(btn.getAttribute('aria-label')).toBe('More actions for Asha')
    expect(btn.getAttribute('aria-expanded')).toBe('false')
    expect(document.querySelector('[role="menu"]')).toBeNull()

    act(() => { btn.click() })
    const menu = document.querySelector('[role="menu"]') as HTMLElement
    expect(menu).toBeTruthy()
    expect(btn.getAttribute('aria-expanded')).toBe('true')
    const items = [...menu.querySelectorAll('[role="menuitem"]')] as HTMLButtonElement[]
    expect(items.map((i) => i.textContent)).toEqual(['Edit', 'Set PIN'])
    // First item takes focus so the keyboard can walk the menu.
    expect(document.activeElement).toBe(items[0])

    act(() => { items[1].click() })
    expect(pin).toHaveBeenCalledTimes(1)
    expect(edit).not.toHaveBeenCalled()
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })

  test('Escape and a click outside close it', () => {
    mount(<div><RowMenu items={[{ label: 'Ledger', onSelect: () => undefined }]} /><p id="out">outside</p></div>)
    const btn = host.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement
    act(() => { btn.click() })
    expect(document.querySelector('[role="menu"]')).toBeTruthy()
    act(() => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(document.querySelector('[role="menu"]')).toBeNull()
    expect(document.activeElement).toBe(btn)

    act(() => { btn.click() })
    expect(document.querySelector('[role="menu"]')).toBeTruthy()
    act(() => { host.querySelector('#out')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) })
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })

  test('renders nothing when every item is hidden', () => {
    mount(<RowMenu items={[false, null]} />)
    expect(host.querySelector('button')).toBeNull()
  })
})

describe('DateField', () => {
  test('shows the picked day as dd/mm/yyyy and keeps the ISO value', () => {
    const onChange = vi.fn()
    mount(<DateField label="From date" placeholder="From" value="2026-12-20" onChange={onChange} />)
    const input = host.querySelector('input[aria-label="From date"]') as HTMLInputElement
    expect(input.value).toBe('2026-12-20')
    expect(host.textContent).toContain('20/12/2026')
    expect(host.textContent).not.toContain('12/20/2026')
  })

  test('shows the placeholder when empty', () => {
    mount(<DateField label="To date" placeholder="To" value="" onChange={() => undefined} />)
    expect(host.textContent).toContain('To')
    expect(host.querySelector('button')!.getAttribute('aria-label')).toBe('To date: not set')
  })
})
