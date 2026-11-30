import { afterEach, expect, it, vi } from 'vitest';
import type { DeliveryContext, Json, MessageBatch } from '@notify-hub/contracts';
import { closeCodexHost, deliverBatch } from '@notify-hub/adapters';
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
}));
import { CodexRpcError } from '../packages/adapters/src/codex-client.ts';

const rpc = vi.hoisted(() => vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>());
vi.mock('../packages/adapters/src/codex-client.ts', () => ({
  CodexRpcError: class extends Error {
    constructor(readonly code: number, message: string) { super(message); }
  },
  CodexClient: class {
    loaded = new Set<string>();
    activeTurns = new Map<string, string>();
    closed = false;
    call = rpc;
    close() { this.closed = true; }
  },
}));
afterEach(() => { closeCodexHost(); rpc.mockReset(); vi.useRealTimers(); });

it('排队的可信消息等待超过十五分钟仍在同一次投递中', async () => {
  vi.useFakeTimers();
  let active = true;
  rpc.mockImplementation(async method => {
    if (method === 'thread/resume') return { thread: { id: 'thread-id', turns: [{ id: 'running', status: 'inProgress' }] } };
    if (method === 'thread/read') return { thread: { status: { type: active ? 'active' : 'idle' }, turns: active ? [{ id: 'running', status: 'inProgress' }] : [] } };
    if (method === 'turn/start') return { turn: { id: 'next-turn' } };
    throw new Error(method);
  });
  const batch: MessageBatch = { id: 'busy', endpoint: 'codex', lease: 'lease', lease_until: 0, attempt: 1,
    messages: [{ id: 'm', source: 'sender', type: 'job', content: '/command do work', received_at: new Date(0).toISOString() }] };
  const ctx = { endpoint: 'codex', attempt: 1, now: new Date(0), resolveSecret: () => '/test/codex' };
  let settled = false;
  const delivery = deliverBatch('codex', batch, { thread: 'thread-id', user_prompt: true }, ctx).then(result => { settled = true; return result; });
  await vi.advanceTimersByTimeAsync(16 * 60_000);
  expect(settled).toBe(false);
  expect(rpc.mock.calls.some(([method]) => method === 'turn/start')).toBe(false);
  active = false;
  await vi.advanceTimersByTimeAsync(5000);
  await expect(delivery).resolves.toMatchObject({ ok: true });
  expect((rpc.mock.lastCall?.[1].input as { text: string }[])[0]?.text.startsWith('/command do work')).toBe(true);
});

it.each([false, true])('Codex 碰到并发轮次后仍排队（user_prompt=%s）', async user_prompt => {
  vi.useFakeTimers();
  let active = false;
  let starts = 0;
  rpc.mockImplementation(async method => {
    if (method === 'thread/resume' || method === 'thread/read') {
      return { thread: { id: 'thread-id', turns: active ? [{ id: 'external', status: 'inProgress' }] : [] } };
    }
    if (method !== 'turn/start') throw new Error(method);
    if (++starts === 1) { active = true; throw new CodexRpcError(-32600, 'active turn'); }
    return { turn: { id: 'new-turn' } };
  });
  const batch: MessageBatch = { id: 'race', endpoint: 'codex', lease: '', lease_until: 0, attempt: 1, messages: [] };
  const delivery = deliverBatch('codex', batch, { thread: 'thread-id', user_prompt, delivery: 'queue' }, {
    endpoint: 'codex', attempt: 1, now: new Date(0), resolveSecret: () => '/test/codex',
  });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(starts).toBe(1);
  active = false;
  await vi.advanceTimersByTimeAsync(5000);
  expect(await delivery).toMatchObject({ ok: true });
  expect(starts).toBe(2);
  expect(rpc.mock.calls.some(([method]) => method === 'turn/steer')).toBe(false);
});

