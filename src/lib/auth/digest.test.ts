import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  digestAuthorization,
  digestChallenge,
  digestSecret,
  md5,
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
    );
    const response = nodeMd5(
      `${secret}:00ab00cd00001234:${nodeMd5('GET:/api/v1/status')}`,
    );
    expect(header).toContain(`response="${response}"`);
    expect(header).toContain('nonce="00ab00cd00001234"');
  });

  it('reads the firmware challenge', () => {
    expect(
      digestChallenge(
        'Digest realm="Printer API", nonce="00ab00cd00001234", stale=true',
      ),
    ).toEqual({ nonce: '00ab00cd00001234', stale: true });
    expect(
      digestChallenge(
        'Digest realm="Printer API", nonce="00ab00cd00001234", stale=false',
      ),
    ).toEqual({ nonce: '00ab00cd00001234', stale: false });
    expect(digestChallenge('ApiKey realm="Printer API"')).toBeUndefined();
    expect(digestChallenge(null)).toBeUndefined();
  });
});
