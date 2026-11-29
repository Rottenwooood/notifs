import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessagingKernel } from '../packages/core/src/kernel.ts';
import type { MessageBatch, PublishResult, TopologyBlueprint, TopologyResult } from '@notify-hub/contracts';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
function setup(limits = {}) {
  const kernel = new MessagingKernel(':memory:', 'admin', limits);
  cleanup.push(() => kernel.close());
  const sender = kernel.execute('identities.create', 'admin', { name: 'sender' }) as { token: string };
  const alice = kernel.execute('identities.create', 'admin', { name: 'alice' }) as { token: string };
  const bob = kernel.execute('identities.create', 'admin', { name: 'bob' }) as { token: string };
  const admin = (operation: string, input = {}) => kernel.execute(operation, 'admin', input);
  const endpoint = (name: string, options = {}) => admin('endpoints.put', { name, owner: name, delivery:{kind:'webhook',config:{url:'http://127.0.0.1:9000'}}, ...options });
  const subscribe = (name: string, endpoint: string, options = {}) => admin('subscriptions.put', { name, endpoint, ...options });
  const publish = (content: unknown = 'hello', options = {}, now = 1000) => kernel.execute('publish', sender.token, { message: { type: 'message', content }, options }, now) as PublishResult;
  const receive = (name = 'alice', now = 1000) => (kernel.execute('delivery.claim', 'admin', { endpoint: name }, now) as { batch: MessageBatch | null }).batch;
  return { kernel, sender, alice, bob, admin, endpoint, subscribe, publish, receive };
}

