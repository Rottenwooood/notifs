import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { feishuAppAdapter } from '@notify-hub/adapters';
import type { AdapterMessage, SendContext, SendResult } from '@notify-hub/contracts';

const msg: AdapterMessage = {
  title: 'PR #123 有新回复',
  body: 'Alice: 麻烦补个测试。',
  url: 'https://github.com/o/r/pull/123',
  severity: 'info',
  message_id: '01M4',
};

function ctxWith(secrets: Record<string, string>): SendContext {
  return {
    endpoint: 'c1',
    deliveryId: 'd1',
    attempt: 1,
    idempotencyKey: 'k',
    now: new Date('2026-10-12T00:00:00Z'),
    resolveSecret: (name) => secrets[name],
  };
}

let calls: { url: string; init: RequestInit }[] = [];

function stubFetch(router: (url: string, init: RequestInit) => { status: number; json: unknown }) {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = router(url, init);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.json, text: async () => '' };
  });
}

const SECRETS = { FEISHU_APP_ID: 'cli_x', FEISHU_APP_SECRET: 'sec' };

beforeEach(() => {
  calls = [];
});
afterEach(() => vi.unstubAllGlobals());

describe('飞书应用机器人出口（feishu-app）', () => {
  it('先换 token 再发消息，凭据从密钥库按名解析', async () => {
    stubFetch((url) =>
      url.includes('tenant_access_token')
        ? { status: 200, json: { code: 0, tenant_access_token: 't-123', expire: 7200 } }
        : { status: 200, json: { code: 0, data: { message_id: 'om_1' } } },
    );
    const res = await feishuAppAdapter.send(msg, { receiveId: 'oc_abc' }, ctxWith(SECRETS));
    expect(res).toMatchObject({ ok: true, providerId: 'om_1' });

    expect(calls[0]!.url).toContain('/open-apis/auth/v3/tenant_access_token/internal');
    expect(calls[1]!.url).toContain('/open-apis/im/v1/messages?receive_id_type=chat_id');
    const body = JSON.parse(calls[1]!.init.body as string);
    expect(body.receive_id).toBe('oc_abc');
    expect(body.msg_type).toBe('text');
    expect(JSON.parse(body.content).text).toContain(msg.title);
  });

  it('token 会被缓存（第二轮不再换取）', async () => {
    stubFetch((url) =>
      url.includes('tenant_access_token')
        ? { status: 200, json: { code: 0, tenant_access_token: 't-cache', expire: 7200 } }
        : { status: 200, json: { code: 0, data: {} } },
    );
    const ctx = ctxWith({ FEISHU_APP_ID: 'cli_cache_test', FEISHU_APP_SECRET: 's' });
    await feishuAppAdapter.send(msg, { receiveId: 'oc_1' }, ctx);
    await feishuAppAdapter.send(msg, { receiveId: 'oc_1' }, ctx);
    const tokenCalls = calls.filter((c) => c.url.includes('tenant_access_token'));
    expect(tokenCalls).toHaveLength(1);
  });

  it('缺凭据 → 明确报错且可重试', async () => {
    stubFetch(() => ({ status: 200, json: { code: 0, tenant_access_token: 'x', expire: 7200 } }));
    const res: SendResult = await feishuAppAdapter.send(msg, { receiveId: 'oc_1' }, ctxWith({}));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('缺少凭据');
  });

  it('receive_id_type 可选；post 富文本', async () => {
    stubFetch((url) =>
      url.includes('tenant_access_token')
        ? { status: 200, json: { code: 0, tenant_access_token: 't', expire: 7200 } }
        : { status: 200, json: { code: 0, data: {} } },
    );
    await feishuAppAdapter.send(
      msg,
      { receiveId: 'a@b.com', receiveIdType: 'email', msgType: 'post' },
      ctxWith(SECRETS),
    );
    const send = calls.find((c) => c.url.includes('/im/v1/messages'))!;
    expect(send.url).toContain('receive_id_type=email');
    expect(JSON.parse(send.init.body as string).msg_type).toBe('post');
  });

  it('返回码语义：9499 可重试、权限被拒不可重试', async () => {
    stubFetch((url) =>
      url.includes('tenant_access_token')
        ? { status: 200, json: { code: 0, tenant_access_token: 't', expire: 7200 } }
        : { status: 200, json: { code: 9499, msg: 'rate limit' } },
    );
    expect(await feishuAppAdapter.send(msg, { receiveId: 'oc_1' }, ctxWith(SECRETS))).toMatchObject({
      retryable: true,
    });

    calls = [];
    stubFetch((url) =>
      url.includes('tenant_access_token')
        ? { status: 200, json: { code: 0, tenant_access_token: 't', expire: 7200 } }
        : { status: 200, json: { code: 99991663, msg: 'no permission' } },
    );
    expect(await feishuAppAdapter.send(msg, { receiveId: 'oc_1' }, ctxWith(SECRETS))).toMatchObject({
      ok: false,
      retryable: false,
    });
  });

  it('配置校验', () => {
    expect(feishuAppAdapter.validateConfig({}).ok).toBe(false);
    expect(feishuAppAdapter.validateConfig({ receiveId: 'oc_1' }).ok).toBe(true);
  });
});

import { deliverFeishuApp } from '@notify-hub/adapters';
import type { DeliveryContext, MessageBatch } from '@notify-hub/contracts';

