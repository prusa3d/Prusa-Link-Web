const SLOTS = 4;

interface Entry {
  nonce: string;
  used: Set<number>;
}

/// The digest nonces like the Buddy firmware's nonce table: it keeps only a
/// few, without expiry. A new one replaces one not used yet, else the least
/// recently used, and each nc of a nonce is taken once.
export class MockNonces {
  /// Random per boot, like the firmware's.
  readonly #prefix = Math.floor(Math.random() * 2 ** 32)
    .toString(16)
    .padStart(8, '0');
  #next = 1;
  /// Most recently issued or used first.
  #entries: Entry[] = [];

  issue(): string {
    const nonce = this.#prefix + (this.#next++).toString(16).padStart(8, '0');
    if (this.#entries.length >= SLOTS) {
      // The oldest one not used yet, else the least recently used (the last).
      let evict = this.#entries.length - 1;
      for (let i = evict; i >= 0; i--) {
        if (this.#entries[i]?.used.size === 0) {
          evict = i;
          break;
        }
      }
      this.#entries.splice(evict, 1);
    }
    this.#entries.unshift({ nonce, used: new Set() });
    return nonce;
  }

  /// Takes the nc of the nonce; false for a nonce the printer no longer
  /// knows or an nc already taken.
  use(nonce: string, nc: number): boolean {
    const i = this.#entries.findIndex((e) => e.nonce === nonce);
    const entry = this.#entries[i];
    if (!entry || nc === 0 || entry.used.has(nc)) return false;
    entry.used.add(nc);
    this.#entries.splice(i, 1);
    this.#entries.unshift(entry);
    return true;
  }
}
