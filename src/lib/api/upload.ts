import { digestChallenge, type DigestChallenge } from '../auth/digest';
import { session } from '../auth/session.svelte';
import { freshNonce, isStale, requestTarget } from './printer-fetch';
import { Priority, queued } from './queue.svelte';

/// Uploads a file to the printer's USB stick, into `dir` ('' for the root),
/// reporting progress from 0 to 1. XMLHttpRequest because fetch reports no
/// upload progress, and a large bgcode takes minutes over printer Wi-Fi. The
/// body is the raw bytes (the spec's PUT /api/v1/files/{storage}/{path}).
export async function uploadToUsb(
  file: File,
  dir: string,
  onprogress: (fraction: number) => void,
  signal?: AbortSignal,
  overwrite = true,
): Promise<boolean> {
  const status = await putToUsb(file, dir, onprogress, signal, overwrite);
  return status >= 200 && status < 300;
}

/// uploadToUsb with the printer's answer: its HTTP status, or 0 when there was
/// none (network error, cancelled).
export function putToUsb(
  file: File,
  dir: string,
  onprogress: (fraction: number) => void,
  signal?: AbortSignal,
  overwrite = true,
): Promise<number> {
  const path = [...(dir ? dir.split('/') : []), file.name]
    .map(encodeURIComponent)
    .join('/');
  // The upload holds the printer's one request slot (queue.ts) until done:
  // polling waits, and the printer is busy receiving anyway.
  const url = `/api/v1/files/usb/${path}`;
  // One attempt: the printer's status and, for a 401, its challenge.
  const send = () =>
    new Promise<{
      status: number;
      challenge: DigestChallenge | undefined;
    }>((resolve) => {
      if (signal?.aborted) {
        resolve({ status: 0, challenge: undefined });
        return;
      }
      const xhr = new XMLHttpRequest();
      const abort = () => {
        xhr.abort();
      };
      signal?.addEventListener('abort', abort, { once: true });
      const settle = (status: number, challenge?: DigestChallenge) => {
        signal?.removeEventListener('abort', abort);
        resolve({ status, challenge });
      };
      xhr.open('PUT', url);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      // Without it the printer answers 409 when the name is taken.
      xhr.setRequestHeader('Overwrite', overwrite ? '?1' : '?0');
      const authorization = session.authorization('PUT', requestTarget(url));
      if (authorization) xhr.setRequestHeader('Authorization', authorization);
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onprogress(e.loaded / e.total);
      };
      xhr.onload = () => {
        settle(
          xhr.status,
          digestChallenge(xhr.getResponseHeader('WWW-Authenticate')),
        );
      };
      xhr.onerror = () => {
        settle(0);
      };
      xhr.onabort = () => {
        settle(0);
      };
      xhr.send(file);
    });
  return queued(async () => {
    if (signal?.aborted) return 0;
    // A 401 to the upload would make the browser ask for a password itself:
    // an XMLHttpRequest cannot omit credentials. So a wrong password is
    // caught here.
    let ping: Response;
    try {
      ping = await freshNonce();
    } catch {
      return 0;
    }
    if (ping.status === 401 && !isStale(ping)) {
      session.signOut();
      return ping.status;
    }
    let result = await send();
    // The printer can still lose the nonce between the ping and the upload;
    // it hands out a new one and the file is sent again. A stale 401 is no
    // wrong password (isStale): the upload fails, the session stays.
    if (result.status === 401 && result.challenge?.stale) {
      session.setNonce(result.challenge);
      onprogress(0);
      result = await send();
      if (result.status === 401 && result.challenge?.stale)
        session.setNonce(result.challenge);
    }
    if (result.status === 401 && !result.challenge?.stale) session.signOut();
    return result.status;
  }, Priority.Action);
}
