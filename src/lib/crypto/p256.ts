/// ECDH on NIST P-256 (SEC 1), uncompressed keys. The page is served over
/// plain http, which has no crypto.subtle; the tests check this against
/// node:crypto and @noble/curves.
///
/// Not constant-time: BigInt arithmetic cannot be. The keys are ephemeral,
/// one per pairing attempt, which bounds what a timing leak could reveal.

const P = 2n ** 256n - 2n ** 224n + 2n ** 192n + 2n ** 96n - 1n;
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
/// Jacobian coordinates; Z = 0 is the point at infinity.
type Point = readonly [bigint, bigint, bigint];
const G: Point = [
  0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n,
  0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n,
  1n,
];
const INFINITY: Point = [1n, 1n, 0n];

const mod = (x: bigint) => ((x % P) + P) % P;

function pow(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  for (let b = mod(base), e = exponent; e; e >>= 1n, b = (b * b) % P)
    if (e & 1n) result = (result * b) % P;
  return result;
}

/// dbl-2001-b, for a = -3.
function double([x, y, z]: Point): Point {
  if (!z) return INFINITY;
  const delta = (z * z) % P;
  const gamma = (y * y) % P;
  const beta = (x * gamma) % P;
  const alpha = (3n * (x - delta) * (x + delta)) % P;
  const x3 = mod(alpha * alpha - 8n * beta);
  return [
    x3,
    mod(alpha * (4n * beta - x3) - 8n * gamma * gamma),
    mod((y + z) ** 2n - gamma - delta),
  ];
}

/// add-2007-bl.
function add(p: Point, q: Point): Point {
  const [x1, y1, z1] = p;
  const [x2, y2, z2] = q;
  if (!z1) return q;
  if (!z2) return p;
  const z1z1 = (z1 * z1) % P;
  const z2z2 = (z2 * z2) % P;
  const u1 = (x1 * z2z2) % P;
  const s1 = (y1 * z2 * z2z2) % P;
  const h = mod(x2 * z1z1 - u1);
  const r = mod(y2 * z1 * z1z1 - s1);
  if (!h) return r ? INFINITY : double(p);
  const hh = (h * h) % P;
  const hhh = (h * hh) % P;
  const v = (u1 * hh) % P;
  const x3 = mod(r * r - hhh - 2n * v);
  return [x3, mod(r * (v - x3) - s1 * hhh), (z1 * z2 * h) % P];
}

/// Montgomery ladder: the same operations for every bit.
function multiply(k: bigint, point: Point): Point {
  let r0 = INFINITY;
  let r1 = point;
  for (let i = 255n; i >= 0n; i--) {
    if ((k >> i) & 1n) {
      r0 = add(r0, r1);
      r1 = double(r1);
    } else {
      r1 = add(r0, r1);
      r0 = double(r0);
    }
  }
  return r0;
}

const toBigInt = (bytes: Uint8Array) =>
  BigInt(
    '0x' +
      (Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('') ||
        '0'),
  );

const toBytes = (x: bigint) =>
  Uint8Array.from(x.toString(16).padStart(64, '0').match(/../g) ?? [], (h) =>
    parseInt(h, 16),
  );

function encode(point: Point): Uint8Array {
  const [x, y, z] = point;
  if (!z) throw new Error('infinity');
  const zi = pow(z, P - 2n);
  const zi2 = (zi * zi) % P;
  const out = new Uint8Array(65);
  out[0] = 4;
  out.set(toBytes((x * zi2) % P), 1);
  out.set(toBytes((((y * zi2) % P) * zi) % P), 33);
  return out;
}

/// Throws unless `bytes` is an uncompressed point of the curve. The cofactor
/// is 1, so every such point is in the group.
function decode(bytes: Uint8Array): Point {
  const x = toBigInt(bytes.subarray(1, 33));
  const y = toBigInt(bytes.subarray(33));
  if (
    bytes.length !== 65 ||
    bytes[0] !== 4 ||
    x >= P ||
    y >= P ||
    mod(y * y - x * x * x + 3n * x - B)
  )
    throw new Error('not a P-256 public key');
  return [x, y, 1n];
}

export function isPublicKey(bytes: Uint8Array): boolean {
  try {
    decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/// 32 random bytes in [1, n).
export function secretKey(): Uint8Array {
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const k = toBigInt(bytes);
    if (k > 0n && k < N) return bytes;
  }
}

export const publicKey = (secret: Uint8Array) =>
  encode(multiply(toBigInt(secret), G));

/// The x coordinate of the shared point, 32 B.
export const sharedSecret = (secret: Uint8Array, peer: Uint8Array) =>
  encode(multiply(toBigInt(secret), decode(peer))).subarray(1, 33);
