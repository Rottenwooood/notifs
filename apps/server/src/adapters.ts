import type { EndpointSpec, MessageBatch, MessagingService } from '@notify-hub/contracts';
import { deliverBatch } from '@notify-hub/adapters';
import { EndpointWake, type EndpointChange, type HubChange } from './endpoint-wake.ts';
import type { StreamGateway } from './stream-gateway.ts';
import { adapterState } from './adapter-state.ts';

type AdapterService = MessagingService & { onChange(listener: (change: HubChange) => void): () => void };

interface Consumer {
  spec: EndpointSpec;
  wake: EndpointWake;
  abort: AbortController;
  runnable: AbortController;
}

/** Each configured push destination consumes the same durable queue. */
export function startAdapters(service: AdapterService, token: string, onError: (error: unknown) => void, { streams }: { streams?: StreamGateway } = {}): { ready: Promise<void>; stop(): Promise<void> } {
  const shutdown = new AbortController();
  const consumers = new Map<string, Consumer>();
  const loops = new Set<Promise<void>>();

  async function consume(consumer: Consumer): Promise<void> {
    const endpoint = consumer.spec.name;
    const signal = AbortSignal.any([shutdown.signal, consumer.abort.signal]);
    let backoff = 0;
    while (!signal.aborted) {
      const version = consumer.wake.version;
      const streaming = consumer.spec.delivery.kind === 'stream';
      const connection = streaming ? streams?.connection(endpoint) : undefined;
      if (consumer.spec.paused || (streaming && !connection)) {
        await consumer.wake.wait(version, signal);
        continue;
      }
      const claimSignal = AbortSignal.any([signal, consumer.runnable.signal, ...(connection ? [connection.signal] : [])]);
      let renew: NodeJS.Timeout | undefined;
      let lease: { id: string; lease: string } | undefined;
      try {
        const { batch } = await service.call<{ batch: MessageBatch | null }>('delivery.claim', token, { endpoint, wait_ms: 30_000 }, claimSignal);
        if (!batch) { backoff = 0; continue; }
        lease = { id: batch.id, lease: batch.lease };
        if (consumer.spec.paused || claimSignal.aborted || streaming !== (consumer.spec.delivery.kind === 'stream')) {
          await service.call('delivery.release', token, lease);
          continue;
        }
        const currentLease = lease;
        renew = setInterval(() => { void service.call('delivery.renew', token, currentLease).catch(onError); }, 10_000);
        renew.unref();
        const { delivery } = consumer.spec;
        const state = adapterState(service, token, delivery.kind, batch);
        const isolate = async (messages: string[], reason: string) => {
          await service.call('delivery.isolate', token, { ...currentLease, messages, reason }, claimSignal);
          onError(new Error(`${endpoint} 已隔离 ${messages.length} 条消息：${reason}`));
        };
        const result = await deliverBatch(delivery.kind, batch, delivery.config, {
          endpoint, attempt: batch.attempt, now: new Date(), signal: claimSignal,
          resolveSecret: name => process.env[name],
          dispatchStream: connection && (batch => connection.dispatch(batch, claimSignal, isolate)),
          state,
          isolate,
        });
        if (!result.ok && claimSignal.aborted) throw claimSignal.reason;
        if (!result.ok && result.retryable) throw new Error(`${endpoint} 投递失败：${result.error}`);
        await service.call(result.ok ? 'delivery.ack' : 'delivery.fail', token, lease);
        lease = undefined;
        if (result.ok) connection?.confirm(batch.id);
        if (!result.ok) onError(new Error(`${endpoint} 不可重试的投递错误：${result.error}；批次已保留为 held`));
        backoff = 0;
      } catch (err) {
        clearInterval(renew);
        if (lease) await service.call('delivery.release', token, lease).catch(() => {});
        if (signal.aborted) break;
        if (claimSignal.aborted) continue;
        onError(err);
        backoff = Math.min(backoff ? backoff * 2 : 1_000, 60_000);
        await consumer.wake.wait(version, signal, backoff);
      } finally { clearInterval(renew); }
    }
  }

  function put(spec: EndpointSpec): void {
    const current = consumers.get(spec.name);
    if (current) {
      if (spec.paused && !current.spec.paused) current.runnable.abort();
      if (!spec.paused && current.spec.paused) current.runnable = new AbortController();
      current.spec = spec;
      current.wake.notify();
      return;
    }
    const consumer: Consumer = { spec, wake: new EndpointWake(), abort: new AbortController(), runnable: new AbortController() };
    consumers.set(spec.name, consumer);
    const loop = consume(consumer).catch(onError).finally(() => { loops.delete(loop); });
    loops.add(loop);
  }

  function apply(change: EndpointChange): void {
    if (change.kind === 'put') { put(change.spec); return; }
    const consumer = consumers.get(change.endpoint);
    if (change.kind === 'resume') consumer?.wake.notify();
    else {
      consumers.delete(change.endpoint);
      consumer?.abort.abort();
    }
  }

  let initialChanges: EndpointChange[] | undefined = [];
  const unsubscribe = service.onChange(change => {
    if (change.kind === 'identity') return;
    if (initialChanges) initialChanges.push(change);
    else apply(change);
  });
  const unsubscribeStreams = streams?.onChange(endpoint => consumers.get(endpoint)?.wake.notify());
  const ready = service.call<EndpointSpec[]>('endpoints.list', token, {}, shutdown.signal).then(endpoints => {
    if (shutdown.signal.aborted) return;
    const initial = new Map(endpoints.map(spec => [spec.name, spec]));
    for (const change of initialChanges!) {
      if (change.kind === 'put') initial.set(change.spec.name, change.spec);
      if (change.kind === 'remove') initial.delete(change.endpoint);
    }
    initialChanges = undefined;
    for (const spec of initial.values()) put(spec);
  });
  void ready.catch(err => { if (!shutdown.signal.aborted) onError(err); });

  return { ready, async stop() { unsubscribe(); unsubscribeStreams?.(); shutdown.abort(); await Promise.allSettled([ready, ...loops]); } };
}
