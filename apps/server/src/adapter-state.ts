import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AdapterState, Json } from '@notify-hub/contracts';

export function adapterState(dir: string, kind: string, endpoint: string): AdapterState & { remove(key: string): Promise<void> } {
  const path = (key: string) => join(dir, createHash('sha256').update(JSON.stringify([kind, endpoint, key])).digest('hex') + '.json');
  return {
    async read(key) {
      try { return JSON.parse(await readFile(path(key), 'utf8')) as Json; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    },
    async write(key, value) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const final = path(key);
      const tmp = final + '.' + randomUUID();
      try {
        await writeFile(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true });
        await rename(tmp, final);
      } finally { await rm(tmp, { force: true }); }
    },
    async remove(key) { await rm(path(key), { force: true }); },
  };
}
