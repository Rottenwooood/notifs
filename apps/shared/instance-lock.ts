import { linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Publish the PID atomically so a simultaneous startup never sees an empty lock.
 * Stale PID files are removed; a live owner is never preempted.
 */
export function acquireInstanceLock(path: string, label: string, pid = process.pid): () => void {
  const contenders = `${path}.owners`;
  mkdirSync(contenders, { recursive: true, mode: 0o700 });
  const entry = `${pid}.${randomUUID()}`;
  const candidate = join(contenders, entry);
  writeFileSync(candidate, `${pid}\n`, { mode: 0o600, flag: 'wx' });
  const owner = () => {
    try { return Number(readFileSync(path, 'utf8').trim()); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  };
  const checkOwner = (value: number | undefined) => {
    if (value !== undefined && Number.isInteger(value) && value > 0 && alive(value)) {
      throw new Error(`${label} 已在运行 (pid ${value})`);
    }
  };
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        linkSync(candidate, path);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          try { unlinkSync(path); } catch { /* already removed */ }
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        checkOwner(owner());
        // Only one contender may remove a stale lock. Recheck for a new owner after that check.
        for (const name of readdirSync(contenders)) {
          if (name === entry || !/^\d+\.[a-f0-9-]+$/.test(name)) continue;
          checkOwner(Number(name.split('.')[0]));
          try { unlinkSync(join(contenders, name)); } catch (cause) {
            if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
          }
        }
        checkOwner(owner());
        try { unlinkSync(path); } catch (cause) {
          if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
        }
      }
    }
    throw new Error(`无法取得 ${label} 单实例锁`);
  } finally {
    unlinkSync(candidate);
  }
}
