import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { OperationSchemas, STREAM_REPLACED_CODE, type DeliveryContext, type EndpointSpec, type MessageBatch, type MessagingService, type SendResult } from '@notify-hub/contracts';
import type { KernelHost } from './kernel-host.ts';

const disconnected: SendResult = { ok: false, retryable: true, error: '流连接已断开' };
const ackTimeoutMs = 30_000;

interface PendingDispatch {
  batchId: string;
  dispatchId: string;
  finish(result: SendResult): void;
  keepalive(): void;
  isolate: NonNullable<DeliveryContext['isolate']>;
  isolating: boolean;
}

export interface StreamConnection {
  signal: AbortSignal;
  dispatch(batch: MessageBatch, signal: AbortSignal, isolate: NonNullable<DeliveryContext['isolate']>): Promise<SendResult>;
  confirm(batchId: string): void;
}

interface ActiveConnection extends StreamConnection {
  identity: string;
  disconnect(code?: number): void;
}

export class StreamGateway {
  private readonly active = new Map<string, ActiveConnection>();
  private readonly listeners = new Set<(endpoint: string) => void>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 16_384, perMessageDeflate: false });
  private identityVersion = 0;

  constructor(private readonly kernel: KernelHost, private readonly corsOrigins: ReadonlySet<string> = new Set()) {}

  connection(endpoint: string): StreamConnection | undefined { return this.active.get(endpoint); }

  onChange(listener: (endpoint: string) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify(endpoint: string): void {
    for (const listener of this.listeners) listener(endpoint);
  }

  service(): MessagingService {
    return {
      call: async <T>(operation: string, token: string, input?: unknown, signal?: AbortSignal): Promise<T> => {
        const result = await this.kernel.call<T>(operation, token, input, signal);
        if (operation === 'status') {
          const { endpoints } = result as { endpoints: { name: string; kind: string; connected?: boolean }[] };
          for (const endpoint of endpoints) {
            if (endpoint.kind === 'stream') endpoint.connected = this.active.has(endpoint.name);
          }
        }
        return result;
      },
      close: () => this.kernel.close(),
    };
  }

  attach(server: Server): () => void {
    const upgrade = (request: Parameters<WebSocketServer['handleUpgrade']>[0], socket: Duplex, head: Buffer) => {
      if (this.corsOrigins.size && request.headers.origin !== undefined && !this.corsOrigins.has(request.headers.origin)) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      let url: URL | undefined;
      try { url = new URL(request.url ?? '/', 'http://localhost'); } catch { /* invalid request target */ }
      const endpoint = url?.searchParams.get('endpoint');
      if (url?.pathname !== '/api/streams' || [...url.searchParams.keys()].some(key => key !== 'endpoint')
        || url.searchParams.getAll('endpoint').length !== 1
        || !OperationSchemas['endpoints.resume'].safeParse({ endpoint }).success) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        return;
      }
      if (this.wss.clients.size >= 512) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        return;
      }
      this.wss.handleUpgrade(request, socket, head, ws => this.accept(ws, endpoint!, request.headers.authorization));
    };
    const unsubscribe = this.kernel.onChange(change => {
      if (change.kind === 'identity') {
        this.identityVersion++;
        for (const conn of this.active.values()) if (conn.identity === change.identity) conn.disconnect();
      } else if (change.kind === 'remove') this.active.get(change.endpoint)?.disconnect();
      else if (change.kind === 'put' && change.spec.delivery.kind !== 'stream') this.active.get(change.spec.name)?.disconnect();
    });
    server.on('upgrade', upgrade);
    return () => {
      server.off('upgrade', upgrade);
      unsubscribe();
      for (const conn of this.active.values()) conn.disconnect();
      for (const ws of this.wss.clients) ws.terminate();
      this.wss.close();
    };
  }

  private accept(ws: WebSocket, endpoint: string, authorization: string | undefined): void {
    const lifetime = new AbortController();
    let connection: ActiveConnection | undefined;
    let pending: PendingDispatch | undefined;
    let authenticating = false;
    let alive = true;
    const send = (frame: object) => {
      if (lifetime.signal.aborted || ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify(frame), error => { if (error) disconnect(); });
    };

    const cleanup = () => {
      if (lifetime.signal.aborted) return;
      clearInterval(heartbeat);
      clearTimeout(authTimeout);
      lifetime.abort();
      pending?.finish(disconnected);
      if (connection && this.active.get(endpoint) === connection) {
        this.active.delete(endpoint);
        this.notify(endpoint);
      }
    };
    const disconnect = (code = 1008) => { cleanup(); ws.close(code); };
    const authTimeout = setTimeout(disconnect, 5000);
    const heartbeat = setInterval(() => {
      if (!alive) { cleanup(); ws.terminate(); return; }
      alive = false;
      ws.ping(undefined, undefined, error => { if (error) { cleanup(); ws.terminate(); } });
    }, 25_000);

    const authenticate = async (token: unknown) => {
      if (authenticating || typeof token !== 'string' || token.length < 1 || token.length > 1024) { disconnect(); return; }
      authenticating = true;
      const version = this.identityVersion;
      const state = {
        signal: lifetime.signal, dispatch, disconnect,
        confirm: (batchId: string) => send({ type: 'received', ack: batchId }),
      };
      try {
        const actor = await this.kernel.call<{ identity: string; manager: boolean }>('authenticate', token, {}, lifetime.signal);
        const endpoints = await this.kernel.call<EndpointSpec[]>('endpoints.list', token, {}, lifetime.signal);
        const spec = endpoints.find(item => item.name === endpoint && item.delivery.kind === 'stream');
        if (version !== this.identityVersion || !spec || (!actor.manager && spec.owner !== actor.identity)) { disconnect(); return; }
        if (lifetime.signal.aborted || ws.readyState !== WebSocket.OPEN) return;
        clearTimeout(authTimeout);
        connection = { ...state, identity: actor.identity };
        this.active.get(endpoint)?.disconnect(STREAM_REPLACED_CODE);
        this.active.set(endpoint, connection);
        send({ type: 'ready', endpoint });
        this.notify(endpoint);
      } catch { disconnect(); }
    };

    function dispatch(batch: MessageBatch, signal: AbortSignal, isolate: NonNullable<DeliveryContext['isolate']>): Promise<SendResult> {
      if (lifetime.signal.aborted || ws.readyState !== WebSocket.OPEN || signal.aborted || pending) return Promise.resolve(disconnected);
      const dispatchId = randomUUID();
      return new Promise(resolve => {
        const cancel = (result: SendResult) => {
          finish(result);
          send({ type: 'cancel', ack: batch.id, dispatchId });
        };
        const fail = () => cancel(disconnected);
        const finish = (result: SendResult) => {
          if (pending?.dispatchId !== dispatchId) return;
          pending = undefined;
          clearTimeout(timer);
          signal.removeEventListener('abort', fail);
          resolve(result);
        };
        const timer = setTimeout(() => cancel({ ok: false, retryable: true, error: '等待流回执超时' }), ackTimeoutMs);
        signal.addEventListener('abort', fail, { once: true });
        pending = { batchId: batch.id, dispatchId, finish, isolate, isolating: false, keepalive: () => { timer.refresh(); } };
        send({
          type: 'batch', id: batch.id, endpoint, dispatchId, attempt: batch.attempt, messages: batch.messages,
        });
      });
    }

    ws.on('close', cleanup);
    ws.on('error', () => { cleanup(); ws.terminate(); });
    ws.on('pong', () => { alive = true; });
    ws.on('message', (raw, binary) => {
      if (lifetime.signal.aborted) return;
      let frame: Record<string, unknown>;
      try {
        if (binary) throw new Error();
        frame = JSON.parse(raw.toString());
        if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw new Error();
      } catch { disconnect(); return; }
      if (!connection) {
        if (frame.type !== 'auth') { disconnect(); return; }
        void authenticate(frame.token);
        return;
      }
      const current = pending;
      if (!current || frame.ack !== current.batchId || frame.dispatchId !== current.dispatchId) return;
      if (frame.type === 'keepalive') { current.keepalive(); return; }
      if (frame.type === 'isolate') {
        const { reqId } = frame;
        if (typeof reqId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(reqId)) return;
        const messages = OperationSchemas['delivery.isolate'].shape.messages.safeParse(frame.messages);
        const reason = OperationSchemas['delivery.isolate'].shape.reason.safeParse(frame.reason);
        if (!messages.success || !reason.success || current.isolating) {
          send({ type: 'isolated', reqId, ok: false });
          return;
        }
        current.isolating = true;
        const reply = (ok: boolean) => {
          current.isolating = false;
          if (pending === current) send({ type: 'isolated', reqId, ok });
        };
        void current.isolate(messages.data, reason.data).then(() => reply(true), () => reply(false));
        return;
      }
      if (current.isolating || typeof frame.ok !== 'boolean' || (frame.retryable !== undefined && typeof frame.retryable !== 'boolean')) return;
      current.finish(frame.ok ? { ok: true } : { ok: false, retryable: frame.retryable !== false, error: '流接收端未接管批次' });
    });

    if (authorization !== undefined) void authenticate(/^Bearer\s+(\S+)$/.exec(authorization)?.[1]);
  }
}
