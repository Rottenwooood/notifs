import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessagingKernel } from '../packages/core/src/kernel.ts';
import { backupDatabase, sha256 } from '../packages/store/src/index.ts';

const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).reverse().forEach(fn => fn()));
it('适配器状态随在线备份恢复，确认批次原子清理进度，移除目标清理映射', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'notifs-state-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const kernel = new MessagingKernel(join(dir, 'hub.db'), 'admin'); cleanup.push(() => kernel.close());
  const call = (operation: string, input = {}, now = 1000) => kernel.execute(operation, 'admin', input, now);
  call('identities.create', { name: 'agent' });
  call('endpoints.put', { name: 'agent', owner: 'agent', delivery: { kind: 'stream' } });
  call('subscriptions.put', { name: 'jobs', endpoint: 'agent' });
  call('publish', { message: { type: 'job', content: 'x' } });
  const { batch } = call('delivery.claim', { endpoint: 'agent' }) as { batch: { id: string; lease: string } };
  const address = { endpoint: 'agent', kind: 'stream' };
  const lease = { id: batch.id, lease: batch.lease };
  const write = (key: string, value: string) => call('delivery.state.write', { ...address, ...lease, key, value });
  write('session:one', 'session-id'); write(`batch:${batch.id}`, 'already sent');
  await backupDatabase(join(dir, 'hub.db'), join(dir, 'backup.db'));
  const restored = new MessagingKernel(join(dir, 'backup.db'), 'admin'); cleanup.push(() => restored.close());
  expect(restored.execute('delivery.state.read', 'admin', { ...address, key: 'session:one' })).toEqual({ value: 'session-id' });
  expect(restored.execute('delivery.state.read', 'admin', { ...address, key: `batch:${batch.id}` })).toEqual({ value: 'already sent' });
  call('delivery.ack', lease);
  expect(call('delivery.state.read', { ...address, key: `batch:${batch.id}` })).toEqual({ value: undefined });
  expect(() => write('session:bad', 'late writer')).toThrow('租约');
  call('endpoints.remove', { endpoint: 'agent', force: true });
  expect(kernel.storage.db.prepare('SELECT COUNT(*) AS n FROM adapter_state').get()).toEqual({ n: 0 });
});

it('清理过期映射时保留未接管批次进度和命名空间', () => {
  const kernel = new MessagingKernel(':memory:', 'admin'); cleanup.push(() => kernel.close());
  const call = (operation: string, input = {}, now = 1000) => kernel.execute(operation, 'admin', input, now);
  call('endpoints.put', { name: 'agent', owner: 'owner', delivery: { kind: 'stream' } });
  call('subscriptions.put', { name: 'jobs', endpoint: 'agent' });
  call('publish', { message: { type: 'job', content: 'x' } });
  const { batch } = call('delivery.claim', { endpoint: 'agent' }) as { batch: { id: string; lease: string } };
  call('delivery.state.import', { entries: [{ hash: sha256(JSON.stringify(['stream', 'agent', `batch:${batch.id}`])), value: 'imported held progress' }] });
  for (const key of ['namespace:host', 'session:old', 'tree:old', `batch:${batch.id}`]) {
    call('delivery.state.write', { id: batch.id, lease: batch.lease, endpoint: 'agent', kind: 'stream', key, value: 'retained' });
  }
  call('delivery.fail', { id: batch.id, lease: batch.lease });
  call('maintenance.prune', { before: 2000 });
  expect(kernel.storage.db.prepare('SELECT key FROM adapter_state ORDER BY key').all()).toEqual([
    { key: `batch:${batch.id}` }, { key: 'namespace:host' },
  ]);
});
