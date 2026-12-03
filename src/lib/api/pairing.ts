import { Priority, queued } from './queue.svelte';

export interface PairingAnswer {
  /// 0 when the printer did not answer.
  status: number;
  body: Record<string, unknown>;
  /// Seconds, with 429.
  retryAfter?: number;
}

/// The pairing endpoints answer without a password. Firmware without them
/// answers 401 with a Digest challenge, which omitted credentials keep the
/// browser from asking a password for (printer-fetch.ts). A POST must be
/// JSON: the printer refuses other types, so other sites cannot post
/// without a CORS preflight.
async function call(
  path: string,
  method: 'GET' | 'POST' | 'DELETE' = 'GET',
  body?: Record<string, string>,
): Promise<PairingAnswer> {
  try {
    const res = await queued(
      () =>
        fetch(`/api/v1/pairing${path}`, {
          method,
          credentials: 'omit',
          ...(body && {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          }),
        }),
      Priority.Action,
    );
    const text = await res.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }
    const retryAfter = Number(res.headers.get('Retry-After'));
    return {
      status: res.status,
      body:
        parsed && typeof parsed === 'object'
          ? (parsed as Record<string, unknown>)
          : {},
      ...(retryAfter > 0 && { retryAfter }),
    };
  } catch {
    return { status: 0, body: {} };
  }
}

/// `pk`: the page's public key, base64. 202 `{id}`.
export const pairingStart = (pk: string, name: string) =>
  call('', 'POST', { client: 'PrusaLink', name, pk });

/// 202 while the printer makes its key, then 200 `{state: keyed | confirm |
/// approved, …}`; 403 refused, 404 expired or unknown.
export const pairingPoll = (id: string) => call(`/${id}`);

export const pairingNonce = (id: string, nonce: string) =>
  call(`/${id}`, 'POST', { nonce });

export const pairingWithdraw = (id: string) => call(`/${id}`, 'DELETE');
