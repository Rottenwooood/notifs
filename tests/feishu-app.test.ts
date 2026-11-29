import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deliverFeishuApp, feishuAppDelivery } from '@notify-hub/adapters';
import { issueFeishuReply } from '../packages/adapters/src/feishu-reply.ts';
import type { AdapterMessage, DeliveryContext, Json, MessageBatch, SendResult } from '@notify-hub/contracts';

const msg: AdapterMessage = {
  title: 'PR #123 有新回复',
  body: 'Alice: 麻烦补个测试。',
  url: 'https://github.com/o/r/pull/123',
  severity: 'info',
  message_id: '01M4',
};

function ctxWith(secrets: Record<string, string>): DeliveryContext {
  return {
    endpoint: 'c1',
    batchId: 'b1',
    attempt: 1,
    now: new Date('2026-10-12T00:00:00Z'),
    resolveSecret: (name) => secrets[name],
  };
}

function sendMessage(message: AdapterMessage, config: Parameters<typeof deliverFeishuApp>[1], ctx: DeliveryContext) {
  return deliverFeishuApp(batchOf([{
    id: message.message_id, source: 'sender', type: 'reply', received_at: ctx.now.toISOString(),
    content: { title: message.title, body: message.body, url: message.url!, severity: message.severity },
  }]), config, ctx);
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
    const res = await sendMessage(msg, { receiveId: 'oc_abc' }, ctxWith(SECRETS));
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
    await sendMessage(msg, { receiveId: 'oc_1' }, ctx);
    await sendMessage(msg, { receiveId: 'oc_1' }, ctx);
    const tokenCalls = calls.filter((c) => c.url.includes('tenant_access_token'));
    expect(tokenCalls).toHaveLength(1);
  });

  it('缺凭据 → 明确报错且可重试', async () => {
    stubFetch(() => ({ status: 200, json: { code: 0, tenant_access_token: 'x', expire: 7200 } }));
    const res: SendResult = await sendMessage(msg, { receiveId: 'oc_1' }, ctxWith({}));
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toContain('缺少凭据');
  });

  it('receive_id_type 可选；post 富文本', async () => {
    stubFetch((url) =>
      url.includes('tenant_access_token')
        ? { status: 200, json: { code: 0, tenant_access_token: 't', expire: 7200 } }
        : { status: 200, json: { code: 0, data: {} } },
    );
    await sendMessage(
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
    expect(await sendMessage(msg, { receiveId: 'oc_1' }, ctxWith(SECRETS))).toMatchObject({
      retryable: true,
    });

    calls = [];
    stubFetch((url) =>
      url.includes('tenant_access_token')
        ? { status: 200, json: { code: 0, tenant_access_token: 't', expire: 7200 } }
        : { status: 200, json: { code: 99991663, msg: 'no permission' } },
    );
    expect(await sendMessage(msg, { receiveId: 'oc_1' }, ctxWith(SECRETS))).toMatchObject({
      ok: false,
      retryable: false,
    });
  });

  it('配置校验', () => {
    expect(feishuAppDelivery.validateConfig({}).ok).toBe(false);
    expect(feishuAppDelivery.validateConfig({ receiveId: 'oc_1' }).ok).toBe(true);
  });
});

