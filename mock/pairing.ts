import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { p256 } from '@noble/curves/nist.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, randomBytes } from '@noble/hashes/utils.js';

// The printer's side is built on the audited @noble libraries, apart from
// the page's own compact crypto (src/lib/crypto), so the two check each
// other in development and in the e2e tests.

const encoder = new TextEncoder();
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

function transcript(r: Request, pageNonce: Uint8Array): Uint8Array {
  const name = encoder.encode(r.name);
  return sha256(
    concatBytes(
      encoder.encode('PrusaPair1'),
      Uint8Array.of(0, name.length),
      name,
      Uint8Array.of(0, 0, 0, 0, 0),
      r.pageKey,
      r.printerKey,
      pageNonce,
      r.printerNonce,
    ),
  );
}

const pairingCode = (t: Uint8Array) =>
  String(
    new DataView(t.buffer, t.byteOffset).getUint32(0) % 1_000_000,
  ).padStart(6, '0');

/// The printer's side of pairing protocol PrusaPair1 (src/lib/auth/
/// prusa-pair.ts). Real time, not the printer's simulated clock: the limits
/// are the firmware's seconds.
export const DIALOG_MS = 60_000;
export const RESULT_MS = 20_000;
export const LOCK_MS = 5 * 60_000;
/// The printer takes a while to make its key; a few seconds on hardware.
export const KEYGEN_MS = 300;
const MAX_REQUESTS = 3;

/// The printer's dialog, once it shows the code.
export interface PairingDialog {
  code: string;
  client: string;
  name: string;
  until: number;
}

export interface PairingAnswer {
  status: number;
  body?: Record<string, string>;
  /// 409 `pending` | `busy`, 429 `locked_out` | `disabled`.
  reason?: string;
  /// Seconds, with 429.
  retryAfter?: number;
}

