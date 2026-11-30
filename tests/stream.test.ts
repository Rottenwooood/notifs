import { expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import WebSocket from 'ws';
import { KernelHost } from '../apps/server/src/kernel-host.ts';
import { StreamGateway } from '../apps/server/src/stream-gateway.ts';
import { startAdapters } from '../apps/server/src/adapters.ts';
import { buildServer } from '../apps/server/src/app.ts';

it('接收端连上才领取，替换连接后旧回执不能确认本次发送', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'notifs-stream-'));
  const kernel = new KernelHost({ dbPath: join(dir, 'hub.db'), adminToken: 'admin' });
  const gateway = new StreamGateway(kernel);
  const app = buildServer({ messaging: gateway.service() });
  const detach = gateway.attach(app.server);
  app.addHook('preClose', async () => { detach(); });
  const adapters = startAdapters(kernel, 'admin', () => {}, { streams: gateway });
  const admin = <T>(operation: string, input: unknown) => kernel.call<T>(operation, 'admin', input);
  try {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const owner = await admin<{ token: string }>('identities.create', { name: 'receiver' });
    await admin('endpoints.put', { name: 'device', owner: 'receiver', delivery: { kind: 'stream' } });
    await admin('subscriptions.put', { name: 'jobs', endpoint: 'device' });
    const { id } = await admin<{ id: string }>('publish', { message: { type: 'job', content: 'queued' } });
    const state = async () => (await admin<{ deliveries: { state: string }[] }>('inspect', { id })).deliveries[0]?.state;
    expect(await state()).toBe('pending');
    function connect(token: string) {
      const socket = new WebSocket(address.replace(/^http/, 'ws') + '/api/streams?endpoint=device');
      const frames: { type: string; id: string; dispatchId: string; attempt: number }[] = [];
      socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'auth', token })));
      socket.addEventListener('message', event => frames.push(JSON.parse(String(event.data))));
      return { socket, frames };
    }
    const first = connect(owner.token);
    await expect.poll(() => first.frames[1]?.attempt).toBe(1);
    const second = connect(owner.token);
    await expect.poll(() => second.frames[1]?.attempt).toBe(2);
    const old = first.frames[1]!;
    const current = second.frames[1]!;
    expect(current.id).toBe(old.id);
    expect(current.dispatchId).not.toBe(old.dispatchId);
    second.socket.send(JSON.stringify({ ack: old.id, dispatchId: old.dispatchId, ok: true }));
    second.socket.send(JSON.stringify({ ack: current.id, dispatchId: current.dispatchId, ok: false, retryable: false }));
    await expect.poll(state).toBe('held');
    await admin('endpoints.resume', { endpoint: 'device' });
    await expect.poll(() => second.frames[2]?.type).toBe('batch');
    second.socket.send(JSON.stringify({ ack: current.id, dispatchId: second.frames[2]!.dispatchId, ok: true }));
    await expect.poll(state).toBe('received');
  } finally {
    await app.close();
    await adapters.stop();
    await kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('核对跨域 Origin，按当前租约隔离消息，并在暂停时取消远端交付', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'notifs-stream-control-'));
  const kernel = new KernelHost({ dbPath: join(dir, 'hub.db'), adminToken: 'admin' });
  const origin = 'http://localhost:5173';
  const corsOrigins = new Set([origin]);
  const gateway = new StreamGateway(kernel, corsOrigins);
  const app = buildServer({ messaging: gateway.service(), corsOrigins });
  const detach = gateway.attach(app.server);
  app.addHook('preClose', async () => { detach(); });
  const adapters = startAdapters(kernel, 'admin', () => {}, { streams: gateway });
  const admin = <T>(operation: string, input: unknown) => kernel.call<T>(operation, 'admin', input);
  try {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const preflight = await app.inject({ method: 'OPTIONS', url: '/api/messages', headers: { origin, 'access-control-request-method': 'POST' } });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(origin);
    expect((await app.inject({ method: 'OPTIONS', url: '/api/messages', headers: { origin: 'http://other.test' } })).statusCode).toBe(403);
    const spec = { name: 'device', owner: 'owner', delivery: { kind: 'stream' }, max_messages: 2, max_wait_ms: 1000 };
    await admin('endpoints.put', spec);
    await admin('subscriptions.put', { name: 'jobs', endpoint: 'device' });
    const first = await admin<{ id: string }>('publish', { message: { type: 'job', content: 'bad' } });
    const second = await admin<{ id: string }>('publish', { message: { type: 'job', content: 'good' } });
    const socket = new WebSocket(address.replace(/^http/, 'ws') + '/api/streams?endpoint=device');
    const frames: { type: string; id?: string; dispatchId?: string; reqId?: string; ack?: string; ok?: boolean }[] = [];
    socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'auth', token: 'admin' })));
    socket.addEventListener('message', event => frames.push(JSON.parse(String(event.data))));
    await expect.poll(() => frames[1]?.type).toBe('batch');
    const batch = frames[1]!;
    const send = (frame: object) => socket.send(JSON.stringify({ ack: batch.id, dispatchId: batch.dispatchId, ...frame }));
    send({ type: 'isolate', reqId: 'missing', messages: ['outside-batch'], reason: 'bad' });
    await expect.poll(() => frames.find(f => f.reqId === 'missing')?.ok).toBe(false);
    send({ type: 'isolate', reqId: 'known', messages: [first.id], reason: 'bad' });
    await expect.poll(() => frames.find(f => f.reqId === 'known')?.ok).toBe(true);
    const state = async (id: string) => (await admin<{ deliveries: { state: string }[] }>('inspect', { id })).deliveries[0]?.state;
    expect(await state(first.id)).toBe('held');
    await admin('endpoints.put', { ...spec, paused: true });
    await expect.poll(() => frames.find(f => f.type === 'cancel')?.dispatchId).toBe(batch.dispatchId);
    send({ ok: true });
    await admin('endpoints.put', spec);
    await expect.poll(() => frames.filter(f => f.type === 'batch').length).toBe(2);
    const retry = frames.filter(f => f.type === 'batch')[1]!;
    expect(retry.id).toBe(batch.id);
    expect(retry.dispatchId).not.toBe(batch.dispatchId);
    socket.send(JSON.stringify({ ack: retry.id, dispatchId: retry.dispatchId, ok: true }));
    await expect.poll(() => frames.find(f => f.type === 'received')?.ack).toBe(retry.id);
    expect(await state(second.id)).toBe('received');
  } finally {
    await app.close();
    await adapters.stop();
    await kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
