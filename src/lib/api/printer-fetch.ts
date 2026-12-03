import { digestChallenge } from '../auth/digest';
import { session } from '../auth/session.svelte';

/// Seconds the firmware takes a nonce for (http::valid_nonce_period is 300).
const NONCE_FRESH_MS = 240_000;

/// The request target the printer hashes: path and query, encoded as the
/// browser sends them.
export function requestTarget(url: string): string {
  const parsed = new URL(url, 'http://printer');
  return parsed.pathname + parsed.search;
}

/// fetch to the printer, signed with HTTP Digest. The first request, and one
/// after the nonce expired (`stale=true`), is answered 401 with a new nonce
/// and sent again with it. A 401 that is not stale means a wrong password.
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
  for (let retried = false; ; retried = true) {
    const headers = new Headers(init.headers);
    const authorization = session.authorization(method, uri, secret);
    if (authorization) headers.set('Authorization', authorization);
    const response = await fetch(url, {
      ...init,
      headers,
      credentials: 'omit',
    });
    if (response.status !== 401 || retried || !secret) return response;
    const challenge = digestChallenge(response.headers.get('WWW-Authenticate'));
    if (!challenge) return response;
    // Read to the end first: the printer serves one request at a time.
    await response.arrayBuffer();
    session.nonce = challenge.nonce;
    session.nonceAt = Date.now();
    if (authorization && !challenge.stale) return response;
  }
}

/// A nonce the printer still takes, for a request that cannot be sent again
/// (an upload's XMLHttpRequest).
export async function freshNonce(): Promise<void> {
  if (session.nonce && Date.now() - session.nonceAt < NONCE_FRESH_MS) return;
  await printerFetch('/api/version');
}
