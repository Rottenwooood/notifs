import { expect, it } from 'vitest';
import type { AdapterState, Json, MessageBatch } from '@notify-hub/contracts';
import { deliverAgentBatch } from '../packages/adapters/src/agent-routing.ts';
import { issueReply } from '../packages/adapters/src/reply.ts';
import { previousStateKey } from '../packages/adapters/src/state-migration.ts';
import '../packages/adapters/src/feishu-reply.ts';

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
  }, 'thread', undefined, {
    scope: 'test-host', async create() { created++; return 'session1'; }, async send(_session, batch) { sent.push(batch); return { ok: true }; },
  });
  expect(result.ok).toBe(true);
  expect(created).toBe(1);
  expect(sent[0]?.messages.map(message => message.id)).toEqual(['m0', 'm1']);
  expect(isolated).toEqual([['m2']]);
});

it('已有飞书会话和父消息映射有确定的升级读取键', () => {
  const chat = JSON.stringify(['app', 'chat']);
  expect(previousStateKey('tree:' + JSON.stringify(['feishu-app', chat, 'parent'])))
    .toBe('tree:' + JSON.stringify(['app', 'chat', 'parent']));
  const group = JSON.stringify(['thread', 'feishu-app', chat, 'root']);
  expect(previousStateKey('session:' + JSON.stringify(['host', group])))
    .toBe('session:' + JSON.stringify(['host', JSON.stringify(['thread', 'app', 'chat', 'root'])]));
});
