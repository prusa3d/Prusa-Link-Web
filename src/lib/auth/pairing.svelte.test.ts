import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { answer } from '../../../demo/transport';
import { MockPrinter } from '../../../mock/printer';
import { deviceName, Pairing, type PairingState } from './pairing.svelte';

/// The page's requests answered by the mock printer (whose crypto is
/// @noble's); `tamper` changes an answer on the way.
function printer(
  tamper?: (path: string, body: Record<string, string>) => void,
) {
  const mock = new MockPrinter();
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      const out = answer(
        mock,
        init.method ?? 'GET',
        url,
        Object.fromEntries(
          [...new Headers(init.headers).entries()].map(([k, v]) => [
            k.toLowerCase(),
            v,
          ]),
        ),
        typeof init.body === 'string'
          ? new TextEncoder().encode(init.body)
          : undefined,
      );
      const body = out.body as Record<string, string> | undefined;
      if (body) tamper?.(url, body);
      // Not a Response: Chromium reads a body in a task of its own, which
      // fake timers never run.
      const text = body ? JSON.stringify(body) : '';
      return Promise.resolve({
        status: out.status,
        headers: new Headers(out.headers),
        text: () => Promise.resolve(text),
      });
    }),
  );
  return { mock, calls };
}

describe('Pairing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shows the printer’s code and resolves with the password after Yes', async () => {
    const { mock, calls } = printer();
    const pairing = new Pairing();
    const done = pairing.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(pairing.preparing).toBe(true);
    expect(pairing.code).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2000);
    expect(pairing.preparing).toBe(false);
    expect(pairing.code).toMatch(/^\d{3} \d{3}$/);
    expect(pairing.code).toBe(mock.pairing.dialog?.code);
    mock.pairing.decide(true, mock.apiKey);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(done).resolves.toBe(mock.apiKey);
    expect(pairing.code).toBeUndefined();
    expect(pairing.state).toBeUndefined();
    for (const { init } of calls) {
      // A 401 on firmware without pairing must not make the browser ask for
      // a password, and the password never travels in plain text.
      expect(init.credentials).toBe('omit');
      expect(typeof init.body === 'string' ? init.body : '').not.toContain(
        mock.apiKey,
      );
      if (init.method === 'POST')
        expect(new Headers(init.headers).get('Content-Type')).toBe(
          'application/json',
        );
    }
  });

  it.each([
    [
      'refused',
      (m: MockPrinter) => {
        m.pairing.decide(false, m.apiKey);
      },
    ],
    [
      'expired',
      (m: MockPrinter) => {
        m.pairing.timeOut();
      },
    ],
  ] as const)('ends %s', async (state, act) => {
    const { mock } = printer();
    const pairing = new Pairing();
    const done = pairing.start();
    await vi.advanceTimersByTimeAsync(2000);
    act(mock);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(done).resolves.toBeUndefined();
    expect(pairing.state).toBe(state);
    expect(pairing.code).toBeUndefined();
  });

  it.each([
    ['commit', 'keyed'],
    ['box', 'approved'],
  ])(
    'stops with a warning and no password when the %s is forged',
    async (field, state) => {
      const { mock, calls } = printer((_, body) => {
        if (body.state === state && body[field])
          body[field] = body[field].replace(/^./, (c) =>
            c === 'A' ? 'B' : 'A',
          );
      });
      const pairing = new Pairing();
      const done = pairing.start();
      await vi.advanceTimersByTimeAsync(2000);
      if (state === 'approved') mock.pairing.decide(true, mock.apiKey);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(done).resolves.toBeUndefined();
      expect(pairing.state).toBe('tampered');
      expect(pairing.code).toBeUndefined();
      if (state === 'keyed') expect(calls.at(-1)?.init.method).toBe('DELETE');
    },
  );

  it('gives up when the printer stops answering', async () => {
    printer();
    const pairing = new Pairing();
    const done = pairing.start();
    await vi.advanceTimersByTimeAsync(0);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('Failed to fetch'))),
    );
    await vi.advanceTimersByTimeAsync(70_000);
    await expect(done).resolves.toBeUndefined();
    expect(pairing.state).toBe('expired');
  });

  const refusals: [
    PairingState,
    (m: MockPrinter) => unknown,
    number | undefined,
    boolean | undefined,
  ][] = [
    ['busy', (m) => (m.state = 'PRINTING'), undefined, undefined],
    ['pending', () => new Pairing().start(), undefined, undefined],
    [
      'locked',
      (m) => {
        m.pairing.lock(true);
      },
      300,
      undefined,
    ],
    ['disabled', (m) => (m.pairing.disabled = true), undefined, undefined],
    ['unsupported', (m) => (m.pairing.supported = false), undefined, false],
  ];
  it.each(refusals)(
    'reports a refused request (%s) without polling',
    async (state, setUp, retryAfter, supported) => {
      const { mock, calls } = printer();
      void setUp(mock);
      await vi.advanceTimersByTimeAsync(0);
      const before = calls.length;
      const pairing = new Pairing();
      await expect(pairing.start()).resolves.toBeUndefined();
      expect(pairing.state).toBe(state);
      expect(pairing.retryAfter).toBe(retryAfter);
      expect(pairing.supported).toBe(supported);
      expect(calls.length - before).toBe(1);
    },
  );

  it('withdraws the request when cancelled', async () => {
    const { mock, calls } = printer();
    const pairing = new Pairing();
    void pairing.start();
    await vi.advanceTimersByTimeAsync(2000);
    expect(mock.pairing.dialog).toBeDefined();
    pairing.cancel();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.at(-1)?.init.method).toBe('DELETE');
    expect(mock.pairing.dialog).toBeUndefined();
    expect(pairing.code).toBeUndefined();
  });

  it('stops polling when stopped', async () => {
    const { calls } = printer();
    const pairing = new Pairing();
    const done = pairing.start();
    await vi.advanceTimersByTimeAsync(1500);
    pairing.stop();
    const count = calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    await expect(done).resolves.toBeUndefined();
    expect(calls).toHaveLength(count);
    expect(pairing.state).toBeUndefined();
  });

  it.each([
    [true, true],
    [false, false],
  ])(
    'probes support with an unknown request (firmware with pairing: %s)',
    async (has, supported) => {
      const { mock, calls } = printer();
      mock.pairing.supported = has;
      const pairing = new Pairing();
      await pairing.probe();
      expect(pairing.supported).toBe(supported);
      expect(calls[0]?.init.method).toBe('GET');
      expect(mock.pairing.dialog).toBeUndefined();
    },
  );
});

describe('deviceName', () => {
  it.each([
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
      'Chrome on Mac',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0',
      'Edge on Windows',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      'Safari on iPhone',
    ],
    [
      'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
      'Firefox on Linux',
    ],
    ['curl/8', 'Browser'],
  ])('names %s as %s, printable ASCII up to 20 B', (ua, name) => {
    expect(deviceName(ua)).toBe(name);
    expect(deviceName(ua)).toMatch(/^[\x20-\x7e]{1,20}$/);
  });
});