describe('统一消息内核', () => {
  it('匹配字符串前缀、子串及结构化数组成员，并验证拓扑中的参数', () => {
    const f = setup();
    f.endpoint('alice', { delivery: { kind: 'stream' } });
    const all = [
      { field: 'text', op: 'prefix', value: '/code ' },
      { field: 'text', op: 'contains', value: 'URGENT' },
      { field: 'labels', op: 'has', value: { tag: 'bug', priority: 1 } },
    ];
    f.subscribe('jobs', 'alice', { all });
    expect(f.publish({ text: '/code URGENT', labels: [{ priority: 1, tag: 'bug' }] }).recipients).toEqual(['alice']);
    for (const content of [
      { text: 'x /code URGENT', labels: [{ priority: 1, tag: 'bug' }] },
      { text: '/code urgent', labels: [{ priority: 1, tag: 'bug' }] },
      { text: '/code URGENT', labels: { priority: 1, tag: 'bug' } },
    ]) expect(() => f.publish(content)).toThrow('没有匹配的订阅');
    const blueprint = f.admin('topology.export') as TopologyBlueprint;
    expect(blueprint.subscriptions[0]!.all).toEqual(all);
    expect(f.admin('topology.apply', { blueprint, dry_run: true })).toMatchObject({ updated_subscriptions: [] });
    for (const op of ['prefix', 'contains']) expect(() => f.subscribe('bad', 'alice', {
      all: [{ field: 'text', op, value: '' }],
    })).toThrow('非空字符串');
  });
  it('拓扑预演和实际应用使用同一校验，原子创建并可幂等重跑', () => {
    const f = setup();
    const blueprint = {
      version: 1, vars: ['ENV'],
      identities: [{ name: 'new-sender' }],
      endpoints: [{ name: '${ENV}/agent', owner: 'new-sender', delivery: { kind: 'stream' } }],
      subscriptions: [{ name: 'jobs', endpoint: '${ENV}/agent', source: 'new-sender' }],
    };
    const options = { blueprint, variables: { ENV: 'qa' }, return_credentials: true };
    const dry = f.admin('topology.apply', { ...options, dry_run: true });
    expect(dry).toMatchObject({ created_identities: ['new-sender'], updated_endpoints: ['qa/agent'] });
    expect(dry).not.toHaveProperty('credentials');
    expect(f.admin('endpoints.list')).toEqual([]);
    expect(f.kernel.storage.identityByName('new-sender')).toBeUndefined();
    const applied = f.admin('topology.apply', options) as TopologyResult;
    expect(applied).toMatchObject({ created_identities: ['new-sender'], updated_subscriptions: ['jobs'] });
    const token = applied.credentials![0]!.token;
    expect(f.kernel.execute('authenticate', token)).toEqual({ identity: 'new-sender', manager: false });
    expect(f.admin('topology.apply', options)).toMatchObject({ credentials: [], updated_endpoints: [], updated_subscriptions: [] });
    expect(f.kernel.execute('authenticate', token)).toHaveProperty('identity', 'new-sender');
    expect(() => f.kernel.execute('topology.export', token)).toThrow('管理凭据');
  });

  it('拓扑应用失败后回滚之前的创建和清理，仍保留排队消息', () => {
    const f = setup();
    f.endpoint('alice', { name: 'qa/alice' }); f.subscribe('old', 'qa/alice');
    f.publish('queued');
    const blueprint = { version: 1, identities: [{ name: 'temporary' }] };
    expect(() => f.admin('topology.apply', { blueprint, prune_prefix: 'qa/' })).toThrow('未接管');
    expect(f.kernel.storage.identityByName('temporary')).toBeUndefined();
    expect(f.admin('subscriptions.list')).toMatchObject([{ name: 'old', endpoint: 'qa/alice' }]);
    expect(() => f.admin('topology.apply', { blueprint: { ...blueprint, subscriptions: [{ name: 'bad', endpoint: 'missing' }] } })).toThrow('接收目标不存在');
    expect(f.kernel.storage.identityByName('temporary')).toBeUndefined();
    expect(f.publish('still routed').recipients).toEqual(['qa/alice']);
  });

  it('拓扑按前缀导出，内联凭据和非可移植字段由变量表示', () => {
    const f = setup(); f.endpoint('bob');
    const url = 'https://secret.invalid/private-key';
    const headers = { Authorization: 'Bearer very-private' };
    f.endpoint('alice', { name: 'qa/hook', delivery: {kind:'webhook', config: {url, headers}} });
    f.subscribe('incoming', 'qa/hook', { source: 'sender' });
    const exported = f.admin('topology.export', { prefix: 'qa/' }) as TopologyBlueprint;
    expect(exported.identities.map(identity => identity.name)).toEqual(['alice', 'sender']);
    expect(exported.endpoints.map(endpoint => endpoint.name)).toEqual(['qa/hook']);
    expect(exported.vars).toHaveLength(2);
    expect(JSON.stringify(exported)).not.toContain(url);
    expect(JSON.stringify(exported)).not.toContain(headers.Authorization);
    const config = exported.endpoints[0]!.delivery.config;
    const name = (key: string) => (config[key] as string).slice(2, -1);
    expect(() => f.admin('topology.apply', { blueprint: exported })).toThrow('未赋值');
    expect(f.admin('topology.apply', { blueprint: exported, variables: { [name('url')]: url, [name('headers')]: headers } }))
      .toMatchObject({ updated_endpoints: [] });
  });
  it('状态和配置列表按身份可见，停用身份不能查看', () => {
    const f = setup(); f.endpoint('alice'); f.endpoint('bob');
    const all = [{ field: 'classification', op: 'exists', value: true }];
    f.subscribe('own', 'alice', { all });
    f.subscribe('outgoing', 'bob', { source: 'alice', all });
    f.subscribe('other', 'bob', { source: '*', all });
    f.publish({ classification: 'internal' });
    const read = (operation: string) => f.kernel.execute(operation, f.alice.token);
    expect(read('status')).toEqual({
      endpoints: [{ name: 'alice', paused: false, kind: 'webhook' }],
      queues: [{ endpoint: 'alice', state: 'pending', count: 1 }],
    });
    expect(read('endpoints.list')).toMatchObject([{ name: 'alice', delivery: { kind: 'webhook', config: {} } }]);
    expect(read('subscriptions.list')).toMatchObject([{ name: 'outgoing', all: [] }, { name: 'own', all }]);
    expect(f.admin('status')).toHaveProperty('config');
    f.admin('identities.enable', { name: 'alice', enabled: false });
    expect(() => read('status')).toThrow('停用');
  });
  it('只删除已排空目标，强制解除订阅并保留历史与所属身份', () => {
    const f = setup(); f.endpoint('alice'); f.subscribe('route', 'alice');
    const remove = (force = false) => f.admin('endpoints.remove', { endpoint: 'alice', force });
    expect(() => remove()).toThrow('订阅');
    const sent = f.publish();
    expect(() => remove(true)).toThrow('未接管');
    const batch = f.receive('alice', Date.now())!;
    expect(() => remove(true)).toThrow('未接管');
    f.admin('delivery.fail', { id: batch.id, lease: batch.lease });
    expect(() => remove(true)).toThrow('未接管');
    f.admin('endpoints.resume', { endpoint: 'alice' });
    const retry = f.receive('alice', Date.now())!;
    f.admin('delivery.ack', { id: retry.id, lease: retry.lease });
    expect(remove(true)).toEqual({ removed: true });
    expect(f.admin('endpoints.list')).toEqual([]);
    expect(f.admin('subscriptions.list')).toEqual([]);
    expect(f.admin('inspect', { id: sent.id })).toHaveProperty('deliveries', [{ endpoint: 'alice', state: 'received' }]);
    expect(() => f.endpoint('alice', { owner: 'bob' })).toThrow('转交');
    expect(f.endpoint('alice')).toHaveProperty('owner', 'alice');
  });
  it('正文只有类型与内容；来源不允许自报，原始 JSON 不经通知渲染', () => {
    const f = setup(); f.endpoint('alice'); f.subscribe('all', 'alice');
    for (const message of [{ content: 'x' }, { type: 'x' }, { type: 'x', content: 'x', source: 'admin' }, { type: 'x', content: 'x', caused_by: 'anything' }]) {
      expect(() => f.kernel.execute('publish', f.sender.token, { message })).toThrow();
    }
    const original = { text: '你好', result: [1, null, true], nested: { id: 'a' } };
    const sent = f.publish(original);
    const batch = f.receive()!;
    expect(batch.messages[0]).toEqual({ id: sent.id, type: 'message', content: original, source: 'sender', received_at: new Date(1000).toISOString() });
  });
  it('没有第二类权限规则；只有管理身份能编辑订阅，内部投递操作需要管理身份', () => {
    const f = setup(); f.endpoint('alice'); f.endpoint('bob'); f.subscribe('all', 'alice'); f.publish();
    expect(() => f.kernel.execute('subscriptions.put', f.alice.token, { name: 'steal', endpoint: 'bob' })).toThrow('管理凭据');
    expect(() => f.kernel.execute('delivery.claim', f.bob.token, { endpoint: 'alice' })).toThrow('管理凭据');
    expect(f.kernel.execute('publish', 'admin', {message:{type:'x',content:'配置者也可以发消息'}})).toHaveProperty('recipients', ['alice']);
    const batch = f.receive()!;
    expect(() => f.kernel.execute('delivery.ack', f.bob.token, { id: batch.id, lease: batch.lease }, 1001)).toThrow('管理凭据');
  });
  it('多条订阅扇出但同目标只送一份；to 只能缩小订阅结果', () => {
    const f = setup(); f.endpoint('alice'); f.endpoint('bob');
    f.subscribe('a', 'alice'); f.subscribe('duplicate', 'alice'); f.subscribe('b', 'bob');
    expect(f.publish().recipients).toEqual(['alice', 'bob']);
    expect(f.publish('private', { to: ['bob'] }).recipients).toEqual(['bob']);
    expect(() => f.publish('cannot bypass', { to: ['missing'] })).toThrow('没有匹配');
    expect(f.kernel.storage.db.prepare('SELECT COUNT(*) AS n FROM deliveries').get()).toEqual({ n: 3 });
  });
  it('支持来源、类型和结构化内容条件，不解释任务或角色', () => {
    const f = setup(); f.endpoint('alice');
    f.subscribe('filtered', 'alice', { type: 'test.*', source: 'sender', all: [{ field: 'stats.failed', op: 'gt', value: 0 }] });
    expect(() => f.publish()).toThrow('没有匹配');
    const result = f.kernel.execute('publish', f.sender.token, { message: { type: 'test.failed', content: { stats: { failed: 2 } } } }) as PublishResult;
    expect(result.recipients).toEqual(['alice']);
  });
  it('相同正文可以多次发送；重试复用 ID，内容或目标不同则冲突', () => {
    const f = setup(); f.endpoint('alice'); f.subscribe('all', 'alice');
    expect(f.publish().id).not.toBe(f.publish().id);
    const a = f.publish({ a: 1, b: 2 }, { id: 'stable' });
    expect(f.publish({ b: 2, a: 1 }, { id: 'stable' })).toEqual({ ...a, deduplicated: true });
    expect(() => f.publish('changed', { id: 'stable' })).toThrow('重试标识');
    expect(() => f.publish({ a: 1, b: 2 }, { id: 'stable', to: ['alice'] })).toThrow('重试标识');
  });
  it('订阅变更只影响后续消息，重复发布返回原目标', () => {
    const f = setup(); f.endpoint('alice'); f.endpoint('bob'); f.subscribe('route', 'alice');
    const a = f.publish('one', { id: 'stable' });
    f.subscribe('route', 'bob');
    expect(f.publish('one', { id: 'stable' })).toEqual({ ...a, deduplicated: true });
    expect(f.publish('two').recipients).toEqual(['bob']);
    expect(f.receive()!.messages.map(m => m.content)).toEqual(['one']);
  });
  it('保存消息与全部投递引用在同一事务，扇出中途失败不留下半条责任', () => {
    const f = setup(); f.endpoint('alice'); f.endpoint('bob'); f.subscribe('a', 'alice'); f.subscribe('b', 'bob');
    const db = f.kernel.storage.db;
    db.exec("CREATE TRIGGER fail_b BEFORE INSERT ON deliveries WHEN NEW.endpoint='bob' BEGIN SELECT RAISE(ABORT, 'injected'); END");
    expect(() => f.publish('atomic', { id: 'retry' })).toThrow('injected');
    expect(db.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM deliveries').get()).toEqual({ n: 0 });
    db.exec('DROP TRIGGER fail_b');
    expect(f.publish('atomic', { id: 'retry' }).recipients).toHaveLength(2);
  });
  it('按目标完整攒批，达到条数立即就绪，不混入其他目标', () => {
    const f = setup(); f.endpoint('alice', { max_wait_ms: 100, max_messages: 2 }); f.endpoint('bob');
    f.subscribe('a', 'alice'); f.subscribe('b', 'bob');
    f.publish('一', {}, 1000); expect(f.receive('alice', 1099)).toBeNull();
    f.publish('二', {}, 1001);
    const batch = f.receive('alice', 1001)!;
    expect(batch.messages.map(m => m.content)).toEqual(['一', '二']);
    expect(batch.endpoint).toBe('alice');
    expect(f.receive('bob', 1001)!.messages.map(m => m.content)).toEqual(['一', '二']);
  });
  it('未满批次在最早消息等待时间到期后发送；限频跨批生效', () => {
    const f = setup(); f.endpoint('alice', { max_wait_ms: 100, min_interval_ms: 1000 }); f.subscribe('a', 'alice');
    f.publish('one', {}, 1000); expect(f.receive('alice', 1099)).toBeNull();
    const first = f.receive('alice', 1100)!;
    f.kernel.execute('delivery.ack', 'admin', { id: first.id, lease: first.lease }, 1101);
    f.publish('two', {}, 1102);
    expect(f.receive('alice', 2099)).toBeNull();
    expect(f.receive('alice', 2100)!.messages[0]!.content).toBe('two');
  });
  it('字节上限拆批且不截断内容', () => {
    const f = setup(); f.endpoint('alice'); f.subscribe('a', 'alice');
    const text = '甲'.repeat(50_000);
    f.publish(text); f.publish(text);
    const batch = f.receive()!;
    expect(batch.messages).toHaveLength(1); expect(batch.messages[0]!.content).toBe(text);
  });
  it('确认以前不推进；租约到期重发固定批次，旧回执不能覆盖新租约', () => {
    const f = setup({ lease_ms: 100 }); f.endpoint('alice'); f.subscribe('a', 'alice');
    f.publish('one'); const old = f.receive()!; f.publish('two');
    expect(f.receive('alice', 1099)).toBeNull();
    const retry = f.receive('alice', 1100)!;
    expect(retry.id).toBe(old.id); expect(retry.messages).toEqual(old.messages); expect(retry.lease).not.toBe(old.lease);
    expect(() => f.kernel.execute('delivery.ack', 'admin', { id: old.id, lease: old.lease }, 1101)).toThrow('失效');
    f.kernel.execute('delivery.ack', 'admin', { id: retry.id, lease: retry.lease }, 1101);
    expect(f.kernel.execute('delivery.ack', 'admin', { id: retry.id, lease: retry.lease }, 1102)).toEqual({ received: true });
    expect(f.receive('alice', 1103)!.messages[0]!.content).toBe('two');
  });
  it('暂停、重试耗尽只保留待处理消息；恢复后顺序不变', () => {
    const f = setup({ lease_ms: 100, max_attempts: 1 }); f.endpoint('alice'); f.subscribe('a', 'alice');
    f.publish('one'); const first = f.receive()!; f.publish('two');
    expect(f.receive('alice', 1100)).toBeNull();
    expect(f.kernel.storage.db.prepare('SELECT state FROM batches WHERE id=?').get(first.id)).toEqual({ state: 'held' });
    f.admin('endpoints.resume', { endpoint: 'alice' });
    const retry = f.receive('alice', 1101)!; expect(retry.id).toBe(first.id);
    f.kernel.execute('delivery.ack', 'admin', { id: retry.id, lease: retry.lease }, 1102);
    f.endpoint('alice', { paused: true }); expect(f.receive('alice', 1103)).toBeNull();
    f.endpoint('alice'); expect(f.receive('alice', 1104)!.messages[0]!.content).toBe('two');
  });
  it('容量不足拒绝整次发布，不删未确认消息；确认释放待投递额度', () => {
    const f = setup({ max_pending: 1 }); f.endpoint('alice'); f.subscribe('a', 'alice');
    const one = f.publish('one', { id: 'one' });
    expect(() => f.publish('two', { id: 'two' })).toThrow('上限');
    expect(f.publish('one', { id: 'one' }).id).toBe(one.id);
    const batch = f.receive()!;
    f.kernel.execute('delivery.ack', 'admin', { id: batch.id, lease: batch.lease }, 1001);
    expect(f.publish('two', { id: 'two' }).deduplicated).toBe(false);
  });
  it('消息仅供发送者和真实接收者查询，接收者看不到其他人的投递', () => {
    const f = setup(); f.endpoint('alice'); f.endpoint('bob'); f.subscribe('a', 'alice');
    const sent = f.publish();
    expect(() => f.kernel.execute('inspect', f.bob.token, { id: sent.id })).toThrow('不存在');
    f.subscribe('b', 'bob'); const both = f.publish();
    const result = f.kernel.execute('inspect', f.alice.token, { id: both.id }) as { deliveries: unknown[] };
    expect(result.deliveries).toEqual([{ endpoint: 'alice', state: 'pending' }]);
  });
  it('只清理已完全接管的过期消息，保留待投递消息和存储计数', () => {
    const f = setup(); f.endpoint('alice'); f.subscribe('all', 'alice');
    f.publish('old', {}, 1000);
    const old = f.receive('alice', 1000)!;
    f.kernel.execute('delivery.ack', 'admin', { id: old.id, lease: old.lease }, 1001);
    f.publish('pending', {}, 2000);
    const pruned = f.kernel.execute('maintenance.prune', 'admin', { before: 1500, limit: 100 }) as { deleted: number };
    expect(pruned.deleted).toBe(1);
    expect(f.kernel.storage.db.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: 1 });
    expect(f.kernel.storage.db.prepare('SELECT pending,stored_bytes FROM hub_state WHERE id=1').get()).toMatchObject({ pending: 1 });
    expect(f.receive('alice', 2000)!.messages[0]!.content).toBe('pending');
    expect(f.kernel.execute('maintenance.prune', 'admin', { before: 3000, limit: 100 })).toEqual({ deleted: 0, bytes: 0 });
  });

  it('文件数据库重开后保留订阅、原消息、固定批次和限频状态', () => {
    const dir = mkdtempSync(join(tmpdir(), 'notifs-kernel-')); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, 'db.sqlite');
    let kernel = new MessagingKernel(path, 'admin', { lease_ms: 100 });
    const source = kernel.execute('identities.create', 'admin', { name: 'agent' }) as { token: string };
    kernel.execute('endpoints.put', 'admin', { name: 'agent', owner: 'agent', delivery:{kind:'webhook',config:{url:'http://127.0.0.1:9000'}}, min_interval_ms: 1000 });
    kernel.execute('subscriptions.put', 'admin', { name: 'all', endpoint: 'agent' });
    kernel.execute('publish', source.token, { message: { type: 'note', content: 'persist' }, options: { id: 'retry' } }, 1000);
    const old = (kernel.execute('delivery.claim', 'admin', { endpoint: 'agent' }, 1000) as { batch: MessageBatch }).batch;
    kernel.close(); kernel = new MessagingKernel(path, 'admin', { lease_ms: 100 }); cleanup.push(() => kernel.close());
    const next = (kernel.execute('delivery.claim', 'admin', { endpoint: 'agent' }, 1101) as { batch: MessageBatch }).batch;
    expect(next.id).toBe(old.id); expect(next.messages).toEqual(old.messages);
    expect(kernel.storage.db.pragma('synchronous', { simple: true })).toBe(2);
  });
});

