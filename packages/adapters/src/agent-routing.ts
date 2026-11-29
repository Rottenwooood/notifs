import { createHash, randomUUID } from 'node:crypto';
import { readPath, type AdapterState, type ReplyHandle, type MessageBatch, type DeliveryContext, type SendResult } from '@notify-hub/contracts';
import { messageReply, resolveReplySecret, verifyReply } from './reply.ts';
import { openBatchState } from './batch-state.ts';

const SESSION_MODES = ['fixed', 'thread', 'chat', 'batch', 'key'] as const;
export interface SessionRouting {
  session_mode?: typeof SESSION_MODES[number];
  session_key?: string;
  session_key_scope?: 'per_source' | 'shared';
  reply_secret_env?: string;
}

export function validateSessionRouting(config: Record<string, unknown>): string | undefined {
  const { session_mode: mode, session_key: key, session_key_scope: scope, reply_secret_env: secretEnv } = config;
  if (mode !== undefined && !SESSION_MODES.some(value => value === mode)) return `session_mode 取 ${SESSION_MODES.join('、')}`;
  if (secretEnv !== undefined && typeof secretEnv !== 'string') return 'reply_secret_env 必须为字符串';
  if (mode !== 'key') {
    if (key !== undefined || scope !== undefined) return 'session_key 和 session_key_scope 只用于 key 模式';
    return;
  }
  if (typeof key !== 'string' || key.length > 200 || !/^(?:source|type|content(?:\.[^.]+)*)$/.test(key)) {
    return 'key 模式要求 session_key 为 source、type 或 content 下的点路径';
  }
  if (scope !== undefined && scope !== 'per_source' && scope !== 'shared') return 'session_key_scope 取 per_source 或 shared';
}
export class AgentDeliveryError extends Error {
  constructor(message: string, readonly retryable = false) { super(message); }
}

export async function agentSessionLabel(state: AdapterState, scope: string, group: string): Promise<string> {
  const key = `namespace:${scope}`;
  let namespace = await state.read(key);
  if (typeof namespace !== 'string') {
    namespace = randomUUID();
    await state.write(key, namespace);
  }
  const label = createHash('sha256').update(JSON.stringify([namespace, group])).digest('hex').slice(0, 32);
  return `notifs-${label}`;
}

interface RoutedBatch {
  key: string;
  batch: MessageBatch;
}

