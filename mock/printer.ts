import { defaultMapping, report } from './checks.ts';
import type { components } from '../src/lib/api/schema';
import { parseFileName } from '../src/lib/files/name.ts';
import { gcodeFilaments } from '../src/lib/printer/tool-mapping.ts';
import {
  type Header,
  type PlateObject,
  readHeader,
  readObjectsInfo,
} from '../src/lib/files/header.ts';
import {
  ambient,
  FILAMENTS,
  seedFiles,
  seedSlots,
  seedTools,
  shortName,
} from './seed.ts';
import { MockNonces } from './nonces.ts';
import { MockPairing } from './pairing.ts';

type Schemas = components['schemas'];
export type PrinterState = Schemas['StatusPrinter']['state'];

/// XL is the five-tool XL, XL_2 a two-tool one, XL_SINGLE the one-tool XL
/// and XL_GAP one with tools in docks 1, 2, 4 and 5: the same firmware and
/// the same /api/version; /api/v1/info reports five docks, null where one
/// is empty.
export type PrinterModel =
  'MK4S' | 'XL' | 'XL_2' | 'XL_SINGLE' | 'XL_GAP' | 'COREONE' | 'COREONE_INDX';

export interface MockTool {
  temp: number;
  target: number;
  material: string;
  color?: string | undefined;
  /// An empty dock of an XL: no tool there.
  absent?: boolean;
}

/// What the printer shows on its screen and PrusaLink 2 bridges to
/// /api/v1/dialog. `kind` says what pressing a button does in the mock.
export interface MockDialog {
  id: number;
  state: 'ATTENTION' | 'ERROR';
  code?: string | undefined;
  title: string;
  text: string;
  buttons: string[];
  /// mismatch: the filament question; preview: the print preview's tools
  /// mapping screen (or its G-code warning on a single-tool printer).
  kind?: 'mismatch' | 'preview' | 'question' | undefined;
}

export interface Change {
  tool: MockTool;
  /// '---' unloads.
  material: string;
  color?: string | undefined;
}

export interface MockObject {
  name: string;
  polygon: PlateObject['polygon'];
  canceled: boolean;
}

/// The states Connect and PrusaLink 2 take a preheat, a filament load or a
/// firmware flash in.
export const IDLE_STATES: readonly PrinterState[] = [
  'IDLE',
  'READY',
  'FINISHED',
  'STOPPED',
];

export interface MockFile {
  /// Folder on the stick, '' for the root, 'a/b' for nested ones.
  dir: string;
  name: string;
  display_name: string;
  size: number;
  m_timestamp: number;
  /// Seconds, as the slicer estimated.
  print_time: number;
  /// The text of a small upload (a helper job's G-code).
  gcode?: string;
  /// The bytes of an upload, or of a fixture the dev server or demo loaded,
  /// for downloads.
  data?: Uint8Array;
  /// A file in mock/fixtures that `MockPrinter.fixtures` holds.
  fixture?: string;
}

/// Where a filament change is: heating, waiting for the old filament to come
/// out or the new one to go in, then purging.
export type FilamentStep = 'heating' | 'remove' | 'insert' | 'purging';

export interface MockJob {
  id: number;
  file: MockFile;
  progress: number;
  time_printing: number;
  time_remaining: number;
  /// From the file's objects_info, once read; empty without one.
  objects: MockObject[];
  /// The tool mapping the print started with.
  mapping?: Record<string, number[]> | undefined;
}

/// The `printer` field of /api/version (src/lib/printer/models.ts).
export const PRINTER_CODE: Record<PrinterModel, string> = {
  MK4S: '1.4.1',
  XL: '3.1.0',
  XL_2: '3.1.0',
  XL_SINGLE: '3.1.0',
  XL_GAP: '3.1.0',
  COREONE: '7.1.0',
  COREONE_INDX: '7.10.0',
};

const HOSTNAME: Record<PrinterModel, string> = {
  MK4S: 'prusa-mk4s',
  XL: 'prusa-xl',
  XL_2: 'prusa-xl',
  XL_SINGLE: 'prusa-xl',
  XL_GAP: 'prusa-xl',
  COREONE: 'prusa-core-one',
  COREONE_INDX: 'prusa-core-one-indx',
};

