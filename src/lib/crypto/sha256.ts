/// SHA-256 and HMAC-SHA-256 (FIPS 180-4, RFC 2104). The page is served over
/// plain http, which has no crypto.subtle; the tests check these against
/// node:crypto and @noble/hashes.

const primes: number[] = [];
for (let n = 2; primes.length < 64; n++)
  if (primes.every((p) => n % p)) primes.push(n);
const frac = (x: number) => ((x % 1) * 2 ** 32) >>> 0;
const K = primes.map((p) => frac(Math.cbrt(p)));
const H0 = primes.slice(0, 8).map((p) => frac(Math.sqrt(p)));

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

export function sha256(data: Uint8Array): Uint8Array {
  const length = data.length;
  const m = new Uint8Array((((length + 8) >> 6) + 1) * 64);
  m.set(data);
  m[length] = 0x80;
  const view = new DataView(m.buffer);
  view.setUint32(m.length - 8, Math.floor(length / 2 ** 29));
  view.setUint32(m.length - 4, length * 8);
  const h = new Uint32Array(H0);
  const w = new Uint32Array(64);
  for (let o = 0; o < m.length; o += 64) {
    for (let i = 0; i < 64; i++) {
      if (i < 16) {
        w[i] = view.getUint32(o + i * 4);
        continue;
      }
      const a = w[i - 15] ?? 0;
      const b = w[i - 2] ?? 0;
      w[i] =
        (rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3)) +
        (rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10)) +
        (w[i - 7] ?? 0) +
        (w[i - 16] ?? 0);
    }
    let [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, k = 0] = h;
    for (let i = 0; i < 64; i++) {
      const t1 =
        (k +
          (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) +
          ((e & f) ^ (~e & g)) +
          (K[i] ?? 0) +
          (w[i] ?? 0)) |
        0;
      const t2 =
        ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) +
          ((a & b) ^ (a & c) ^ (b & c))) |
        0;
      k = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    for (const [i, x] of [a, b, c, d, e, f, g, k].entries())
      h[i] = (h[i] ?? 0) + x;
  }
  const out = new DataView(new ArrayBuffer(32));
  for (const [i, x] of h.entries()) out.setUint32(i * 4, x);
  return new Uint8Array(out.buffer);
}

export function hmac(key: Uint8Array, data: Uint8Array): Uint8Array {
  const block = new Uint8Array(64);
  block.set(key.length > 64 ? sha256(key) : key);
  const pad = (x: number) => block.map((b) => b ^ x);
  const inner = new Uint8Array(64 + data.length);
  inner.set(pad(0x36));
  inner.set(data, 64);
  const outer = new Uint8Array(96);
  outer.set(pad(0x5c));
  outer.set(sha256(inner), 64);
  return sha256(outer);
}