const deliveryCtx: DeliveryContext = {
  endpoint: 'e1',
  batchId: 'b1',
  attempt: 1,
  now: new Date('2026-11-24T00:00:00Z'),
  resolveSecret: (name) => (SECRETS as Record<string, string>)[name],
};

function batchOf(messages: MessageBatch['messages']): MessageBatch {
  return { id: 'b1', endpoint: 'e1', lease: 'l1', lease_until: 0, attempt: 1, messages };
}

function sentCards(): { msg_type: string; content: unknown }[] {
  return calls
    .filter((c) => c.url.includes('/im/v1/messages'))
    .map((c) => {
      const body = JSON.parse(c.init.body as string) as { msg_type: string; content: string };
      return { msg_type: body.msg_type, content: JSON.parse(body.content) };
    });
}

describe('飞书应用卡片出站（feishu-app card）', () => {
  it('单条带标题与链接：interactive、按 severity 取色、url 变按钮', async () => {
    stubFetch((url) =>
      url.includes('tenant_access_token')
        ? { status: 200, json: { code: 0, tenant_access_token: 't', expire: 7200 } }
        : { status: 200, json: { code: 0, data: { message_id: 'om_1' } } },
    );
    const result = await deliverFeishuApp(
      batchOf([{
        id: 'm1', source: 'agent', type: 'reply',
        content: { title: '构建失败', markdown: '**exit 1**\n```\nboom\n```', url: 'https://ci/1', severity: 'critical' },
        received_at: '2026-11-24T00:00:00Z',
      }]),
      { receiveId: 'oc_1', msgType: 'card' },
      deliveryCtx,
    );
    expect(result.ok).toBe(true);
    const [card] = sentCards();
    expect(card!.msg_type).toBe('interactive');
    const c = card!.content as Record<string, any>;
    expect(c.schema).toBe('2.0');
    expect(c.header.title.content).toBe('构建失败');
    expect(c.header.template).toBe('red');
    const flat = JSON.stringify((c.body as any).elements);
    expect(flat).toContain('**exit 1**');
    expect(flat).toContain('https://ci/1');
    expect(flat).toContain('打开链接');
  });

  it('无显式标题的普通回复：不加彩色标题栏', async () => {
    stubFetch((url) =>
      url.includes('tenant_access_token')
        ? { status: 200, json: { code: 0, tenant_access_token: 't', expire: 7200 } }
        : { status: 200, json: { code: 0, data: {} } },
    );
    await deliverFeishuApp(
      batchOf([{ id: 'm1', source: 'agent', type: 'reply', content: '纯文本回复', received_at: '2026-11-24T00:00:00Z' }]),
      { receiveId: 'oc_1', msgType: 'card' },
      deliveryCtx,
    );
    const [card] = sentCards();
    expect((card!.content as Record<string, any>).header).toBeUndefined();
    expect(JSON.stringify(card!.content)).toContain('纯文本回复');
  });

  it('多条消息按分节渲染，保留各自的标题与链接', async () => {
    stubFetch((url) =>
      url.includes('tenant_access_token')
        ? { status: 200, json: { code: 0, tenant_access_token: 't', expire: 7200 } }
        : { status: 200, json: { code: 0, data: {} } },
    );
    await deliverFeishuApp(
      batchOf([
        { id: 'm1', source: 'agent', type: 'a', content: { title: '构建失败', body: 'boom', url: 'https://ci/1' }, received_at: '2026-11-24T00:00:00Z' },
        { id: 'm2', source: 'agent', type: 'b', content: { title: '测试通过', body: '42 passed', url: 'https://ci/2' }, received_at: '2026-11-24T00:00:01Z' },
      ]),
      { receiveId: 'oc_1', msgType: 'card' },
      deliveryCtx,
    );
    const [card] = sentCards();
    const c = card!.content as Record<string, any>;
    expect(c.header.title.content).toBe('2 条消息');
    expect((c.body as any).elements.filter((e: any) => e.tag === 'hr')).toHaveLength(1);
    const flat = JSON.stringify((c.body as any).elements);
    expect(flat).toContain('构建失败');
    expect(flat).toContain('测试通过');
    expect(flat).toContain('https://ci/1');
    expect(flat).toContain('https://ci/2');
  });

  it('超长正文分片而不是截断，每片不超上限且不出现省略号', async () => {
    stubFetch((url) =>
      url.includes('tenant_access_token')
        ? { status: 200, json: { code: 0, tenant_access_token: 't', expire: 7200 } }
        : { status: 200, json: { code: 0, data: {} } },
    );
    const line = 'x'.repeat(99);
    const markdown = Array.from({ length: 130 }, (_, i) => `${String(i).padStart(3, '0')}${line}`).join('\n');
    await deliverFeishuApp(
      batchOf([{ id: 'm1', source: 'agent', type: 'reply', content: { markdown }, received_at: '2026-11-24T00:00:00Z' }]),
      { receiveId: 'oc_1', msgType: 'card', maxCardChars: 2000 },
      deliveryCtx,
    );
    const cards = sentCards();
    expect(cards.length).toBeGreaterThan(1);
    let total = 0;
    for (const card of cards) {
      const c = card.content as Record<string, any>;
      const body = (c.body as any).elements
        .filter((e: any) => e.tag === 'markdown' && typeof e.content === 'string')
        .map((e: any) => e.content)
        .join('\n');
      total += body.replace(/第 \d+\/\d+ 段\n?/g, '').length;
      expect(JSON.stringify(card.content).includes('…')).toBe(false);
    }
    expect(total).toBeGreaterThanOrEqual(markdown.length - cards.length);
  });
});