/// The printer the dev server pretends to be. The dev panel edits it through
/// /__mock/*; the REST handlers read it. Time advances on `tick()`.
export class MockPrinter {
  /// Simulated seconds per real second, so a demo print visibly progresses.
  timeScale = 20;
  /// One release behind the latest, so the demo shows the update notice.
  firmware = '8.0.1';
  /// Whether a USB stick is in the printer.
  usb = true;
  /// Answers nothing, like a printer off the network.
  offline = false;
  /// The PrusaLink password; the dev panel shows it.
  apiKey = 'mockapikey12345';
  readonly pairing = new MockPairing();
  readonly nonces = new MockNonces();
  model: PrinterModel = 'MK4S';
  state: PrinterState = 'IDLE';
  bed = { temp: 22, target: 0 };
  /// Fan speeds in RPM the dev panel set; else the hotend fan runs above
  /// Marlin's EXTRUDER_AUTO_FAN_TEMPERATURE and the print fan while printing.
  fans: { hotend?: number; print?: number } = {};
  tools: MockTool[] = [];
  activeTool = 0;
  /// No tool picked: a toolchanger parks them all when idle, and PrusaLink
  /// then reports no material (FilamentType::for_tool(NoTool) in Buddy).
  parked = false;
  /// An MMU3 attached and turned on (/api/v1/info `mmu`). Kept across a model
  /// switch only where the model can carry one.
  mmu = false;
  axis = { x: 0, y: 0, z: 0 };
  speed = 100;
  flow = 100;
  fanPrint = 0;
  /// Babysteps of this print, in mm.
  zOffset = 0;
  /// Answers the PrusaLink 2 API (/api/v1/info features, expanded status,
  /// dialogs, objects, tune, preheat, filament, firmware flash). Off, it is
  /// a printer on older firmware, which the page does not support; a dev
  /// build pointed at one must not crash.
  apiV2 = true;
  /// The CORE One's chamber; null without one.
  chamber: { temp: number; target: number } | undefined;
  /// The XL's enclosure.
  enclosure: { temp: number } | undefined;
  dialog: MockDialog | undefined;
  #nextDialogId = 1;
  /// Changes whenever an object is cancelled or the list changes.
  objectsRevision = 0;
  files: MockFile[] = [];
  /// Firmware (.bbf) in the USB root, by its long name. Firmware before API v2
  /// does not list them.
  firmwareUploads: string[] = [];
  /// Fixture bytes by name, which the dev server or demo loads.
  static fixtures: Record<string, Uint8Array> = {};
  /// Seconds until a printer flashing firmware answers again.
  #rebooting = 0;
  /// A filament command of API v2 the printer works on.
  /// Filament commands of API v2 the printer works on: one tool, or several
  /// at once (change all).
  #toolOp:
    | {
        changes: Change[];
        ticks: number;
        back: PrinterState;
      }
    | undefined;
  /// The printer's own nozzle check (hw_checks in /info).
  nozzleCheck: 'ignore' | 'warning' | 'abort' = 'warning';
  /// The printer's model check (hw_checks).
  modelCheck: 'ignore' | 'warning' | 'abort' = 'warning';
  /// File headers read so far, for change all.
  #headers = new WeakMap<MockFile, Header | null>();
  /// A filament helper job (M701/M702) and the step it is at. Like the real
  /// printer it waits for a person: the dev panel's buttons take the filament
  /// out, put it in, or cancel.
  #helper:
    | {
        step: FilamentStep;
        material: string;
        color?: string | undefined;
        unload: boolean;
        load: boolean;
        ticks: number;
        tool: MockTool;
        /// A filament command of API v2 rather than a G-code job: the
        /// printer is idle afterwards.
        api?: boolean;
      }
    | undefined;
  /// What the printer asks on its screen in ATTENTION (status_printer.message).
  question: string | undefined;
  /// Folders with nothing printable in them, such as the ones an OS leaves.
  folders: string[] = [];
  job: MockJob | undefined;
  #nextJobId = 1;

