import { afterEach, expect, it, vi } from 'vitest';
import type { DeliveryContext, Json, MessageBatch } from '@notify-hub/contracts';
import { closeCodexHost, deliverBatch } from '@notify-hub/adapters';

const rpc = vi.hoisted(() => vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>());
vi.mock('../packages/adapters/src/codex-client.ts', () => ({
  CodexRpcError: class extends Error {},
  CodexClient: class {
    loaded = new Set<string>();
    activeTurns = new Map<string, string>();
    closed = false;
    call = rpc;
    close() { this.closed = true; }
  },
}));
afterEach(() => { closeCodexHost(); rpc.mockReset(); });

it('Codex 创建的线程先落盘命名，映射写入失败后按名字恢复并只接管一次', async () => {
  let named: string | undefined;
  rpc.mockImplementation(async (method, params) => {
    if (method === 'thread/list') return { data: named ? [{ id: 'thread-id', name: named }] : [] };
    if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: 'thread-id' } };
    if (method === 'thread/name/set') { named = String(params.name); return {}; }
    if (method === 'turn/start') return { turn: { id: 'turn-id' } };
    throw new Error(method);
  });
  const state = new Map<string, Json>();
  let failMapping = true;
  const ctx: Omit<DeliveryContext, 'batchId'> = {
    endpoint: 'codex', attempt: 1, now: new Date(0),
    resolveSecret: key => key === 'NOTIFS_CODEX_BIN' ? '/isolated/codex' : undefined,
    state: {
      async read(key) { return state.get(key); },
      async write(key, value) {
        if (key === 'batch:b1' && failMapping) { failMapping = false; throw new Error('injected interruption'); }
        state.set(key, value);
      },
    },
  };
  const batch: MessageBatch = {
    id: 'b1', endpoint: 'codex', lease: 'test', lease_until: 0, attempt: 1,
    messages: [{ id: 'm1', source: 'sender', type: 'report', content: 'first message', received_at: new Date(0).toISOString() }],
  };
  expect(await deliverBatch('codex', batch, { session_mode: 'batch' }, ctx)).toMatchObject({ ok: false, retryable: true });
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(['thread/list', 'thread/start', 'thread/name/set']);
  closeCodexHost();
  expect(await deliverBatch('codex', batch, { session_mode: 'batch' }, ctx)).toEqual({ ok: true, providerId: 'turn-id' });
  expect(rpc.mock.calls.slice(3).map(([method]) => method)).toEqual(['thread/list', 'thread/resume', 'turn/start']);
  expect(rpc.mock.lastCall?.[1]).toMatchObject({
    threadId: 'thread-id', input: [], toolOutput: { name: 'notifs_message', output: expect.stringContaining('first message') },
  });
});
