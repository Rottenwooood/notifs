import { createHash, randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import WebSocket from 'ws';
import { closeCodexHost, deliverBatch, validateDelivery } from '@notify-hub/adapters';
import { EndpointSchema, STREAM_REPLACED_CODE, StreamBatchSchema, type AdapterState, type Json, type SendResult } from '@notify-hub/contracts';
import { readRetentionDays } from '../../server/src/config.ts';
import { acquireInstanceLock } from '../../shared/instance-lock.ts';

type Flags = Record<string, string | true>;
type StreamBatch = ReturnType<typeof StreamBatchSchema.parse>;
type Delivery = ReturnType<typeof EndpointSchema.shape.delivery.parse>;
const DAY_MS = 86_400_000;

export async function runBridge(flags: Flags): Promise<void> {
  const option = (key: string) => typeof flags[key] === 'string' ? flags[key] : undefined;
  if (flags.token !== undefined) throw new Error('bridge 不接受 --token，请使用 NOTIFS_TOKEN 环境变量');
  const endpoint = option('endpoint');
  if (!endpoint) throw new Error('bridge 需要 --endpoint 目标名');
  if (!EndpointSchema.shape.name.safeParse(endpoint).success) throw new Error('bridge 的 --endpoint 目标名无效');
  const server = option('server');
  if (!server) throw new Error('bridge 需要 --server ws(s)://…/api/streams');
  const url = new URL(server);
  if (!['ws:', 'wss:'].includes(url.protocol) || !url.pathname.endsWith('/api/streams') || url.username || url.password || url.search || url.hash) {
    throw new Error('--server 需要不带凭据、参数和片段的 ws(s)://…/api/streams');
  }
  url.searchParams.set('endpoint', endpoint);
  const token = process.env.NOTIFS_TOKEN;
  if (!token) throw new Error('bridge 需要 NOTIFS_TOKEN');
  const config = option('delivery');
  if (!config) throw new Error('bridge 需要 --delivery JSON');
  const delivery = EndpointSchema.shape.delivery.parse(JSON.parse(config));
  if (delivery.kind === 'stream') throw new Error('bridge 不能使用 stream 适配器');
  const valid = validateDelivery(delivery.kind, delivery.config);
  if (!valid.ok) throw new Error(valid.error);
  if (flags['state-db'] === true) throw new Error('--state-db 需要文件路径');
  const path = resolve(option('state-db') ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'notifs-bridge', 'state.db'));
  const retentionDays = readRetentionDays(process.env.NOTIFS_RETENTION_DAYS);
  const lockId = createHash('sha256').update(url.href).digest('hex');
  const lockPath = join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), `notifs-bridge-${lockId}.lock`);
  const release = acquireInstanceLock(lockPath, `bridge ${endpoint}`);
  let db: Database.Database | undefined;
  let cleanup: NodeJS.Timeout | undefined;
  const stop = new AbortController();
  const shutdown = () => stop.abort();
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, 'a', 0o600));
    db = new Database(path);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = FULL');
    db.exec(`CREATE TABLE IF NOT EXISTS bridge_state (
      kind TEXT NOT NULL, endpoint TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(kind, endpoint, key)
    )`);
    const scope = [delivery.kind, url.href] as const;
    const read = db.prepare('UPDATE bridge_state SET updated_at=? WHERE kind=? AND endpoint=? AND key=? RETURNING value');
    const write = db.prepare(`INSERT INTO bridge_state(kind,endpoint,key,value,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(kind,endpoint,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`);
    const remove = db.prepare('DELETE FROM bridge_state WHERE kind=? AND endpoint=? AND key IN (?,?)');
    const retire = db.prepare(`DELETE FROM bridge_state WHERE kind=? AND endpoint=? AND key IN (
      SELECT key FROM bridge_state WHERE kind=? AND endpoint=? AND key GLOB 'complete:*' AND key != ?
      UNION ALL
      SELECT 'batch:' || substr(key, 10) FROM bridge_state WHERE kind=? AND endpoint=? AND key GLOB 'complete:*' AND key != ?
    )`);
    if (retentionDays > 0) {
      const prune = db.prepare(`DELETE FROM bridge_state WHERE kind=? AND endpoint=? AND updated_at<?
        AND key NOT GLOB 'namespace:*' AND key NOT GLOB 'batch:*' AND key NOT GLOB 'complete:*'`);
      const expire = () => {
        try { prune.run(...scope, Date.now() - retentionDays * DAY_MS); }
        catch (error) { console.error(`bridge ${endpoint} 清理过期状态失败：${String(error)}`); }
      };
      expire();
      cleanup = setInterval(expire, DAY_MS);
      cleanup.unref();
    }
    const state: AdapterState = {
      async read(key) {
        const row = read.get(Date.now(), ...scope, key) as { value: string } | undefined;
        return row && JSON.parse(row.value) as Json;
      },
      async write(key, value) { write.run(...scope, key, JSON.stringify(value), Date.now()); },
    };
    let backoff = 1_000;
    while (!stop.signal.aborted) {
      const connectedAt = Date.now();
      const code = await connect(url, token, endpoint, delivery, state, {
        received: id => { remove.run(...scope, `batch:${id}`, `complete:${id}`); },
        // A successor batch means the center has advanced its single active batch.
        started: id => { retire.run(...scope, ...scope, `complete:${id}`, ...scope, `complete:${id}`); },
      }, stop.signal);
      if (stop.signal.aborted || code === STREAM_REPLACED_CODE) break;
      if (Date.now() - connectedAt >= 30_000) backoff = 1_000;
      await delay(backoff, undefined, { signal: stop.signal }).catch(error => { if (!stop.signal.aborted) throw error; });
      backoff = Math.min(backoff * 2, 30_000);
    }
  } finally {
    clearInterval(cleanup);
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    try {
      closeCodexHost();
      db?.close();
    } finally { release(); }
  }
}

