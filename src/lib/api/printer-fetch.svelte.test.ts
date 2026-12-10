import { afterEach, describe, expect, it, vi } from 'vitest';

import { printerFetch } from './printer-fetch';
import { session } from '../auth/session.svelte';

const challenge = (nonce: string, stale: boolean) =>
  new Response('', {
    status: 401,
    headers: {
      'WWW-Authenticate': `Digest realm="Printer API", qop="auth", nonce="${nonce}", stale=${String(stale)}`,
    },
  });

/// The nonce and nc of a request's Authorization header.
function sent(init: RequestInit | undefined) {
  const auth = new Headers(init?.headers).get('Authorization') ?? '';
  return {
    nonce: /nonce="([^"]*)"/.exec(auth)?.[1],
    nc: /nc=([0-9a-f]{8})/.exec(auth)?.[1],
  };
}

/// Answers each request from `answers` in turn, 200 once they run out.
function printer(...answers: Response[]) {
  const fetch = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
    () => Promise.resolve(answers.shift() ?? new Response('ok')),
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

describe('printerFetch', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    session.signOut();
    session.nonce = undefined;
  });

  it('counts requests on one nonce', async () => {
    const fetch = printer(challenge('aaaa', false));
    session.signIn('abc', false);
    await printerFetch('/api/v1/status');
    await printerFetch('/api/v1/status');
    await printerFetch('/api/v1/status');
    expect(fetch.mock.calls.map(([, init]) => sent(init))).toEqual([
      { nonce: undefined, nc: undefined },
      { nonce: 'aaaa', nc: '00000001' },
      { nonce: 'aaaa', nc: '00000002' },
      { nonce: 'aaaa', nc: '00000003' },
    ]);
  });

  it('restarts the count with the new nonce after a stale answer', async () => {
    session.signIn('abc', false);
    session.setNonce({ nonce: 'aaaa' });
    const fetch = printer(
      new Response('ok'),
      challenge('bbbb', true),
      new Response('ok'),
    );
    await printerFetch('/api/v1/status');
    const response = await printerFetch('/api/v1/status');
    expect(response.status).toBe(200);
    expect(fetch.mock.calls.map(([, init]) => sent(init))).toEqual([
      { nonce: 'aaaa', nc: '00000001' },
      { nonce: 'aaaa', nc: '00000002' },
      { nonce: 'bbbb', nc: '00000001' },
    ]);
  });

  it('tolerates a second stale answer', async () => {
    session.signIn('abc', false);
    session.setNonce({ nonce: 'aaaa' });
    const fetch = printer(
      challenge('bbbb', true),
      challenge('cccc', true),
      new Response('ok'),
    );
    expect((await printerFetch('/api/v1/status')).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(sent(fetch.mock.calls[2]?.[1])).toEqual({
      nonce: 'cccc',
      nc: '00000001',
    });
  });

  it('gives up on a third stale answer, keeping its nonce', async () => {
    session.signIn('abc', false);
    session.setNonce({ nonce: 'aaaa' });
    const fetch = printer(
      challenge('bbbb', true),
      challenge('cccc', true),
      challenge('dddd', true),
      new Response('ok'),
    );
    expect((await printerFetch('/api/v1/status')).status).toBe(401);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(session.nonce).toBe('dddd');
  });

  it('returns a non-stale 401 without sending again', async () => {
    session.signIn('abc', false);
    session.setNonce({ nonce: 'aaaa' });
    const fetch = printer(challenge('bbbb', false), new Response('ok'));
    const response = await printerFetch('/api/v1/status');
    expect(response.status).toBe(401);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
