import { describe, expect, it } from 'vitest';
import { buildImportUpdate, buildPurchase, lastReqDtOf } from '../../supabase/functions/etims/payload';

const base = {
  pchsNo: 7, tin: 'P051234567X', bhfId: '00', decision: 'accept' as const,
  supplierTin: 'P051111111A', supplierBhfId: '00', supplierName: 'Mwangi Wholesalers', supplierInvcNo: 311,
  confirmedAt: '20261218120000', purchaseDate: '20261215', userId: 'cash1', userName: 'cash1',
  lines: [
    { itemCd: 'KE2NTU0000001', itemClsCd: '5020', name: 'Sugar 1kg', qtyUnitCd: 'U', qty: 10, prc: 58, splyAmt: 580, taxTy: 'B' as const, taxblAmt: 580, taxAmt: 80, totAmt: 580 },
    { itemCd: 'KE2NTU0000002', itemClsCd: '5020', name: 'Maize flour', qtyUnitCd: 'U', qty: 3, prc: 0.1, splyAmt: 0.3, taxTy: 'A' as const, taxblAmt: 0.3, taxAmt: 0, totAmt: 0.3 },
  ],
};

describe('buildPurchase', () => {
  it('sums band totals in cents and marks the decision', () => {
    const p = buildPurchase(base);
    expect(p.invcNo).toBe(7);
    expect(p.pchsSttsCd).toBe('02');
    expect(p.taxblAmtB).toBe(580);
    expect(p.taxblAmtA).toBe(0.3);
    expect(p.taxAmtB).toBe(80);
    expect(p.totTaxblAmt).toBe(580.3);
    expect(p.totAmt).toBe(580.3);
    expect(p.totItemCnt).toBe(2);
    expect(p.itemList[1].itemSeq).toBe(2);
    expect(p.spplrInvcNo).toBe(311);
    expect(buildPurchase({ ...base, decision: 'reject' }).pchsSttsCd).toBe('04');
  });

  it('refuses unmatched lines and bad dates', () => {
    expect(() => buildPurchase({ ...base, lines: [{ ...base.lines[0], itemCd: '' }] })).toThrow(/not matched/);
    expect(() => buildPurchase({ ...base, confirmedAt: '2026-12-18' })).toThrow(/dates/);
    expect(() => buildPurchase({ ...base, pchsNo: 0 })).toThrow(/number/);
    expect(() => buildPurchase({ ...base, lines: [] })).toThrow(/no lines/);
  });
});

describe('buildImportUpdate', () => {
  const imp = { tin: 'P051234567X', bhfId: '00', taskCd: '2231943', dclDe: '20261210', itemSeq: 1, hsCd: '8471300000', itemClsCd: '5020', itemCd: 'KE2NTU0000001', userId: 'u', userName: 'u' };
  it('maps accept and reject to KRA import status', () => {
    expect(buildImportUpdate({ ...imp, decision: 'accept' }).imptItemSttsCd).toBe('3');
    expect(buildImportUpdate({ ...imp, decision: 'reject', itemCd: '', itemClsCd: '' }).imptItemSttsCd).toBe('4');
  });
  it('needs a product to accept', () => {
    expect(() => buildImportUpdate({ ...imp, decision: 'accept', itemCd: '' })).toThrow(/product/);
  });
});

describe('lastReqDtOf', () => {
  it('defaults to the start of eTIMS', () => {
    expect(lastReqDtOf('')).toBe('20180101000000');
    expect(lastReqDtOf('20261218120000')).toBe('20261218120000');
    expect(lastReqDtOf('bad')).toBe('20180101000000');
  });
});
