import { describe, expect, it } from 'vitest';
import { classifyKra } from '../../supabase/functions/etims/payload';

describe('classifyKra', () => {
  it('accepts every success spelling KRA builds use', () => {
    for (const code of ['000', '00', '0000', '001', ' 000 ']) {
      expect(classifyKra(200, code)).toEqual({ ok: true, duplicate: false, retry: false });
    }
  });

  it('treats 994 with a signature as signed', () => {
    expect(classifyKra(200, '994', { rcptSign: 'ABCD1234' })).toEqual({ ok: true, duplicate: true, retry: false });
  });

  it('treats 994 without a signature as a duplicate to reconcile, never a retry', () => {
    expect(classifyKra(200, '994', {})).toEqual({ ok: false, duplicate: true, retry: false });
    expect(classifyKra(200, '994', null)).toEqual({ ok: false, duplicate: true, retry: false });
    expect(classifyKra(200, 994)).toEqual({ ok: false, duplicate: true, retry: false });
  });

  it('retries transport and unknown answers', () => {
    expect(classifyKra(200, '891').retry).toBe(true);
    expect(classifyKra(200, '999').retry).toBe(true);
    expect(classifyKra(200, '').retry).toBe(true);
    expect(classifyKra(502, '910').retry).toBe(true);
  });

  it('does not retry validation refusals', () => {
    expect(classifyKra(200, '910')).toEqual({ ok: false, duplicate: false, retry: false });
    expect(classifyKra(200, '0001')).toEqual({ ok: false, duplicate: false, retry: false });
  });
});
