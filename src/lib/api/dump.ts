import { Priority, queued } from './queue.svelte';
import { printerFetch } from './printer-fetch';

/// The printer's crash dump as a file, named as the printer names it;
/// undefined without one. The API client reads text; the dump is binary.
export async function fetchDump(): Promise<File | undefined> {
  const response = await queued(
    () => printerFetch('/api/v1/diagnostics/dump'),
    Priority.Action,
  );
  if (!response.ok) return undefined;
  const name =
    /filename\*=UTF-8''([^;]+)/.exec(
      response.headers.get('content-disposition') ?? '',
    )?.[1] ?? 'dump.bin';
  return new File([await response.blob()], decodeURIComponent(name));
}
