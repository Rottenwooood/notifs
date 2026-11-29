import { z } from 'zod';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export const JsonValueSchema: z.ZodType<Json> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number().finite(), z.string(), z.array(JsonValueSchema), z.record(JsonValueSchema),
]));
export function readPath(input: unknown, field: string): unknown {
  let value = input;
  for (const key of field.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
export const MessageSchema = z.object({ type: z.string().min(1).max(200), content: JsonValueSchema }).strict();
export type MessageInput = z.infer<typeof MessageSchema>;
const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9:._/-]{0,127}$/);
export const ReplyHandleSchema = z.object({
  version: z.literal(2),
  channel: z.string().min(1).max(64),
  endpoint: name,
  chat_key: z.string().min(1).max(512),
  message_key: z.string().min(1).max(256),
  thread_key: z.string().min(1).max(256).optional(),
  parent_key: z.string().min(1).max(256).optional(),
  target: z.record(JsonValueSchema),
  proof: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
}).strict();
export type ReplyHandle = z.infer<typeof ReplyHandleSchema>;
export const PublishOptionsSchema = z.object({
  id: z.string().min(1).max(200).optional(),
  to: z.array(name).min(1).max(100).optional(),
}).strict();
export type PublishOptions = z.infer<typeof PublishOptionsSchema>;
export const EndpointSchema = z.object({
  name, owner: name,
  delivery: z.object({
    kind: z.string().min(1).max(64),
    config: z.record(JsonValueSchema).default({}),
  }).strict(),
  paused: z.boolean().default(false),
  max_wait_ms: z.number().int().min(0).max(60_000).default(0),
  min_interval_ms: z.number().int().min(0).max(3_600_000).default(0),
  max_messages: z.number().int().min(1).max(100).default(32),
  max_bytes: z.number().int().min(262_144).max(1_048_576).default(262_144),
}).strict();
export type EndpointSpec = z.infer<typeof EndpointSchema>;
export const PredicateSchema = z.object({
  field: z.string().min(1).max(200),
  op: z.enum(['eq', 'ne', 'in', 'exists', 'gt', 'lt', 'prefix', 'contains', 'has']),
  value: JsonValueSchema,
}).strict();
export const SubscriptionSchema = z.object({
  name, endpoint: name,
  source: z.string().min(1).max(200).default('*'),
  type: z.string().min(1).max(200).default('*'),
  all: z.array(PredicateSchema).max(32).default([]),
  enabled: z.boolean().default(true),
}).strict();
export type SubscriptionSpec = z.infer<typeof SubscriptionSchema>;
const identityInput = z.object({ name, manager: z.boolean().default(false) }).strict();
const variableName = z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/);
const topologyPrefix = z.string().min(1).max(128);
export const TopologyBlueprintSchema = z.object({
  version: z.literal(1),
  vars: z.array(variableName).default([]),
  identities: z.array(identityInput.extend({ enabled: z.boolean().optional() }).strict()).default([]),
  endpoints: z.array(EndpointSchema).default([]),
  subscriptions: z.array(SubscriptionSchema).default([]),
}).strict();
export type TopologyBlueprint = z.infer<typeof TopologyBlueprintSchema>;
export interface TopologyResult {
  dry_run: boolean;
  created_identities: string[];
  updated_identities: string[];
  updated_endpoints: string[];
  updated_subscriptions: string[];
  removed_endpoints: string[];
  removed_subscriptions: string[];
  credentials?: { name: string; token: string }[];
}
export interface IncomingMessage extends MessageInput {
  id: string;
  source: string;
  received_at: string;
}
export interface MessageBatch {
  id: string;
  endpoint: string;
  lease: string;
  lease_until: number;
  attempt: number;
  messages: IncomingMessage[];
}
export const STREAM_REPLACED_CODE = 4000;
export const StreamBatchSchema = z.object({
  type: z.literal('batch'),
  id: z.string().uuid(),
  endpoint: name,
  dispatchId: z.string().uuid(),
  attempt: z.number().int().positive(),
  messages: z.array(MessageSchema.extend({
    id: z.string().uuid(),
    source: name,
    received_at: z.string(),
  })).max(100),
}).strict();
export interface PublishResult {
  id: string;
  deduplicated: boolean;
  recipients: string[];
}
export interface MessagingErrorData { code: string; message: string; status: number }
export interface KernelCall { operation: string; token: string; input?: unknown }
export interface MessagingService {
  call<T = unknown>(operation: string, token: string, input?: unknown, signal?: AbortSignal): Promise<T>;
  close(): Promise<void>;
}
export class MessagingError extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); }
}
const empty = z.object({}).strict();
const adapterStateInput = z.object({
  endpoint: name, kind: z.string().min(1).max(64), key: z.string().min(1).max(8192),
});
export const OperationSchemas = {
  authenticate: empty,
  publish: z.object({ message: MessageSchema, options: PublishOptionsSchema.default({}) }).strict(),
  'delivery.claim': z.object({ endpoint: name, wait_ms: z.number().int().min(0).max(30_000).default(0) }).strict(),
  'delivery.ack': z.object({ id: z.string().uuid(), lease: z.string().uuid() }).strict(),
  'delivery.renew': z.object({ id: z.string().uuid(), lease: z.string().uuid() }).strict(),
  'delivery.release': z.object({ id: z.string().uuid(), lease: z.string().uuid() }).strict(),
  'delivery.isolate': z.object({ id: z.string().uuid(), lease: z.string().uuid(), messages: z.array(z.string()).min(1).max(100), reason: z.string().min(1).max(1000) }).strict(),
  'delivery.fail': z.object({ id: z.string().uuid(), lease: z.string().uuid() }).strict(),
  'delivery.state.read': adapterStateInput.strict(),
  'delivery.state.write': adapterStateInput.extend({ value: JsonValueSchema, id: z.string().uuid(), lease: z.string().uuid() }).strict(),
  'delivery.state.import': z.object({ entries: z.array(z.object({ hash: z.string().regex(/^[a-f0-9]{64}$/), value: JsonValueSchema }).strict()) }).strict(),
  inspect: z.object({ id: z.string().uuid() }).strict(),
  'identities.create': identityInput,
  'identities.list': empty,
  'identities.rotate': z.object({ name }).strict(),
  'identities.enable': z.object({ name, enabled: z.boolean() }).strict(),
  'endpoints.put': EndpointSchema,
  'endpoints.list': empty,
  'endpoints.resume': z.object({ endpoint: name }).strict(),
  'endpoints.remove': z.object({ endpoint: name, force: z.boolean().default(false) }).strict(),
  'subscriptions.put': SubscriptionSchema,
  'subscriptions.list': empty,
  'subscriptions.remove': z.object({ name }).strict(),
  'topology.export': z.object({ prefix: topologyPrefix.optional() }).strict(),
  'topology.apply': z.object({
    blueprint: JsonValueSchema,
    variables: z.record(JsonValueSchema).default({}),
    dry_run: z.boolean().default(false),
    prune_prefix: topologyPrefix.optional(),
    return_credentials: z.boolean().default(false),
  }).strict(),
  'maintenance.prune': z.object({
    before: z.number().int().nonnegative(),
    limit: z.number().int().min(1).max(10_000).default(1000),
  }).strict(),
  status: empty,
} as const;

