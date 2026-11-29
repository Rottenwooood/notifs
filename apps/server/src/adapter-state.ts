import { readdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { AdapterState, Json, MessageBatch, MessagingService } from '@notify-hub/contracts';

/** Adapt the kernel's state operations to an adapter-scoped KV interface. */
export function adapterState(service: MessagingService, token: string, kind: string, batch: MessageBatch): AdapterState {
  const address = { endpoint: batch.endpoint, kind };
  return {
    async read(key) {
      const result = await service.call<{ value?: Json }>('delivery.state.read', token, { ...address, key });
      return result.value;
    },
    async write(key, value) {
      await service.call('delivery.state.write', token, { ...address, key, value, id: batch.id, lease: batch.lease });
    },
  };
}

/** One-time upgrade from hashed files. The original directory remains an archive. */
export async function importAdapterState(service: MessagingService, token: string, directory: string): Promise<void> {
  let files: string[];
  try { files = await readdir(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  const entries: { hash: string; value: Json }[] = [];
  for (const file of files) {
    if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
    entries.push({ hash: file.slice(0, -5), value: JSON.parse(await readFile(join(directory, file), 'utf8')) as Json });
  }
  await service.call('delivery.state.import', token, { entries });
  await rename(directory, directory + '.migrated-' + Date.now());
}
