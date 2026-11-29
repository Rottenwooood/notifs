import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { registerStateKeyMigration } from './state-migration.ts';
import type { ReplyHandle } from '@notify-hub/contracts';
import { issueReply, registerReplyDecoder, verifySignedReply } from './reply.ts';

const feishuId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const targetSchema = z.object({
  app_id: feishuId, chat_id: feishuId, message_id: feishuId,
  root_id: feishuId.optional(), parent_id: feishuId.optional(),
  chat_type: z.enum(['p2p', 'group', 'topic']).optional(),
}).strict();
export type FeishuReplyTarget = z.infer<typeof targetSchema>;
export type FeishuReplyHandle = ReplyHandle & { target: FeishuReplyTarget };
export interface FeishuReplyIssuer { appId: string; endpoint: string; secret: string }
function coordinates(endpoint: string, target: FeishuReplyTarget) {
  return {
    version: 2 as const, channel: 'feishu-app', endpoint,
    chat_key: JSON.stringify([target.app_id, target.chat_id]), message_key: target.message_id,
    ...(target.root_id ? { thread_key: target.root_id } : {}),
    ...(target.parent_id ? { parent_key: target.parent_id } : {}), target,
  };
}
export function issueFeishuReply(issuer: FeishuReplyIssuer, input: Omit<FeishuReplyTarget, 'app_id'>): FeishuReplyHandle {
  const target = targetSchema.parse({ ...input, app_id: issuer.appId });
  return issueReply(coordinates(issuer.endpoint, target), issuer.secret) as FeishuReplyHandle;
}

// Old queued messages carry a v1 HMAC. Decode their verified coordinates at the channel boundary.
const legacySchema = z.object({
  channel: z.literal('feishu-app'), endpoint: z.string(),
  target: targetSchema.omit({ chat_type: true }), proof: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
}).strict();
function legacyReply(value: unknown, secret: string): FeishuReplyHandle | null {
  const parsed = legacySchema.safeParse(value);
  if (!parsed.success || !secret) return null;
  const { endpoint, target, proof } = parsed.data;
  const expected = createHmac('sha256', secret).update(JSON.stringify([
    'notifs-reply-v1', 'feishu-app', endpoint, target.app_id, target.chat_id, target.message_id,
    target.root_id ?? null, target.parent_id ?? null,
  ])).digest();
  const bytes = Buffer.from(proof, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== proof || !timingSafeEqual(expected, bytes)) return null;
  return { ...coordinates(endpoint, target), proof };
}
registerReplyDecoder(legacyReply);
export function verifyFeishuReply(value: unknown, secret: string): FeishuReplyHandle | null {
  const signed = verifySignedReply(value, secret);
  if (!signed) return legacyReply(value, secret);
  const parsed = targetSchema.safeParse(signed.target);
  if (!parsed.success || signed.channel !== 'feishu-app') return null;
  const expected = coordinates(signed.endpoint, parsed.data);
  if (signed.chat_key !== expected.chat_key || signed.message_key !== expected.message_key || signed.thread_key !== expected.thread_key || signed.parent_key !== expected.parent_key) return null;
  return { ...signed, target: parsed.data };
}

// Preserve existing session and parent-message mappings when routing keys become channel-neutral.
registerStateKeyMigration(key => {
  const tree = key.startsWith('tree:');
  const session = key.startsWith('session:');
  try {
    const raw: unknown = JSON.parse(tree ? key.slice(5) : session ? key.slice(8) : key);
    if (!Array.isArray(raw)) return;
    if (tree) {
      const [channel, chatKey, message] = raw;
      if (channel !== 'feishu-app' || typeof chatKey !== 'string') return;
      const chat: unknown = JSON.parse(chatKey);
      if (!Array.isArray(chat) || chat.length !== 2) return;
      return 'tree:' + JSON.stringify([...chat, message]);
    }
    const [scope, groupKey] = raw;
    if (typeof groupKey !== 'string') return;
    const [mode, channel, chatKey, root] = JSON.parse(groupKey) as unknown[];
    if (channel !== 'feishu-app' || typeof chatKey !== 'string') return;
    const chat: unknown = JSON.parse(chatKey);
    if (!Array.isArray(chat) || chat.length !== 2) return;
    return (session ? 'session:' : '') + JSON.stringify([scope, JSON.stringify([mode, ...chat, root])]);
  } catch { return; }
});
