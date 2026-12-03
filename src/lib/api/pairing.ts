import { Priority, queued } from './queue.svelte';

/// POST asks the printer to show `code` for pairing, GET reads the result,
/// DELETE withdraws the request. Status 0 when the printer did not answer.
///
/// The pairing endpoints answer without a password. Firmware without them
/// answers 401 with a Digest challenge, which omitted credentials keep the
/// browser from asking a password for (printer-fetch.ts).
export async function pairingRequest(
  code: string,
  method: 'GET' | 'POST' | 'DELETE' = 'GET',
): Promise<{ status: number; key?: string | undefined }> {
  try {
    const res = await queued(
      () =>
        fetch(`/api/v1/pairing${method === 'POST' ? '' : `/${code}`}`, {
          method,
          headers: { 'Content-Type': 'application/json' },
          credentials: 'omit',
          ...(method === 'POST' && {
            body: JSON.stringify({ code, client: 'PrusaLink' }),
          }),
        }),
      Priority.Action,
    );
    const body =
      res.status === 200 ? ((await res.json()) as { api_key?: string }) : {};
    return { status: res.status, key: body.api_key };
  } catch {
    return { status: 0 };
  }
}
