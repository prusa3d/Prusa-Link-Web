/// Opening a ChaCha20-Poly1305 box (RFC 8439). The page is served over plain
/// http, which has no crypto.subtle; the tests check this against node:crypto
/// and @noble/ciphers.

const SIGMA = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574];
/// The quarter rounds of a double round: columns, then diagonals.
const ROUNDS = [
  0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15, 0, 5, 10, 15, 1, 6, 11,
  12, 2, 7, 8, 13, 3, 4, 9, 14,
];

const words = (bytes: Uint8Array) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  return Array.from({ length: bytes.length / 4 }, (_, i) =>
    view.getUint32(i * 4, true),
  );
};

function block(key: number[], counter: number, nonce: number[]): Uint8Array {
  const state = Uint32Array.from([...SIGMA, ...key, counter, ...nonce]);
  const x = state.slice();
  const step = (a: number, b: number, d: number, s: number) => {
    x[a] = (x[a] ?? 0) + (x[b] ?? 0);
    const v = (x[d] ?? 0) ^ (x[a] ?? 0);
    x[d] = (v << s) | (v >>> (32 - s));
  };
  for (let i = 0; i < 10; i++)
    for (let q = 0; q < 32; q += 4) {
      const [a = 0, b = 0, c = 0, d = 0] = ROUNDS.slice(q, q + 4);
      step(a, b, d, 16);
      step(c, d, b, 12);
      step(a, b, d, 8);
      step(c, d, b, 7);
    }
  const out = new DataView(new ArrayBuffer(64));
  for (const [i, v] of x.entries())
    out.setUint32(i * 4, v + (state[i] ?? 0), true);
  return new Uint8Array(out.buffer);
}

const littleEndian = (bytes: Uint8Array) =>
  bytes.reduceRight((x, b) => (x << 8n) | BigInt(b), 0n);

function poly1305(key: Uint8Array, message: Uint8Array): Uint8Array {
  const P = 2n ** 130n - 5n;
  const r =
    littleEndian(key.subarray(0, 16)) & 0x0ffffffc0ffffffc0ffffffc0fffffffn;
  let acc = 0n;
  for (let i = 0; i < message.length; i += 16)
    acc =
      ((acc + littleEndian(message.subarray(i, i + 16)) + (1n << 128n)) * r) %
      P;
  acc += littleEndian(key.subarray(16, 32));
  return Uint8Array.from({ length: 16 }, (_, i) =>
    Number((acc >> BigInt(8 * i)) & 0xffn),
  );
}

const padded = (n: number) => Math.ceil(n / 16) * 16;

/// The plaintext of `box` (ciphertext, then the 16 B tag). Throws when the
/// tag does not match, before decrypting anything.
export function open(
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  box: Uint8Array,
): Uint8Array {
  if (box.length < 16) throw new Error('box too short');
  const k = words(key);
  const n = words(nonce);
  const sealed = box.subarray(0, box.length - 16);
  const mac = new Uint8Array(padded(aad.length) + padded(sealed.length) + 16);
  mac.set(aad);
  mac.set(sealed, padded(aad.length));
  const lengths = new DataView(mac.buffer, mac.length - 16);
  lengths.setUint32(0, aad.length, true);
  lengths.setUint32(8, sealed.length, true);
  const tag = poly1305(block(k, 0, n).subarray(0, 32), mac);
  let diff = 0;
  for (const [i, b] of tag.entries()) diff |= b ^ (box[sealed.length + i] ?? 0);
  if (diff) throw new Error('box not sealed with this key');
  const plain = new Uint8Array(sealed.length);
  for (let i = 0; i < sealed.length; i += 64) {
    const stream = block(k, i / 64 + 1, n);
    for (let j = i; j < Math.min(i + 64, sealed.length); j++)
      plain[j] = (sealed[j] ?? 0) ^ (stream[j - i] ?? 0);
  }
  return plain;
}
