import { linkSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function unlinkIfExists(path: string): void {
  try { unlinkSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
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
  const link = () => {
    try { linkSync(candidate, path); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return false;
    }
  };
  try {
    if (!link()) {
      checkOwner(owner());
      // Serialize stale-lock removal across processes, including contenders that arrive late.
      const recovery = new Database(join(contenders, 'recovery.db'));
      try {
        recovery.transaction(() => {
          const incumbent = owner();
          checkOwner(incumbent);
          for (const name of readdirSync(contenders)) {
            if (name === entry || !/^\d+\.[a-f0-9-]+$/.test(name) || alive(Number(name.split('.')[0]))) continue;
            unlinkIfExists(join(contenders, name));
          }
          if (incumbent !== undefined) unlinkIfExists(path);
          if (!link()) {
            checkOwner(owner());
            throw new Error(`无法取得 ${label} 单实例锁`);
          }
        }).immediate();
      } finally { recovery.close(); }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      try { unlinkSync(path); } catch { /* already removed */ }
    };
  } finally {
    unlinkSync(candidate);
  }
}
