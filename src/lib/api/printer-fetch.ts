import { digestChallenge } from '../auth/digest';
import { session } from '../auth/session.svelte';

/// How often a request is sent again after the printer answered `stale=true`.
const MAX_STALE_RETRIES = 2;

/// The request target the printer hashes: path and query, encoded as the
/// browser sends them.
export function requestTarget(url: string): string {
  const parsed = new URL(url, 'http://printer');
  return parsed.pathname + parsed.search;
}

/// Whether a 401 says the password was right but the printer did not take the
/// nonce (`stale=true`). Such a 401 is no wrong password: nobody signs out
/// over it, and it is no reason to reject a password.
export function isStale(response: Response): boolean {
  return (
    digestChallenge(response.headers.get('WWW-Authenticate'))?.stale ?? false
  );
}

/// fetch to the printer, signed with HTTP Digest. The first request, and one
/// the printer did not take the nonce of (`stale=true`: the nonce was evicted
/// by another client's challenge, already used, or the printer rebooted), is
/// answered 401 with a new nonce and sent again with it, up to
/// `MAX_STALE_RETRIES` times. A 401 that is not stale means a wrong password.
///
/// `credentials: 'omit'` keeps the browser from showing its own login dialog
/// for the printer's Digest challenge: the Fetch standard prompts only for
/// requests that include credentials. The Authorization header is the page's.
export async function printerFetch(
  url: string,
  init: RequestInit = {},
  secret = session.secret,
): Promise<Response> {
  const method = init.method ?? 'GET';
  const uri = requestTarget(url);
  for (let staleRetries = 0; ;) {
    const headers = new Headers(init.headers);
    const authorization = session.authorization(method, uri, secret);
    if (authorization) headers.set('Authorization', authorization);
    const response = await fetch(url, {
      ...init,
      headers,
      credentials: 'omit',
    });
    if (response.status !== 401 || !secret) return response;
    const challenge = digestChallenge(response.headers.get('WWW-Authenticate'));
    if (!challenge) return response;
    session.setNonce(challenge);
    if (authorization) {
      if (!challenge.stale || staleRetries >= MAX_STALE_RETRIES)
        return response;
      staleRetries += 1;
    }
    // Read to the end first: the printer serves one request at a time.
    await response.arrayBuffer();
  }
}

/// Makes the printer take the current nonce, for a request that cannot be sent
/// again (an upload's XMLHttpRequest). Nonces do not expire, but another
/// client's challenge can evict one, so this asks right before the upload.
/// Returns the printer's answer, its body already read; a 401 that is not
/// `isStale` means the password is wrong.
export async function freshNonce(): Promise<Response> {
  const response = await printerFetch('/api/version');
  // Read to the end: the printer serves one request at a time.
  await response.arrayBuffer();
  return response;
}