async function connect(
  url: URL, token: string, endpoint: string, delivery: Delivery, state: AdapterState,
  progress: { started(id: string): void; received(id: string): void }, shutdown: AbortSignal,
): Promise<number> {
  const ws = new WebSocket(url, {
    headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 5_000, maxPayload: 1_048_576, perMessageDeflate: false,
  });
  const life = new AbortController();
  const terminate = () => { life.abort(); ws.terminate(); };
  shutdown.addEventListener('abort', terminate, { once: true });
  const log = (message: string) => { if (!shutdown.aborted) console.error(`bridge ${endpoint} ${message}`); };
  const connected = setTimeout(terminate, 10_000);
  const heartbeat = setTimeout(terminate, 55_000);
  let ready = false;
  const send = (frame: object) => {
    if (life.signal.aborted || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(frame), error => { if (error) terminate(); });
  };
  let chain = Promise.resolve();
  let current: { batch: StreamBatch; abort: AbortController } | undefined;
  let isolation: { reqId: string; done(ok: boolean): void } | undefined;

  async function dispatch(batch: StreamBatch, cancelled: AbortSignal): Promise<void> {
    const signal = AbortSignal.any([life.signal, cancelled]);
    if (signal.aborted) return;
    const address = { ack: batch.id, dispatchId: batch.dispatchId };
    const keepalive = setInterval(() => send({ type: 'keepalive', ...address }), 10_000);
    const isolate = async (messages: string[], reason: string) => {
      const reqId = randomUUID();
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      deadline.throwIfAborted();
      await new Promise<void>((resolve, reject) => {
        const done = (ok: boolean) => {
          deadline.removeEventListener('abort', failed);
          if (isolation?.reqId === reqId) isolation = undefined;
          if (ok) resolve();
          else reject(new Error('中心未确认隔离请求'));
        };
        const failed = () => done(false);
        isolation = { reqId, done };
        deadline.addEventListener('abort', failed, { once: true });
        send({ type: 'isolate', ...address, reqId, messages, reason: reason.slice(0, 1000) });
      });
    };
    try {
      progress.started(batch.id);
      const key = `complete:${batch.id}`;
      const result: SendResult = await state.read(key) === true ? { ok: true } : await deliverBatch(delivery.kind, {
        id: batch.id, endpoint, attempt: batch.attempt, messages: batch.messages, lease: '', lease_until: 0,
      }, delivery.config, {
        endpoint, attempt: batch.attempt, now: new Date(), signal, state, isolate, resolveSecret: name => process.env[name],
      });
      if (result.ok) await state.write(key, true);
      if (signal.aborted) return;
      if (!result.ok) log(result.error);
      send(result.ok ? { ...address, ok: true } : { ...address, ok: false, retryable: result.retryable });
    } catch (error) {
      if (!signal.aborted) {
        log((error as Error).message);
        send({ ...address, ok: false, retryable: true });
      }
    } finally { clearInterval(keepalive); }
  }

  ws.on('error', error => { log(error.message); });
  ws.on('ping', () => { heartbeat.refresh(); });
  ws.on('message', (raw, binary) => {
    try {
      heartbeat.refresh();
      if (binary) throw new Error('中心发送了二进制帧');
      const frame = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (frame.type === 'ready' && frame.endpoint === endpoint) {
        clearTimeout(connected);
        ready = true;
        return;
      }
      if (!ready || life.signal.aborted) return;
      if (frame.type === 'received' && typeof frame.ack === 'string') { progress.received(frame.ack); return; }
      if (frame.type === 'isolated') {
        const pending = isolation;
        if (pending && frame.reqId === pending.reqId) pending.done(frame.ok === true);
        return;
      }
      if (frame.type === 'cancel') {
        if (current && frame.dispatchId === current.batch.dispatchId && frame.ack === current.batch.id) current.abort.abort();
        return;
      }
      if (frame.type !== 'batch') return;
      const batch = StreamBatchSchema.parse(frame);
      if (batch.endpoint !== endpoint || (current && !current.abort.signal.aborted)) throw new Error('中心发送了意外的批次');
      const task = { batch, abort: new AbortController() };
      current = task;
      chain = chain.then(() => dispatch(batch, task.abort.signal)).finally(() => {
        if (current === task) current = undefined;
      });
    } catch (error) { log((error as Error).message); terminate(); }
  });
  try {
    return await new Promise<number>(resolve => {
      ws.once('close', code => {
        life.abort();
        log(code === STREAM_REPLACED_CODE ? `连接已由另一接收端接管（${code}），桥接退出` : `连接关闭（${code}）`);
        resolve(code);
      });
    });
  }
  finally {
    clearTimeout(connected);
    clearTimeout(heartbeat);
    shutdown.removeEventListener('abort', terminate);
    await chain;
  }
}
