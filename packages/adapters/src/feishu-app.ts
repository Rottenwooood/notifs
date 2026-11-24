import type {
  DeliveryAdapter,
  DeliveryContext,
  MessageBatch,
  OutboundAdapter,
  AdapterMessage,
  SendContext,
  SendResult,
} from '@notify-hub/contracts';
import { clip, renderBatch, renderMessage } from './render.ts';

/**
 * 飞书**应用机器人**（开放平台应用，非群自定义机器人）。
 *
 * 与 `feishu`（群自定义机器人 webhook）的区别：
 * - `feishu`     = 群里加一个"自定义机器人"，拿 webhook 地址，只能往那个群发；
 * - `feishu-app` = 用开放平台应用换 tenant_access_token，可往任意会话/用户发。
 *
 * 三种消息形态：text（纯文本）、post（富文本）、card（交互卡片）。
 * card 用 `lark_md` 渲染正文，多消息批次按消息分节，超长正文分片而不是截断。
 */
export interface FeishuAppConfig {
  /** 目标 id：群用 chat_id，单聊可用 open_id / user_id / email */
  receiveId: string;
  /** chat_id（默认）| open_id | user_id | union_id | email */
  receiveIdType?: 'chat_id' | 'open_id' | 'user_id' | 'union_id' | 'email';
  /** 凭据在服务环境里的名字，默认 FEISHU_APP_ID / FEISHU_APP_SECRET */
  appIdSecret?: string;
  appSecretSecret?: string;
  /** text（默认）| post（富文本）| card（交互卡片） */
  msgType?: 'text' | 'post' | 'card';
  /** card 单张正文的字符上限，超出则顺序分片；默认 6000 */
  maxCardChars?: number;
  /** open.feishu.cn（默认）或 open.larksuite.com */
  domain?: string;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}
const tokenCache = new Map<string, CachedToken>();

const DEFAULT_MAX_CARD_CHARS = 6_000;

function domainOf(c: FeishuAppConfig): string {
  return (c.domain ?? 'https://open.feishu.cn').replace(/\/+$/, '');
}