export type TopologyApplyInput = z.infer<typeof OperationSchemas['topology.apply']>;

/** Adapter rendering is private to human-facing destinations, not a message envelope. */
export interface AdapterMessage {
  title: string;
  body: string;
  markdown?: string;
  url?: string;
  severity: 'info' | 'warn' | 'critical';
  message_id: string;
}
export interface SendContext {
  endpoint: string;
  deliveryId: string;
  attempt: number;
  idempotencyKey: string;
  now: Date;
  signal?: AbortSignal;
  resolveSecret(name: string): string | undefined;
}
/** Every destination receives the same complete batch; it decides how to render it. */
export interface DeliveryContext {
  endpoint: string;
  batchId: string;
  attempt: number;
  now: Date;
  signal?: AbortSignal;
  resolveSecret(name: string): string | undefined;
  dispatchStream?: (batch: MessageBatch) => Promise<SendResult>;
  state?: AdapterState;
  isolate?: (messages: string[], reason: string) => Promise<void>;
}
export interface AdapterState {
  read(key: string): Promise<Json | undefined>;
  write(key: string, value: Json): Promise<void>;
}
export interface DeliveryAdapter {
  kind: string;
  validateConfig(config: unknown): { ok: true } | { ok: false; error: string };
  deliver(batch: MessageBatch, config: unknown, context: DeliveryContext): Promise<SendResult>;
}
export type SendResult = { ok: true; providerId?: string } | { ok: false; retryable: boolean; error: string };
export interface OutboundAdapter {
  kind: string;
  validateConfig(config: unknown): { ok: true } | { ok: false; error: string };
  send(message: AdapterMessage, config: unknown, context: SendContext): Promise<SendResult>;
}
