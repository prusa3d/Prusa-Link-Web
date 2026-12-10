import type { Client } from 'openapi-fetch';

import type { paths } from './schema';
import { digestSecret } from '../auth/digest';
import { session } from '../auth/session.svelte';
import { isStale, printerFetch } from './printer-fetch';
import { Priority, queued } from './queue.svelte';

interface Init {
  params?: {
    path?: Record<string, string | number>;
    query?: Record<string, string | number | boolean>;
  };
  body?: unknown;
  /// `no-store` asks the printer even where the browser holds an answer
  /// it may reuse (ETag).
  cache?: RequestCache;
}

/// openapi-fetch's typed surface on a few lines of fetch: the page uses
/// GET/POST/PUT/DELETE with path and query parameters and JSON bodies, and
/// the library's 6 KB runtime does not fit the firmware budget. Path
/// parameters are encoded the way openapi-fetch does (a folder path's `/`
/// becomes `%2F`). Signs each request (printer-fetch.ts) and signs out when
/// the printer refuses the password.
function method(name: string) {
  return async (path: string, init: Init = {}) => {
    // The firmware does not percent-decode a query: `:` and `,` (a tool
    // mapping's) stay as they are, which a query allows.
    const query = new URLSearchParams(
      Object.entries(init.params?.query ?? {}).map(([k, v]) => [k, String(v)]),
    )
      .toString()
      .replace(/%3A/gi, ':')
      .replace(/%2C/gi, ',');
    const url =
      path.replace(/\{(\w+)\}/g, (_, key: string) =>
        encodeURIComponent(String(init.params?.path?.[key] ?? '')),
      ) + (query && `?${query}`);
    const headers: Record<string, string> = {};
    const body = init.body === undefined ? null : JSON.stringify(init.body);
    if (body) headers['Content-Type'] = 'application/json';
    // Changes are what a person just did; reads are polling and listings.
    // The body is read inside the turn: the printer is busy until it is sent.
    const { response, text } = await queued(
      async () => {
        const response = await printerFetch(url, {
          method: name,
          headers,
          body,
          ...(init.cache && { cache: init.cache }),
        });
        return {
          response,
          text: response.status === 204 ? '' : await response.text(),
        };
      },
      name === 'GET' ? Priority.Normal : Priority.Action,
    );
    // A stale 401 is no wrong password (isStale): the session stays.
    if (response.status === 401 && !isStale(response)) session.signOut();
    let data: unknown;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    return response.ok ? { data, response } : { error: data ?? text, response };
  };
}

/// The one client the app talks to the printer through. Requests go to the
/// page's own origin: on a printer that is the printer, in development the
/// dev server answers or proxies (mock/vite-plugin.ts).
export const api = {
  GET: method('GET'),
  POST: method('POST'),
  PUT: method('PUT'),
  DELETE: method('DELETE'),
} as unknown as Pick<Client<paths>, 'GET' | 'POST' | 'PUT' | 'DELETE'>;

/// Asks the printer whether `password` is right, without signing in.
export async function checkPassword(
  password: string,
): Promise<'ok' | 'rejected' | 'unreachable'> {
  try {
    const res = await queued(
      () => printerFetch('/api/version', {}, digestSecret(password)),
      Priority.Action,
    );
    if (res.ok) return 'ok';
    return res.status === 401 && !isStale(res) ? 'rejected' : 'unreachable';
  } catch {
    return 'unreachable';
  }
}
