import { createHmac, timingSafeEqual } from 'node:crypto';
import { FeishuReplyHandleSchema, type FeishuReplyHandle, type FeishuReplyTarget, type Json } from '@notify-hub/contracts';

type ReplyCoordinates = Omit<FeishuReplyHandle, 'proof'>;

function proofFor({ channel, endpoint, target }: ReplyCoordinates, secret: string): Buffer {
  const { app_id, chat_id, message_id, root_id, parent_id } = target;
  return createHmac('sha256', secret).update(JSON.stringify([
    'notifs-reply-v1', channel, endpoint, app_id, chat_id, message_id, root_id ?? null, parent_id ?? null,
  ])).digest();
}

export interface FeishuReplyIssuer {
  appId: string;
  endpoint: string;
  secret: string;
}

export function issueFeishuReply(issuer: FeishuReplyIssuer, target: Omit<FeishuReplyTarget, 'app_id'>): FeishuReplyHandle {
  const handle: ReplyCoordinates = { channel: 'feishu-app', endpoint: issuer.endpoint, target: { ...target, app_id: issuer.appId } };
  return FeishuReplyHandleSchema.parse({ ...handle, proof: proofFor(handle, issuer.secret).toString('base64url') });
}

/** Accept only the original signed coordinates. Caller independently authorizes their use. */
export function verifyFeishuReply(value: unknown, secret: string): FeishuReplyHandle | null {
  const parsed = FeishuReplyHandleSchema.safeParse(value);
  if (!parsed.success || !secret) return null;
  const handle = parsed.data;
  const proof = Buffer.from(handle.proof, 'base64url');
  if (proof.toString('base64url') !== handle.proof || !timingSafeEqual(proofFor(handle, secret), proof)) return null;
  return handle;
}

export function messageReply(content: Json): Json | undefined {
  return content && typeof content === 'object' && !Array.isArray(content) ? content.reply : undefined;
}