it('没有活跃轮次的 busy 交回投递循环退避', async () => {
  rpc.mockImplementation(async method => {
    if (method === 'turn/start') throw new CodexRpcError(-32600, 'business busy');
    return { thread: { id: 'thread-id', turns: [] } };
  });
  const batch: MessageBatch = { id: 'busy-error', endpoint: 'codex', lease: '', lease_until: 0, attempt: 1, messages: [] };
  expect(await deliverBatch('codex', batch, { thread: 'thread-id' }, {
    endpoint: 'codex', attempt: 1, now: new Date(0), resolveSecret: () => '/test/codex',
  })).toMatchObject({ ok: false, retryable: true, error: expect.stringContaining('business busy') });
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(['thread/resume', 'turn/start', 'thread/read']);
});

it.each(['new-turn', undefined])('turn/steer 返回过期 ID 后校准活跃轮次 %s', async running => {
  rpc.mockImplementation(async (method, params) => {
    if (method === 'thread/resume') return { thread: { id: 'thread-id', turns: [{ id: 'old-turn', status: 'inProgress' }] } };
    if (method === 'thread/read') return { thread: { turns: running ? [{ id: running, status: 'inProgress' }] : [] } };
    if (method === 'turn/start') return { turn: { id: 'fresh-turn' } };
    if (method === 'turn/steer' && params.expectedTurnId === running) return { turnId: running };
    throw new CodexRpcError(-32600, 'expectedTurnId mismatch');
  });
  const batch: MessageBatch = { id: 'steer-race', endpoint: 'codex', lease: '', lease_until: 0, attempt: 1, messages: [] };
  const result = await deliverBatch('codex', batch, { thread: 'thread-id', user_prompt: true, delivery: 'steer' }, {
    endpoint: 'codex', attempt: 1, now: new Date(0), resolveSecret: () => '/test/codex',
  });
  expect(result).toEqual({ ok: true, providerId: running ?? 'fresh-turn' });
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(['thread/resume', 'turn/steer', 'thread/read', running ? 'turn/steer' : 'turn/start']);
});

it('连续切换轮次用完内联插话重试后，交回调度器退避', async () => {
  let turns = 0;
  rpc.mockImplementation(async method => {
    if (method === 'thread/resume' || method === 'thread/read') {
      return { thread: { id: 'thread-id', turns: [{ id: `turn-${++turns}`, status: 'inProgress' }] } };
    }
    if (method === 'turn/steer') throw new CodexRpcError(-32600, 'expectedTurnId mismatch');
    throw new Error(method);
  });
  const batch: MessageBatch = { id: 'steer-conflicts', endpoint: 'codex', lease: '', lease_until: 0, attempt: 1, messages: [] };
  await expect(deliverBatch('codex', batch, { thread: 'thread-id', user_prompt: true, delivery: 'steer' }, {
    endpoint: 'codex', attempt: 1, now: new Date(0), resolveSecret: () => '/test/codex',
  })).resolves.toMatchObject({ ok: false, retryable: true, error: expect.stringContaining('expectedTurnId mismatch') });
  expect(rpc.mock.calls.filter(([method]) => method === 'turn/steer')).toHaveLength(4);
});

it('活跃轮次已结束时在租约内重试，持续轮次冲突有上限', async () => {
  let starts = 0;
  rpc.mockImplementation(async method => {
    if (method === 'turn/start') {
      if (++starts === 2) return { turn: { id: 'fresh-turn' } };
      throw new CodexRpcError(-32600, 'active turn');
    }
    return { thread: { id: 'thread-id', turns: [] } };
  });
  const batch: MessageBatch = { id: 'race', endpoint: 'codex', lease: '', lease_until: 0, attempt: 1, messages: [] };
  const send = (id: string) => deliverBatch('codex', { ...batch, id }, { thread: 'thread-id' }, {
    endpoint: 'codex', attempt: 1, now: new Date(0), resolveSecret: () => '/test/codex',
  });
  await expect(send('race')).resolves.toEqual({ ok: true, providerId: 'fresh-turn' });
  await expect(send('persistent')).resolves.toMatchObject({ ok: false, retryable: true });
  expect(starts).toBe(6);
});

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
