import { describe, expect, it } from 'vitest';

import {
  boxKey,
  commitmentHolds,
  fromBase64,
  keyPair,
  openBox,
  pairingCode,
  randomBytes,
  toBase64,
  transcript,
} from '../src/lib/auth/prusa-pair.ts';
import { handleApi, type MockResponse } from './api.ts';
import {
  DIALOG_MS,
  KEYGEN_MS,
  LOCK_MS,
  MockPairing,
  RESULT_MS,
} from './pairing.ts';
import { MockPrinter } from './printer.ts';

function clock() {
  const at = { now: 0 };
  return { at, pairing: new MockPairing(() => at.now) };
}

const page = keyPair();
const ask = (name = 'Chrome on Mac') => ({
  client: 'PrusaLink',
  name,
  pk: toBase64(page.public),
});

/// The page's side up to the code, with the page's own crypto.
function toCode(pairing: MockPairing, at: { now: number }, name?: string) {
  const asked = pairing.request(ask(name), true);
  expect(asked.status).toBe(202);
  const id = asked.body?.id ?? '';
  expect(pairing.poll(id).status).toBe(202);
  at.now += KEYGEN_MS;
  const keyed = pairing.poll(id).body ?? {};
  expect(keyed.state).toBe('keyed');
  const printerKey = fromBase64(keyed.pk ?? '');
  const nonce = randomBytes(16);
  expect(pairing.nonce(id, { nonce: toBase64(nonce) }).status).toBe(204);
  const confirm = pairing.poll(id).body ?? {};
  expect(confirm.state).toBe('confirm');
  const printerNonce = fromBase64(confirm.nonce ?? '');
  expect(
    commitmentHolds(
      fromBase64(keyed.commit ?? ''),
      printerNonce,
      printerKey,
      page.public,
    ),
  ).toBe(true);
  const t = transcript(
    new TextEncoder().encode(name ?? 'Chrome on Mac'),
    page.public,
    printerKey,
    nonce,
    printerNonce,
  );
  return { id, t, printerKey };
}

