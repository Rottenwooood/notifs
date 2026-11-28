import type { EndpointSpec, MessageBatch, MessagingService } from '@notify-hub/contracts';
import { deliverBatch } from '@notify-hub/adapters';
import { EndpointWake, type EndpointChange } from './endpoint-wake.ts';

type AdapterService = MessagingService & { onEndpointChange(listener: (change: EndpointChange) => void): () => void };

interface Consumer {
  spec: EndpointSpec;
  wake: EndpointWake;
  abort: AbortController;
}

/** Each configured push destination consumes the same durable queue. */
export function startAdapters(service: AdapterService, token: string, onError: (error: unknown) => void): { ready: Promise<void>; stop(): Promise<void> } {
  const shutdown = new AbortController();
  const consumers = new Map<string, Consumer>();
  const loops = new Set<Promise<void>>();

  async function consume(consumer: Consumer): Promise<void> {
    const endpoint = consumer.spec.name;
    const signal = AbortSignal.any([shutdown.signal, consumer.abort.signal]);
    let backoff = 0;
    while (!signal.aborted) {
      const version = consumer.wake.version;
      if (consumer.spec.paused) {
        await consumer.wake.wait(version, signal);
        continue;
      }
      let renew: NodeJS.Timeout | undefined;
      let lease: { id: string; lease: string } | undefined;
      try {
        const { batch } = await service.call<{ batch: MessageBatch | null }>('delivery.claim', token, { endpoint, wait_ms: 30_000 }, signal);
        if (!batch) { backoff = 0; continue; }
        lease = { id: batch.id, lease: batch.lease };
        if (consumer.spec.paused || signal.aborted) {
          await service.call('delivery.release', token, lease);
          continue;
        }
        const currentLease = lease;
        renew = setInterval(() => { void service.call('delivery.renew', token, currentLease).catch(onError); }, 10_000);
        renew.unref();
        const { delivery } = consumer.spec;
        const result = await deliverBatch(delivery.kind, batch, delivery.config, {
          endpoint, attempt: batch.attempt, now: new Date(), signal,
          resolveSecret: name => process.env[name],
        });
        if (!result.ok && result.retryable) throw new Error(`${endpoint} 投递失败：${result.error}`);
        await service.call(result.ok ? 'delivery.ack' : 'delivery.fail', token, lease);
        if (!result.ok) onError(new Error(`${endpoint} 不可重试的投递错误：${result.error}；批次已保留为 held`));
        backoff = 0;
      } catch (err) {
        clearInterval(renew);
        if (lease) await service.call('delivery.release', token, lease).catch(() => {});
        if (signal.aborted) break;
        onError(err);
        backoff = Math.min(backoff ? backoff * 2 : 1_000, 60_000);
        await consumer.wake.wait(version, signal, backoff);
      } finally { clearInterval(renew); }
    }
  }

  function put(spec: EndpointSpec): void {
    const current = consumers.get(spec.name);
    if (current) {
      current.spec = spec;
      current.wake.notify();
      return;
    }
    const consumer: Consumer = { spec, wake: new EndpointWake(), abort: new AbortController() };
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
  const unsubscribe = service.onEndpointChange(change => {
    if (initialChanges) initialChanges.push(change);
    else apply(change);
  });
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

  return { ready, async stop() { unsubscribe(); shutdown.abort(); await Promise.allSettled([ready, ...loops]); } };
}
