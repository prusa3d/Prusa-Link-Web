import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { digestAuthorization, digestSecret } from '../src/lib/auth/digest.ts';
import { handleApi } from './api.ts';
import { MockPrinter } from './printer.ts';
import { seedFirmware } from './seed.ts';

interface Schema {
  $ref?: string;
  properties?: Record<string, unknown>;
}

interface Spec {
  paths: Record<
    string,
    {
      get?: {
        responses: Record<
          string,
          { content?: Record<string, { schema: Schema }> }
        >;
      };
    }
  >;
  components: { schemas: Record<string, Schema> };
}

const spec = parse(
  readFileSync(new URL('../spec/openapi.yaml', import.meta.url), 'utf8'),
) as Spec;

function responseSchema(path: string): Schema {
  const schema =
    spec.paths[path]?.get?.responses['200']?.content?.['application/json']
      ?.schema;
  if (!schema) throw new Error(`spec has no 200 JSON response for GET ${path}`);
  const name = schema.$ref?.split('/').pop();
  return name ? (spec.components.schemas[name] ?? {}) : schema;
}

const authed = (printer: MockPrinter) => ({ 'x-api-key': printer.apiKey });

const get = (printer: MockPrinter, path: string) =>
  handleApi(printer, { method: 'GET', path, headers: authed(printer) });

describe('mock printer API', () => {
  it.each([
    '/api/version',
    '/api/v1/info',
    '/api/v1/status',
    '/api/v1/storage',
  ])('%s answers 200 with only properties the spec defines', (path) => {
    const res = get(new MockPrinter(), path);
    expect(res.status).toBe(200);
    const known = Object.keys(responseSchema(path).properties ?? {});
    if (known.length) {
      const sent = Object.keys(res.body as Record<string, unknown>);
      expect(sent.filter((k) => !known.includes(k))).toEqual([]);
    }
  });

  it('starts a print from storage and reports it in status', () => {
    const printer = new MockPrinter();
    const [first] = printer.files;
    const res = handleApi(printer, {
      method: 'POST',
      path: `/api/v1/files/usb/${first?.name ?? ''}`,
      headers: authed(printer),
    });
    expect(res.status).toBe(204);
    const status = get(printer, '/api/v1/status').body as {
      printer: { state: string };
    };
    expect(status.printer.state).toBe('PRINTING');
  });

  it('refuses a second print while printing', () => {
    const printer = new MockPrinter();
    const [first, second] = printer.files;
    printer.startPrint(first?.name ?? '');
    expect(printer.startPrint(second?.name ?? '')).toBe(false);
  });

  it('answers a request without a key with a Digest challenge, as the firmware does', () => {
    const res = handleApi(new MockPrinter(), {
      method: 'GET',
      path: '/api/version',
      headers: {},
    });
    expect(res.status).toBe(401);
    expect(res.headers?.['www-authenticate']).toMatch(/^Digest /);
  });

  it('takes the password as Digest, and says stale when only the nonce or nc is not accepted', () => {
    const printer = new MockPrinter();
    const get = (authorization?: string) =>
      handleApi(printer, {
        method: 'GET',
        path: '/api/v1/status',
        headers: authorization ? { authorization } : {},
      });
    const challenge = (authorization?: string) =>
      String(get(authorization).headers?.['www-authenticate']);
    const first = challenge();
    expect(first).toMatch(/stale=false$/);
    const nonce = /nonce="(\w+)"/.exec(first)?.[1] ?? '';
    const sign = (password: string, nc: number) =>
      digestAuthorization(
        digestSecret(password),
        nonce,
        'GET',
        '/api/v1/status',
        nc,
        '0a4f113b',
      );
    expect(get(sign(printer.apiKey, 1)).status).toBe(200);
    expect(challenge(sign(printer.apiKey, 1))).toMatch(/stale=true$/);
    expect(get(sign(printer.apiKey, 2)).status).toBe(200);
    expect(challenge(sign('wrong', 3))).toMatch(/stale=false$/);
  });

  it('answers a wrong key with an ApiKey challenge, which browsers do not prompt for', () => {
    const res = handleApi(new MockPrinter(), {
      method: 'GET',
      path: '/api/version',
      headers: { 'x-api-key': 'wrong' },
    });
    expect(res.status).toBe(401);
    expect(res.headers?.['www-authenticate']).toMatch(/^ApiKey /);
  });

  it('has one tool per INDX dock', () => {
    const printer = new MockPrinter();
    printer.setModel('COREONE_INDX');
    expect(printer.tools).toHaveLength(8);
  });
});