  /// Which docks hold a tool, by dock.
  get docks(): boolean[] {
    return this.tools.map((t) => !t.absent);
  }

  /// Puts tools in an XL's docks (from 1, `[1, 2, 4, 5]`) and empties the
  /// others; null puts back the model's seeded tools.
  setDocks(docks: number[] | null) {
    const seeded = seedTools(this.model.startsWith('XL') ? 'XL' : this.model);
    if (!docks) {
      this.tools = seedTools(this.model);
      return;
    }
    this.tools = seeded.map((seed, i) => {
      const old = this.tools[i];
      if (!docks.includes(i + 1)) return { ...seed, absent: true };
      return old && !old.absent ? old : seed;
    });
    if (this.tools[this.activeTool]?.absent) this.parked = true;
  }

  constructor(model: PrinterModel = 'MK4S') {
    this.setModel(model);
  }

  /// Switches model and puts the printer in its seeded state: idle, cold, and
  /// a USB stick of files sliced for that model.
  setModel(model: PrinterModel) {
    this.model = model;
    this.reset();
  }

  reset() {
    this.extraCheck = undefined;
    this.previewQuestion = false;
    this.redScreen = undefined;
    this.crashDump = undefined;
    this.logToFile = false;
    this.nozzleCheck = 'warning';
    this.modelCheck = 'warning';
    this.pairing.reset();
    this.usb = true;
    this.offline = false;
    this.#transition = undefined;
    this.question = undefined;
    this.state = 'IDLE';
    this.job = undefined;
    this.bed = { temp: ambient(9), target: 0 };
    this.fans = {};
    this.tools = seedTools(this.model);
    this.activeTool = 0;
    this.parked = this.model.startsWith('XL') && this.toolCount > 1;
    this.chamber = this.model.startsWith('COREONE')
      ? { temp: ambient(3), target: 0 }
      : undefined;
    this.enclosure = undefined;
    this.dialog = undefined;
    this.#toolOp = undefined;
    this.#rebooting = 0;
    this.fanPrint = 0;
    this.zOffset = 0;
    if (!this.takesMmu) this.mmu = false;
    this.slots = this.takesMmu ? seedSlots() : [];
    this.activeSlot = undefined;
    this.nozzle = {
      hardened: false,
      highFlow: this.model === 'COREONE_INDX',
      highTemp: false,
    };
    this.axis = { x: 0, y: -4, z: 5 };
    this.speed = 100;
    this.flow = 100;
    const seeded = seedFiles(this.model);
    this.files = seeded.files;
    this.folders = seeded.folders;
    this.firmwareUploads = [];
  }

  /// The tools there are; empty docks do not count.
  get toolCount() {
    return this.tools.filter((t) => !t.absent).length;
  }

  /// The bytes a download of `f` answers with, when the mock has them.
  bytes(f: MockFile): Uint8Array | undefined {
    return f.data ?? (f.fixture ? MockPrinter.fixtures[f.fixture] : undefined);
  }

