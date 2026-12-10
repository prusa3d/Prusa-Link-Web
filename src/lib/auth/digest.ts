/// HTTP Digest the way the firmware checks it (lib/WUI/nhttp/req_parser.cpp):
/// RFC 7616 SHA-256 with qop=auth, user "maker", realm "Printer API". The
/// password never travels; the page keeps only HA1 (`secret`).

import { sha256 } from '../crypto/sha256';

export const USER = 'maker';
export const REALM = 'Printer API';

const hex = (bytes: Uint8Array) =>
  [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/// SHA-256 of the UTF-8 bytes of `text`, as lowercase hex. WebCrypto has no
/// `subtle` on a printer's page (plain http).
export const sha256Hex = (text: string) =>
  hex(sha256(new TextEncoder().encode(text)));

/// What the page keeps instead of the password (HA1).
export const digestSecret = (password: string) =>
  sha256Hex(`${USER}:${REALM}:${password}`);

/// A client nonce: 8 random bytes as 16 lowercase hex characters. WebCrypto's
/// `getRandomValues` works without a secure context, unlike `subtle`.
export function newCnonce(): string {
  return hex(crypto.getRandomValues(new Uint8Array(8)));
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
  const ha2 = sha256Hex(`${method}:${uri}`);
  const response = sha256Hex(
    `${secret}:${nonce}:${ncHex}:${cnonce}:auth:${ha2}`,
  );
  // RFC 7616 forbids quoting the algorithm.
  return `Digest username="${USER}", realm="${REALM}", algorithm=SHA-256, nonce="${nonce}", uri="${uri}", response="${response}", qop=auth, nc=${ncHex}, cnonce="${cnonce}"`;
}

/// The nonce of a Digest challenge, and whether it says the old nonce was only
/// refused (`stale=true`: the secret was right).
export interface DigestChallenge {
  nonce: string;
  stale: boolean;
}

/// Parses a `WWW-Authenticate` header; undefined when it is no Digest challenge.
/// The printer sends a SHA-256 and an MD5 challenge sharing one nonce, which
/// `fetch` joins with ", "; the first nonce and `stale` are all that is needed.
export function digestChallenge(
  header: string | null,
): DigestChallenge | undefined {
  if (!header || !/^\s*Digest\s/i.test(header)) return undefined;
  const nonce = /nonce="?([^",\s]+)/i.exec(header)?.[1];
  if (!nonce) return undefined;
  return { nonce, stale: /stale="?true/i.test(header) };
}
