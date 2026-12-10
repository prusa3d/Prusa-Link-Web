import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  digestAuthorization,
  digestChallenge,
  digestSecret,
  newCnonce,
  sha256Hex,
} from './digest';

const nodeSha256 = (text: string) =>
  createHash('sha256').update(text).digest('hex');

describe('sha256Hex', () => {
  it('encodes the digest as lowercase hex', () => {
    expect(sha256Hex('abc')).toBe(nodeSha256('abc'));
  });
});

describe('digest', () => {
  it('matches the firmware test vector', () => {
    const secret = digestSecret('password');
    expect(secret).toBe(
      '651ec66ef656a248ddd647133f046fc8eabe52027bd53ee0ca5fa2b7e534dd55',
    );
    const header = digestAuthorization(
      secret,
      'aaaaaaaa00000001',
      'GET',
      '/secret.html',
      1,
      '0123456789abcdef',
    );
    expect(header).toContain(
      'response="cb9c27600c959dd63439b19e787f5c6e594f5b74b1ca57623fac7df92fdff05c"',
    );
    expect(header).toContain('nonce="aaaaaaaa00000001"');
    expect(header).toContain(
      'qop=auth, nc=00000001, cnonce="0123456789abcdef"',
    );
  });

  it('writes nc as 8 lowercase hex digits', () => {
    const header = digestAuthorization('x', 'n', 'GET', '/', 0xabc, 'c');
    expect(header).toContain('nc=00000abc,');
  });

  it('makes a new 16 hex digit cnonce every time', () => {
    const [a, b] = [newCnonce(), newCnonce()];
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(b).not.toBe(a);
  });

  it('reads the firmware challenge', () => {
    expect(
      digestChallenge(
        'Digest realm="Printer API", nonce="00ab00cd00001234", stale=true',
      ),
    ).toEqual({ nonce: '00ab00cd00001234', stale: true });
    expect(
      digestChallenge(
        'Digest realm="Printer API", qop="auth", nonce="00ab00cd00001234", stale=false',
      ),
    ).toEqual({ nonce: '00ab00cd00001234', stale: false });
    expect(
      digestChallenge(
        'Digest realm="Printer API", qop="auth", algorithm=SHA-256, nonce="00ab00cd00001234", stale=true, ' +
          'Digest realm="Printer API", qop="auth", nonce="00ab00cd00001234", stale=true',
      ),
    ).toEqual({ nonce: '00ab00cd00001234', stale: true });
    expect(digestChallenge('ApiKey realm="Printer API"')).toBeUndefined();
    expect(digestChallenge(null)).toBeUndefined();
  });
});