  /// Shows a dialog on the printer's screen, with a new id.
  showDialog(d: Omit<MockDialog, 'id'>) {
    this.dialog = { ...d, id: this.#nextDialogId++ };
    this.state = d.state;
  }

  /// A button pressed on the printer's dialog, from its screen or the API.
  /// A refusal is the failing check's title.
  press(
    id: number,
    button: string,
  ): 'ok' | 'stale' | 'invalid' | { refused: string } {
    const d = this.dialog;
    if (d?.id !== id) return 'stale';
    if (!d.buttons.includes(button)) return 'invalid';
    if (d.kind === 'question' && this.job) {
      this.dialog = undefined;
      if (button === 'Ignore') this.#showPreview();
      else {
        this.job = undefined;
        this.state = 'IDLE';
      }
      return 'ok';
    }
    if (d.kind === 'preview' && this.job) {
      if (button === 'Print') {
        // The firmware's tool_mapping_print_blocker: no Print past an abort.
        const fatal = this.checks(this.job.file, this.job.mapping)?.checks.find(
          (c) => c.level === 'abort',
        );
        if (fatal) return { refused: fatal.check };
      } else {
        this.dialog = undefined;
        this.job = undefined;
        this.bed.target = 0;
        this.cool();
        this.state = 'IDLE';
        return 'ok';
      }
    }
    this.dialog = undefined;
    this.question = undefined;
    if (d.kind === 'mismatch' && button === 'Abort') {
      this.state = 'STOPPED';
      this.cool();
    } else {
      this.state = this.job ? 'PRINTING' : 'IDLE';
    }
    return 'ok';
  }

  get rebooting() {
    return this.#rebooting > 0;
  }

  /// Flashes the firmware and restarts: it answers nothing for a few seconds.
  flash(version: string) {
    this.firmware = version;
    this.#rebooting = 6;
    this.offline = true;
  }

  /// A filament load, change or unload by API v2; `material` '---' unloads.
  /// Like the firmware's own, it heats, then asks the person to take the
  /// old filament out and put the new one in.
  toolFilament(tool: number | MockTool, material: string, color?: string) {
    const t = typeof tool === 'number' ? this.tools[tool] : tool;
    if (!t) return;
    // An MMU slot heats the head it feeds.
    const head = this.slots.includes(t) ? this.tools[0] : t;
    if (head) head.target = 230;
    this.state = 'BUSY';
    this.#helper = {
      step: 'heating',
      material,
      color,
      unload: t.material !== '---',
      load: material !== '---',
      ticks: 0,
      tool: t,
      api: true,
    };
  }

  /// The MMU3's five slots, which tool mapping maps to while it is on.
  slots: MockTool[] = [];
  /// The slot feeding the nozzle; undefined while none is loaded.
  activeSlot: number | undefined;
  /// Every tool's nozzle (/api/v1/info features); the INDX ships high flow.
  nozzle = { hardened: false, highFlow: false, highTemp: false };

  /// What a print's extruders map to: the MMU's slots while it is on, else
  /// the tools; Connect's ids are `"0.N"` and `"N"`.
  get targets(): { id: string; tool: MockTool }[] {
    return this.mmu
      ? this.slots.map((tool, i) => ({ id: `0.${String(i)}`, tool }))
      : this.tools.map((tool, i) => ({ id: String(i), tool }));
  }

  /// The printer's change all: it heats every head involved, then changes
  /// them one by one.
  changeFilaments(changes: Change[]) {
    this.#toolOp = { changes, ticks: 3 + changes.length, back: this.state };
    for (const c of changes) {
      const head = this.mmu ? this.tools[0] : c.tool;
      if (head) head.target = 230;
    }
    if (IDLE_STATES.includes(this.state)) this.state = 'BUSY';
  }

  /// A file's header, read once from its bytes; undefined until read.
  header(f: MockFile): Header | undefined {
    const known = this.#headers.get(f);
    if (known !== undefined) return known ?? undefined;
    const bytes = this.bytes(f);
    if (bytes) {
      this.#headers.set(f, null);
      void readHeader(new Blob([bytes.slice()]).stream()).then((h) =>
        this.#headers.set(f, h ?? null),
      );
    }
    return undefined;
  }

  /// Heats for a filament, or cools down with undefined.
  /// Every tool heats on its own (the XL); the INDX has one heated
  /// toolhead, for the picked tool only.
  get perToolHeating() {
    return this.model.startsWith('XL') && this.toolCount > 1;
  }

  /// Whether `tool` can heat now: on the INDX only the picked one.
  heats(tool: number) {
    return (
      this.model !== 'COREONE_INDX' ||
      (!this.parked && tool === this.activeTool)
    );
  }

  preheat(name: string | undefined, tool?: number) {
    const preset = FILAMENTS.find((f) => f.name === name);
    if (!preset) {
      this.cool();
      return;
    }
    // Without a tool: every tool that heats (the picked one on the INDX).
    this.tools.forEach((t, i) => {
      if ((tool === undefined || tool === i) && this.heats(i))
        t.target = preset.nozzle;
    });
    this.bed.target = preset.bed;
    if (this.chamber && preset.chamber) this.chamber.target = preset.chamber;
  }

