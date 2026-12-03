import { open } from '../crypto/chacha20poly1305';
import {
  isPublicKey,
  publicKey,
  secretKey,
  sharedSecret,
} from '../crypto/p256';
import { hmac, sha256 } from '../crypto/sha256';

/// The printer's pairing protocol PrusaPair1 (the firmware's
/// pairing_crypto.hpp): ECDH on P-256, a six-digit code both sides show for
/// the person to compare, and the credentials sealed to the page's key.

export { isPublicKey };

const encoder = new TextEncoder();
const MAGIC = encoder.encode('PrusaPair1');

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

export const toBase64 = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes));

export const fromBase64 = (text: string) =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

export const randomBytes = (length: number) =>
  crypto.getRandomValues(new Uint8Array(length));

export interface KeyPair {
  secret: Uint8Array;
  /// Uncompressed SEC1, 65 B.
  public: Uint8Array;
}

export function keyPair(secret = secretKey()): KeyPair {
  return { secret, public: publicKey(secret) };
}

/// The printer's commitment to its key, made before it saw the page's nonce.
export const commitment = (
  printerNonce: Uint8Array,
  printerKey: Uint8Array,
  pageKey: Uint8Array,
) => hmac(printerNonce, concat(printerKey, pageKey));

export function commitmentHolds(
  commit: Uint8Array,
  printerNonce: Uint8Array,
  printerKey: Uint8Array,
  pageKey: Uint8Array,
): boolean {
  const expected = commitment(printerNonce, printerKey, pageKey);
  if (commit.length !== expected.length) return false;
  let diff = 0;
  for (const [i, b] of expected.entries()) diff |= b ^ (commit[i] ?? 0);
  return diff === 0;
}

/// PrusaLink's context: client 0, no host, port, TLS or CA.
export function transcript(
  name: Uint8Array,
  pageKey: Uint8Array,
  printerKey: Uint8Array,
  pageNonce: Uint8Array,
  printerNonce: Uint8Array,
): Uint8Array {
  return sha256(
    concat(
      MAGIC,
      Uint8Array.of(0, name.length),
      name,
      Uint8Array.of(0, 0, 0, 0, 0),
      pageKey,
      printerKey,
      pageNonce,
      printerNonce,
    ),
  );
}

/// Six digits, as the printer shows them.
export function pairingCode(t: Uint8Array): string {
  const n = new DataView(t.buffer, t.byteOffset).getUint32(0) % 1_000_000;
  return String(n).padStart(6, '0');
}

export function boxKey(
  t: Uint8Array,
  page: KeyPair,
  printerKey: Uint8Array,
): Uint8Array {
  // Throws on a key that is not a point of the curve.
  const prk = hmac(t, sharedSecret(page.secret, printerKey));
  return hmac(prk, concat(encoder.encode('PrusaPair1 box'), Uint8Array.of(1)));
}

/// The printer's credentials. Throws when the box was not sealed with `key`
/// for this request.
export function openBox(
  key: Uint8Array,
  iv: Uint8Array,
  id: string,
  box: Uint8Array,
): { user: string; password: string } {
  const plain = open(key, iv, encoder.encode(id), box);
  return JSON.parse(new TextDecoder().decode(plain)) as {
    user: string;
    password: string;
  };
}
