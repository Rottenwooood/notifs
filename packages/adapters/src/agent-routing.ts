import { createHash, randomUUID } from 'node:crypto';
import type { AdapterState, FeishuReplyHandle, MessageBatch, DeliveryContext, SendResult } from '@notify-hub/contracts';
import { messageReply, verifyFeishuReply } from './reply.ts';
import { openBatchState } from './batch-state.ts';

export const SESSION_MODES = ['fixed', 'thread', 'chat', 'batch'] as const;
export type SessionMode = typeof SESSION_MODES[number];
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

async function groupBatch(batch: MessageBatch, mode: SessionMode, state: AdapterState | undefined, secret: string): Promise<RoutedBatch[]> {
  if (mode === 'fixed' || mode === 'batch') return [{ key: mode === 'fixed' ? mode : JSON.stringify([mode, batch.id]), batch }];
  const messages = batch.messages.map(message => {
    const reply = verifyFeishuReply(messageReply(message.content), secret);
    if (!reply) throw new AgentDeliveryError('按飞书会话分流需要有效的 content.reply');
    return { message, reply };
  });
  const aliasFor = (reply: FeishuReplyHandle, id: string) => JSON.stringify([reply.target.app_id, reply.target.chat_id, id]);
  const coordinates = new Map(messages.map(({ reply }) => [aliasFor(reply, reply.target.message_id), reply]));
  const roots = new Map<string, string>();
  async function resolveRoot(reply: FeishuReplyHandle, visited: Set<string>): Promise<string> {
    const { message_id, parent_id, root_id } = reply.target;
    const alias = aliasFor(reply, message_id);
    const known = roots.get(alias);
    if (known) return known;
    if (visited.has(alias)) throw new AgentDeliveryError('飞书回复树的父消息形成循环');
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
    if (!root) throw new AgentDeliveryError('缺少飞书根消息且中心未见过父消息');
    roots.set(alias, root);
    return root;
  }
  const groups = new Map<string, MessageBatch['messages']>();
  for (const { message, reply } of messages) {
    const { app_id, chat_id } = reply.target;
    const root = mode === 'thread' ? await resolveRoot(reply, new Set()) : null;
    const key = JSON.stringify([mode, app_id, chat_id, root]);
    let group = groups.get(key);
    if (!group) groups.set(key, group = []);
    group.push(message);
  }
  for (const [alias, root] of roots) {
    if (await state?.read(`tree:${alias}`) !== root) await state?.write(`tree:${alias}`, root);
  }
  return [...groups].map(([key, messages]) => ({ key, batch: { ...batch, messages } }));
}

interface SessionHost {
  scope: string;
  fixed?: string;
  create(groupKey: string): Promise<string>;
  send(session: string, batch: MessageBatch, groupKey: string, progress: AdapterState): Promise<SendResult>;
}

/** One consumer per endpoint serializes session creation and batch progress. */
export async function deliverAgentBatch(
  batch: MessageBatch, ctx: DeliveryContext, mode: SessionMode, secretEnv: string | undefined, host: SessionHost,
): Promise<SendResult> {
  try {
    if (mode !== 'fixed' && !ctx.state) throw new AgentDeliveryError('动态会话需要持久化适配器状态');
    const groups = await groupBatch(batch, mode, ctx.state, ctx.resolveSecret(secretEnv ?? 'FEISHU_REPLY_SECRET') ?? '');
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