/** 换取（并缓存）tenant_access_token。 */
async function tenantToken(c: FeishuAppConfig, ctx: SendContext): Promise<string> {
  const appIdName = c.appIdSecret ?? 'FEISHU_APP_ID';
  const secretName = c.appSecretSecret ?? 'FEISHU_APP_SECRET';
  const appId = ctx.resolveSecret(appIdName);
  const appSecret = ctx.resolveSecret(secretName);
  if (!appId || !appSecret) {
    throw new Error(`缺少凭据：服务环境里没有 ${appIdName} / ${secretName}`);
  }

  // 同一 appId 在不同 domain 上是不同凭据，缓存必须带 domain。
  const key = `${domainOf(c)}|${appId}`;
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > ctx.now.getTime()) return cached.token;

  const signal = ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);
  const res = await fetch(`${domainOf(c)}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const json = (await res.json()) as {
    code?: number;
    msg?: string;
    tenant_access_token?: string;
    expire?: number;
  };
  if (json.code !== 0 || !json.tenant_access_token) {
    throw new Error(`换取 tenant_access_token 失败: code=${json.code} ${json.msg ?? ''}`);
  }
  // 提前 5 分钟过期，避免边界
  const ttlMs = Math.max(60, (json.expire ?? 7200) - 300) * 1000;
  tokenCache.set(key, { token: json.tenant_access_token, expiresAt: ctx.now.getTime() + ttlMs });
  return json.tenant_access_token;
}

function buildContent(msg: AdapterMessage, c: FeishuAppConfig): string {
  if (c.msgType === 'post') {
    const lines: unknown[][] = [[{ tag: 'text', text: clip(msg.body) }]];
    if (msg.url) lines.push([{ tag: 'a', text: msg.url, href: msg.url }]);
    return JSON.stringify({ zh_cn: { title: clip(msg.title), content: lines } });
  }
  const text = [msg.title, msg.body, msg.url].filter(Boolean).join('\n');
  return JSON.stringify({ text: clip(text) });
}

/** 一条投递在卡片里的一个分节：小标题 + 正文（markdown）+ 可选链接按钮。 */
interface CardSection {
  title?: string;
  markdown: string;
  url?: string;
}

type Severity = 'info' | 'warn' | 'critical';

const HEADER_TEMPLATE: Record<Severity, string> = { info: 'blue', warn: 'orange', critical: 'red' };
const SEVERITY_ORDER: Record<Severity, number> = { info: 0, warn: 1, critical: 2 };

function recordOf(content: unknown): Record<string, unknown> | null {
  return content !== null && typeof content === 'object' && !Array.isArray(content)
    ? content as Record<string, unknown>
    : null;
}

/**
 * 批次 → 卡片分节。一条消息一节，`markdown` 优先于 `body`，
 * `url` 保留为该节自己的按钮；多消息时不再压平成一段字符串。
 */
function sectionsOf(batch: MessageBatch): { sections: CardSection[]; severity: Severity; title?: string } {
  const rendered = batch.messages.map((message) => {
    const one = renderMessage(message);
    const raw = recordOf(message.content);
    const explicitTitle = typeof raw?.title === 'string' && raw.title.trim() !== '';
    return { one, explicitTitle };
  });

  const severity = rendered.reduce<Severity>(
    (highest, { one }) => SEVERITY_ORDER[one.severity] > SEVERITY_ORDER[highest] ? one.severity : highest,
    'info',
  );

  const sections: CardSection[] = rendered.map(({ one, explicitTitle }) => ({
    // 单条消息的显式标题已经进 header，不再在正文里重复一次。
    ...(rendered.length > 1 ? { title: one.title } : {}),
    markdown: one.markdown ?? one.body,
    ...(one.url ? { url: one.url } : {}),
  }));

  const title = rendered.length > 1
    ? `${rendered.length} 条消息`
    : rendered[0]?.explicitTitle ? rendered[0].one.title : undefined;

  return { sections, severity, title };
}

/** 按行边界切分长文本；单行自身超限时硬切，保证每片不超过 limit。 */
function splitText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let current = '';
  for (const line of text.split('\n')) {
    const piece = line.length > limit ? line : `${line}\n`;
    if (piece.length > limit && !current) {
      for (let i = 0; i < line.length; i += limit) parts.push(line.slice(i, i + limit));
      continue;
    }
    if (current.length + piece.length > limit) {
      if (current) parts.push(current.trimEnd());
      current = '';
      if (line.length > limit) {
        for (let i = 0; i < line.length; i += limit) parts.push(line.slice(i, i + limit));
        continue;
      }
    }
    current += piece;
  }
  if (current.trim()) parts.push(current.trimEnd());
  return parts.length ? parts : [text.slice(0, limit)];
}

/** 把分节打包成若干张卡片；单节过长时在节内切分，继页保留原小标题。 */
function packCards(sections: CardSection[], limit: number): CardSection[][] {
  const cards: CardSection[][] = [];
  let current: CardSection[] = [];
  let used = 0;
  const push = () => { if (current.length) { cards.push(current); current = []; used = 0; } };

  for (const section of sections) {
    const pieces = splitText(section.markdown, limit);
    pieces.forEach((markdown, index) => {
      const piece: CardSection = {
        ...(section.title ? { title: index === 0 ? section.title : `${section.title}（续）` } : {}),
        markdown,
        ...(index === pieces.length - 1 && section.url ? { url: section.url } : {}),
      };
      const size = markdown.length + (piece.title?.length ?? 0);
      if (used + size > limit) push();
      current.push(piece);
      used += size;
    });
  }
  push();
  return cards.length ? cards : [[{ markdown: '' }]];
}

function buildCard(
  sections: CardSection[],
  options: { title?: string; severity: Severity; page?: { index: number; total: number } },
): Record<string, unknown> {
  // 2.0 卡片：markdown 元素支持标题、代码块、列表，1.0 的 lark_md 只支持行内标记。
  // 注意 2.0 的 content 在消息回读接口里会被替换成"请升级客户端"的占位表示，
  // 这是表示层差异，不影响客户端渲染。
  const elements: unknown[] = [];
  if (options.page) {
    elements.push({ tag: 'markdown', content: `第 ${options.page.index}/${options.page.total} 段` });
  }
  sections.forEach((section, index) => {
    if (index > 0) elements.push({ tag: 'hr' });
    if (section.title) elements.push({ tag: 'markdown', content: `**${section.title}**` });
    if (section.markdown) elements.push({ tag: 'markdown', content: section.markdown });
    if (section.url) {
      elements.push({ tag: 'button', text: { tag: 'plain_text', content: '打开链接' }, type: 'default', url: section.url });
    }
  });

  // 2A：没有显式标题且只是 info 时不加彩色标题栏，保持像一条普通对话。
  const header = options.title
    ? { title: { tag: 'plain_text', content: clip(options.title) }, template: HEADER_TEMPLATE[options.severity] }
    : undefined;

  return {
    schema: '2.0',
    config: { update_multi: true, wide_screen_mode: true },
    ...(header ? { header } : {}),
    body: { elements },
  };
}

/** 单次发送；返回飞书 code 与 retryable 判定。 */
async function sendOnce(
  c: FeishuAppConfig,
  ctx: SendContext,
  msgType: string,
  content: string,
): Promise<SendResult> {
  try {
    const token = await tenantToken(c, ctx);
    const type = c.receiveIdType ?? 'chat_id';
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);
    const res = await fetch(
      `${domainOf(c)}/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(type)}`,
      {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ receive_id: c.receiveId, msg_type: msgType, content }),
      },
    );
    if (!res.ok) {
      const retryable = res.status >= 500 || res.status === 429;
      return { ok: false, retryable, error: `HTTP ${res.status}` };
    }
    const json = (await res.json()) as { code?: number; msg?: string; data?: { message_id?: string } };
    if (json.code === 0) return { ok: true, providerId: json.data?.message_id ?? 'feishu-app' };
    // token 失效类错误先清缓存，只允许重试一次换取新 token；其余按限流/权限分类。
    if ([99991661, 99991668].includes(json.code ?? 0)) {
      tokenCache.delete(`${domainOf(c)}|${ctx.resolveSecret(c.appIdSecret ?? 'FEISHU_APP_ID')}`);
      return { ok: false, retryable: ctx.attempt < 2, error: `飞书凭据失效 code=${json.code}: ${json.msg ?? ''}` };
    }
    // 9499 限流可重试；权限被拒等不可重试
    const retryable = json.code === 9499;
    return { ok: false, retryable, error: `飞书返回 code=${json.code}: ${json.msg ?? ''}` };
  } catch (err) {
    return { ok: false, retryable: true, error: `网络错误: ${(err as Error).message}` };
  }
}

/** 批次投递：card 走卡片分片，text/post 保持单条合并语义。 */
export async function deliverFeishuApp(
  batch: MessageBatch,
  config: FeishuAppConfig,
  ctx: DeliveryContext,
): Promise<SendResult> {
  const sendCtx: SendContext = {
    endpoint: ctx.endpoint,
    deliveryId: ctx.batchId,
    attempt: ctx.attempt,
    idempotencyKey: ctx.batchId,
    now: ctx.now,
    signal: ctx.signal,
    resolveSecret: ctx.resolveSecret,
  };

  if ((config.msgType ?? 'text') !== 'card') {
    return feishuAppAdapter.send(renderBatch(batch), config, sendCtx);
  }

  const { sections, severity, title } = sectionsOf(batch);
  const limit = config.maxCardChars ?? DEFAULT_MAX_CARD_CHARS;
  const cards = packCards(sections, limit);

  let sent = 0;
  for (const [index, cardSections] of cards.entries()) {
    const card = buildCard(cardSections, {
      title,
      severity,
      ...(cards.length > 1 ? { page: { index: index + 1, total: cards.length } } : {}),
    });
    const result = await sendOnce(config, sendCtx, 'interactive', JSON.stringify(card));
    if (!result.ok) {
      // 已经发出部分卡片后再重试会重复，明确记为不可重试。
      if (sent > 0) {
        return { ok: false, retryable: false, error: `第 ${index + 1}/${cards.length} 张失败（前 ${sent} 张已发送）: ${result.error}` };
      }
      return result;
    }
    sent += 1;
  }
  return { ok: true, providerId: `feishu-app:${cards.length}` };
}

export const feishuAppAdapter: OutboundAdapter = {
  kind: 'feishu-app',
  validateConfig(cfg) {
    const c = cfg as Partial<FeishuAppConfig> | null;
    if (!c || typeof c.receiveId !== 'string' || !c.receiveId.trim()) {
      return { ok: false, error: 'receiveId 必填（群用 chat_id，单聊用 open_id/email 等）' };
    }
    if (c.msgType !== undefined && !['text', 'post', 'card'].includes(c.msgType)) {
      return { ok: false, error: 'msgType 取 text / post / card' };
    }
    if (c.maxCardChars !== undefined && (!Number.isInteger(c.maxCardChars) || c.maxCardChars < 500 || c.maxCardChars > 20000)) {
      return { ok: false, error: 'maxCardChars 取 500 到 20000 的整数' };
    }
    return { ok: true };
  },
  async send(msg: AdapterMessage, cfg: unknown, ctx: SendContext): Promise<SendResult> {
    const c = cfg as FeishuAppConfig;
    return sendOnce(c, ctx, c.msgType === 'post' ? 'post' : 'text', buildContent(msg, c));
  },
};

/** 批次适配器：card 形态需要看到整批消息，不能再经过 renderBatch 压平。 */
export const feishuAppDelivery: DeliveryAdapter = {
  kind: 'feishu-app',
  validateConfig: feishuAppAdapter.validateConfig,
  deliver: (batch, config, context) => deliverFeishuApp(batch, config as FeishuAppConfig, context),
};
