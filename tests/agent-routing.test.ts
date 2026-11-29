import { expect, it } from 'vitest';
import type { AdapterState, Json, MessageBatch } from '@notify-hub/contracts';
import { deliverAgentBatch, type SessionRouting } from '../packages/adapters/src/agent-routing.ts';
import { issueReply } from '../packages/adapters/src/reply.ts';
import { previousFeishuStateKey } from '../packages/adapters/src/feishu-reply.ts';

it('通用会话路由处理另一渠道，隔离异常输入，保持合法树会话一致', async () => {
  const secret = 'test-channel-secret';
  const stateMap = new Map<string, Json>();
  const state: AdapterState = { async read(key) { return stateMap.get(key); }, async write(key, value) { stateMap.set(key, value); } };
  const handle = (message_key: string, parent_key?: string) => issueReply({
    version: 2, channel: 'test-web', endpoint: 'web', chat_key: 'room-1', message_key, parent_key, target: { opaque: 'web-target' },
  }, secret);
  const batch: MessageBatch = {
    id: 'batch1', endpoint: 'agent', lease: '', lease_until: 0, attempt: 1,
    messages: [handle('leaf', 'root'), handle('root'), null].map((reply, index) => ({ id: `m${index}`, type: 'input', source: 'web', content: reply ? { reply } : 'system', received_at: new Date(0).toISOString() })),
  };
  const isolated: string[][] = [], sent: MessageBatch[] = [];
  let created = 0;
  const result = await deliverAgentBatch(batch, {
    endpoint: 'agent', batchId: batch.id, attempt: 1, now: new Date(0), state,
    resolveSecret: name => name === 'NOTIFS_REPLY_SECRET' ? secret : undefined,
    isolate: async ids => { isolated.push(ids); },
  }, { session_mode: 'thread' }, {
    scope: 'test-host', async create() { created++; return 'session1'; }, async send(_session, batch) { sent.push(batch); return { ok: true }; },
  });
  expect(result.ok).toBe(true);
  expect(created).toBe(1);
  expect(sent[0]?.messages.map(message => message.id)).toEqual(['m0', 'm1']);
  expect(isolated).toEqual([['m2']]);
});

it('已有飞书会话和父消息映射有确定的升级读取键', () => {
  const chat = JSON.stringify(['app', 'chat']);
  expect(previousFeishuStateKey('tree:' + JSON.stringify(['feishu-app', chat, 'parent'])))
    .toBe('tree:' + JSON.stringify(['app', 'chat', 'parent']));
  const group = JSON.stringify(['thread', 'feishu-app', chat, 'root']);
  expect(previousFeishuStateKey('session:' + JSON.stringify(['host', group])))
    .toBe('session:' + JSON.stringify(['host', JSON.stringify(['thread', 'app', 'chat', 'root'])]));
});

it.each(['per_source', 'shared'] as const)('业务键跨批续接并按 %s 划分会话', async session_key_scope => {
  const values = new Map<string, Json>();
  const state: AdapterState = { async read(key) { return values.get(key); }, async write(key, value) { values.set(key, value); } };
  const isolated: string[] = [];
  const routed = new Map<string, string>();
  let sessions = 0;
  const config: SessionRouting = { session_mode: 'key', session_key: 'content.task.id', ...(session_key_scope === 'shared' ? { session_key_scope } : {}) };
  const send = (id: string, entries: [string, string, Json][]) => deliverAgentBatch({
    id, endpoint: 'agent', lease: '', lease_until: 0, attempt: 1,
    messages: entries.map(([id, source, key]) => ({ id, source, type: 'task', content: { task: { id: key } }, received_at: new Date(0).toISOString() })),
  }, {
    endpoint: 'agent', batchId: id, attempt: 1, now: new Date(0), state, resolveSecret: () => undefined,
    async isolate(ids) { isolated.push(...ids); },
  }, config, {
    scope: 'host', async create() { return String(++sessions); },
    async send(session, batch) {
      for (const message of batch.messages) routed.set(message.id, session);
      return { ok: true };
    },
  });
  expect(await send('one', [['a', 'source-a', 0], ['b', 'source-b', '0'], ['c', 'source-a', false], ['bad', 'source-a', '中'.repeat(86)]])).toMatchObject({ ok: true });
  expect(await send('two', [['d', 'source-a', '0'], ['e', 'source-a', 'false'], ['missing', 'source-a', null]])).toMatchObject({ ok: true });
  expect(routed.get('a')).toBe(routed.get('d'));
  expect(routed.get('c')).toBe(routed.get('e'));
  expect(routed.get('c')).not.toBe(routed.get('a'));
  expect(routed.get('a') === routed.get('b')).toBe(session_key_scope === 'shared');
  expect(isolated).toEqual(['bad', 'missing']);
});
