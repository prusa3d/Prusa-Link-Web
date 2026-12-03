import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  boxKey,
  commitmentHolds,
  fromBase64,
  keyPair,
  openBox,
  pairingCode,
  toBase64,
  transcript,
} from './prusa-pair';

const hex = (text: string) => Uint8Array.from(Buffer.from(text, 'hex'));
const fill = (length: number, start: number) =>
  Uint8Array.from({ length }, (_, i) => (start + i) & 0xff);

/// The firmware's unit-test vector, PrusaLink context (name "Laptop").
const V = {
  clientPublic:
    '044c6336e3b8b3de771b613a1c7a1734834cd69c1a4f5ffecb240c63bc0ddb1574f6896c5d14ca44e0037791c2300333259a71b901e5258575d107e5b8ac48b424',
  printerPublic:
    '04261efbd3550cf068ef013ed7366ba32f5d6fe557b4b2abce8ade58cba168a55e1788a0b29a56a6abec4084c0c96bd3dcbca6b507f35dbea9e985708479d8bdc9',
  commit: '484025f0778054f732c7fe85d8dcb74c7e199d78164048b7d74291b993aa65db',
  transcript:
    'b0c9c0f0e3350ab53f6931db4621df2d66e61915b3ce699a544a007749d555b8',
  code: '012144',
  boxKey: '6cb714348df166485c634909b4f6b895c302b16bb776870228884b05f9d83d29',
  id: '00112233445566778899aabbccddeeff',
  box: 'c2b324d003c6559c152c184c3ad87db02de1b307f98666a80946ec21486bfe9a44d1b5401495d366e4c4b04c3fb082cd3037a32ffac25b5b',
};

describe('PrusaPair1', () => {
  const page = keyPair(fill(32, 0x11));
  const printerKey = hex(V.printerPublic);
  const nC = fill(16, 0x80);
  const nP = fill(16, 0xa0);
  const t = transcript(
    new TextEncoder().encode('Laptop'),
    page.public,
    printerKey,
    nC,
    nP,
  );

  it('matches the firmware test vector', () => {
    expect(page.public).toEqual(hex(V.clientPublic));
    expect(commitmentHolds(hex(V.commit), nP, printerKey, page.public)).toBe(
      true,
    );
    expect(t).toEqual(hex(V.transcript));
    expect(pairingCode(t)).toBe(V.code);
    const key = boxKey(t, page, printerKey);
    expect(key).toEqual(hex(V.boxKey));
    expect(openBox(key, fill(12, 0xc0), V.id, hex(V.box))).toEqual({
      user: 'maker',
      password: 'abcdefghij',
    });
  });

  it('refuses a broken commitment, a foreign box and a key off the curve', () => {
    const commit = hex(V.commit);
    commit[5] = (commit[5] ?? 0) ^ 1;
    expect(commitmentHolds(commit, nP, printerKey, page.public)).toBe(false);
    expect(
      commitmentHolds(hex(V.commit), fill(16, 0), printerKey, page.public),
    ).toBe(false);
    const key = boxKey(t, page, printerKey);
    expect(() =>
      openBox(
        key,
        fill(12, 0xc0),
        'ffffffffffffffffffffffffffffffff',
        hex(V.box),
      ),
    ).toThrow();
    const offCurve = printerKey.slice();
    offCurve[64] = (offCurve[64] ?? 0) ^ 1;
    expect(() => boxKey(t, page, offCurve)).toThrow();
  });

  it('agrees with node:crypto on random keys', () => {
    for (let i = 0; i < 5; i++) {
      const mine = keyPair();
      const node = crypto.createECDH('prime256v1');
      node.generateKeys();
      const theirs = Uint8Array.from(node.getPublicKey());
      const z = node.computeSecret(mine.public);
      const tr = crypto.randomBytes(32);
      const prk = crypto.createHmac('sha256', tr).update(z).digest();
      const expected = crypto
        .createHmac('sha256', prk)
        .update(Buffer.concat([Buffer.from('PrusaPair1 box'), Buffer.of(1)]))
        .digest();
      expect(boxKey(Uint8Array.from(tr), mine, theirs)).toEqual(
        Uint8Array.from(expected),
      );
    }
  });

  it('round-trips base64', () => {
    const bytes = fill(65, 0xf0);
    expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
  });
});
