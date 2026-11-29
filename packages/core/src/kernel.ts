import { randomUUID } from 'node:crypto';
import {
  MessagingError, OperationSchemas, type EndpointSpec, type Json, type MessageInput,
  type PublishOptions, type SubscriptionSpec, type TopologyApplyInput,
} from '@notify-hub/contracts';
import { MessageStore, sha256, type MessageLimits, type Identity } from '@notify-hub/store';
import { MessageRouter } from './router.ts';
import { applyTopology, exportTopology, validateEndpoint, validateSubscription } from './topology.ts';

const SCOPED_READS = new Set(['status', 'endpoints.list', 'subscriptions.list']);

/** Single owner of configuration and durable communication state. No network or channel code. */
export class MessagingKernel {
  readonly storage: MessageStore;
  private router: MessageRouter;
  private endpointNames = new Set<string>();

  constructor(dbPath: string, adminToken: string, limits?: Partial<MessageLimits>) {
    if (!adminToken) throw new Error('管理凭据不能为空');
    this.storage = new MessageStore(dbPath, limits);
    try {this.storage.ensureController(adminToken);} catch (err) {this.storage.close();throw err;}
    this.router = new MessageRouter([]);
    this.reload();
  }
  private reload(): void {
    this.router = new MessageRouter(this.storage.subscriptions());
    this.endpointNames = new Set(this.storage.endpoints().map(e => e.name));
  }
  close(): void { this.storage.close(); }
  private actor(token: string): { admin: boolean; source: Identity } {
    const source = this.storage.identityByToken(token);
    if (!source) throw new MessagingError('unauthorized', '无效或缺失的身份凭据', 401);
    if (!source.enabled) throw new MessagingError('disabled', '身份已停用', 403);
    return { admin: source.manager, source };
  }
  private ownEndpoint(actor: { admin: boolean; source: Identity }, name: string): void {
    if (!actor.admin && this.storage.endpoint(name).owner_id !== actor.source.id) throw new MessagingError('forbidden', '不能领取其他身份的消息', 403);
  }
  execute(operation: string, token: string, raw: unknown = {}, now = Date.now()): unknown {
    const schema = OperationSchemas[operation as keyof typeof OperationSchemas];
    if (!schema) throw new MessagingError('unknown_operation', '未知操作', 400);
    const parsed = schema.safeParse(raw);
    if (!parsed.success) throw new MessagingError('invalid_input', parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
    const actor = this.actor(token);
    if (operation.includes('.') && !SCOPED_READS.has(operation)) {
      if (!actor.admin) throw new MessagingError('forbidden', '此操作需要订阅管理凭据', 403);
    }
    const input = parsed.data as Record<string, unknown>;
    switch (operation) {
      case 'authenticate': return { identity: actor.source.name, manager: actor.admin };
      case 'identities.create': return this.storage.createIdentity(input.name as string, input.manager as boolean);
      case 'identities.list': return this.storage.identities();
      case 'identities.rotate': return this.storage.rotateIdentity(input.name as string);
      case 'identities.enable': this.storage.enableIdentity(input.name as string, input.enabled as boolean); return { updated: true };
      case 'endpoints.put': {
        const spec = parsed.data as EndpointSpec;
        validateEndpoint(spec);
        this.storage.putEndpoint(spec); this.reload(); return spec;
      }
      case 'endpoints.list': return actor.admin ? this.storage.endpoints() : this.storage.endpoints(actor.source.id)
        .map(spec => ({ ...spec, delivery: { kind: spec.delivery.kind, config: {} } }));
      case 'endpoints.resume': this.storage.resume(input.endpoint as string); return { resumed: true };
      case 'endpoints.remove': this.storage.removeEndpoint(input.endpoint as string, input.force === true); this.reload(); return { removed: true };
      case 'subscriptions.put': {
        const spec = parsed.data as SubscriptionSpec;
        validateSubscription(spec);
        this.storage.putSubscription(spec); this.reload(); return spec;
      }
      case 'subscriptions.list': {
        const specs = this.storage.subscriptions();
        if (actor.admin) return specs;
        const owned = new Set(this.storage.endpoints(actor.source.id).map(endpoint => endpoint.name));
        return specs.flatMap(spec => owned.has(spec.endpoint) ? [spec] : spec.source === actor.source.name ? [{ ...spec, all: [] }] : []);
      }
      case 'subscriptions.remove': this.storage.removeSubscription(input.name as string); this.reload(); return { removed: true };
      case 'topology.export': return exportTopology(this.storage, input.prefix as string | undefined);
      case 'topology.apply': {
        const result = applyTopology(this.storage, parsed.data as TopologyApplyInput);
        if (!result.dry_run) this.reload();
        return result;
      }
      case 'maintenance.prune': return this.storage.prune(input.before as number, input.limit as number);
      case 'delivery.state.import':
        this.storage.importAdapterState(input.entries as { hash: string; value: Json }[], now); return {};
      case 'delivery.state.read':
        return { value: this.storage.readAdapterState(input.endpoint as string, input.kind as string, input.key as string, now) };
      case 'delivery.state.write':
        this.storage.writeAdapterState(input.endpoint as string, input.kind as string, input.key as string, input.value as Json, input.id as string, input.lease as string, now);
        return {};
      case 'publish': {
        const message = input.message as MessageInput;
        const options = input.options as PublishOptions;
        if (Buffer.byteLength(JSON.stringify(message)) > 260_000) throw new MessagingError('message_too_large', '单条消息不能超过 260000 字节', 413);
        const clientId = options.id ?? randomUUID();
        const fingerprint = sha256(stable({ message, to: options.to ? [...new Set(options.to)].sort() : null }));
        const existing = this.storage.existing(actor.source.id, clientId, fingerprint);
        if (existing) return existing; // Retries never re-run routing against changed subscriptions.
        const recipients = this.router.route(actor.source.name, message, options.to).filter(n => this.endpointNames.has(n));
        if (recipients.length > 1000) throw new MessagingError('fanout_too_large', '单条消息不能超过 1000 个接收目标', 413);
        return this.storage.publish(actor.source, message, clientId, fingerprint, recipients, now);
      }
      case 'delivery.claim': this.ownEndpoint(actor, input.endpoint as string); return this.storage.receive(input.endpoint as string, now);
      case 'delivery.isolate':
        this.ownEndpoint(actor, this.storage.batchEndpoint(input.id as string));
        this.storage.isolate(input.id as string, input.lease as string, input.messages as string[], input.reason as string, now);
        return {};
      case 'delivery.ack':
      case 'delivery.renew':
      case 'delivery.release':
      case 'delivery.fail': {
        this.ownEndpoint(actor, this.storage.batchEndpoint(input.id as string));
        const id = input.id as string, lease = input.lease as string;
        if (operation === 'delivery.ack') return this.storage.ack(id, lease, now);
        if (operation === 'delivery.renew') return this.storage.renew(id, lease, now);
        if (operation === 'delivery.release') return this.storage.release(id, lease, now);
        return this.storage.fail(id, lease, now);
      }
      case 'inspect': return this.storage.inspect(input.id as string, actor.source.id, actor.admin);
      case 'status': return this.storage.status(actor.admin ? undefined : actor.source.id);
    }
  }
}
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable((value as Record<string, Json>)[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