it('管理身份不是第二套发送身份；普通身份轮换与停用都即时生效', () => {
  const f=setup();
  const identity=f.admin('identities.create',{name:'coordinator',manager:true}) as {token:string};
  f.kernel.execute('endpoints.put',identity.token,{name:'coordinator',owner:'coordinator',delivery:{kind:'webhook',config:{url:'http://127.0.0.1:9000'}}});
  f.kernel.execute('subscriptions.put',identity.token,{name:'coordinator-input',endpoint:'coordinator',source:'coordinator'});
  const sent=f.kernel.execute('publish',identity.token,{message:{type:'note',content:'one token'}}) as PublishResult;
  expect(sent.recipients).toEqual(['coordinator']);
  const rotated=f.admin('identities.rotate',{name:'coordinator'}) as {token:string};
  expect(()=>f.kernel.execute('authenticate',identity.token)).toThrow('无效');
  expect(f.kernel.execute('authenticate',rotated.token)).toEqual({identity:'coordinator',manager:true});
  f.admin('identities.enable',{name:'coordinator',enabled:false});
  expect(()=>f.kernel.execute('authenticate',rotated.token)).toThrow('停用');
});

it('隔离异常消息不确认它，也不会阻塞同批有效消息和后续消息', () => {
  const f = setup(); f.endpoint('alice'); f.subscribe('all', 'alice');
  const bad = f.publish('bad'), good = f.publish('good');
  const batch = f.receive('alice', Date.now())!;
  f.admin('delivery.isolate', { id: batch.id, lease: batch.lease, messages: [bad.id], reason: 'invalid reply handle' });
  f.admin('delivery.ack', { id: batch.id, lease: batch.lease });
  expect(f.admin('inspect', { id: bad.id })).toHaveProperty('deliveries', [{ endpoint: 'alice', state: 'held', error: 'invalid reply handle' }]);
  expect(f.admin('inspect', { id: good.id })).toHaveProperty('deliveries', [{ endpoint: 'alice', state: 'received' }]);
  f.publish('next');
  expect(f.receive('alice', Date.now())!.messages.map(message => message.content)).toEqual(['next']);
});

