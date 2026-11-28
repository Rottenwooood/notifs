import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export class CodexRpcError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

export class CodexClient {
  private readonly child;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: unknown): void }>();
  private sequence = 0;
  private readonly ready: Promise<void>;
  readonly loaded = new Set<string>();
  readonly activeTurns = new Map<string, string>();
  closed = false;

  constructor(binary: string, env: NodeJS.ProcessEnv) {
    this.child = spawn(binary, ['app-server', '--listen', 'stdio://'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    lines.on('line', text => {
      try {
        const frame = JSON.parse(text) as {
          id?: number | string; result?: unknown; error?: { code: number; message: string };
          method?: string; params?: { threadId?: string; turn?: { id?: string } };
        };
        if (frame.method) {
          const thread = frame.params?.threadId, turn = frame.params?.turn?.id;
          if (thread && turn) {
            if (frame.method === 'turn/started') this.activeTurns.set(thread, turn);
            if (frame.method === 'turn/completed' && this.activeTurns.get(thread) === turn) this.activeTurns.delete(thread);
          }
          if (frame.id !== undefined) {
            this.child.stdin.write(JSON.stringify({
              id: frame.id, error: { code: -32601, message: 'notifs has no interactive approval client' },
            }) + '\n');
          }
          return;
        }
        if (typeof frame.id !== 'number') return;
        const pending = this.pending.get(frame.id);
        if (frame.error) pending?.reject(new CodexRpcError(frame.error.code, frame.error.message));
        else pending?.resolve(frame.result);
      } catch { this.close(); }
    });
    this.child.on('error', () => this.close());
    this.child.on('exit', () => this.close());
    this.child.stdin.on('error', () => this.close());
    this.ready = this.request('initialize', {
      clientInfo: { name: 'notifs', title: 'notifs', version: '0.2.2' },
      capabilities: { experimentalApi: true },
    }).then(() => this.child.stdin.write('{"method":"initialized"}\n')).then(() => undefined);
    void this.ready.catch(() => this.close());
  }

  private request<T>(method: string, params: object, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Codex App Server 已断开'));
    signal?.throwIfAborted();
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.pending.delete(id);
      };
      const fail = (error: unknown) => { cleanup(); reject(error); };
      const abort = () => fail(signal?.reason);
      const timer = setTimeout(() => fail(new Error(`Codex ${method} 超时`)), 12_000);
      signal?.addEventListener('abort', abort, { once: true });
      this.pending.set(id, { resolve: value => { cleanup(); resolve(value as T); }, reject: fail });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => { if (error) fail(error); });
    });
  }

  async call<T>(method: string, params: object, signal?: AbortSignal): Promise<T> {
    await this.ready;
    return this.request(method, params, signal);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new Error('Codex App Server 已断开'));
    this.child.stdin.destroy();
    this.child.kill();
  }
}
