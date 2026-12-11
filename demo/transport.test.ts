import { p256 } from '@noble/curves/nist.js';
import { describe, expect, it } from 'vitest';

import { MockPrinter } from '../mock/printer.ts';
import { digestAuthorization, digestSecret } from '../src/lib/auth/digest.ts';
import { answer, isMockPath } from './transport.ts';

const bytes = (text: string) => new TextEncoder().encode(text);

/// Headers with the password, as the page signs a request.
const signed = (printer: MockPrinter, method: string, path: string) => ({
  authorization: digestAuthorization(
    digestSecret(printer.apiKey),
    printer.nonces.issue(),
    method,
    path,
    1,
    '0a4f113b',
  ),
});

describe('demo transport', () => {
  it('answers the printer API and the mock panel, nothing else', () => {
    expect(isMockPath('/api/v1/status')).toBe(true);
    expect(isMockPath('/thumb/l/usb/A.BGC')).toBe(true);
    expect(isMockPath('/usb/A.BGC')).toBe(true);
    expect(isMockPath('/__mock/state')).toBe(true);
    expect(isMockPath('/Prusa-Link-Web/assets/index.js')).toBe(false);
    expect(isMockPath('/apiary')).toBe(false);
  });

  it('asks for the password like the printer', () => {
    const printer = new MockPrinter();
    expect(answer(printer, 'GET', '/api/version', {}, undefined).status).toBe(
      401,
    );
    const ok = answer(
      printer,
      'GET',
      '/api/version',
      signed(printer, 'GET', '/api/version'),
      undefined,
    );
    expect(ok.status).toBe(200);
  });

  it('lets the panel change the printer', () => {
    const printer = new MockPrinter();
    const out = answer(
      printer,
      'PATCH',
      '/__mock/state',
      {},
      bytes(JSON.stringify({ state: 'PAUSED' })),
    );
    expect((out.body as { state: string }).state).toBe('PAUSED');
    expect(printer.state).toBe('PAUSED');
  });

  it('takes a pairing request without the password', () => {
    const printer = new MockPrinter();
    const pk = btoa(
      String.fromCharCode(
        ...p256.getPublicKey(p256.utils.randomSecretKey(), false),
      ),
    );
    const asked = answer(
      printer,
      'POST',
      '/api/v1/pairing',
      { 'content-type': 'application/json' },
      bytes(JSON.stringify({ client: 'PrusaLink', pk })),
    );
    expect(asked.status).toBe(202);
    const { id } = asked.body as { id: string };
    expect(
      answer(printer, 'GET', `/api/v1/pairing/${id}`, {}, undefined).status,
    ).toBe(202);
  });

  it('stores an upload with its G-code', () => {
    const printer = new MockPrinter();
    const out = answer(
      printer,
      'PUT',
      '/api/v1/files/usb/lid.gcode',
      signed(printer, 'PUT', '/api/v1/files/usb/lid.gcode'),
      bytes('G28'),
    );
    expect(out.status).toBe(201);
    const file = printer.files.find((f) => f.display_name === 'lid.gcode');
    expect(file?.gcode).toBe('G28');
  });
});