async function groupBatch(batch: MessageBatch, routing: SessionRouting, ctx: DeliveryContext): Promise<RoutedBatch[]> {
  const mode = routing.session_mode ?? 'fixed';
  if (mode === 'fixed' || mode === 'batch') return [{ key: mode === 'fixed' ? mode : JSON.stringify([mode, batch.id]), batch }];
  const groups = new Map<string, MessageBatch['messages']>();
  const add = (key: string, message: MessageBatch['messages'][number]) => {
    const group = groups.get(key);
    if (group) group.push(message);
    else groups.set(key, [message]);
  };
  const result = () => [...groups].map(([key, messages]) => ({ key, batch: { ...batch, messages } }));
  const isolate = async (id: string, reason: string) => {
    if (!ctx.isolate) throw new AgentDeliveryError(reason);
    await ctx.isolate([id], reason);
  };
  if (mode === 'key') {
    for (const message of batch.messages) {
      const { source, type, content } = message;
      const value = readPath({ source, type, content }, routing.session_key!);
      const key = typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
        ? String(value) : '';
      if (!key || Buffer.byteLength(key) > 256) await isolate(message.id, '消息缺少有效的 session_key');
      else add(JSON.stringify(routing.session_key_scope === 'shared' ? ['key-shared', key] : ['key', source, key]), message);
    }
    return result();
  }
  const secret = resolveReplySecret(ctx.resolveSecret, routing.reply_secret_env);
  if (!secret) throw new AgentDeliveryError('按回复分流需要配置 ' + (routing.reply_secret_env ?? 'NOTIFS_REPLY_SECRET'));
  const state = ctx.state;
  const messages: { message: MessageBatch['messages'][number]; reply: ReplyHandle }[] = [];
  for (const message of batch.messages) {
    const reply = verifyReply(messageReply(message.content), secret);
    if (reply) messages.push({ message, reply });
    else await isolate(message.id, '按会话分流需要有效的 content.reply');
  }
  const aliasFor = (reply: ReplyHandle, id: string) => JSON.stringify([reply.channel, reply.chat_key, id]);
  const coordinates = new Map(messages.map(({ reply }) => [aliasFor(reply, reply.message_key), reply]));
  const roots = new Map<string, string>();
  async function resolveRoot(reply: ReplyHandle, visited: Set<string>): Promise<string> {
    const { message_key: message_id, parent_key: parent_id, thread_key: root_id } = reply;
    const alias = aliasFor(reply, message_id);
    const known = roots.get(alias);
    if (known) return known;
    if (visited.has(alias)) throw new AgentDeliveryError('回复树的父消息形成循环');
    visited.add(alias);
    let root = root_id ?? (parent_id ? undefined : message_id);
    if (parent_id && !root) {
      const parent = aliasFor(reply, parent_id);
      const nearby = coordinates.get(parent);
      if (nearby) root = await resolveRoot(nearby, visited);
      else {
        const saved = await state?.read(`tree:${parent}`);
        if (typeof saved === 'string') root = saved;
      }
    }
    if (!root) throw new AgentDeliveryError('缺少根消息且中心未见过父消息');
    roots.set(alias, root);
    return root;
  }
  for (const { message, reply } of messages) {
    const { channel, chat_key } = reply;
    let root: string | null;
    try { root = mode === 'thread' ? await resolveRoot(reply, new Set()) : null; }
    catch (error) {
      if (!(error instanceof AgentDeliveryError)) throw error;
      await isolate(message.id, error.message);
      continue;
    }
    const key = JSON.stringify([mode, channel, chat_key, root]);
    add(key, message);
  }
  for (const [alias, root] of roots) {
    if (await state?.read(`tree:${alias}`) !== root) await state?.write(`tree:${alias}`, root);
  }
  return result();
}

interface SessionHost {
  scope: string;
  fixed?: string;
  create(groupKey: string): Promise<string>;
  send(session: string, batch: MessageBatch, groupKey: string, progress: AdapterState): Promise<SendResult>;
}

/** One consumer per endpoint serializes session creation and batch progress. */
export async function deliverAgentBatch(
  batch: MessageBatch, ctx: DeliveryContext, routing: SessionRouting, host: SessionHost,
): Promise<SendResult> {
  try {
    const mode = routing.session_mode ?? 'fixed';
    if (mode !== 'fixed' && !ctx.state) throw new AgentDeliveryError('动态会话需要持久化适配器状态');
    const groups = await groupBatch(batch, routing, ctx);
    const progress = await openBatchState(ctx.state, batch.id);
    let providerId: string | undefined;
    for (const group of groups) {
      const address = JSON.stringify([host.scope, group.key]);
      if (await progress.read(address) === true) continue;
      let session = host.fixed;
      if (mode !== 'fixed') {
        const storage = mode === 'batch' ? progress : ctx.state!;
        const key = `session:${address}`;
        const saved = await storage.read(key);
        if (typeof saved === 'string') session = saved;
        else {
          session = await host.create(group.key);
          await storage.write(key, session);
        }
      }
      if (!session) throw new AgentDeliveryError('缺少固定会话 ID');
      const result = await host.send(session, group.batch, group.key, progress);
      if (!result.ok) return result;
      providerId = result.providerId;
      await progress.write(address, true);
    }
    return { ok: true, providerId };
  } catch (error) {
    return { ok: false, retryable: !(error instanceof AgentDeliveryError) || error.retryable, error: String(error) };
  }
}
