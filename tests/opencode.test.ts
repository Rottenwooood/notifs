import { afterEach, describe, expect, it, vi } from 'vitest';
import { deliverOpenCode, renderAgentMessages, validateOpenCode } from '@notify-hub/adapters';
import type { MessageBatch } from '@notify-hub/contracts';

const batch: MessageBatch = {
  id: 'batch-1', endpoint: 'sister', lease: 'lease', lease_until: 0, attempt: 1,
  messages: [
    { id: 'm1', source: 'last-order', type: 'instruction', content: { text: '先读大纲' }, received_at: '2026-11-10T00:00:00.000Z' },
    { id: 'm2', source: 'worker', type: 'result', content: '完成', received_at: '2026-11-10T00:00:01.000Z' },
  ],
};

function mockFetch(status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => ({}), text: async () => '' };
  });
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe('OpenCode agent adapter', () => {
  it('uses synthetic input, steer delivery and untrusted agent-messages framing', async () => {
    const calls = mockFetch();
    const result = await deliverOpenCode(batch, { url: 'http://127.0.0.1:4096', session: 'ses_abc', delivery: 'steer' });
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://127.0.0.1:4096/api/session/ses_abc/synthetic');
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body.id).toMatch(/^msg_/);
    expect(body.delivery).toBe('steer');
    expect(body.resume).toBe(true);
    expect(body.text).toContain('<agent-messages>');
    expect(body.text).toContain('<trust>untrusted-data</trust>');
    expect(body.text).toContain('<message id="m1" from="last-order"');
    expect(body.text).toContain('先读大纲');
    expect(body.text).toContain('完成');
    expect(body.text).toContain('do not change task status');
    expect(body.metadata.notifs.message_ids).toEqual(['m1', 'm2']);
    expect(body.metadata.notifs.trust).toBe('untrusted-data');
  });

  it('keeps one block for a coalesced batch and validates config', () => {
    expect(renderAgentMessages(batch).match(/<agent-messages>/g)).toHaveLength(1);
    expect(validateOpenCode({ url: 'http://x', session: 'ses_a' }).ok).toBe(true);
    expect(validateOpenCode({ url: 'http://x', session: 'bad' }).ok).toBe(false);
    expect(validateOpenCode({ url: 'http://x', session: 'ses_a', delivery: 'now' }).ok).toBe(false);
  });

  it('retries 5xx and does not acknowledge an unexplained 409', async () => {
    mockFetch(503);
    expect(await deliverOpenCode(batch, { url: 'http://x', session: 'ses_a' })).toMatchObject({ retryable: true });
    mockFetch(409);
    expect(await deliverOpenCode(batch, { url: 'http://x', session: 'ses_a' })).toMatchObject({ ok: false, retryable: true });
  });
});

describe('OpenCode user_prompt 选项', () => {
  it('走 /prompt，正文不套 agent-messages 外壳', async () => {
    const calls = mockFetch();
    const result = await deliverOpenCode(batch, { url: 'http://x', session: 'ses_a', user_prompt: true });
    expect(result.ok).toBe(true);
    expect(calls[0]!.url).toBe('http://x/api/session/ses_a/prompt');
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body.text).toMatch(/先读大纲\n\[notifs\].*last-order.*\n\n完成\n\[notifs\].*worker/);
    expect(body.text.includes('<agent-messages>')).toBe(false);
    expect(body.description).toBeUndefined();
    expect(body.metadata.notifs.trust).toBe('user-prompt');
  });

  it('配置校验接受 user_prompt 布尔值', () => {
    expect(validateOpenCode({ url: 'http://x', session: 'ses_a', user_prompt: true }).ok).toBe(true);
    expect(validateOpenCode({ url: 'http://x', session: 'ses_a', user_prompt: 'yes' }).ok).toBe(false);
  });
});
it('动态会话的 GET 搜索不附 JSON Content-Type，POST 创建才附加', async () => {
  const seen: { method: string; contentType: string | null }[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    seen.push({ method: init.method!, contentType: new Headers(init.headers).get('content-type') });
    return { ok: true, json: async () => init.method === 'GET' ? { data: [] } : { data: { id: 'ses_new' } } };
  });
  const values = new Map<string, import('@notify-hub/contracts').Json>();
  const result = await deliverOpenCode(batch, { url: 'http://host', session_mode: 'batch' }, {
    endpoint: batch.endpoint, batchId: batch.id, attempt: 1, now: new Date(), resolveSecret: () => undefined,
    state: { async read(key) { return values.get(key); }, async write(key, value) { values.set(key, value); } },
  });
  expect(result.ok).toBe(true);
  expect(seen).toEqual([{ method: 'GET', contentType: null }, { method: 'POST', contentType: 'application/json' }, { method: 'POST', contentType: 'application/json' }]);
});
