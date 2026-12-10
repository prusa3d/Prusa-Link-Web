import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { putToUsb } from './upload';
import { session } from '../auth/session.svelte';

interface Answer {
  status: number;
  challenge?: string;
}

/// An XMLHttpRequest answering from `answers` in turn.
function printer(...answers: Answer[]) {
  const sent: { authorization: string | undefined; body: unknown }[] = [];
  let answer: Answer | undefined;
  class FakeXhr {
    status = 0;
    upload = {};
    headers: Record<string, string> = {};
    onload?: () => void;
    open = vi.fn();
    setRequestHeader(name: string, value: string) {
      this.headers[name] = value;
    }
    getResponseHeader() {
      return answer?.challenge ?? null;
    }
    send(body: unknown) {
      sent.push({ authorization: this.headers.Authorization, body });
      answer = answers.shift() ?? { status: 201 };
      this.status = answer.status;
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
  return sent;
}

const stale = (nonce: string) =>
  `Digest realm="Printer API", qop="auth", nonce="${nonce}", stale=true`;
const wrong = (nonce: string) =>
  `Digest realm="Printer API", qop="auth", nonce="${nonce}", stale=false`;

describe('putToUsb', () => {
  const file = new File(['bytes'], 'dragon.bgcode');

  beforeEach(() => {
    // The quick authenticated request before the upload.
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('{}'))),
    );
    session.signIn('abc', false);
    session.setNonce({ nonce: 'aaaa' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    session.signOut();
    session.nonce = undefined;
  });

  it('pings first, then sends the file again on a stale answer', async () => {
    const sent = printer(
      { status: 401, challenge: stale('bbbb') },
      { status: 201 },
    );
    const onprogress = vi.fn();
    expect(await putToUsb(file, '', onprogress)).toBe(201);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
      '/api/version',
    ]);
    expect(sent).toHaveLength(2);
    // The ping was the nonce's first request.
    expect(sent[0]?.authorization).toContain('nonce="aaaa"');
    expect(sent[0]?.authorization).toContain('nc=00000002');
    expect(onprogress).toHaveBeenCalledWith(0);
    expect(sent[1]?.body).toBe(file);
    expect(sent[1]?.authorization).toContain('nonce="bbbb"');
    expect(sent[1]?.authorization).toContain('nc=00000001');
    expect(session.signedIn).toBe(true);
  });

  it('fails without signing out when the second try is stale too', async () => {
    const sent = printer(
      { status: 401, challenge: stale('bbbb') },
      { status: 401, challenge: stale('cccc') },
      { status: 201 },
    );
    expect(await putToUsb(file, '', vi.fn())).toBe(401);
    expect(sent).toHaveLength(2);
    expect(session.nonce).toBe('cccc');
    expect(session.signedIn).toBe(true);
  });

  it('does not send again when cancelled after a stale answer', async () => {
    const sent = printer(
      { status: 401, challenge: stale('bbbb') },
      { status: 201 },
    );
    const controller = new AbortController();
    vi.spyOn(session, 'setNonce').mockImplementation(() => {
      controller.abort();
    });
    expect(await putToUsb(file, '', vi.fn(), controller.signal)).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it('does not start when cancelled while asking the printer', async () => {
    const sent = printer();
    const controller = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        controller.abort();
        return Promise.resolve(new Response('{}'));
      }),
    );
    expect(await putToUsb(file, '', vi.fn(), controller.signal)).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it('signs out without starting when the ping says wrong password', async () => {
    const sent = printer();
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response('', {
            status: 401,
            headers: { 'WWW-Authenticate': wrong('bbbb') },
          }),
        ),
      ),
    );
    expect(await putToUsb(file, '', vi.fn())).toBe(401);
    expect(sent).toHaveLength(0);
    expect(session.signedIn).toBe(false);
  });

  it('answers 0 when the ping gets no answer', async () => {
    const sent = printer();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('down'))),
    );
    expect(await putToUsb(file, '', vi.fn())).toBe(0);
    expect(sent).toHaveLength(0);
    expect(session.signedIn).toBe(true);
  });

  it('signs out on a 401 that is not stale, without trying again', async () => {
    const sent = printer(
      { status: 401, challenge: wrong('bbbb') },
      { status: 201 },
    );
    expect(await putToUsb(file, '', vi.fn())).toBe(401);
    expect(sent).toHaveLength(1);
    expect(session.signedIn).toBe(false);
  });
});
