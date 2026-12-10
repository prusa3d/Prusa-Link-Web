import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  digestAuthorization,
  digestChallenge,
  digestSecret,
  md5,
  newCnonce,
} from './digest';

const nodeMd5 = (text: string) => createHash('md5').update(text).digest('hex');

describe('md5', () => {
  it.each([
    '',
    'a',
    'abc',
    'message digest',
    'ž'.repeat(40),
    'x'.repeat(55),
    'x'.repeat(56),
    'x'.repeat(64),
    'x'.repeat(1000),
  ])('matches node for %j', (text) => {
    expect(md5(text)).toBe(nodeMd5(text));
  });
});

describe('digest', () => {
  it('signs a request the way the firmware checks it', () => {
    const secret = digestSecret('pass');
    expect(secret).toBe(nodeMd5('maker:Printer API:pass'));
    const header = digestAuthorization(
      secret,
      '00ab00cd00001234',
      'GET',
      '/api/v1/status',
      2,
      'cafe',
    );
    const response = nodeMd5(
      `${secret}:00ab00cd00001234:00000002:cafe:auth:${nodeMd5('GET:/api/v1/status')}`,
    );
    expect(header).toContain(`response="${response}"`);
    expect(header).toContain('nonce="00ab00cd00001234"');
  });

  it('signs with qop=auth as in the RFC 2617 example', () => {
    // HA1 straight from the RFC: USER and REALM are fixed constants.
    const secret = nodeMd5('Mufasa:testrealm@host.com:Circle Of Life');
    const header = digestAuthorization(
      secret,
      'dcd98b7102dd2f0e8b11d0f600bfb0c093',
      'GET',
      '/dir/index.html',
      1,
      '0a4f113b',
    );
    expect(header).toContain('response="6629fae49393a05397450978507c4ef1"');
    expect(header).toContain('qop=auth, nc=00000001, cnonce="0a4f113b"');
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
    expect(digestChallenge('ApiKey realm="Printer API"')).toBeUndefined();
    expect(digestChallenge(null)).toBeUndefined();
  });
});