it('按已验证的目标分组，拒绝错会话和篡改后再出站', async () => {
  const secret = 'a dedicated signing key for this test';
  const issuer = { appId: SECRETS.FEISHU_APP_ID, endpoint: 'c1', secret };
  const first = issueFeishuReply(issuer, { chat_id: 'oc_1', message_id: 'om_a' });
  const second = issueFeishuReply(issuer, { chat_id: 'oc_2', message_id: 'om_b' });
  const batch = batchOf([first, second].map((reply, index) => ({
    id: `m${index}`, type: 'reply', source: 'agent', received_at: '2026-11-24T00:00:00Z',
    content: { reply, markdown: '**正文**', feishu: { mentions: ['ou_test'], images: ['img_v2_test'], files: ['file_v2_test'] } },
  })));
  const ctx = ctxWith({ ...SECRETS, NOTIFS_REPLY_SECRET: secret });
  stubFetch(url => ({
    status: 200, json: url.includes('tenant_access_token') ? { code: 0, tenant_access_token: 't' } : { code: 0 },
  }));
  await expect(deliverFeishuApp(batch, { receiveId: 'oc_1' }, ctx)).resolves.toMatchObject({ ok: false, retryable: false });
  expect(calls).toHaveLength(0);
  const forged = structuredClone(batch);
  (forged.messages[0]!.content as { reply: typeof first }).reply.target.message_id = 'om_forged';
  await expect(deliverFeishuApp(forged, { replyPolicy: 'dynamic' }, ctx)).resolves.toMatchObject({ ok: false, retryable: false });
  expect(calls).toHaveLength(0);
  await expect(deliverFeishuApp(batch, { replyPolicy: 'dynamic', msgType: 'post' }, ctx)).resolves.toMatchObject({ ok: true });
  const messages = calls.filter(call => call.url.includes('/im/v1/messages'));
  expect(messages.map(call => call.url.split('/').at(-2))).toEqual(['om_a', 'om_a', 'om_b', 'om_b']);
  const post = JSON.parse(String(messages[0]?.init.body));
  expect(post).toMatchObject({ msg_type: 'post' });
  expect(post.reply_in_thread).toBeUndefined();
  expect(JSON.parse(post.content).zh_cn.content.flat()).toEqual([
    { tag: 'md', text: '**正文**' }, { tag: 'at', user_id: 'ou_test' }, { tag: 'img', image_key: 'img_v2_test' },
  ]);
  expect(JSON.parse(String(messages[1]?.init.body))).toMatchObject({ msg_type: 'file', content: '{"file_key":"file_v2_test"}' });
});

it('缺应用凭据或签名密钥时整批报错，保留消息供恢复', async () => {
  const reply = issueFeishuReply({ appId: SECRETS.FEISHU_APP_ID, endpoint: 'c1', secret: 'test signing key' }, {
    chat_id: 'oc_1', message_id: 'om_a',
  });
  const batch = batchOf([{ id: 'm1', type: 'reply', source: 'agent', received_at: new Date(0).toISOString(), content: { reply } }]);
  const isolate = vi.fn();
  for (const [secrets, error] of [[{}, 'FEISHU_APP_ID'], [SECRETS, 'NOTIFS_REPLY_SECRET']] as const) {
    await expect(deliverFeishuApp(batch, { replyPolicy: 'dynamic' }, { ...ctxWith(secrets), isolate }))
      .resolves.toMatchObject({ ok: false, retryable: false, error: expect.stringContaining(error) });
  }
  expect(isolate).not.toHaveBeenCalled();
});

it('刷新失效凭据后使用相同 uuid，批次重试跳过已接管的分片', async () => {
  const ctx = ctxWith({ ...SECRETS, FEISHU_APP_ID: 'cli_s18_retry' });
  const saved = new Map<string, Json>();
  ctx.state = {
    async read(key) { return saved.get(key); },
    async write(key, value) { saved.set(key, value); },
  };
  let auth = 0;
  let failFile = true;
  stubFetch((url, init) => {
    if (url.includes('tenant_access_token')) return { status: 200, json: { code: 0, tenant_access_token: `t${++auth}` } };
    if (auth === 1) return { status: 200, json: { code: 99991661 } };
    return failFile && JSON.parse(String(init.body)).msg_type === 'file' ? { status: 503, json: {} } : { status: 200, json: { code: 0 } };
  });
  const batch = batchOf([{
    id: 'm', source: 'agent', type: 'reply', received_at: '2026-11-24T00:00:00Z',
    content: { text: 'ready', feishu: { files: ['file_v2_test'] } },
  }]);
  await expect(deliverFeishuApp(batch, { receiveId: 'oc_ok' }, { ...ctx, attempt: 5 })).resolves.toMatchObject({ ok: false, retryable: true });
  failFile = false;
  await expect(deliverFeishuApp(batch, { receiveId: 'oc_ok' }, { ...ctx, attempt: 6 })).resolves.toMatchObject({ ok: true });
  const requests = calls.filter(call => call.url.includes('/im/v1/messages')).map(call => JSON.parse(String(call.init.body)));
  expect(requests.map(req => req.msg_type)).toEqual(['text', 'text', 'file', 'file']);
  expect(requests[0].uuid).toBe(requests[1].uuid);
  expect(requests[2].uuid).toBe(requests[3].uuid);
  expect(requests[0].uuid).not.toBe(requests[2].uuid);
});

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

