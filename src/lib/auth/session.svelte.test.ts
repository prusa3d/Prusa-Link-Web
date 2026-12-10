import { describe, expect, it } from 'vitest';

import { digestSecret } from './digest';
import { Session, type KeyStorage } from './session.svelte';

function memory(initial?: string) {
  const stored: { key?: string; remember?: boolean } = initial
    ? { key: initial }
    : {};
  const storage: KeyStorage = {
    get: () => stored.key,
    set: (key, remember) => {
      stored.key = key;
      stored.remember = remember;
    },
    clear: () => {
      delete stored.key;
    },
  };
  return { storage, stored };
}

describe('Session', () => {
  it('starts signed in when a key is stored', () => {
    expect(new Session(memory('abc').storage).signedIn).toBe(true);
    expect(new Session(memory().storage).signedIn).toBe(false);
  });

  it('rejects an empty key and stores nothing', () => {
    const { storage, stored } = memory();
    const session = new Session(storage);
    expect(session.signIn('   ', true)).toBe(false);
    expect(session.signedIn).toBe(false);
    expect(stored.key).toBeUndefined();
  });

  it('keeps the Digest secret of the trimmed password, never the password', () => {
    const { storage, stored } = memory();
    const session = new Session(storage);
    expect(session.signIn(' secret ', false)).toBe(true);
    expect(session.secret).toBe(digestSecret('secret'));
    expect(stored).toEqual({ key: digestSecret('secret'), remember: false });
  });

  it('signs requests once the printer gave a nonce', () => {
    const session = new Session(memory().storage);
    session.signIn('secret', false);
    expect(session.authorization('GET', '/api/version')).toBeUndefined();
    session.nonce = '0123456789abcdef';
    expect(session.authorization('GET', '/api/version')).toMatch(
      /^Digest username="maker", realm="Printer API", algorithm=SHA-256, nonce="0123456789abcdef", uri="\/api\/version", response="[0-9a-f]{64}", qop=auth, nc=00000001, cnonce="[0-9a-f]{16}"$/,
    );
  });

  it('counts requests per nonce and starts over on a new one', () => {
    const session = new Session(memory().storage);
    session.signIn('secret', false);
    const nc = () =>
      /nc=([0-9a-f]{8}), cnonce="([0-9a-f]{16})"/.exec(
        session.authorization('GET', '/api/version') ?? '',
      );
    session.setNonce({ nonce: '0123456789abcdef' });
    const [first, second] = [nc(), nc()];
    expect(first?.[1]).toBe('00000001');
    expect(second?.[1]).toBe('00000002');
    expect(second?.[2]).not.toBe(first?.[2]);
    session.setNonce({ nonce: 'fedcba9876543210' });
    expect(nc()?.[1]).toBe('00000001');
  });

  it('signs out and forgets the key', () => {
    const { storage, stored } = memory('abc');
    const session = new Session(storage);
    session.signOut();
    expect(session.signedIn).toBe(false);
    expect(stored.key).toBeUndefined();
  });

  it('takes a key from the address fragment and clears the address', () => {
    const session = new Session(memory().storage);
    const replaced: string[] = [];
    session.takeKeyFromFragment(
      { hash: '#key=fromqr' },
      {
        replaceState: (_data, _unused, url) => {
          replaced.push(String(url));
        },
      },
    );
    expect(session.secret).toBe(digestSecret('fromqr'));
    expect(replaced).toHaveLength(1);
  });

  it('ignores a fragment without a key', () => {
    const session = new Session(memory().storage);
    session.takeKeyFromFragment(
      { hash: '#files' },
      { replaceState: () => undefined },
    );
    expect(session.signedIn).toBe(false);
  });
});