  /// The object the head is on: it moves through the objects left as the
  /// print goes on.
  get currentObject(): number | undefined {
    const job = this.job;
    if (!job) return undefined;
    // A cancelled object being printed: the moves already planned finish
    // first, then the printer goes on to the next one.
    if (this.#skipping) return this.#skipping.id;
    const left = job.objects
      .map((o, i) => ({ o, i }))
      .filter(({ o }) => !o.canceled);
    if (!left.length) return undefined;
    const layer = Math.floor(job.time_printing / 30);
    return left[layer % left.length]?.i;
  }

  #skipping: { id: number; ticks: number } | undefined;

  /// A print of several filaments changes tools as it goes: every five
  /// seconds the next extruder's tool (or MMU slot), by the start's mapping
  /// or 1:1; the INDX heats the one it picks.
  #changeTools(job: MockJob) {
    const used = gcodeFilaments(this.header(job.file)).map(
      (f) => (job.mapping?.[String(f.index)]?.[0] ?? f.index) - 1,
    );
    if (used.length < 2) return;
    const next =
      used[Math.floor(job.time_printing / (5 * this.timeScale)) % used.length];
    if (next === undefined) return;
    if (this.mmu) {
      this.activeSlot = next;
      return;
    }
    const tool = this.tools[next];
    if (!tool || tool.absent) return;
    if (this.activeTool !== next && !this.perToolHeating) {
      const old = this.tools[this.activeTool];
      if (old) old.target = 0;
    }
    this.activeTool = next;
    this.parked = false;
    tool.target = 215;
  }

  setCanceled(id: number, canceled: boolean): boolean {
    const o = this.job?.objects[id];
    if (!o) return false;
    if (canceled && id === this.currentObject)
      this.#skipping = { id, ticks: 2 };
    o.canceled = canceled;
    this.objectsRevision++;
    return true;
  }

