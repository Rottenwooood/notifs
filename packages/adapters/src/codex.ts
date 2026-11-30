import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isAbsolute } from 'node:path';
import type { DeliveryAdapter, DeliveryContext, MessageBatch, SendResult } from '@notify-hub/contracts';
import { renderAgentMessages, renderUserPrompt } from './agent-message.ts';
import { AgentDeliveryError, agentSessionLabel, deliverAgentBatch, validateSessionRouting, type SessionRouting } from './agent-routing.ts';
import { CodexClient, CodexRpcError } from './codex-client.ts';

interface CodexConfig extends SessionRouting {
  thread?: string;
  cwd?: string;
  user_prompt?: boolean;
  delivery?: 'queue' | 'steer';
}

const HOST_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'CODEX_HOME', 'OPENAI_API_KEY'];
const TURN_CONFLICT = /active turn|turn .*in progress|expectedTurnId/i;
let client: CodexClient | undefined;

function host(ctx: DeliveryContext): CodexClient {
  if (client && !client.closed) return client;
  const binary = ctx.resolveSecret('NOTIFS_CODEX_BIN');
  if (!binary || !isAbsolute(binary)) throw new AgentDeliveryError('服务环境需要配置绝对路径 NOTIFS_CODEX_BIN');
  const extra = (ctx.resolveSecret('NOTIFS_CODEX_FORWARD_ENV') ?? '').split(',');
  const env: NodeJS.ProcessEnv = {};
  for (const name of [...HOST_ENV, ...extra.map(item => item.trim()).filter(item => /^[a-zA-Z_]\w*$/.test(item))]) {
    const value = ctx.resolveSecret(name);
    if (value !== undefined) env[name] = value;
  }
  client = new CodexClient(binary, env);
  return client;
}

export function closeCodexHost(): void { client?.close(); }

interface ThreadResult {
  thread: {
    id: string;
    status: { type: string };
    turns: { id: string; status: string; items: { type: string; output?: unknown; content?: unknown; clientId?: string }[] }[];
  };
}

function errorResult(error: unknown): Extract<SendResult, { ok: false }> {
  if (error instanceof AgentDeliveryError) return { ok: false, retryable: error.retryable, error: error.message };
  if (error instanceof CodexRpcError) {
    const retryable = TURN_CONFLICT.test(error.message) || /busy|try again|retry|overloaded/i.test(error.message)
      || error.code === -32603;
    return { ok: false, retryable, error: `Codex App Server 请求失败（${error.code}）：${error.message}` };
  }
  return { ok: false, retryable: true, error: String(error) };
}

