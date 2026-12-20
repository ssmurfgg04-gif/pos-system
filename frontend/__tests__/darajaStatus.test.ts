// @vitest-environment jsdom
// Item 2 (v1.15): typed M-Pesa codes checked with Safaricom's Transaction
// Status API. The cloud module is plain TypeScript, so its rules are tested
// here; the settings words and the demo route are tested beside it.
import { beforeEach, describe, expect, it } from 'vitest'
import {
  askStatus, cleanReceipt, clearDarajaTokens, darajaBase, darajaCents, darajaTime, maskParty,
  parseStatusResult, statusQueryBody, type DarajaKeys,
} from '../../supabase/functions/_shared/daraja_status'
import { describeSafaricomCheck, type SafaricomCheck } from '../src/components/SafaricomCheckPanel'
import { demoRequest, resetDemo } from '../src/demo/backend'

const keys: DarajaKeys = {
  consumer_key: 'ck', consumer_secret: 'cs', shortcode: '600000', identifier_type: 4,
  initiator: 'apiop', security_credential: 'ENC==', environment: 'sandbox',
}

const result = (code: number | string, desc: string, params: Array<{ Key: string; Value: unknown }> = []) => ({
  Result: {
    ResultType: 0, ResultCode: code, ResultDesc: desc, OriginatorConversationID: 'orig-1', ConversationID: 'AG_1',
    TransactionID: 'QAB1C2D3E4', ResultParameters: { ResultParameter: params },
  },
})

describe('Safaricom answers', () => {
  it('reads a paid code', () => {
    const v = parseStatusResult(result(0, 'The service request is processed successfully.', [
      { Key: 'ReceiptNo', Value: 'QAB1C2D3E4' },
      { Key: 'Amount', Value: 600 },
      { Key: 'FinalisedTime', Value: 20261218142233 },
      { Key: 'TransactionStatus', Value: 'Completed' },
      { Key: 'DebitPartyName', Value: '254722000344 - JANE DOE' },
      { Key: 'CreditPartyName', Value: '600000 - SHOP' },
    ]))!
    expect(v.state).toBe('done')
    expect(v.amountCents).toBe(60000)
    expect(v.finalisedAt).toBe('2026-12-18T11:22:33.000Z')
    expect(v.txnStatus).toBe('Completed')
    expect(v.debitParty).toBe('2547*****344 - JANE DOE')
    expect(v.receipt).toBe('QAB1C2D3E4')
  })
  it('flags only clear "no such payment" answers', () => {
    expect(parseStatusResult(result(2001, 'The transaction receipt number does not exist.'))!.state).toBe('not_found')
    expect(parseStatusResult(result('R000002', 'Transaction not found'))!.state).toBe('not_found')
    expect(parseStatusResult(result(2001, 'The initiator information is invalid.'))!.state).toBe('failed')
    expect(parseStatusResult(result(0, 'ok'), true)!.state).toBe('failed')
  })
  it('ignores anything that is not an answer', () => {
    expect(parseStatusResult(null)).toBeNull()
    expect(parseStatusResult({ Result: { ResultCode: 0 } })).toBeNull()
  })
  it('reads Safaricom times and amounts carefully', () => {
    expect(darajaTime('20260101000000')).toBe('2025-12-31T21:00:00.000Z')
    expect(darajaTime('2026131200000')).toBe('')
    expect(darajaTime('20261340000000')).toBe('')
    expect(darajaCents('1,250.50')).toBe(125050)
    expect(darajaCents('12.345')).toBe(0)
    expect(darajaCents(-5)).toBe(0)
    expect(maskParty('0722000344')).toBe('0722***344')
  })
  it('builds the request Daraja expects', () => {
    const b = statusQueryBody(keys, 'QAB1C2D3E4', 'https://x/r?kind=result', 'https://x/r?kind=timeout')
    expect(b).toMatchObject({ CommandID: 'TransactionStatusQuery', PartyA: '600000', IdentifierType: '4', TransactionID: 'QAB1C2D3E4' })
    expect(statusQueryBody({ ...keys, identifier_type: 2 }, 'QAB1C2D3E4', '', '').IdentifierType).toBe('2')
    expect(darajaBase('sandbox')).toBe('https://sandbox.safaricom.co.ke')
    expect(darajaBase('production')).toBe('https://api.safaricom.co.ke')
    expect(cleanReceipt(' qab1c2d3e4 ')).toBe('QAB1C2D3E4')
    expect(cleanReceipt('QAB1C2')).toBe('')
  })
})