describe('/api/v1/info equipment', () => {
  it('reports the tools and, when on, the enclosure', () => {
    const printer = new MockPrinter('XL_2');
    const info = () =>
      get(printer, '/api/v1/info').body as {
        tool_count?: number;
        tools?: Record<string, unknown>;
        enclosure?: { enabled: boolean };
      };
    expect(info().tool_count).toBe(5);
    expect(Object.values(info().tools ?? {}).map(Boolean)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
    printer.setDocks([1, 2, 4, 5]);
    expect(Object.values(info().tools ?? {}).map(Boolean)).toEqual([
      true,
      true,
      false,
      true,
      true,
    ]);
    expect(info()).not.toHaveProperty('enclosure');
    printer.enclosure = { temp: 26 };
    expect(info().enclosure?.enabled).toBe(true);
    printer.reset();
    expect(info()).not.toHaveProperty('enclosure');
  });
});

describe('seeded printer', () => {
  it.each([
    'MK4S',
    'XL',
    'XL_2',
    'XL_SINGLE',
    'XL_GAP',
    'COREONE',
    'COREONE_INDX',
  ] as const)(
    '%s starts idle and cold with files on the USB stick',
    (model) => {
      const printer = new MockPrinter(model);
      expect(printer.state).toBe('IDLE');
      expect(printer.job).toBeUndefined();
      expect(printer.files.length).toBeGreaterThanOrEqual(6);
      expect(printer.tools.every((t) => t.temp < 30 && t.target === 0)).toBe(
        true,
      );
      expect(
        new Set(
          printer.files.map((f) => `${f.dir}/${f.name}/${f.display_name}`),
        ).size,
      ).toBe(printer.files.length);
      expect(
        printer.files.every((f) =>
          /^[A-Z0-9_]{1,6}~\d+\.(BGC|GCO)$/.test(f.name),
        ),
      ).toBe(true);
    },
  );

  it('lists folders, including the ones an OS leaves, and nested files', () => {
    const printer = new MockPrinter();
    expect(printer.list('').folders).toEqual(
      expect.arrayContaining(['.Trashes', 'organizers', 'toys']),
    );
    expect(printer.list('toys').folders).toEqual(['dragons']);
    expect(printer.list('toys/dragons').files).toHaveLength(1);
  });

  it('serves a nested folder and prints a file from it', () => {
    const printer = new MockPrinter();
    const res = handleApi(printer, {
      method: 'GET',
      path: '/api/v1/files/usb/toys/dragons',
      headers: authed(printer),
    });
    const children = (res.body as { children: { name: string }[] }).children;
    expect(children).toHaveLength(1);
    const started = handleApi(printer, {
      method: 'POST',
      path: `/api/v1/files/usb/toys/dragons/${children[0]?.name ?? ''}`,
      headers: authed(printer),
    });
    expect(started.status).toBe(204);
  });

  it('lists the newest file first', () => {
    const [first, second] = new MockPrinter().files.filter(
      (f) => !f.display_name.startsWith('.'),
    );
    expect(first?.m_timestamp).toBeGreaterThan(second?.m_timestamp ?? Infinity);
  });

  it('runs a print for the time the slicer estimated', () => {
    const printer = new MockPrinter();
    const [file] = printer.files;
    printer.startPrint(file?.name ?? '');
    expect(printer.job?.time_remaining).toBe(file?.print_time);
  });

  it('gives an uploaded file a free short name', () => {
    const printer = new MockPrinter();
    const before = printer.files.length;
    const name = printer.upload('3DBenchy_other.bgcode', 10);
    expect(name).toMatch(/^3DBENC~\d\.BGC$/);
    expect(printer.file(name)).toBeDefined();
    expect(printer.files).toHaveLength(before + 1);
  });

  it('takes firmware into the USB root only, like the printer', () => {
    const printer = new MockPrinter();
    const before = printer.files.length;
    const put = (path: string, headers: Record<string, string> = {}) =>
      handleApi(printer, {
        method: 'PUT',
        path: `/api/v1/files/usb/${path}`,
        body: new Uint8Array(4),
        headers: { ...authed(printer), ...headers },
      }).status;
    expect(put('MK4_MK4S_MK3.9_MK3.9S_firmware_8.0.2.bbf')).toBe(201);
    expect(put('toys/MK4_MK4S_MK3.9_MK3.9S_firmware_8.0.2.bbf')).toBe(422);
    expect(
      put('MK4_MK4S_MK3.9_MK3.9S_firmware_8.0.2.bbf', {
        'print-after-upload': '?1',
      }),
    ).toBe(422);
    expect(put('notes.txt')).toBe(415);
    expect(printer.firmwareUploads).toEqual([
      'MK4_MK4S_MK3.9_MK3.9S_firmware_8.0.2.bbf',
    ]);
    expect(printer.files).toHaveLength(before);
  });
});

const send = (
  printer: MockPrinter,
  method: string,
  path: string,
  body?: unknown,
  query?: string,
) =>
  handleApi(printer, {
    method,
    path,
    ...(query !== undefined && { query }),
    headers: authed(printer),
    ...(body !== undefined && {
      body: new TextEncoder().encode(JSON.stringify(body)),
    }),
  });

describe('PrusaLink 2 API', () => {
  it('reports tools, materials and features in /info, with an ETag', () => {
    const printer = new MockPrinter('XL');
    const res = get(printer, '/api/v1/info');
    const info = res.body as {
      tool_count: number;
      tools: Record<string, { material_package_instance?: unknown }>;
      features: string[];
    };
    expect(info.tool_count).toBe(5);
    expect(Object.keys(info.tools)).toEqual(['0', '1', '2', '3', '4']);
    expect(info.features).toContain('cancel_object');
    const again = handleApi(printer, {
      method: 'GET',
      path: '/api/v1/info',
      headers: { ...authed(printer), 'if-none-match': res.headers?.etag },
    });
    expect(again.status).toBe(304);
  });

  it('answers ?expanded=true with every tool, or 404 like old firmware', () => {
    const printer = new MockPrinter('XL_2');
    printer.parked = false;
    printer.activeTool = 1;
    const res = send(
      printer,
      'GET',
      '/api/v1/status',
      undefined,
      'expanded=true',
    );
    const tools = (
      res.body as {
        printer: { tools: Record<string, { active: boolean } | null> };
      }
    ).printer.tools;
    // Five docks, three of them empty.
    expect(tools).toMatchObject({ '2': null, '3': null, '4': null });
    expect(tools['1']?.active).toBe(true);
    printer.apiV2 = false;
    expect(
      send(printer, 'GET', '/api/v1/status', undefined, 'expanded=true').status,
    ).toBe(404);
    expect(get(printer, '/api/v1/status').status).toBe(200);
  });

  it('shows a dialog and takes its buttons', () => {
    const printer = new MockPrinter();
    printer.showDialog({
      state: 'ATTENTION',
      code: '12301',
      title: 'FILAMENT RUNOUT',
      text: '…',
      buttons: ['Continue'],
    });
    const d = get(printer, '/api/v1/dialog').body as { dialog_id: number };
    expect(
      send(printer, 'POST', `/api/v1/dialog/${String(d.dialog_id)}`, {
        button: 'Nope',
      }).status,
    ).toBe(400);
    expect(
      send(printer, 'POST', '/api/v1/dialog/999', { button: 'Continue' })
        .status,
    ).toBe(404);
    expect(
      send(printer, 'POST', `/api/v1/dialog/${String(d.dialog_id)}`, {
        button: 'Continue',
      }).status,
    ).toBe(204);
    expect(get(printer, '/api/v1/dialog').status).toBe(204);
  });

  it('lists the objects of a print from its file and cancels one', async () => {
    MockPrinter.fixtures['three-shapes.bgcode'] = new Uint8Array(
      readFileSync(new URL('./fixtures/three-shapes.bgcode', import.meta.url)),
    );
    const printer = new MockPrinter('COREONE_INDX');
    const shapes = printer.files.find(
      (f) => f.fixture === 'three-shapes.bgcode',
    );
    if (!shapes) throw new Error('no fixture file');
    printer.startPrint(shapes.name);
    await expect.poll(() => printer.job?.objects.length).toBe(3);
    const id = String(printer.job?.id);
    const list = get(printer, `/api/v1/job/${id}/objects`).body as {
      objects: { id: number; name: string; canceled: boolean }[];
    };
    expect(list.objects.map((o) => o.name)).toEqual([
      'Shape-Cylinder',
      'Shape-Sphere',
      'Shape-Box',
    ]);
    expect(
      send(printer, 'PUT', `/api/v1/job/${id}/objects/1/cancel`).status,
    ).toBe(204);
    expect(printer.job?.objects[1]?.canceled).toBe(true);
    expect(
      send(printer, 'PUT', `/api/v1/job/${id}/objects/7/cancel`).status,
    ).toBe(404);
  });

  it('preheats only when idle and babysteps only while printing', () => {
    const printer = new MockPrinter();
    expect(
      send(printer, 'PUT', '/api/v1/printer', { z_offset_delta: -0.025 })
        .status,
    ).toBe(409);
    expect(
      send(printer, 'POST', '/api/v1/printer/preheat', { filament: 'PETG' })
        .status,
    ).toBe(204);
    expect(printer.bed.target).toBe(85);
    printer.state = 'PRINTING';
    expect(
      send(printer, 'POST', '/api/v1/printer/preheat', { filament: 'PLA' })
        .status,
    ).toBe(409);
    expect(
      send(printer, 'PUT', '/api/v1/printer', { z_offset_delta: -0.025 })
        .status,
    ).toBe(204);
    expect(printer.zOffset).toBe(-0.025);
    expect(send(printer, 'PUT', '/api/v1/printer', { nope: 1 }).status).toBe(
      422,
    );
  });

  it('loads filament into a tool by the filament’s name, as the firmware', () => {
    const printer = new MockPrinter('XL');
    const load = (body: unknown, tool = '2') =>
      send(printer, 'POST', `/api/v1/tools/${tool}/filament`, body).status;
    expect(load({ command: 'load', filament: 'PETG', color: '#00ff00' })).toBe(
      202,
    );
    expect(load({ command: 'load', filament: 'PLA' })).toBe(409);
    // The person at the printer takes the old filament out, puts PETG in.
    for (let i = 0; i < 5; i++) printer.tick();
    printer.answer('removed');
    printer.answer('inserted');
    for (let i = 0; i < 4; i++) printer.tick();
    expect(printer.tools[2]).toMatchObject({
      material: 'PETG',
      color: '#00ff00',
    });
    expect(printer.state).toBe('IDLE');
    expect(load({ command: 'load', filament: 'UNOBTAINIUM' })).toBe(422);
    expect(load({ command: 'load' })).toBe(422);
    expect(load({ command: 'load', filament: 'PLA', color: 'red' })).toBe(422);
    expect(load({ command: 'eat' })).toBe(422);
    expect(load({ command: 'unload' }, '9')).toBe(404);
    expect(load({ command: 'unload' }, '0.1')).toBe(404);
    expect(
      send(printer, 'PUT', '/api/v1/tools/2/filament', { command: 'unload' })
        .status,
    ).toBe(405);
  });

  it('loads an MMU slot by its "0.N" id', () => {
    const printer = new MockPrinter('MK4S');
    printer.mmu = true;
    expect(
      send(printer, 'POST', '/api/v1/tools/0.2/filament', {
        command: 'load',
        filament: 'ASA',
      }).status,
    ).toBe(202);
  });

  it('answers only the error API on the red screen', () => {
    const printer = new MockPrinter('MK4S');
    printer.crash({
      title: 'interrupts_common.cpp:21',
      text: 'MemManage_Handler',
    });
    expect(get(printer, '/api/v1/status').body).toEqual({
      printer: { state: 'ERROR' },
    });
    expect(get(printer, '/api/v1/info').status).toBe(404);
    expect(get(printer, '/api/v1/dialog').body).toMatchObject({
      state: 'ERROR',
      buttons: [],
      title: 'interrupts_common.cpp:21',
    });
    expect(get(printer, '/api/v1/diagnostics/dump').status).toBe(200);
    expect(send(printer, 'POST', '/api/v1/printer/reset', {}).status).toBe(202);
  });

  it('keeps a crash dump to download and mark sent, and logs to USB', () => {
    const printer = new MockPrinter('MK4S');
    expect(get(printer, '/api/v1/diagnostics/dump').status).toBe(404);
    printer.crashDump = { size: 10, exported: false };
    expect(get(printer, '/api/v1/diagnostics').body).toMatchObject({
      crash_dump: { present: true, exported: false },
      log_to_file: false,
    });
    expect(send(printer, 'DELETE', '/api/v1/diagnostics/dump').status).toBe(
      204,
    );
    expect(printer.crashDump.exported).toBe(true);
    expect(
      send(printer, 'PUT', '/api/v1/diagnostics', { log_to_file: true }).status,
    ).toBe(204);
    expect(printer.logToFile).toBe(true);
  });

  it('lists firmware in the root and flashes only newer ones', () => {
    const printer = new MockPrinter('COREONE');
    printer.firmwareUploads = seedFirmware('COREONE');
    const root = get(printer, '/api/v1/files/usb').body as {
      children: { type: string; name: string; display_name: string }[];
    };
    const firmware = root.children.filter((c) => c.type === 'FIRMWARE');
    expect(firmware).toHaveLength(3);
    const meta = (name: string) =>
      (
        get(printer, `/api/v1/files/usb/${name}`).body as {
          meta: { relation: string; compatible: boolean };
        }
      ).meta;
    const [newer, older, other] = firmware.map((f) => f.name);
    expect(meta(newer ?? '')).toMatchObject({
      relation: 'newer',
      compatible: true,
    });
    expect(
      send(printer, 'POST', `/api/v1/files/usb/${older ?? ''}`).status,
    ).toBe(409);
    expect(
      send(printer, 'POST', `/api/v1/files/usb/${other ?? ''}`).status,
    ).toBe(422);
    expect(
      send(printer, 'POST', `/api/v1/files/usb/${newer ?? ''}`).status,
    ).toBe(202);
    expect(printer.firmware).toBe('8.0.2');
    expect(get(printer, '/api/version').status).toBe(503);
  });

  it('refuses a tool mapping that uses a tool twice, as the firmware', () => {
    const printer = new MockPrinter('XL');
    const file = printer.files[0]?.name ?? '';
    const start = (tool_mapping: unknown) =>
      send(printer, 'POST', `/api/v1/files/usb/${file}`, { tool_mapping });
    expect(start({ '1': [1, 1] }).status).toBe(400);
    expect(start({ '1': [3], '2': [3] }).status).toBe(400);
    expect(start({ '1': [1, 2], '2': [2] }).status).toBe(400);
    expect(start({ '1': [9] }).status).toBe(400);
    expect(start({ '1': [3, 5], '2': [1] }).status).toBe(204);
    expect(printer.job?.mapping).toEqual({ '1': [3, 5], '2': [1] });
  });

  it('stops on its print preview with a report, and refuses Print past an abort', async () => {
    MockPrinter.fixtures['four-colours.gcode'] = new Uint8Array(
      readFileSync(new URL('./fixtures/four-colours.gcode', import.meta.url)),
    );
    const printer = new MockPrinter('COREONE_INDX');
    const four = printer.files.find((f) => f.fixture === 'four-colours.gcode');
    if (!four) throw new Error('no fixture file');
    printer.header(four);
    await expect.poll(() => printer.header(four)).toBeDefined();
    expect(get(printer, '/api/v1/print/checks').status).toBe(409);
    const path = `/api/v1/files/usb/${four.name}`;
    // Filament 4 unmapped: the printer previews, and Print is refused.
    expect(
      send(printer, 'POST', path, {
        tool_mapping: { '1': [1], '2': [2], '3': [3] },
      }).status,
    ).toBe(204);
    expect(printer.state).toBe('ATTENTION');
    const report = get(printer, '/api/v1/print/checks').body as {
      printable: boolean;
      checks: { check: string; level: string; gcode_tool?: number }[];
    };
    expect(report.printable).toBe(false);
    expect(report.checks).toContainEqual(
      expect.objectContaining({ check: 'Unmapped tool', gcode_tool: 4 }),
    );
    const proposed = send(
      printer,
      'GET',
      '/api/v1/print/checks',
      undefined,
      'tool_mapping=1:1,2:2,3:3,4:4',
    ).body as { checks: { level: string }[] };
    expect(proposed.checks.every((c) => c.level !== 'abort')).toBe(true);
    expect(
      send(
        printer,
        'GET',
        '/api/v1/print/checks',
        undefined,
        'tool_mapping=1:1,2:1',
      ).status,
    ).toBe(400);
    // A G-code tool named twice is refused.
    expect(
      send(
        printer,
        'GET',
        '/api/v1/print/checks',
        undefined,
        'tool_mapping=1:1,2:2,1:3',
      ).status,
    ).toBe(400);
    // Percent-encoded or not, as the firmware reads it.
    expect(
      send(
        printer,
        'GET',
        '/api/v1/print/checks',
        undefined,
        'tool_mapping=1%3A1%2C2%3A2%2C3%3A3%2C4%3A4',
      ).status,
    ).toBe(200);
    const id = String(printer.dialog?.id);
    const refused = send(printer, 'POST', `/api/v1/dialog/${id}`, {
      button: 'Print',
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toBe('409: Conflict\n\nUnmapped tool');
    expect(
      send(printer, 'POST', `/api/v1/dialog/${id}`, { button: 'Abort' }).status,
    ).toBe(204);
    expect(printer.state).toBe('IDLE');
    expect(printer.job).toBeUndefined();
  });

  it('asks to confirm a change all the printer warns about', () => {
    const printer = new MockPrinter('XL');
    const items = { '0': { action: 'change', filament: 'PA' } };
    const warned = send(printer, 'POST', '/api/v1/filament/change-all', {
      items,
    });
    expect(warned.status).toBe(409);
    expect(warned.body).toEqual({
      reason: 'needs_confirm',
      warnings: [{ tool: '0', check: 'Nozzle not hardened' }],
    });
    expect(
      send(printer, 'POST', '/api/v1/filament/change-all', {
        items,
        confirm: true,
      }).status,
    ).toBe(202);
  });

  it('changes the filaments of several tools by Connect id, as the firmware', () => {
    const printer = new MockPrinter('XL');
    expect(
      send(printer, 'GET', '/api/v1/filament/change-all', undefined, 'for=x')
        .status,
    ).toBe(409);
    const items = {
      '0': { action: 'change', filament: 'PETG', color: '#00ff00' },
      '4': { action: 'unload' },
      '1': { action: 'keep' },
    };
    expect(
      send(printer, 'POST', '/api/v1/filament/change-all', { items }).status,
    ).toBe(202);
    for (let i = 0; i < 6; i++) printer.tick();
    expect(printer.tools[0]).toMatchObject({
      material: 'PETG',
      color: '#00ff00',
    });
    expect(printer.tools[4]?.material).toBe('---');
    expect(
      send(printer, 'POST', '/api/v1/filament/change-all', {
        items: { '9': { action: 'unload' } },
      }).status,
    ).toBe(422);
  });

  it('maps to the MMU3 slots while it is on', () => {
    const printer = new MockPrinter('MK4S');
    printer.mmu = true;
    const info = get(printer, '/api/v1/info').body as {
      tools: Record<string, unknown>;
      features: string[];
    };
    expect(Object.keys(info.tools)).toEqual([
      '0',
      '0.0',
      '0.1',
      '0.2',
      '0.3',
      '0.4',
    ]);
    expect(info.features).toContain('tool_mapping');
    const status = send(
      printer,
      'GET',
      '/api/v1/status',
      undefined,
      'expanded=true',
    ).body as {
      printer: {
        tools: Record<string, { type: string }>;
        info_revision: number;
      };
    };
    expect(status.printer.tools['0.4']?.type).toBe('FFF_FEEDER_SLOT');
    const file = printer.files[0]?.name ?? '';
    // Slot 5 is empty: the printer takes it and says so in its preview.
    expect(
      send(printer, 'POST', `/api/v1/files/usb/${file}`, {
        tool_mapping: { '1': [6] },
      }).status,
    ).toBe(400);
    expect(
      send(printer, 'POST', `/api/v1/files/usb/${file}`, {
        tool_mapping: { '1': [2] },
      }).status,
    ).toBe(204);
  });
});
