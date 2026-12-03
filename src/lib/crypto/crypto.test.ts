import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { p256 } from '@noble/curves/nist.js';
import { hmac as nobleHmac } from '@noble/hashes/hmac.js';
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { open } from './chacha20poly1305';
import { isPublicKey, publicKey, secretKey, sharedSecret } from './p256';
import { hmac, sha256 } from './sha256';

// The page's compact crypto against node:crypto (OpenSSL) and the audited
// @noble libraries.

const bytes = (length: number) => Uint8Array.from(crypto.randomBytes(length));

describe('sha256 and hmac', () => {
  it('match node:crypto and noble at every padding boundary', () => {
    for (const length of [0, 1, 3, 54, 55, 56, 63, 64, 65, 119, 120, 1000]) {
      const data = bytes(length);
      const expected = crypto.createHash('sha256').update(data).digest();
      expect(sha256(data)).toEqual(Uint8Array.from(expected));
      expect(sha256(data)).toEqual(nobleSha256(data));
      for (const keyLength of [0, 16, 32, 64, 65, 100]) {
        const key = bytes(keyLength);
        expect(hmac(key, data)).toEqual(
          Uint8Array.from(
            crypto.createHmac('sha256', key).update(data).digest(),
          ),
        );
        expect(hmac(key, data)).toEqual(nobleHmac(nobleSha256, key, data));
      }
    }
  });
});

describe('p256', () => {
  it('agrees with node:crypto and noble', () => {
    for (let i = 0; i < 8; i++) {
      const mine = secretKey();
      expect(publicKey(mine)).toEqual(p256.getPublicKey(mine, false));
      const node = crypto.createECDH('prime256v1');
      node.generateKeys();
      const theirs = Uint8Array.from(node.getPublicKey());
      expect(sharedSecret(mine, theirs)).toEqual(
        Uint8Array.from(node.computeSecret(publicKey(mine))),
      );
      expect(sharedSecret(mine, theirs)).toEqual(
        p256.getSharedSecret(mine, theirs).subarray(1),
      );
    }
  });

  it('refuses keys that are not points of the curve', () => {
    const good = p256.getPublicKey(p256.utils.randomSecretKey(), false);
    expect(isPublicKey(good)).toBe(true);
    const offCurve = good.slice();
    offCurve[64] = (offCurve[64] ?? 0) ^ 1;
    const compressed = p256.getPublicKey(p256.utils.randomSecretKey(), true);
    const tooBig = new Uint8Array(65).fill(0xff);
    tooBig[0] = 4;
    for (const bad of [offCurve, compressed, tooBig, new Uint8Array(65)]) {
      expect(isPublicKey(bad)).toBe(false);
      expect(() => sharedSecret(secretKey(), bad)).toThrow();
    }
  });
});

describe('chacha20poly1305 open', () => {
  it('opens what node:crypto and noble seal, of any length', () => {
    for (const length of [0, 1, 15, 16, 17, 63, 64, 65, 200]) {
      const key = bytes(32);
      const nonce = bytes(12);
      const aad = bytes(length % 40);
      const plain = bytes(length);
      const cipher = crypto.createCipheriv('chacha20-poly1305', key, nonce, {
        authTagLength: 16,
      });
      cipher.setAAD(aad, { plaintextLength: length });
      const box = Uint8Array.from(
        Buffer.concat([
          cipher.update(plain),
          cipher.final(),
          cipher.getAuthTag(),
        ]),
      );
      expect(open(key, nonce, aad, box)).toEqual(plain);
      expect(
        open(key, nonce, aad, chacha20poly1305(key, nonce, aad).encrypt(plain)),
      ).toEqual(plain);
    }
  });

  it('refuses a box with any byte changed, another nonce or other aad', () => {
    const key = bytes(32);
    const nonce = bytes(12);
    const aad = bytes(32);
    const box = chacha20poly1305(key, nonce, aad).encrypt(bytes(40));
    for (let i = 0; i < box.length; i += 7) {
      const bad = box.slice();
      bad[i] = (bad[i] ?? 0) ^ 0x80;
      expect(() => open(key, nonce, aad, bad)).toThrow();
    }
    expect(() => open(key, bytes(12), aad, box)).toThrow();
    expect(() => open(key, nonce, bytes(32), box)).toThrow();
    expect(() => open(key, nonce, aad, box.subarray(0, 10))).toThrow();
  });
});
