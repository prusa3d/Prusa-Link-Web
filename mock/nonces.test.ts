import { describe, expect, it } from 'vitest';

import { MockNonces } from './nonces.ts';

describe('mock digest nonces', () => {
  it('takes each nc of a known nonce once', () => {
    const nonces = new MockNonces();
    const nonce = nonces.issue();
    expect(nonces.use(nonce, 1)).toBe(true);
    expect(nonces.use(nonce, 1)).toBe(false);
    expect(nonces.use(nonce, 3)).toBe(true);
    expect(nonces.use(nonce, 2)).toBe(true);
    expect(nonces.use('0000000000000000', 1)).toBe(false);
  });

  it('replaces a nonce not used yet first', () => {
    const nonces = new MockNonces();
    const used = nonces.issue();
    expect(nonces.use(used, 1)).toBe(true);
    const unused = nonces.issue();
    nonces.issue();
    nonces.issue();
    nonces.issue();
    expect(nonces.use(unused, 1)).toBe(false);
    expect(nonces.use(used, 2)).toBe(true);
  });

  it('with all of them used, replaces the least recently used', () => {
    const nonces = new MockNonces();
    const issued = [nonces.issue(), nonces.issue(), nonces.issue()];
    for (const nonce of issued) expect(nonces.use(nonce, 1)).toBe(true);
    const last = nonces.issue();
    expect(nonces.use(last, 1)).toBe(true);
    expect(nonces.use(issued[0] ?? '', 2)).toBe(true);
    nonces.issue();
    expect(nonces.use(issued[1] ?? '', 2)).toBe(false);
    expect(nonces.use(issued[0] ?? '', 3)).toBe(true);
  });
});
