import {
  pairingNonce,
  pairingPoll,
  pairingStart,
  pairingWithdraw,
  type PairingAnswer,
} from '../api/pairing';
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
} from './prusa-pair';

/// The printer keeps a request 60 s from the POST; past that it answers 404.
const DIALOG_MS = 60_000;
const POLL_MS = 500;

export type PairingState =
  | 'refused'
  | 'expired'
  | 'busy'
  | 'pending'
  | 'locked'
  | 'disabled'
  | 'tampered'
  | 'unsupported'
  | 'unreachable';

function refusal({ status, body }: PairingAnswer): PairingState {
  if (status === 0) return 'unreachable';
  if (status === 409) return body.reason === 'pending' ? 'pending' : 'busy';
  if (status === 429) return body.reason === 'disabled' ? 'disabled' : 'locked';
  // 401: firmware without pairing checks the password first.
  return 'unsupported';
}

const wait = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const text = (value: unknown) => (typeof value === 'string' ? value : '');

/// What the printer shows as the device asking: up to 20 B of ASCII.
export function deviceName(ua = navigator.userAgent): string {
  const browser =
    [
      ['Edg/', 'Edge'],
      ['OPR/', 'Opera'],
      ['Firefox/', 'Firefox'],
      ['Chrome/', 'Chrome'],
      ['Safari/', 'Safari'],
    ].find(([mark]) => ua.includes(mark ?? ''))?.[1] ?? 'Browser';
  const os = [
    ['Android', 'Android'],
    ['iPhone', 'iPhone'],
    ['iPad', 'iPad'],
    ['Windows', 'Windows'],
    ['Mac', 'Mac'],
    ['CrOS', 'ChromeOS'],
    ['Linux', 'Linux'],
  ].find(([mark]) => ua.includes(mark ?? ''))?.[1];
  return (os ? `${browser} on ${os}` : browser).slice(0, 20);
}

/// Pairing with the printer (PrusaPair1, prusa-pair.ts): the page and the
/// printer agree on a key, both show a six-digit code made from it, the
/// person compares them and presses Yes on the printer, and the printer
/// sends its password sealed to the page's key.
export class Pairing {
  /// Unknown until `probe()` answers.
  supported = $state<boolean | undefined>();
  /// True from the start until the code is known.
  preparing = $state(false);
  /// Set while the printer shows it, as "123 456".
  code = $state<string | undefined>();
  /// How the last pairing ended without the password.
  state = $state<PairingState | undefined>();
  /// Seconds, with `locked`.
  retryAfter = $state<number | undefined>();
  #run = 0;
  #id: string | undefined;

  /// Firmware with pairing answers an unknown request with 404, without
  /// showing anything on the printer's screen.
  async probe() {
    const id = Array.from(randomBytes(16), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
    this.supported = (await pairingPoll(id)).status === 404;
  }

  /// Resolves with the password once the person pressed Yes, or with
  /// nothing when pairing ended another way (see `state`) or was stopped.
  async start(): Promise<string | undefined> {
    this.stop();
    const run = this.#run;
    const live = () => run === this.#run;
    this.preparing = true;
    const page = keyPair();
    const name = deviceName();
    const started = Date.now();
    const asked = await pairingStart(toBase64(page.public), name);
    if (!live()) return undefined;
    const id = text(asked.body.id);
    if (asked.status !== 202 || !/^[0-9a-f]{32}$/.test(id)) {
      this.#end(refusal(asked), asked.retryAfter);
      if (this.state === 'unsupported') this.supported = false;
      return undefined;
    }
    this.#id = id;

    let printerKey: Uint8Array | undefined;
    let commit: Uint8Array | undefined;
    let pageNonce: Uint8Array | undefined;
    let key: Uint8Array | undefined;
    let end: PairingState = 'expired';
    // The printer forgets the request after 60 s; this ends it if it never says so.
    while (Date.now() < started + DIALOG_MS + 5000) {
      await wait(POLL_MS);
      if (!live()) return undefined;
      const { status, body } = await pairingPoll(id);
      if (!live()) return undefined;
      if (status === 403 || status === 404) {
        // The printer has closed the request already.
        this.#id = undefined;
        if (status === 403) end = 'refused';
        break;
      }
      if (status !== 200) continue;
      try {
        if (body.state === 'keyed' && !pageNonce) {
          printerKey = fromBase64(text(body.pk));
          commit = fromBase64(text(body.commit));
          pageNonce = randomBytes(16);
          const sent = await pairingNonce(id, toBase64(pageNonce));
          if (!live()) return undefined;
          if (sent.status === 404) {
            this.#id = undefined;
            break;
          }
        } else if (body.state === 'confirm' && !key) {
          const printerNonce = fromBase64(text(body.nonce));
          if (
            !printerKey ||
            !commit ||
            !pageNonce ||
            !commitmentHolds(commit, printerNonce, printerKey, page.public)
          )
            throw new Error('commitment');
          const t = transcript(
            new TextEncoder().encode(name),
            page.public,
            printerKey,
            pageNonce,
            printerNonce,
          );
          key = boxKey(t, page, printerKey);
          const code = pairingCode(t);
          this.code = `${code.slice(0, 3)} ${code.slice(3)}`;
          this.preparing = false;
        } else if (body.state === 'approved' && key) {
          const { password } = openBox(
            key,
            fromBase64(text(body.iv)),
            id,
            fromBase64(text(body.box)),
          );
          this.#id = undefined;
          this.stop();
          return password;
        }
      } catch {
        // A printer that broke its commitment, sent a key off the curve or a
        // box not sealed for this page: someone else is answering.
        end = 'tampered';
        break;
      }
    }
    this.#withdraw();
    this.#end(end);
    return undefined;
  }

  /// Stops asking and closes the printer's dialog.
  cancel() {
    this.#withdraw();
    this.stop();
  }

  /// Stops asking. The printer's dialog stays until it times out.
  stop() {
    this.#end(undefined);
  }

  #withdraw() {
    if (this.#id) void pairingWithdraw(this.#id);
    this.#id = undefined;
  }

  #end(state: PairingState | undefined, retryAfter?: number) {
    this.#run++;
    this.preparing = false;
    this.code = undefined;
    this.state = state;
    this.retryAfter = retryAfter;
  }
}
