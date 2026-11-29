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
  private readonly completedTurns = new Set<string>();
  private stderr = '';
  private failure = 'Codex App Server 已断开';
  private readonly redact: (text: string) => string;
  closed = false;

  constructor(binary: string, env: NodeJS.ProcessEnv) {
    const secrets = Object.entries(env).filter(([name, value]) => /token|secret|password|api_key|authorization/i.test(name) && value)
      .map(([, value]) => value!);
    this.redact = text => {
      for (const secret of secrets) text = text.split(secret).join('[redacted]');
      return text.replace(/(Bearer\s+|api[_-]?key[=:]\s*|token[=:]\s*)[^\s"']+/gi, '$1[redacted]');
    };
    this.child = spawn(binary, ['app-server', '--listen', 'stdio://'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stderr.on('data', chunk => { this.stderr = (this.stderr + String(chunk)).slice(-8192); });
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
            if (frame.method === 'turn/completed') {
              this.completedTurns.add(turn);
              if (this.completedTurns.size > 1024) this.completedTurns.delete(this.completedTurns.values().next().value!);
              if (this.activeTurns.get(thread) === turn) this.activeTurns.delete(thread);
            }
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
        if (frame.error) pending?.reject(new CodexRpcError(frame.error.code, this.redact(frame.error.message).slice(0, 2048)));
        else pending?.resolve(frame.result);
      } catch { this.close(); }
    });
    this.child.on('error', error => { this.failure = this.redact(error.message); this.close(); });
    this.child.on('exit', (code, signal) => { this.failure = `Codex App Server 退出（${code ?? signal}）`; this.close(); });
    this.child.stdin.on('error', () => this.close());
    this.ready = this.request('initialize', {
      clientInfo: { name: 'notifs', title: 'notifs', version: '0.2.2' },
      capabilities: { experimentalApi: true },
    }).then(() => this.child.stdin.write('{"method":"initialized"}\n')).then(() => undefined);
    void this.ready.catch(() => this.close());
  }

  private request<T>(method: string, params: object, signal?: AbortSignal): Promise<T> {
    if (this.closed) return Promise.reject(new Error(this.diagnostic()));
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
      const timer = setTimeout(() => fail(new Error(`Codex ${method} 超时。 ${this.diagnostic()}`)), 12_000);
      signal?.addEventListener('abort', abort, { once: true });
      this.pending.set(id, { resolve: value => { cleanup(); resolve(value as T); }, reject: fail });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => { if (error) fail(error); });
    });
  }

  async call<T>(method: string, params: object, signal?: AbortSignal): Promise<T> {
    await this.ready;
    const result = await this.request<T>(method, params, signal);
    if (method === 'turn/start') {
      const turn = (result as { turn?: { id: string } }).turn;
      const threadId = (params as { threadId: string }).threadId;
      if (turn && !this.completedTurns.has(turn.id)) this.activeTurns.set(threadId, turn.id);
    }
    return result;
  }

  private diagnostic(): string {
    return this.redact([this.failure, this.stderr].filter(Boolean).join('\n'));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) pending.reject(new Error(this.diagnostic()));
    this.child.stdin.destroy();
    this.child.kill();
  }
}
