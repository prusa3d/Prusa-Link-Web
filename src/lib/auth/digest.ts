/// HTTP Digest the way the firmware checks it (lib/WUI/nhttp/req_parser.cpp):
/// RFC 2617 with qop=auth, MD5, user "maker", realm "Printer API". The
/// password never travels; the page keeps only HA1 (`secret`).

export const USER = 'maker';
export const REALM = 'Printer API';

const SHIFT = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const SINE = Array.from(
  { length: 64 },
  (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0,
);

function round(r: number, b: number, c: number, d: number): number {
  if (r === 0) return (b & c) | (~b & d);
  if (r === 1) return (d & b) | (~d & c);
  if (r === 2) return b ^ c ^ d;
  return c ^ (b | ~d);
}

const MIX = [1, 5, 3, 7];
const START = [0, 1, 5, 0];

/// MD5 of the UTF-8 bytes of `text`, as lowercase hex. WebCrypto has no MD5,
/// and a printer's page is not a secure context anyway.
export function md5(text: string): string {
  const bytes = new TextEncoder().encode(text);
  // Little-endian words, as MD5 wants them and as every browser's CPU is.
  const padded = new Uint8Array((((bytes.length + 8) >> 6) + 1) * 64);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const words = new Int32Array(padded.buffer);
  words[words.length - 2] = bytes.length * 8;
  const h = new Int32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
  for (let o = 0; o < words.length; o += 16) {
    const [a0 = 0, b0 = 0, c0 = 0, d0 = 0] = h;
    let [a, b, c, d] = [a0, b0, c0, d0];
    for (let i = 0; i < 64; i++) {
      const r = i >> 4;
      const g = ((MIX[r] ?? 0) * i + (START[r] ?? 0)) & 15;
      const x =
        (a + round(r, b, c, d) + (SINE[i] ?? 0) + (words[o + g] ?? 0)) | 0;
      const s = SHIFT[(r << 2) | (i & 3)] ?? 0;
      a = d;
      d = c;
      c = b;
      b = (b + ((x << s) | (x >>> (32 - s)))) | 0;
    }
    h.set([a0 + a, b0 + b, c0 + c, d0 + d]);
  }
  return [...new Uint8Array(h.buffer)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/// What the page keeps instead of the password (HA1).
export const digestSecret = (password: string) =>
  md5(`${USER}:${REALM}:${password}`);

/// A client nonce: 8 random bytes as 16 lowercase hex characters. WebCrypto's
/// `getRandomValues` works without a secure context, unlike `subtle`.
export function newCnonce(): string {
  return [...crypto.getRandomValues(new Uint8Array(8))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

/// The Authorization header for one request. `uri` is the request target as
/// the printer reads it: path and query. Always signs with qop=auth: `nc` is
/// how many requests were signed with this nonce, this one included; `cnonce`
/// is new per request.
export function digestAuthorization(
  secret: string,
  nonce: string,
  method: string,
  uri: string,
  nc: number,
  cnonce: string,
): string {
  const ncHex = nc.toString(16).padStart(8, '0');
  const ha2 = md5(`${method}:${uri}`);
  const response = md5(`${secret}:${nonce}:${ncHex}:${cnonce}:auth:${ha2}`);
  return `Digest username="${USER}", realm="${REALM}", nonce="${nonce}", uri="${uri}", response="${response}", qop=auth, nc=${ncHex}, cnonce="${cnonce}"`;
}

/// The nonce of a Digest challenge, and whether it says the old nonce was only
/// refused (`stale=true`: the secret was right).
export interface DigestChallenge {
  nonce: string;
  stale: boolean;
}

/// Parses a `WWW-Authenticate` header; undefined when it is no Digest challenge.
export function digestChallenge(
  header: string | null,
): DigestChallenge | undefined {
  if (!header || !/^\s*Digest\s/i.test(header)) return undefined;
  const nonce = /nonce="?([^",\s]+)/i.exec(header)?.[1];
  if (!nonce) return undefined;
  return { nonce, stale: /stale="?true/i.test(header) };
}
