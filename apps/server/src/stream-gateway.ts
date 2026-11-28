import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { OperationSchemas, type EndpointSpec, type MessageBatch, type MessagingService, type SendResult } from '@notify-hub/contracts';
import type { KernelHost } from './kernel-host.ts';

const disconnected: SendResult = { ok: false, retryable: true, error: '流连接已断开' };

interface PendingDispatch {
  batchId: string;
  dispatchId: string;
  finish(result: SendResult): void;
}

export interface StreamConnection {
  signal: AbortSignal;
  dispatch(batch: MessageBatch, signal: AbortSignal): Promise<SendResult>;
}

interface ActiveConnection extends StreamConnection {
  identity: string;
  disconnect(code?: number): void;
}

export class StreamGateway {
  private readonly active = new Map<string, ActiveConnection>();
  private readonly listeners = new Set<(endpoint: string) => void>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });
  private identityVersion = 0;

  constructor(private readonly kernel: KernelHost) {}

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
      const state = { signal: lifetime.signal, dispatch, disconnect };
      try {
        const actor = await this.kernel.call<{ identity: string; manager: boolean }>('authenticate', token, {}, lifetime.signal);
        const endpoints = await this.kernel.call<EndpointSpec[]>('endpoints.list', token, {}, lifetime.signal);
        const spec = endpoints.find(item => item.name === endpoint && item.delivery.kind === 'stream');
        if (version !== this.identityVersion || !spec || (!actor.manager && spec.owner !== actor.identity)) { disconnect(); return; }
        if (lifetime.signal.aborted || ws.readyState !== WebSocket.OPEN) return;
        clearTimeout(authTimeout);
        connection = { ...state, identity: actor.identity };
        this.active.get(endpoint)?.disconnect(4000);
        this.active.set(endpoint, connection);
        ws.send(JSON.stringify({ type: 'ready', endpoint }), error => { if (error) disconnect(); });
        this.notify(endpoint);
      } catch { disconnect(); }
    };

    function dispatch(batch: MessageBatch, signal: AbortSignal): Promise<SendResult> {
      if (lifetime.signal.aborted || ws.readyState !== WebSocket.OPEN || signal.aborted || pending) return Promise.resolve(disconnected);
      const dispatchId = randomUUID();
      return new Promise(resolve => {
        const fail = () => finish(disconnected);
        const finish = (result: SendResult) => {
          if (pending?.dispatchId !== dispatchId) return;
          pending = undefined;
          clearTimeout(timer);
          signal.removeEventListener('abort', fail);
          resolve(result);
        };
        const timer = setTimeout(() => finish({ ok: false, retryable: true, error: '等待流回执超时' }), 15_000);
        signal.addEventListener('abort', fail, { once: true });
        pending = { batchId: batch.id, dispatchId, finish };
        ws.send(JSON.stringify({
          type: 'batch', id: batch.id, endpoint, dispatchId, attempt: batch.attempt, messages: batch.messages,
        }), error => { if (error) fail(); });
      });
    }

    ws.on('close', cleanup);
    ws.on('error', () => { cleanup(); ws.terminate(); });
    ws.on('pong', () => { alive = true; });
    ws.on('message', (raw, binary) => {
      if (lifetime.signal.aborted) return;
      let frame: { type?: unknown; token?: unknown; ack?: unknown; dispatchId?: unknown; ok?: unknown; retryable?: unknown };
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
      if (!pending || frame.ack !== pending.batchId || frame.dispatchId !== pending.dispatchId || typeof frame.ok !== 'boolean'
        || (frame.retryable !== undefined && typeof frame.retryable !== 'boolean')) return;
      pending.finish(frame.ok ? { ok: true } : { ok: false, retryable: frame.retryable !== false, error: '流接收端未接管批次' });
    });

    if (authorization !== undefined) void authenticate(/^Bearer\s+(\S+)$/.exec(authorization)?.[1]);
  }
}
