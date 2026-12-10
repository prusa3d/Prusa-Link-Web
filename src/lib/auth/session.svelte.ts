import { digestAuthorization, digestSecret, newCnonce } from './digest';

/// Signing in with the PrusaLink password, sent as HTTP Digest (user "maker",
/// fixed in the firmware; digest.ts). The page keeps the Digest secret
/// (HA1), never the password, and the printer's current nonce.
///
/// The firmware also takes the password in plain text as X-Api-Key; that is
/// deprecated and the page never sends it. Every Digest challenge would make
/// the browser show its own login dialog, which requests avoid by omitting
/// credentials (printer-fetch.ts).

export interface KeyStorage {
  get(): string | undefined;
  set(secret: string, remember: boolean): void;
  clear(): void;
}

const STORAGE_KEY = 'prusalink.auth';

/// localStorage when the person asks to be remembered, sessionStorage otherwise.
/// A browser with storage switched off keeps the secret in memory only.
export const browserStorage: KeyStorage = {
  get() {
    try {
      return (
        localStorage.getItem(STORAGE_KEY) ??
        sessionStorage.getItem(STORAGE_KEY) ??
        undefined
      );
    } catch {
      return undefined;
    }
  },
  set(secret, remember) {
    try {
      (remember ? localStorage : sessionStorage).setItem(STORAGE_KEY, secret);
    } catch {
      // Memory only.
    }
  },
  clear() {
    try {
      localStorage.removeItem(STORAGE_KEY);
      sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      // Nothing was stored.
    }
  },
};

export class Session {
  #secret = $state<string | undefined>();
  #storage: KeyStorage;
  /// The printer's last Digest nonce; a request with a nonce the printer no
  /// longer takes is answered with a fresh one.
  nonce: string | undefined;
  nonceAt = 0;
  /// Headers built with `nonce`. Not reactive: `authorization()` runs in
  /// non-reactive code and must not change reactive state.
  #nc = 0;

  constructor(storage: KeyStorage = browserStorage) {
    this.#storage = storage;
    this.#secret = storage.get();
  }

  get secret() {
    return this.#secret;
  }

  get signedIn() {
    return this.#secret !== undefined;
  }

  /// Rejects an empty password: nothing changes and nothing is stored.
  signIn(password: string, remember: boolean): boolean {
    const trimmed = password.trim();
    if (!trimmed) return false;
    this.#secret = digestSecret(trimmed);
    this.#storage.set(this.#secret, remember);
    return true;
  }

  signOut() {
    this.#secret = undefined;
    this.#storage.clear();
  }

  /// Takes the nonce of a challenge; its request counter starts over.
  setNonce(challenge: { nonce: string }) {
    this.nonce = challenge.nonce;
    this.nonceAt = Date.now();
    this.#nc = 0;
  }

  /// The Authorization header for a request, once a nonce is known. Each call
  /// counts as one request with the nonce, so call it once per request sent.
  authorization(
    method: string,
    uri: string,
    secret = this.#secret,
  ): string | undefined {
    if (!secret || !this.nonce) return undefined;
    this.#nc += 1;
    return digestAuthorization(
      secret,
      this.nonce,
      method,
      uri,
      this.#nc,
      newCnonce(),
    );
  }

  /// A password in the address fragment (`#key=…`, e.g. from the printer's QR
  /// code) signs in and is removed from the address. The fragment never
  /// reaches the printer.
  takeKeyFromFragment(
    location: Pick<Location, 'hash'>,
    history: Pick<History, 'replaceState'>,
  ) {
    const key = /(?:^#|&)key=([^&]+)/.exec(location.hash)?.[1];
    if (key && this.signIn(decodeURIComponent(key), true))
      history.replaceState(null, '', ' ');
  }
}

export const session = new Session();