async function deliverCodex(batch: MessageBatch, config: CodexConfig, ctx: DeliveryContext): Promise<SendResult> {
  try {
    const rpc = host(ctx);
    const scope = JSON.stringify([ctx.resolveSecret('NOTIFS_CODEX_BIN'), ctx.resolveSecret('CODEX_HOME'), config.cwd]);
    const invoke = <T>(method: string, params: object) => rpc.call<T>(method, params, ctx.signal);
    return await deliverAgentBatch(batch, ctx, config, {
      scope, fixed: config.thread,
      async create(groupKey) {
        try {
          const name = await agentSessionLabel(ctx.state!, scope, groupKey);
          const { data } = await invoke<{ data: { id: string; name?: string }[] }>('thread/list', { searchTerm: name, sourceKinds: ['appServer'] });
          const existing = data.find(thread => thread.name === name);
          if (existing) return existing.id;
          const { thread } = await invoke<ThreadResult>('thread/start', { cwd: config.cwd, ephemeral: false });
          // App Server creates the rollout lazily. Naming the thread persists it before we save its ID.
          await invoke('thread/name/set', { threadId: thread.id, name });
          rpc.loaded.add(thread.id);
          return thread.id;
        } catch (error) {
          const failure = errorResult(error);
          throw new AgentDeliveryError(failure.error, failure.retryable);
        }
      },
      async send(threadId, group, groupKey, progress) {
        const marker = 'notifs:' + createHash('sha256').update(JSON.stringify([batch.id, groupKey])).digest('hex');
        const started = `submitted:${marker}`;
        const refresh = async () => {
          const { thread } = await invoke<ThreadResult>('thread/read', { threadId, includeTurns: true });
          const running = thread.turns?.find(turn => turn.status === 'inProgress');
          if (running) rpc.activeTurns.set(threadId, running.id);
          else rpc.activeTurns.delete(threadId);
          return thread;
        };
        const wait = () => delay(5000, undefined, { signal: ctx.signal });
        try {
          if (!rpc.loaded.has(threadId)) {
            const { thread } = await invoke<ThreadResult>('thread/resume', { threadId, excludeTurns: false });
            rpc.loaded.add(thread.id);
            const active = thread.turns?.find(turn => turn.status === 'inProgress');
            if (active) rpc.activeTurns.set(threadId, active.id);
          }
          if (await progress.read(started) === true) {
            let confirmed = false;
            while (!confirmed) {
              const thread = await refresh();
              const turns = thread.turns ?? [];
              const found = turns.find(turn => turn.items?.some(item =>
                (item.type === 'functionCallOutput' && JSON.stringify(item.output)?.includes(marker)) ||
                (item.type === 'userMessage' && item.clientId === marker),
              ));
              if (found) return { ok: true, providerId: found.id };
              confirmed = thread.status.type !== 'active';
              if (!confirmed) await wait();
            }
          }
          const userPrompt = config.user_prompt === true;
          const steer = userPrompt && config.delivery === 'steer';
          const text = userPrompt ? renderUserPrompt(group) : `[${marker}]\n${renderAgentMessages(group)}`;
          const input = userPrompt ? [{ type: 'text', text }] : [];
          let conflicts = 0;
          for (;;) {
            ctx.signal?.throwIfAborted();
            const active = rpc.activeTurns.get(threadId);
            if (active && !steer) {
              await wait();
              await refresh();
              continue;
            }
            const steeringTurn = steer ? active : undefined;
            await progress.write(started, true);
            try {
              if (steeringTurn) {
                const result = await invoke<{ turnId: string }>('turn/steer', {
                  threadId, expectedTurnId: steeringTurn, input, clientUserMessageId: marker,
                });
                return { ok: true, providerId: result.turnId };
              }
              const result = await invoke<{ turn: { id: string } }>('turn/start', {
                threadId, input,
                ...(userPrompt ? { clientUserMessageId: marker } : { toolOutput: { name: 'notifs_message', output: text, retain: true } }),
              });
              return { ok: true, providerId: result.turn.id };
            } catch (error) {
              if (error instanceof CodexRpcError) {
                await progress.write(started, false);
                const turnConflict = TURN_CONFLICT.test(error.message);
                if (steeringTurn || turnConflict || /busy/i.test(error.message)) {
                  if (steeringTurn && rpc.activeTurns.get(threadId) === steeringTurn) rpc.activeTurns.delete(threadId);
                  await refresh();
                  const running = rpc.activeTurns.get(threadId);
                  if (!steer && running) continue;
                  if (((steer && running !== active) || (!steer && turnConflict)) && ++conflicts <= 3) continue;
                }
              }
              throw error;
            }
          }
        } catch (error) { return errorResult(error); }
      },
    });
  } catch (error) { return errorResult(error); }
}

export const codexAdapter: DeliveryAdapter = {
  kind: 'codex',
  validateConfig(value) {
    const config = value as CodexConfig | null;
    if (!config || typeof config !== 'object' || Array.isArray(config)) return { ok: false, error: 'codex 配置必须为对象' };
    const routingError = validateSessionRouting(config as Record<string, unknown>);
    if (routingError) return { ok: false, error: routingError };
    const mode = config.session_mode ?? 'fixed';
    if ((mode === 'fixed' ? typeof config.thread !== 'string' || !/^[a-z0-9_-]{1,128}$/i.test(config.thread) : config.thread !== undefined) ||
      (config.cwd !== undefined && (typeof config.cwd !== 'string' || !isAbsolute(config.cwd))) ||
      (config.user_prompt !== undefined && typeof config.user_prompt !== 'boolean') ||
      (config.delivery !== undefined && config.delivery !== 'queue' && config.delivery !== 'steer')) {
      return { ok: false, error: 'codex 的 fixed 模式要求 thread，cwd 为绝对路径，delivery 取 queue 或 steer' };
    }
    if (config.delivery === 'steer' && !config.user_prompt) return { ok: false, error: 'turn/steer 仅接受显式配置的用户提示词' };
    return { ok: true };
  },
  deliver: (batch, config, context) => deliverCodex(batch, config as CodexConfig, context),
};