it('长中文、转义字符及链接按完整 HTTP 字节预算分片，富文本保留页码', async () => {
  stubFetch(url => ({ status: 200, json: url.includes('tenant_access_token') ? { code: 0, tenant_access_token: 't' } : { code: 0 } }));
  const markdown = ('中文🙂\\"\n').repeat(9000);
  for (const msgType of ['card', 'post'] as const) {
    calls = [];
    const result = await deliverFeishuApp(batchOf([{
      id: 'm1', source: 'agent', type: 'reply', received_at: new Date(0).toISOString(),
      content: { markdown, url: 'https://example.test/' + '中文'.repeat(1500), feishu: { mentions: Array(60).fill('ou_test') } },
    }]), { receiveId: 'oc_1', msgType }, deliveryCtx);
    expect(result.ok).toBe(true);
    const requests = calls.filter(call => call.url.includes('/im/v1/messages'));
    expect(requests.length).toBeGreaterThan(1);
    for (const request of requests) {
      expect(Buffer.byteLength(String(request.init.body))).toBeLessThanOrEqual(30000);
      expect(String(request.init.body)).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i);
      if (msgType === 'post') expect(JSON.parse(JSON.parse(String(request.init.body)).content).zh_cn.content[0][0].text).toMatch(/^第 \d+\/\d+ 段$/);
    }
  }
});
it('无法分片的单条元数据隔离后，同批合法消息继续发送', async () => {
  stubFetch(url => ({ status: 200, json: url.includes('tenant_access_token') ? { code: 0, tenant_access_token: 't' } : { code: 0 } }));
  const held: string[][] = [];
  const result = await deliverFeishuApp(batchOf([
    { id: 'invalid', source: 'agent', type: 'reply', content: { text: 'x', url: 'https://example.test/' + '中文'.repeat(15000) }, received_at: new Date(0).toISOString() },
    { id: 'valid', source: 'agent', type: 'reply', content: { text: 'valid content' }, received_at: new Date(0).toISOString() },
  ]), { receiveId: 'oc_1', msgType: 'post' }, { ...deliveryCtx, isolate: async ids => { held.push(ids); } });
  expect(result.ok).toBe(true);
  expect(held).toEqual([['invalid']]);
  expect(sentCards()).toHaveLength(1);
  expect(JSON.stringify(sentCards())).toContain('valid content');
});

it('隔离的内核错误允许重投，重试成功后只发送合法消息', async () => {
  stubFetch(url => ({ status: 200, json: url.includes('tenant_access_token') ? { code: 0, tenant_access_token: 't' } : { code: 0 } }));
  const received_at = new Date(0).toISOString();
  const batch = batchOf([
    { id: 'invalid', source: 'agent', type: 'reply', content: { feishu: 'invalid' }, received_at },
    { id: 'valid', source: 'agent', type: 'reply', content: 'valid content', received_at },
  ]);
  const isolate = vi.fn<NonNullable<DeliveryContext['isolate']>>().mockRejectedValueOnce(new Error('stale_lease')).mockResolvedValue(undefined);
  const send = () => deliverFeishuApp(batch, { receiveId: 'oc_1', msgType: 'post' }, { ...deliveryCtx, isolate });
  await expect(send()).resolves.toEqual({ ok: false, retryable: true, error: 'stale_lease' });
  expect(calls).toHaveLength(0);
  await expect(send()).resolves.toMatchObject({ ok: true });
  expect(isolate.mock.calls.map(([ids]) => ids)).toEqual([['invalid'], ['invalid']]);
  expect(sentCards()).toHaveLength(1);
  expect(JSON.stringify(sentCards())).toContain('valid content');
});