interface Request {
  id: string;
  name: string;
  pageKey: Uint8Array;
  printerSecret: Uint8Array;
  printerKey: Uint8Array;
  printerNonce: Uint8Array;
  keyedAt: number;
  until: number;
  pageNonce?: Uint8Array;
  transcript?: Uint8Array;
}

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export class MockPairing {
  /// Firmware older than pairing: the endpoints do not exist.
  supported = true;
  #request: Request | undefined;
  #result:
    { id: string; body?: Record<string, string>; until: number } | undefined;
  #requests: number[] = [];
  #lockedUntil = 0;
  #cancelsInRow = 0;
  /// Cancel pressed twice in a row: no pairing until the printer restarts.
  disabled = false;
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /// A restart: forgets everything but whether the firmware has pairing.
  reset() {
    this.#request = undefined;
    this.#result = undefined;
    this.#requests = [];
    this.#lockedUntil = 0;
    this.#cancelsInRow = 0;
    this.disabled = false;
  }

  get dialog(): PairingDialog | undefined {
    this.#expire();
    const r = this.#request;
    if (!r?.transcript) return undefined;
    const code = pairingCode(r.transcript);
    return {
      code: `${code.slice(0, 3)} ${code.slice(3)}`,
      client: 'PrusaLink',
      name: r.name,
      until: r.until,
    };
  }

  get lockedFor(): number {
    this.#expire();
    return this.disabled
      ? Infinity
      : Math.max(0, this.#lockedUntil - this.#now());
  }

  /// `idle`: the printer prints nothing and shows no other dialog.
  request(body: unknown, idle: boolean): PairingAnswer {
    if (this.lockedFor > 0) return this.#lockedOut();
    const req = body as Record<string, unknown> | undefined;
    if (!req || typeof req !== 'object') return { status: 400 };
    let pageKey: Uint8Array;
    try {
      pageKey = fromBase64(String(req.pk));
    } catch {
      return { status: 400 };
    }
    if (pageKey.length !== 65 || !p256.utils.isValidPublicKey(pageKey, false))
      return { status: 400 };
    const name = req.name ?? '';
    if (
      req.client !== 'PrusaLink' ||
      'connect' in req ||
      typeof name !== 'string' ||
      !/^[\x20-\x7e]{0,20}$/.test(name)
    )
      return { status: 422 };
    if (this.#request) return { status: 409, reason: 'pending' };
    if (!idle) return { status: 409, reason: 'busy' };
    const now = this.#now();
    this.#requests = this.#requests.filter((t) => now - t < LOCK_MS);
    if (this.#requests.length >= MAX_REQUESTS) {
      this.#lockedUntil = now + LOCK_MS;
      return this.#lockedOut();
    }
    this.#requests.push(now);
    this.#result = undefined;
    const printerSecret = p256.utils.randomSecretKey();
    this.#request = {
      id: hex(randomBytes(16)),
      name,
      pageKey,
      printerSecret,
      printerKey: p256.getPublicKey(printerSecret, false),
      printerNonce: randomBytes(16),
      keyedAt: now + KEYGEN_MS,
      until: now + DIALOG_MS,
    };
    return { status: 202, body: { id: this.#request.id } };
  }

  poll(id: string): PairingAnswer {
    this.#expire();
    const r = this.#request;
    if (r?.id === id) {
      if (this.#now() < r.keyedAt) return { status: 202 };
      if (!r.pageNonce)
        return {
          status: 200,
          body: {
            state: 'keyed',
            pk: toBase64(r.printerKey),
            commit: toBase64(
              hmac(
                sha256,
                r.printerNonce,
                concatBytes(r.printerKey, r.pageKey),
              ),
            ),
          },
        };
      return {
        status: 200,
        body: { state: 'confirm', nonce: toBase64(r.printerNonce) },
      };
    }
    const result = this.#result;
    if (result?.id !== id) return { status: 404 };
    if (!result.body) return { status: 403 };
    return { status: 200, body: result.body };
  }

  /// The page's nonce, after `keyed`: the printer shows the code.
  nonce(id: string, body: unknown): PairingAnswer {
    this.#expire();
    const r = this.#request;
    if (r?.id !== id) return { status: 404 };
    if (r.pageNonce || this.#now() < r.keyedAt) return { status: 409 };
    let nonce: Uint8Array;
    try {
      nonce = fromBase64(String((body as { nonce?: unknown }).nonce));
    } catch {
      return { status: 400 };
    }
    if (nonce.length !== 16) return { status: 400 };
    r.pageNonce = nonce;
    r.transcript = transcript(r, nonce);
    return { status: 204 };
  }

  /// The client withdraws its request: the dialog closes, nothing locks.
  withdraw(id: string): PairingAnswer {
    this.#expire();
    if (this.#request?.id !== id) return { status: 404 };
    this.#request = undefined;
    return { status: 204 };
  }

  /// The person at the printer presses Yes or Cancel on the code.
  decide(paired: boolean, password: string) {
    this.#expire();
    const r = this.#request;
    if (!r?.transcript) return;
    const now = this.#now();
    this.#request = undefined;
    if (paired) {
      this.#cancelsInRow = 0;
      const iv = randomBytes(12);
      const plain = encoder.encode(JSON.stringify({ user: 'maker', password }));
      const z = p256.getSharedSecret(r.printerSecret, r.pageKey).subarray(1);
      const prk = hmac(sha256, r.transcript, z);
      const key = hmac(
        sha256,
        prk,
        concatBytes(encoder.encode('PrusaPair1 box'), Uint8Array.of(1)),
      );
      const box = chacha20poly1305(key, iv, encoder.encode(r.id)).encrypt(
        plain,
      );
      this.#result = {
        id: r.id,
        body: { state: 'approved', iv: toBase64(iv), box: toBase64(box) },
        until: now + RESULT_MS,
      };
      return;
    }
    this.#result = { id: r.id, until: now + RESULT_MS };
    this.#lockedUntil = now + LOCK_MS;
    if (++this.#cancelsInRow >= 2) this.disabled = true;
  }

  /// The request ends now, as if nobody answered for 60 s.
  timeOut() {
    if (this.#request) this.#request.until = this.#now();
    this.#expire();
  }

  lock(locked: boolean) {
    this.#lockedUntil = locked ? this.#now() + LOCK_MS : 0;
    if (!locked) {
      this.disabled = false;
      this.#requests = [];
    }
  }

  #lockedOut(): PairingAnswer {
    return this.disabled
      ? { status: 429, reason: 'disabled' }
      : {
          status: 429,
          reason: 'locked_out',
          retryAfter: Math.ceil(this.lockedFor / 1000),
        };
  }

  #expire() {
    const now = this.#now();
    const r = this.#request;
    if (r && now >= r.until) {
      this.#request = undefined;
      // A timeout after the code was shown locks, like Cancel.
      if (r.transcript) this.#lockedUntil = now + LOCK_MS;
    }
    if (this.#result && now >= this.#result.until) this.#result = undefined;
  }
}
