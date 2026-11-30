import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireInstanceLock } from '@notify-hub/store';

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, unlinkSync: vi.fn(fs.unlinkSync) };
});

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

describe('Feishu instance lock', () => {
  it('rejects a second live owner and releases cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'notifs-feishu-lock-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'bridge.lock');
    const release = acquireInstanceLock(path, 'bridge');
    expect(() => acquireInstanceLock(path, 'bridge')).toThrow('已在运行');
    release();
    const again = acquireInstanceLock(path, 'bridge');
    expect(readFileSync(path, 'utf8').trim()).toBe(String(process.pid));
    again();
  });

  it('removes a stale owner instead of blocking forever', () => {
    const dir = mkdtempSync(join(tmpdir(), 'notifs-feishu-lock-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'bridge.lock');
    writeFileSync(path, '999999\n');
    const release = acquireInstanceLock(path, 'bridge');
    expect(readFileSync(path, 'utf8').trim()).toBe(String(process.pid));
    release();
  });

  it('takes over when an external cleanup removes the stale lock first', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'notifs-feishu-lock-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'bridge.lock');
    writeFileSync(path, '999999\n');
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(unlinkSync).mockImplementationOnce(target => {
      expect(target).toBe(path);
      fs.unlinkSync(target);
      fs.unlinkSync(target);
    });
    const release = acquireInstanceLock(path, 'bridge');
    try { expect(readFileSync(path, 'utf8').trim()).toBe(String(process.pid)); }
    finally { release(); }
  });

  it('recovers a stale lock while another live process is still contending', () => {
    const dir = mkdtempSync(join(tmpdir(), 'notifs-feishu-lock-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'bridge.lock');
    writeFileSync(path, '999999\n');
    mkdirSync(`${path}.owners`);
    const candidate = join(`${path}.owners`, `${process.pid}.abc`);
    writeFileSync(candidate, `${process.pid}\n`);
    const release = acquireInstanceLock(path, 'bridge');
    try {
      expect(readFileSync(path, 'utf8').trim()).toBe(String(process.pid));
      expect(readFileSync(candidate, 'utf8').trim()).toBe(String(process.pid));
      expect(() => acquireInstanceLock(path, 'bridge')).toThrow('已在运行');
    } finally { release(); }
  });
});