describe('mock pairing (PrusaPair1)', () => {
  it('shows the code the page computes and seals the password to the page', () => {
    const { at, pairing } = clock();
    const { id, t, printerKey } = toCode(pairing, at);
    const code = pairingCode(t);
    expect(pairing.dialog?.code).toBe(`${code.slice(0, 3)} ${code.slice(3)}`);
    pairing.decide(true, 'secret');
    const approved = pairing.poll(id).body ?? {};
    expect(approved.state).toBe('approved');
    expect(
      openBox(
        boxKey(t, page, printerKey),
        fromBase64(approved.iv ?? ''),
        id,
        fromBase64(approved.box ?? ''),
      ),
    ).toEqual({ user: 'maker', password: 'secret' });
    // Repeated for 20 s, then forgotten.
    expect(pairing.poll(id).body).toEqual(approved);
    at.now += RESULT_MS;
    expect(pairing.poll(id).status).toBe(404);
  });

  it('takes the nonce once, and only after its key', () => {
    const { at, pairing } = clock();
    const id = pairing.request(ask(), true).body?.id ?? '';
    const nonce = { nonce: toBase64(randomBytes(16)) };
    expect(pairing.nonce(id, nonce).status).toBe(409);
    at.now += KEYGEN_MS;
    expect(pairing.nonce('0'.repeat(32), nonce).status).toBe(404);
    expect(pairing.nonce(id, { nonce: toBase64(randomBytes(8)) }).status).toBe(
      400,
    );
    expect(pairing.nonce(id, nonce).status).toBe(204);
    expect(pairing.nonce(id, nonce).status).toBe(409);
  });

  it('answers a refusal for 20 s, and Cancel locks for 5 minutes', () => {
    const { at, pairing } = clock();
    const { id } = toCode(pairing, at);
    pairing.decide(false, 'secret');
    expect(pairing.poll(id).status).toBe(403);
    expect(pairing.request(ask(), true)).toEqual({
      status: 429,
      reason: 'locked_out',
      retryAfter: 300,
    });
    at.now += RESULT_MS;
    expect(pairing.poll(id).status).toBe(404);
    at.now += LOCK_MS;
    expect(pairing.request(ask(), true).status).toBe(202);
  });

  it('forgets a request after 60 s, locking only once it showed the code', () => {
    const { at, pairing } = clock();
    const id = pairing.request(ask(), true).body?.id ?? '';
    at.now += DIALOG_MS;
    expect(pairing.poll(id).status).toBe(404);
    expect(pairing.lockedFor).toBe(0);
    const shown = toCode(pairing, at);
    pairing.timeOut();
    expect(pairing.poll(shown.id).status).toBe(404);
    expect(pairing.lockedFor).toBe(LOCK_MS);
  });

  it('pairs only when idle, one request at a time', () => {
    const { pairing } = clock();
    expect(pairing.request(ask(), false)).toEqual({
      status: 409,
      reason: 'busy',
    });
    pairing.request(ask(), true);
    expect(pairing.request(ask(), true)).toEqual({
      status: 409,
      reason: 'pending',
    });
  });

  it('closes the request when the page withdraws it, without a lockout', () => {
    const { at, pairing } = clock();
    const { id } = toCode(pairing, at);
    expect(pairing.withdraw('0'.repeat(32)).status).toBe(404);
    expect(pairing.withdraw(id).status).toBe(204);
    expect(pairing.dialog).toBeUndefined();
    expect(pairing.poll(id).status).toBe(404);
    expect(pairing.request(ask(), true).status).toBe(202);
  });

  it('refuses a fourth request within 5 minutes', () => {
    const { at, pairing } = clock();
    for (let i = 0; i < 3; i++) {
      toCode(pairing, at);
      pairing.decide(true, 'secret');
    }
    expect(pairing.request(ask(), true).status).toBe(429);
  });

  it('stops pairing until a restart after Cancel twice in a row', () => {
    const { at, pairing } = clock();
    toCode(pairing, at);
    pairing.decide(false, 'secret');
    at.now += LOCK_MS;
    toCode(pairing, at);
    pairing.decide(false, 'secret');
    at.now += LOCK_MS * 10;
    expect(pairing.request(ask(), true)).toEqual({
      status: 429,
      reason: 'disabled',
    });
    pairing.reset();
    expect(pairing.request(ask(), true).status).toBe(202);
  });

  it.each([
    [{ ...ask(), pk: 'not base64!' }, 400],
    [{ ...ask(), pk: toBase64(new Uint8Array(65)) }, 400],
    [{ ...ask(), pk: toBase64(page.public.subarray(0, 33)) }, 400],
    [undefined, 400],
    [{ ...ask(), client: 'Other' }, 422],
    [{ ...ask(), name: 'x'.repeat(21) }, 422],
    [{ ...ask(), name: 'Čtečka' }, 422],
    [{ ...ask(), connect: { host: 'a' } }, 422],
  ])('refuses a malformed request %o with %i', (body, status) => {
    expect(clock().pairing.request(body, true).status).toBe(status);
  });
});

describe('mock pairing over the API', () => {
  const post = (
    printer: MockPrinter,
    body: unknown,
    type = 'application/json',
  ): MockResponse =>
    handleApi(printer, {
      method: 'POST',
      path: '/api/v1/pairing',
      headers: { 'content-type': type },
      body: new TextEncoder().encode(JSON.stringify(body)),
    });

  it('needs no key, only JSON', () => {
    const printer = new MockPrinter();
    expect(post(printer, ask(), 'text/plain').status).toBe(415);
    const asked = post(printer, ask());
    expect(asked.status).toBe(202);
    expect((asked.body as { id: string }).id).toMatch(/^[0-9a-f]{32}$/);
  });

  it('refuses while printing or while the printer asks something', () => {
    const printer = new MockPrinter();
    printer.state = 'PRINTING';
    expect(post(printer, ask())).toEqual({
      status: 409,
      body: { reason: 'busy' },
    });
    printer.state = 'IDLE';
    printer.question = 'Filament runout';
    expect(post(printer, ask()).status).toBe(409);
  });

  it('withdraws with DELETE and says how long a lockout lasts', () => {
    const printer = new MockPrinter();
    const { id } = post(printer, ask()).body as { id: string };
    const withdraw = handleApi(printer, {
      method: 'DELETE',
      path: `/api/v1/pairing/${id}`,
      headers: {},
    });
    expect(withdraw.status).toBe(204);
    printer.pairing.lock(true);
    expect(post(printer, ask()).headers).toEqual({ 'retry-after': '300' });
  });

  it('answers 401 on firmware without pairing, which checks the key first', () => {
    const printer = new MockPrinter();
    printer.pairing.supported = false;
    expect(post(printer, ask()).status).toBe(401);
    const poll = handleApi(printer, {
      method: 'GET',
      path: `/api/v1/pairing/${'0'.repeat(32)}`,
      headers: {},
    });
    expect(poll.headers?.['www-authenticate']).toMatch(/^Digest /);
  });
});