const res = (body: unknown, status = 200) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response

describe('asking Safaricom', () => {
  beforeEach(() => clearDarajaTokens())
  it('signs in once, retries once after a 401, and returns the ids', async () => {
    const calls: string[] = []
    let queries = 0
    const fetcher = (async (url: string) => {
      calls.push(url)
      if (url.includes('/oauth/')) return res({ access_token: 't' + calls.length, expires_in: '3599' })
      queries++
      if (queries === 1) return res({}, 401)
      return res({ OriginatorConversationID: 'o1', ConversationID: 'c1', ResponseCode: '0' })
    }) as unknown as typeof fetch
    const r = await askStatus(keys, 'QAB1C2D3E4', 'r', 't', fetcher)
    expect(r).toEqual({ ok: true, originatorId: 'o1', conversationId: 'c1' })
    expect(calls.filter((c) => c.includes('/oauth/'))).toHaveLength(2)
    const again = await askStatus(keys, 'QAB1C2D3E4', 'r', 't', fetcher)
    expect(again.ok).toBe(true)
    expect(calls.filter((c) => c.includes('/oauth/'))).toHaveLength(2) // token reused
  })
  it('passes on why Safaricom refused', async () => {
    const fetcher = (async (url: string) => url.includes('/oauth/')
      ? res({ access_token: 't' })
      : res({ errorMessage: 'Invalid Initiator' }, 400)) as unknown as typeof fetch
    const r = await askStatus(keys, 'QAB1C2D3E4', 'r', 't', fetcher)
    expect(r).toEqual({ ok: false, error: 'Safaricom refused the check: Invalid Initiator' })
  })
  it('says so when the keys are wrong', async () => {
    const fetcher = (async () => res({}, 400)) as unknown as typeof fetch
    expect((await askStatus(keys, 'QAB1C2D3E4', 'r', 't', fetcher)).ok).toBe(false)
  })
})

describe('Safaricom check settings', () => {
  const base: SafaricomCheck = {
    linked: true, enabled: true, environment: 'production', shortcode: '600000', identifierType: 4,
    initiator: 'apiop', hasKeys: true, hasCredential: true, waiting: 0, lastProblem: '',
  }
  it('describes each state in plain words', () => {
    expect(describeSafaricomCheck({ ...base, linked: false }).label).toBe('Needs LedgerPOS online')
    expect(describeSafaricomCheck({ ...base, enabled: false }).label).toBe('Off')
    expect(describeSafaricomCheck({ ...base, waiting: 2 }).label).toBe('On, 2 waiting')
    expect(describeSafaricomCheck({ ...base, lastProblem: 'Safaricom could not check it' }).tone).toBe('danger')
    expect(describeSafaricomCheck({ ...base, environment: 'sandbox' }).detail).toMatch(/test system/)
  })

  beforeEach(async () => {
    resetDemo()
    localStorage.clear()
    const res = await demoRequest<{ token: string }>('POST', '/api/v1/auth/login', { username: 'admin', password: '0000' })
    localStorage.setItem('pos_token', res.token)
  })
  it('the demo keeps the same rules and never shows secrets', async () => {
    const bad = (b: unknown) => demoRequest('PUT', '/api/v1/payments/code-check', b).then(() => '', (e: Error) => e.message)
    expect(await bad({ enabled: true, shortcode: '12', initiator: 'a' })).toMatch(/till or paybill/)
    expect(await bad({ enabled: true, shortcode: '600000', initiator: '' })).toMatch(/initiator/)
    expect(await bad({ enabled: true, shortcode: '600000', initiator: 'a' })).toMatch(/consumer key/)
    const on = await demoRequest<SafaricomCheck & Record<string, unknown>>('PUT', '/api/v1/payments/code-check', {
      enabled: true, shortcode: '600000', initiator: 'apiop', consumerKey: 'k', consumerSecret: 's', securityCredential: 'c',
    })
    expect(on.enabled).toBe(true)
    expect(JSON.stringify(on)).not.toMatch(/"k"|"s"|"c"/)
    const off = await demoRequest<SafaricomCheck>('PUT', '/api/v1/payments/code-check', { enabled: false })
    expect(off.enabled).toBe(false)
  })
})
