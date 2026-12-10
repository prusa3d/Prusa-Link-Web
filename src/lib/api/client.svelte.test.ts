import { afterEach, describe, expect, it, vi } from 'vitest';

import { api, checkPassword } from './client';
import { digestAuthorization, digestSecret } from '../auth/digest';
import { session } from '../auth/session.svelte';

const challenge = (nonce: string, stale = false) =>
  new Response('', {
    status: 401,
    headers: {
      'WWW-Authenticate': `Digest realm="Printer API", qop="auth", nonce="${nonce}", stale=${String(stale)}`,
    },
  });

/// A printer that takes `password` with nonce `nonce`, answering `ok` to a
/// signed request.
function printer(
  password: string,
  nonce: string,
  ok = () => Response.json({ ok: 1 }),
) {
  const fetch = vi.fn((url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get('Authorization');
    // The client's nc and cnonce are its own; the rest must match.
    const nc = /nc=([0-9a-f]{8})/.exec(auth ?? '')?.[1];
    const cnonce = /cnonce="([^"]*)"/.exec(auth ?? '')?.[1];
    const right =
      nc !== undefined &&
      cnonce !== undefined &&
      digestAuthorization(
        digestSecret(password),
        nonce,
        init.method ?? 'GET',
        url,
        parseInt(nc, 16),
        cnonce,
      );
    if (auth === right) return Promise.resolve(ok());
    const stale = auth !== null && digestSecret(password) === session.secret;
    return Promise.resolve(challenge(nonce, stale));
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('api', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    session.signOut();
    session.nonce = undefined;
  });

  it('signs with Digest after the first challenge, never sends the password', async () => {
    const fetch = printer('abc', '00000001000000aa');
    session.signIn('abc', false);
    const { data } = await api.GET('/api/v1/files/{storage}/{path}', {
      params: { path: { storage: 'usb', path: 'toys/dragon.bgcode' } },
    });
    expect(data).toEqual({ ok: 1 });
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe('/api/v1/files/usb/toys%2Fdragon.bgcode');
      expect(init.credentials).toBe('omit');
      expect(new Headers(init.headers).has('X-Api-Key')).toBe(false);
    }
    await api.GET('/api/v1/status');
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('signs the query and sends a JSON body', async () => {
    const fetch = printer(
      'abc',
      '00000001000000aa',
      () => new Response(null, { status: 204 }),
    );
    session.signIn('abc', false);
    await api.GET('/api/v1/status', { params: { query: { expanded: true } } });
    const { response } = await api.POST('/api/v1/dialog/{dialog_id}', {
      params: { path: { dialog_id: 7 } },
      body: { button: 'Continue' },
    });
    expect(response.status).toBe(204);
    expect(fetch.mock.calls[1]?.[0]).toBe('/api/v1/status?expanded=true');
    const [url, init] = fetch.mock.calls.at(-1) ?? [];
    expect(url).toBe('/api/v1/dialog/7');
    expect(init?.body).toBe('{"button":"Continue"}');
    expect(new Headers(init?.headers).get('Content-Type')).toBe(
      'application/json',
    );
  });

  it('takes a new nonce when the old one was not taken', async () => {
    printer('abc', '00000001000000bb');
    session.signIn('abc', false);
    session.nonce = '00000001000000aa';
    const { data } = await api.GET('/api/v1/status');
    expect(data).toEqual({ ok: 1 });
    expect(session.signedIn).toBe(true);
    expect(session.nonce).toBe('00000001000000bb');
  });

  it('signs out when the printer refuses the password', async () => {
    printer('right', '00000001000000aa');
    session.signIn('wrong', false);
    const { response } = await api.GET('/api/v1/status');
    expect(response.status).toBe(401);
    expect(session.signedIn).toBe(false);
  });

  it('keeps the session when the printer keeps answering stale', async () => {
    let count = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(challenge(`0000000100000${String(count++)}aa`, true)),
      ),
    );
    session.signIn('abc', false);
    session.nonce = '00000001000000aa';
    const { response } = await api.GET('/api/v1/status');
    expect(response.status).toBe(401);
    expect(count).toBe(3);
    expect(session.signedIn).toBe(true);
  });

  it('checks a password without signing in', async () => {
    printer('right', '00000001000000aa');
    expect(await checkPassword('wrong')).toBe('rejected');
    expect(await checkPassword('right')).toBe('ok');
    expect(session.signedIn).toBe(false);
  });

  it('does not call a password wrong over a stale answer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(challenge('00000001000000aa', true))),
    );
    expect(await checkPassword('abc')).toBe('unreachable');
  });
});