it('拓扑保留停用状态，条件内的变量形式字面量原样保存', () => {
  const f = setup(); f.endpoint('alice');
  f.admin('identities.enable', { name: 'alice', enabled: false });
  const exported = f.admin('topology.export') as TopologyBlueprint;
  expect(exported.identities.find(identity => identity.name === 'alice')?.enabled).toBe(false);
  const created = { version: 1, identities: [{ name: 'disabled-new', enabled: false }],
    subscriptions: [{ name: 'literal', endpoint: 'alice', all: [{ field: 'expression', op: 'eq', value: { expression: '${FOO}' } }] }] };
  f.admin('topology.apply', { blueprint: created });
  expect(f.kernel.storage.identityByName('disabled-new')?.enabled).toBe(false);
  expect(f.admin('subscriptions.list')).toMatchObject([{ all: [{ value: { expression: '${FOO}' } }] }]);
  expect(() => f.admin('topology.apply', { blueprint: { version: 1, vars: ['UNUSED'] } })).toThrow('未被引用');
  expect(() => f.admin('topology.apply', { blueprint: { version: 1, endpoints: [{ name: '${MISSING}', owner: 'alice', delivery: { kind: 'stream' } }] } })).toThrow('未声明');
  f.admin('topology.apply', { blueprint: { version: 1, identities: [{ name: 'alice' }] } });
  expect(f.kernel.storage.identityByName('alice')?.enabled).toBe(false);
  f.admin('topology.apply', { blueprint: { version: 1, identities: [{ name: 'alice', enabled: true }] } });
  expect(f.kernel.storage.identityByName('alice')?.enabled).toBe(true);
});
