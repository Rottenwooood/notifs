import { parentPort, workerData } from 'node:worker_threads';
import { MessagingError, type EndpointSpec, type KernelCall, type TopologyResult } from '@notify-hub/contracts';
import type { MessageLimits } from '@notify-hub/store';
import { MessagingKernel } from '../../../packages/core/src/kernel.ts';
import type { HubChange } from './endpoint-wake.ts';

const port = parentPort!;
const { dbPath, adminToken, limits } = workerData as { dbPath: string; adminToken: string; limits?: Partial<MessageLimits> };
const kernel = new MessagingKernel(dbPath, adminToken, limits);
interface Request extends KernelCall { id: number }
const waiting = new Map<number, { request: Request; deadline: number; timer?: NodeJS.Timeout }>();
function error(id: number, cause: unknown): void {
  const err = cause instanceof MessagingError ? cause : new MessagingError('internal_error', '通信内核操作失败', 500);
  port.postMessage({ id, error: { code: err.code, message: err.message, status: err.status } });
}
function attempt(id: number): void {
  const waiter = waiting.get(id);
  if (!waiter) return;
  clearTimeout(waiter.timer);
  try {
    const result = kernel.execute('delivery.claim', waiter.request.token, waiter.request.input) as { batch: unknown; next_at?: number };
    if (result.batch || Date.now() >= waiter.deadline) {
      waiting.delete(id); port.postMessage({ id, result: { batch: result.batch } });
    } else {
      const due = Math.min(waiter.deadline, result.next_at ?? waiter.deadline);
      waiter.timer = setTimeout(() => attempt(id), Math.max(1, due - Date.now()));
    }
  } catch (cause) { waiting.delete(id); error(id, cause); }
}
function wake(targets?: string[]): void {
  for (const [id, waiter] of waiting) {
    const endpoint = (waiter.request.input as { endpoint?: string }).endpoint;
    if (!targets || (endpoint && targets.includes(endpoint))) attempt(id);
  }
}
port.on('message', (request: Request & { cancel?: number; close?: boolean }) => {
  if (request.cancel !== undefined) {
    const waiter = waiting.get(request.cancel);
    if (waiter) {
      clearTimeout(waiter.timer);
      waiting.delete(request.cancel);
      port.postMessage({ id: request.cancel, canceled: true });
    }
    return;
  }
  if (request.close) {
    for (const waiter of waiting.values()) clearTimeout(waiter.timer);
    waiting.clear(); kernel.close(); port.close(); return;
  }
  try {
    if (request.operation === 'delivery.claim') {
      const input = request.input as { wait_ms?: number } | undefined;
      // Validation/authentication still run inside execute before trusting endpoint or wait values.
      const result = kernel.execute('delivery.claim', request.token, request.input) as { batch: unknown; next_at?: number };
      if (result.batch || !input?.wait_ms) { port.postMessage({ id: request.id, result: { batch: result.batch } }); return; }
      if (waiting.size >= 1024) throw new MessagingError('overloaded', '等待连接过多', 429);
      waiting.set(request.id, { request, deadline: Date.now() + input.wait_ms });
      attempt(request.id);
      return;
    }
    const result = kernel.execute(request.operation, request.token, request.input);
    let change: HubChange | undefined;
    if (request.operation === 'endpoints.put') change = { kind: 'put', spec: result as EndpointSpec };
    if (request.operation === 'endpoints.resume' || request.operation === 'endpoints.remove') {
      change = { kind: request.operation === 'endpoints.resume' ? 'resume' : 'remove', endpoint: (request.input as { endpoint: string }).endpoint };
    }
    if (request.operation === 'identities.enable' || request.operation === 'identities.rotate') {
      change = { kind: 'identity', identity: (request.input as { name: string }).name };
    }
    if (change) port.postMessage({ change });
    let topologyTargets: string[] | undefined;
    if (request.operation === 'topology.apply') {
      const topology = result as TopologyResult;
      if (!topology.dry_run) {
        for (const identity of topology.updated_identities) port.postMessage({ change: { kind: 'identity', identity } });
        const changed = new Set(topology.updated_endpoints);
        if (changed.size) {
          const specs = kernel.execute('endpoints.list', adminToken) as EndpointSpec[];
          for (const spec of specs) if (changed.has(spec.name)) port.postMessage({ change: { kind: 'put', spec } });
        }
        for (const endpoint of topology.removed_endpoints) port.postMessage({ change: { kind: 'remove', endpoint } });
        topologyTargets = [...changed, ...topology.removed_endpoints];
        if (topology.updated_identities.length) {
          const specs = kernel.execute('endpoints.list', adminToken) as EndpointSpec[];
          topologyTargets.push(...specs.filter(spec => topology.updated_identities.includes(spec.owner)).map(spec => spec.name));
        }
      }
    }
    port.postMessage({ id: request.id, result });
    if (request.operation === 'publish') wake((result as { recipients: string[] }).recipients);
    else if (topologyTargets?.length) wake(topologyTargets);
    else if (change && change.kind !== 'identity') wake([change.kind === 'put' ? change.spec.name : change.endpoint]);
    else if (request.operation === 'delivery.ack' || request.operation === 'delivery.renew' || request.operation === 'identities.enable') wake();
  } catch (cause) { error(request.id, cause); }
});
port.postMessage({ ready: true });
