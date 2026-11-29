import type { DeliveryAdapter, OutboundAdapter } from '@notify-hub/contracts';
import { localAdapter } from './local.ts';
import { ntfyAdapter } from './ntfy.ts';
import { barkAdapter } from './bark.ts';
import { wecomAdapter } from './wecom.ts';
import { feishuAdapter } from './feishu.ts';
import { feishuAppDelivery } from './feishu-app.ts';
import { webhookAdapter } from './webhook.ts';
import { opencodeAdapter } from './opencode.ts';
import { streamAdapter } from './stream.ts';
import { codexAdapter } from './codex.ts';
import { renderBatch } from './render.ts';
import { decodeLegacyFeishuReply, previousFeishuStateKey } from './feishu-reply.ts';
import { registerReplyDecoder } from './reply.ts';
import { registerStateKeyMigration } from './state-migration.ts';

registerReplyDecoder(decodeLegacyFeishuReply);
registerStateKeyMigration(previousFeishuStateKey);

export { localAdapter, type LocalConfig } from './local.ts';
export { ntfyAdapter, type NtfyConfig } from './ntfy.ts';
export { barkAdapter, type BarkConfig } from './bark.ts';
export { wecomAdapter, type WecomConfig } from './wecom.ts';
export { feishuAdapter, feishuSign, buildFeishuBody, type FeishuConfig } from './feishu.ts';
export { feishuAppDelivery, deliverFeishuApp, type FeishuAppConfig } from './feishu-app.ts';
export { webhookAdapter, validateWebhook, deliverWebhook } from './webhook.ts';
export { opencodeAdapter, validateOpenCode, deliverOpenCode } from './opencode.ts';
export { renderMessage, renderBatch } from './render.ts';
export { parseFeishuEvent, feishuMessageFromEvent, type FeishuInboundEvent, type FeishuMessageEventData } from './feishu-inbound.ts';
export { startFeishuInbound, type FeishuInboundOptions } from './feishu-inbound-server.ts';
export { verifyFeishuReply, type FeishuReplyIssuer } from './feishu-reply.ts';
export { messageReply, resolveReplySecret, verifyReply } from './reply.ts';

/** A single-message human adapter is wrapped into the same batch contract as every other target. */
function asBatchAdapter(adapter: OutboundAdapter): DeliveryAdapter {
  return {
    ...adapter,
    deliver: (batch, config, context) => adapter.send(renderBatch(batch), config, {
      endpoint: context.endpoint,
      deliveryId: context.batchId,
      attempt: context.attempt,
      idempotencyKey: context.batchId,
      now: context.now,
      signal: context.signal,
      resolveSecret: context.resolveSecret,
    }),
  };
}

const REGISTRY = new Map<string, DeliveryAdapter>([
  [localAdapter.kind, asBatchAdapter(localAdapter)],
  [ntfyAdapter.kind, asBatchAdapter(ntfyAdapter)],
  [barkAdapter.kind, asBatchAdapter(barkAdapter)],
  [wecomAdapter.kind, asBatchAdapter(wecomAdapter)],
  [feishuAdapter.kind, asBatchAdapter(feishuAdapter)],
  [feishuAppDelivery.kind, feishuAppDelivery],
  [webhookAdapter.kind, webhookAdapter],
  [opencodeAdapter.kind, opencodeAdapter],
  [streamAdapter.kind, streamAdapter],
  [codexAdapter.kind, codexAdapter],
]);

export function getAdapter(kind: string): DeliveryAdapter | undefined {
  return REGISTRY.get(kind);
}

/** 供测试注入临时通道实现；生产路径只读 REGISTRY。 */
export function registerAdapter(adapter: DeliveryAdapter): void {
  REGISTRY.set(adapter.kind, adapter);
}

export function validateDelivery(kind: string, config: unknown): {ok: true} | {ok: false; error: string} {
  const adapter = getAdapter(kind);
  return adapter?.validateConfig(config) ?? {ok: false, error: `未知适配器 ${kind}`};
}

export { deliverBatch } from './delivery.ts';
export { closeCodexHost } from './codex.ts';

export { renderAgentMessages } from './agent-message.ts';
