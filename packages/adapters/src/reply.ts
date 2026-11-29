import { createHmac, timingSafeEqual } from 'node:crypto';
import { ReplyHandleSchema, type ReplyHandle, type Json } from '@notify-hub/contracts';

type Coordinates = Omit<ReplyHandle, 'proof'>;
function canonical(value: Json): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key]!)).join(',') + '}';
  return JSON.stringify(value);
}
function proofFor(handle: Coordinates, secret: string): Buffer {
  return createHmac('sha256', secret).update(canonical(handle)).digest();
}
export function issueReply(handle: Coordinates, secret: string): ReplyHandle {
  return ReplyHandleSchema.parse({ ...handle, proof: proofFor(handle, secret).toString('base64url') });
}
export function verifySignedReply(value: unknown, secret: string): ReplyHandle | null {
  const parsed = ReplyHandleSchema.safeParse(value);
  if (!parsed.success || !secret) return null;
  const { proof, ...coordinates } = parsed.data;
  const bytes = Buffer.from(proof, 'base64url');
  if (bytes.length !== 32 || bytes.toString('base64url') !== proof || !timingSafeEqual(proofFor(coordinates, secret), bytes)) return null;
  return parsed.data;
}
const decoders = new Set<(value: unknown, secret: string) => ReplyHandle | null>();
export function resolveReplySecret(resolve: (name: string) => string | undefined, name?: string): string | undefined {
  return name === undefined || name === 'NOTIFS_REPLY_SECRET'
    ? resolve('NOTIFS_REPLY_SECRET') ?? resolve('FEISHU_REPLY_SECRET')
    : resolve(name);
}
export function registerReplyDecoder(decoder: (value: unknown, secret: string) => ReplyHandle | null): void {
  decoders.add(decoder);
}
export function verifyReply(value: unknown, secret: string): ReplyHandle | null {
  const signed = verifySignedReply(value, secret);
  if (signed) return signed;
  for (const decode of decoders) {
    const reply = decode(value, secret);
    if (reply) return reply;
  }
  return null;
}
export function messageReply(content: Json): Json | undefined {
  return content && typeof content === 'object' && !Array.isArray(content) ? content.reply : undefined;
}
