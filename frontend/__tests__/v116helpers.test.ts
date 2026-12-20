import { describe, expect, test } from 'vitest'
import { canRecheck, isOnTab, methodLabel, orderPill, owesLine, paymentSummary, voidBlockReason } from '../src/lib/orderview'
import { firstName, initials, shopName, signInGreeting } from '../src/lib/brand'
import { deniedMessage, pageForPerm } from '../src/lib/permissions'
import { fmtDayNum } from '../src/lib/when'

const pay = (method: string, status = 'COMPLETED') => ({ method, status }) as any

describe('order view helpers', () => {
  test('a split sale lists every completed leg once', () => {
    expect(paymentSummary([pay('cash'), pay('mpesa')])).toBe('Cash + M-Pesa')
    expect(paymentSummary([pay('mpesa', 'FAILED'), pay('cash'), pay('mpesa')])).toBe('Cash + M-Pesa')
    expect(paymentSummary([pay('cash'), pay('cash')])).toBe('Cash')
    expect(paymentSummary([pay('mpesa', 'PENDING')])).toBe('M-Pesa')
    expect(paymentSummary([])).toBe('-')
    expect(methodLabel('weird')).toBe('-')
  })

  test('a flagged sale is amber, not green', () => {
    expect(orderPill({ status: 'PAID', discrepancy: true, payments: [] })).toEqual({ status: 'review', label: 'Paid, check amount' })
    expect(orderPill({ status: 'PAID', discrepancy: false, payments: [] })).toEqual({ status: 'paid' })
    expect(orderPill({ status: 'VOIDED', discrepancy: true, payments: [] })).toEqual({ status: 'void' })
  })

  test('a pay-later sale reads On tab, names who owes and has no Check payment', () => {
    const o = { status: 'PENDING' as const, discrepancy: false, payments: [pay('account', 'PENDING')], customerName: 'Wanjiku Kamau' }
    expect(isOnTab(o)).toBe(true)
    expect(orderPill(o)).toEqual({ status: 'info', label: 'On tab' })
    expect(owesLine(o)).toBe('Wanjiku Kamau owes')
    expect(owesLine({ ...o, customerName: '' })).toBe('')
    expect(canRecheck(o)).toBe(false)
    expect(canRecheck({ status: 'PENDING', payments: [pay('mpesa', 'PENDING')] })).toBe(true)
    expect(canRecheck({ status: 'PAID', payments: [pay('mpesa')] })).toBe(false)
    expect(canRecheck({ status: 'PENDING', payments: [pay('cash', 'PENDING')] })).toBe(false)
  })

  test('void is blocked after a return or once voided', () => {
    expect(voidBlockReason({ status: 'PAID' }, false)).toBe('')
    expect(voidBlockReason({ status: 'PAID' }, true)).toMatch(/has a return/)
    expect(voidBlockReason({ status: 'VOIDED' }, false)).toMatch(/already voided/)
  })
})

describe('brand helpers', () => {
  test('install defaults are not shown as the shop name', () => {
    expect(shopName({ store_name: 'My Store' })).toBe('')
    expect(shopName({ store_name: ' Point of Sale ' })).toBe('')
    expect(shopName({ store_name: 'Mama Njeri Duka' })).toBe('Mama Njeri Duka')
    expect(shopName(null)).toBe('')
  })

  test('names for the phone header', () => {
    expect(firstName('Wanjiku Kamau')).toBe('Wanjiku')
    expect(firstName('')).toBe('')
    expect(initials('Wanjiku Kamau')).toBe('WK')
    expect(initials('admin')).toBe('AD')
    expect(initials('')).toBe('')
  })

  test('first sign-in on a till says Welcome, later ones Welcome back', () => {
    const mem = new Map<string, string>()
    const kv = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v) } }
    expect(signInGreeting({ id: 1 }, kv)).toBe('Welcome')
    expect(signInGreeting({ id: 1 }, kv)).toBe('Welcome back')
    expect(signInGreeting({ id: 2 }, kv)).toBe('Welcome')
    expect(signInGreeting({ id: 1, shopId: 'b2' }, kv)).toBe('Welcome')
    // Still on the seeded password: always a first visit.
    expect(signInGreeting({ id: 1, mustRotate: true }, kv)).toBe('Welcome')
    // No storage: never claims "back".
    expect(signInGreeting({ id: 9 }, null)).toBe('Welcome')
  })
})

describe('permission pages', () => {
  test('keys map to plain page names', () => {
    expect(pageForPerm('settings.manage')).toBe('Settings')
    expect(pageForPerm('users.manage')).toBe('People')
    expect(deniedMessage('settings.manage')).toBe('Only the shop owner or a manager can open Settings. Ask them to give your role access in People.')
    expect(deniedMessage('made.up')).not.toContain('made.up')
  })
})

describe('day-first dates', () => {
  test('picker values read dd/mm/yyyy without a UTC shift', () => {
    expect(fmtDayNum('2026-12-20')).toBe('20/12/2026')
    expect(fmtDayNum('2026-01-05')).toBe('05/01/2026')
    expect(fmtDayNum('')).toBe('')
    expect(fmtDayNum(new Date(2026, 11, 20, 23, 30))).toBe('20/12/2026')
    expect(fmtDayNum('garbage', '-')).toBe('-')
  })
})