  async #readObjects(job: MockJob) {
    const bytes = this.bytes(job.file);
    if (!bytes) return;
    const objects = await readObjectsInfo(new Blob([bytes.slice()]).stream());
    if (this.job !== job || !objects) return;
    job.objects = objects.map((o) => ({ ...o, canceled: false }));
    this.objectsRevision++;
  }

  get activeToolState(): MockTool {
    const tool = this.tools[this.activeTool];
    if (!tool)
      throw new Error(`no tool ${String(this.activeTool)} on ${this.model}`);
    return tool;
  }

  /// The printers an MMU3 fits (MK4S, CORE One).
  get takesMmu() {
    return this.model === 'MK4S' || this.model === 'COREONE';
  }

  get hostname() {
    return HOSTNAME[this.model];
  }

  /// A file by its path on the stick, `dir/NAME~1.BGC`.
  file(path: string): MockFile | undefined {
    return this.files.find((f) => filePath(f) === path);
  }

  /// What a folder holds: its files and the folders directly under it.
  list(dir: string): { files: MockFile[]; folders: string[] } {
    const prefix = dir ? `${dir}/` : '';
    const sub = new Set<string>();
    for (const d of [...this.files.map((f) => f.dir), ...this.folders]) {
      if (d.startsWith(prefix) && d !== dir) {
        const next = d.slice(prefix.length).split('/')[0];
        if (next) sub.add(next);
      }
    }
    return {
      files: this.files.filter((f) => f.dir === dir),
      folders: [...sub].sort(),
    };
  }

  /// Starts a print; with a tool mapping (extruder to tools, 1-based) the
  /// printer skips its own mapping and filament check, as the firmware does.
  /// The print preview's next screen: the tools mapping, or the G-code
  /// warning on a single-tool printer.
  #showPreview() {
    const code = this.#errorPrefix;
    this.showDialog(
      this.mapsTools
        ? {
            state: 'ATTENTION',
            code: `${code}814`,
            title: 'Tool mapping',
            text: 'Changes of mapping available only in the Printer UI. Select Print to start the print with defaults.',
            buttons: ['Abort', 'Print'],
            kind: 'preview',
          }
        : {
            state: 'ATTENTION',
            code: `${code}803`,
            title: 'Warning',
            text: "The G-code isn't fully compatible",
            buttons: ['Abort', 'Print'],
            kind: 'preview',
          },
    );
  }

  /// The printer's error code prefix.
  get #errorPrefix() {
    if (this.model.startsWith('XL')) return '17';
    if (this.model.startsWith('COREONE')) return '27';
    return '13';
  }

  /// The preview asks about calibrations first (the sim's uncalibrated
  /// XL does).
  previewQuestion = false;

  /// Whether a print's G-code tools map to the printer's tools or slots.
  get mapsTools() {
    return this.mmu || this.tools.length > 1;
  }

  /// The firmware's report of a print with a mapping (the printer's default
  /// without one); undefined on firmware without PrusaLink 2.
  checks(file: MockFile, mapping?: Record<string, number[]>) {
    if (!this.apiV2) return undefined;
    const r = report(
      this,
      file,
      mapping ?? (this.mapsTools ? defaultMapping(this, file) : {}),
      this.mapsTools,
    );
    const extra = this.extraCheck;
    if (!extra) return r;
    const abort = !r.printable || extra.level === 'abort';
    let level = r.level === 'ok' ? 'warning' : r.level;
    if (abort) level = 'abort';
    return { printable: !abort, level, checks: [...r.checks, extra] };
  }

  /// The red screen the printer booted into (a BSOD has no code); it then
  /// answers only the error API (error_api.cpp in Buddy).
  redScreen: { code?: string; title: string; text: string } | undefined;
  /// The dialog id of the red screen, random per boot.
  redScreenId = 0;
  /// A crash dump in the external flash (/api/v1/diagnostics).
  crashDump: { size: number; exported: boolean } | undefined;
  /// Logging to /usb/log.txt.
  logToFile = false;

  /// Boots into the red screen with a dump, as after a BSOD or a fatal
  /// error; undefined boots normally.
  crash(screen: { code?: string; title: string; text: string } | undefined) {
    this.redScreen = screen;
    this.redScreenId = 1000 + Math.floor(Math.random() * 1e6);
    if (screen) {
      this.crashDump = { size: 262_667, exported: false };
      this.job = undefined;
      this.dialog = undefined;
      this.state = 'ERROR';
    } else this.state = 'IDLE';
  }

  /// A check of the printer's the page does not make (the dev panel's).
  extraCheck:
    { check: string; level: 'warning' | 'abort'; tool?: string } | undefined;

  startPrint(path: string, mapping?: Record<string, number[]>): boolean {
    const f = this.file(path);
    if (
      !f ||
      this.state === 'PRINTING' ||
      this.state === 'PAUSED' ||
      this.dialog?.kind === 'preview'
    ) {
      return false;
    }
    this.job = {
      id: this.#nextJobId++,
      file: f,
      progress: 0,
      time_printing: 0,
      time_remaining: f.print_time,
      objects: [],
      mapping,
    };
    this.zOffset = 0;
    this.objectsRevision++;
    void this.#readObjects(this.job);
    // A filament helper job (M701/M702): heats, swaps, finishes.
    const load = /M701 S"([A-Z]+)"/.exec(f.gcode ?? '');
    if (load || f.gcode?.includes('M702')) {
      this.state = 'BUSY';
      this.activeToolState.target = 230;
      this.#helper = {
        step: 'heating',
        material: load?.[1] ?? '---',
        unload: f.gcode?.includes('M702') ?? false,
        load: !!load,
        ticks: 0,
        tool: this.activeToolState,
      };
      return true;
    }
    this.bed.target = 60;
    this.activeToolState.target = 215;
    // Like the firmware's print preview: a file for another filament than the
    // loaded one stops for a question on the printer's screen.
    const wanted = new Set(parseFileName(f.display_name).materials);
    const loaded = this.activeToolState.material.toUpperCase();
    if (!mapping && wanted.size === 1 && !wanted.has(loaded)) {
      this.question = `Filament mismatch: the file is for ${[...wanted].join('')}, ${loaded} is loaded.`;
      this.showDialog({
        state: 'ATTENTION',
        code: '12608',
        title: 'FILAMENT MISMATCH',
        text: this.question,
        buttons: ['Print', 'Abort'],
        kind: 'mismatch',
      });
    } else if (this.checks(f, mapping)?.level === 'abort' && !this.mapsTools) {
      // A single-tool printer's preview aborts on an abort check.
      this.job = undefined;
      this.bed.target = 0;
      this.cool();
    } else if (this.checks(f, mapping)?.level !== 'ok' && this.apiV2) {
      // Anything but fully compatible stops on the printer's preview, as
      // PreviewSkipIfAble::all does; first with its own questions.
      if (this.previewQuestion)
        this.showDialog({
          state: 'ATTENTION',
          code: `${this.#errorPrefix}801`,
          title: 'Warning',
          text: 'Please complete Calibrations & Tests before using the printer.',
          buttons: ['Ignore', 'Calibrate'],
          kind: 'question',
        });
      else this.#showPreview();
    } else {
      this.state = 'PRINTING';
      this.question = undefined;
    }
    return true;
  }

  /// Like the real printer, pause, resume and stop take a few seconds: it
  /// finishes the move, parks or unparks the head, then reports the state.
  /// Seconds of real time, whatever the print speed.
  transitionSeconds = 4;
  #transition: { to: PrinterState; ticks: number } | undefined;

  stop() {
    if (this.job)
      this.#transition = { to: 'STOPPED', ticks: this.transitionSeconds };
  }

  pause() {
    if (this.state === 'PRINTING')
      this.#transition = { to: 'PAUSED', ticks: this.transitionSeconds };
  }

  resume() {
    if (this.state === 'PAUSED')
      this.#transition = { to: 'PRINTING', ticks: this.transitionSeconds };
  }

  #settle() {
    const t = this.#transition;
    if (!t || --t.ticks > 0) return;
    this.#transition = undefined;
    this.state = t.to;
    if (t.to === 'STOPPED') this.cool();
  }

  /// Stores an upload under its 8.3 name and returns its path.
  upload(
    path: string,
    size: number,
    gcode?: string,
    data?: Uint8Array,
  ): string {
    const slash = path.lastIndexOf('/');
    const dir = slash < 0 ? '' : path.slice(0, slash);
    const displayName = path.slice(slash + 1);
    this.files = this.files.filter(
      (f) => !(f.dir === dir && f.display_name === displayName),
    );
    const taken = new Set(
      this.files.filter((f) => f.dir === dir).map((f) => f.name),
    );
    const name = shortName(displayName, taken);
    this.files.unshift({
      dir,
      name,
      display_name: displayName,
      size,
      m_timestamp: Math.floor(Date.now() / 1000),
      print_time: 45 * 60,
      ...(gcode !== undefined && { gcode }),
      ...(data && { data }),
    });
    return dir ? `${dir}/${name}` : name;
  }

  delete(path: string): boolean {
    const f = this.file(path);
    if (!f || (this.job?.file === f && this.state === 'PRINTING')) return false;
    this.files = this.files.filter((x) => x !== f);
    return true;
  }

  /// The step a filament change waits at, for the dev panel.
  get filamentStep(): FilamentStep | undefined {
    return this.#helper?.step;
  }

  /// What a person does at the printer during a filament change.
  answer(action: 'removed' | 'inserted' | 'cancel') {
    const helper = this.#helper;
    if (!helper) return;
    if (action === 'cancel') {
      // Cancelled after the old filament came out: nothing is loaded.
      if (helper.step === 'insert' && helper.unload)
        helper.tool.material = '---';
      this.#endHelper('STOPPED');
    } else if (action === 'removed' && helper.step === 'remove') {
      if (helper.load) this.#ask('insert');
      else {
        helper.tool.material = '---';
        this.#endHelper('FINISHED');
      }
    } else if (action === 'inserted' && helper.step === 'insert') {
      helper.step = 'purging';
      helper.ticks = 0;
      this.state = 'BUSY';
      this.question = undefined;
    }
  }

  #ask(step: 'remove' | 'insert') {
    if (!this.#helper) return;
    this.#helper.step = step;
    this.state = 'ATTENTION';
    this.question =
      step === 'remove'
        ? 'Remove the filament from the extruder.'
        : `Insert ${this.#helper.material} into the extruder.`;
  }

  #endHelper(state: PrinterState) {
    const api = this.#helper?.api;
    this.#helper = undefined;
    this.question = undefined;
    this.cool();
    if (api) {
      this.state = 'IDLE';
      return;
    }
    this.job = undefined;
    this.state = state;
  }

  /// One real second.
  tick() {
    if (this.#rebooting > 0 && --this.#rebooting === 0) {
      this.offline = false;
      this.state = 'IDLE';
      this.job = undefined;
    }
    this.#settle();
    const op = this.#toolOp;
    if (op && --op.ticks <= 0) {
      for (const c of op.changes) {
        const t = c.tool;
        t.material = c.material;
        t.color = c.material === '---' ? undefined : c.color;
        t.target = 0;
      }
      this.#toolOp = undefined;
      if (this.state === 'BUSY') this.state = op.back;
    }
    // Stopped on the printer (the dev panel's state buttons): the filament
    // stays as it was.
    if (this.#helper && !['BUSY', 'ATTENTION'].includes(this.state)) {
      if (!this.#helper.api) this.job = undefined;
      this.#helper = undefined;
    }
    const helper = this.#helper;
    // A few seconds of heating, then the printer asks for the person.
    if (helper?.step === 'heating' && ++helper.ticks >= 4) {
      helper.ticks = 0;
      this.#ask(helper.unload ? 'remove' : 'insert');
    } else if (helper?.step === 'purging' && ++helper.ticks >= 3) {
      helper.tool.material = helper.material;
      helper.tool.color = helper.color;
      this.#endHelper('FINISHED');
    }
    const approach = (t: { temp: number; target: number }, i: number) => {
      const goal = t.target > 0 ? t.target : ambient(i);
      const step =
        Math.sign(goal - t.temp) * Math.min(Math.abs(goal - t.temp), 4);
      t.temp = Math.round((t.temp + step) * 10) / 10;
    };
    approach(this.bed, 9);
    this.tools.forEach(approach);
    if (this.chamber) approach(this.chamber, 3);
    const current = this.currentObject;
    const polygon =
      current === undefined ? undefined : this.job?.objects[current]?.polygon;
    if (this.state === 'PRINTING' && polygon?.length) {
      // Inside the object: between its middle and a corner.
      const mid = polygon.reduce(
        ([a, b], [x, y]) => [a + x / polygon.length, b + y / polygon.length],
        [0, 0],
      );
      const [x, y] = polygon[
        (this.job?.time_printing ?? 0) % polygon.length
      ] ?? [0, 0];
      const at = (m: number, v: number) =>
        Math.round((m + (v - m) * 0.6) * 100) / 100;
      this.axis.x = at(mid[0], x);
      this.axis.y = at(mid[1], y);
    }
    if (this.#skipping && --this.#skipping.ticks <= 0)
      this.#skipping = undefined;
    if (this.state === 'PRINTING' && this.job) this.#changeTools(this.job);
    if (this.state === 'PRINTING' && this.job) {
      const total = this.job.time_printing + this.job.time_remaining;
      const dt = Math.min(this.timeScale, this.job.time_remaining);
      this.job.time_printing += dt;
      this.job.time_remaining -= dt;
      this.job.progress = total ? (this.job.time_printing / total) * 100 : 100;
      if (this.job.time_remaining === 0) {
        this.state = 'FINISHED';
        this.cool();
      }
    }
  }

  cool() {
    this.bed.target = 0;
    this.tools.forEach((t) => (t.target = 0));
    if (this.chamber) this.chamber.target = 0;
  }
}

export function filePath(f: MockFile): string {
  return f.dir ? `${f.dir}/${f.name}` : f.name;
}
