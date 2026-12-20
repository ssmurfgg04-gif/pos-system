import { describe, expect, test } from 'vitest'
import { errText, plainError, stripPrefixes } from '../src/lib/errors'

describe('plainError', () => {
  test('void after a return reads as a plain sentence', () => {
    expect(plainError('invalid state transition: this sale already has a return; return the remaining items instead of voiding'))
      .toBe("This sale has a return, so it can't be cancelled. Return the other items instead.")
  })

  test('maps the common server sentinels', () => {
    expect(plainError('invalid state transition: order already voided')).toBe('This sale is already cancelled.')
    expect(plainError('receipt code already recorded: SLK4AB12CD')).toMatch(/already been used/)
    expect(plainError('insufficient stock: Canvas Tote Bag')).toMatch(/enough stock/)
    expect(plainError('insufficient stock: batch-tracked product 4 short by 2000 milli across all lots')).toMatch(/enough stock/)
    expect(plainError('Missing permission: settings.manage')).toBe("Your role doesn't allow this. Ask the shop owner or a manager.")
    expect(plainError('not found')).toMatch(/couldn't be found/)
    expect(plainError('product 12: not found')).toMatch(/couldn't be found/)
    expect(plainError('payment exceeds balance: 30000 against balance 20000')).toBe('That amount is more than what is owed.')
    expect(plainError('overpayment: 30000 against balance 20000')).toBe('That amount is more than what is owed.')
    expect(plainError('invalid state transition')).toMatch(/can no longer be changed/)
    expect(plainError('a shift is already open for this user')).toMatch(/already open/)
    expect(plainError('invalid state transition: customer is inactive')).toMatch(/switched off/)
    expect(plainError('Failed to fetch')).toMatch(/Can't reach the till/)
  })

  test('falls back by stripping Go-style prefix chains', () => {
    expect(plainError('invalid state transition: campaign is ENDED')).toBe('Campaign is ended.')
    expect(plainError('create order: quantity must be positive')).toBe('Quantity must be positive.')
    expect(plainError('the saved supplier invoice is unreadable: refresh from KRA'))
      .toBe('The saved supplier invoice is unreadable: refresh from KRA.')
    expect(stripPrefixes('product 12: batch 3: too old')).toBe('too old')
  })

  test('drops em dashes and keeps finished sentences', () => {
    const out = plainError('something odd — try again')
    expect(out).not.toContain('—')
    expect(out).toBe('Something odd, try again.')
    expect(plainError('Already fine.')).toBe('Already fine.')
  })

  test('empty input uses the fallback', () => {
    expect(plainError('')).toBe('Something went wrong. Try again.')
    expect(plainError(undefined, 'Could not save.')).toBe('Could not save.')
    expect(errText(new Error('order already paid'))).toBe('This sale is already paid.')
    expect(errText(null, 'Nope.')).toBe('Nope.')
    expect(errText('not found')).toMatch(/couldn't be found/)
  })
})
