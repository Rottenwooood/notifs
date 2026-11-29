import { createHash } from 'node:crypto';
import type {
  DeliveryAdapter,
  DeliveryContext,
  MessageBatch,
  AdapterMessage,
  SendContext,
  SendResult,
} from '@notify-hub/contracts';
import { clip, renderBatch, renderMessage } from './render.ts';
import { messageReply, resolveReplySecret } from './reply.ts';
import { verifyFeishuReply } from './feishu-reply.ts';
import { openBatchState } from './batch-state.ts';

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
  receiveId?: string;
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
  replyPolicy?: 'disabled' | 'thread_only' | 'dynamic';
  replySecretEnv?: string;
}

interface CachedToken {
  token: string;
  expiresAt: number;
}
const tokenCache = new Map<string, CachedToken>();

const DEFAULT_MAX_CARD_CHARS = 6_000;

class FeishuInputError extends Error {}

function domainOf(c: FeishuAppConfig): string {
  return (c.domain ?? 'https://open.feishu.cn').replace(/\/+$/, '');
}

function appCredentials(c: FeishuAppConfig, ctx: Pick<SendContext, 'resolveSecret'>) {
  const appIdName = c.appIdSecret ?? 'FEISHU_APP_ID';
  const secretName = c.appSecretSecret ?? 'FEISHU_APP_SECRET';
  const appId = ctx.resolveSecret(appIdName);
  const appSecret = ctx.resolveSecret(secretName);
  if (!appId || !appSecret) {
    throw new FeishuInputError(`缺少凭据：服务环境里没有 ${appIdName} / ${secretName}`);
  }
  return { appId, appSecret };
}

/** 换取（并缓存）tenant_access_token。 */
async function tenantToken(c: FeishuAppConfig, ctx: SendContext): Promise<string> {
  const { appId, appSecret } = appCredentials(c, ctx);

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
  const seconds = json.expire ?? 7200;
  const ttlMs = Math.max(0, seconds - Math.min(300, seconds / 2)) * 1000;
  tokenCache.set(key, { token: json.tenant_access_token, expiresAt: ctx.now.getTime() + ttlMs });
  return json.tenant_access_token;
}

function textContent(msg: AdapterMessage): string {
  const text = [msg.title, msg.body, msg.url].filter(Boolean).join('\n');
  return JSON.stringify({ text: clip(text) });
}

/** 一条投递在卡片里的一个分节：小标题 + 正文（markdown）+ 可选链接按钮。 */
interface CardSection {
  title?: string;
  markdown: string;
  url?: string;
  extra?: RichFields;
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
    return { one, explicitTitle, extra: richFields(raw?.feishu) };
  });

  const severity = rendered.reduce<Severity>(
    (highest, { one }) => SEVERITY_ORDER[one.severity] > SEVERITY_ORDER[highest] ? one.severity : highest,
    'info',
  );

  const sections: CardSection[] = rendered.map(({ one, extra }) => ({
    // 单条消息的显式标题已经进 header，不再在正文里重复一次。
    ...(rendered.length > 1 ? { title: one.title } : {}),
    markdown: one.markdown ?? one.body,
    ...(one.url ? { url: one.url } : {}),
    extra,
  }));

  const title = rendered.length > 1
    ? `${rendered.length} 条消息`
    : rendered[0] && (rendered[0].explicitTitle || severity !== 'info') ? rendered[0].one.title : undefined;

  return { sections, severity, title };
}

/** 按行边界切分长文本；单行自身超限时硬切，保证每片不超过 limit。 */
function splitText(text: string, limit: number): string[] {
  const points = Array.from(text);
  if (points.length <= limit) return [text];
  const parts: string[] = [];
  for (let begin = 0; begin < points.length;) {
    let end = Math.min(begin + limit, points.length);
    if (end < points.length) {
      const newline = points.lastIndexOf('\n', end - 1);
      if (newline >= begin) end = newline + 1;
    }
    parts.push(points.slice(begin, end).join(''));
    begin = end;
  }
  return parts;
}

/** 把分节打包成若干张卡片；单节过长时在节内切分，继页保留原小标题。 */
function packCards(sections: CardSection[], limit: number): CardSection[][] {
  const cards: CardSection[][] = [];
  let current: CardSection[] = [];
  let used = 0;
  const push = () => { if (current.length) { cards.push(current); current = []; used = 0; } };

  for (const section of sections) {
    const pieces = splitText(section.markdown, Math.max(1, limit - (section.title?.length ?? 0) - 3));
    pieces.forEach((markdown, index) => {
      const piece: CardSection = {
        ...(section.title ? { title: index === 0 ? section.title : `${section.title}（续）` } : {}),
        markdown,
        ...(index === pieces.length - 1 && section.url ? { url: section.url } : {}),
        ...(index === 0 && section.extra ? { extra: section.extra } : {}),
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
    if (section.extra?.mentions.length) {
      elements.push({ tag: 'markdown', content: section.extra.mentions.map(id => `<at id=${id}></at>`).join(' ') });
    }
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

interface RichFields {
  mentions: string[];
  images: string[];
  files: string[];
}

function richFields(value: unknown): RichFields {
  const raw = recordOf(value);
  if (value !== undefined && !raw) throw new FeishuInputError('content.feishu 必须为对象');
  function keys(field: keyof RichFields, pattern: RegExp): string[] {
    const list = raw?.[field] ?? [];
    if (!Array.isArray(list) || list.some(item => typeof item !== 'string' || !pattern.test(item))) {
      throw new FeishuInputError(`content.feishu.${field} 包含不能发送的飞书标识`);
    }
    return list;
  }
  return {
    mentions: keys('mentions', /^(?:all|[a-zA-Z0-9_-]{1,128})$/),
    images: keys('images', /^img_[a-zA-Z0-9_-]{1,128}$/),
    files: keys('files', /^file_[a-zA-Z0-9_-]{1,128}$/),
  };
}

interface Target {
  path: string;
  addressing: { receive_id: string } | { reply_in_thread?: true };
}

interface Request {
  path: string;
  body: { msg_type: string; content: string; uuid: string };
}

function targetFor(c: FeishuAppConfig, endpoint: string, content: MessageBatch['messages'][number]['content'], appId: string, secret: string): Target {
  const raw = messageReply(content);
  const policy = c.replyPolicy ?? 'thread_only';
  const receiveType = c.receiveIdType ?? 'chat_id';
  const prefix = '/open-apis/im/v1/messages';
  if (raw === undefined || policy === 'disabled') {
    if (!c.receiveId) throw new FeishuInputError('消息缺少回复句柄且目标未配置 receiveId');
    return { path: `${prefix}?receive_id_type=${receiveType}`, addressing: { receive_id: c.receiveId } };
  }
  const reply = verifyFeishuReply(raw, secret);
  if (!reply || reply.endpoint !== endpoint || reply.target.app_id !== appId) {
    throw new FeishuInputError('飞书回复句柄无效或与目标、应用不符');
  }
  if (policy === 'thread_only' && (receiveType !== 'chat_id' || c.receiveId !== reply.target.chat_id)) {
    throw new FeishuInputError('飞书回复超出目标允许的会话');
  }
  return { path: `${prefix}/${encodeURIComponent(reply.target.message_id)}/reply`, addressing: reply.target.chat_type === 'topic' ? { reply_in_thread: true } : {} };
}

function postContent(sections: CardSection[], title?: string, page?: { index: number; total: number }): string {
  const content = sections.flatMap(section => {
    const lines: Record<string, string>[][] = [];
    if (section.title) lines.push([{ tag: 'text', text: clip(section.title) }]);
    if (section.markdown) lines.push([{ tag: 'md', text: section.markdown }]);
    if (section.url) lines.push([{ tag: 'a', text: section.url, href: section.url }]);
    if (section.extra?.mentions.length) lines.push(section.extra.mentions.map(user_id => ({ tag: 'at', user_id })));
    for (const image_key of section.extra?.images ?? []) lines.push([{ tag: 'img', image_key }]);
    return lines;
  });
  if (page) content.unshift([{ tag: 'text', text: `第 ${page.index}/${page.total} 段` }]);
  return JSON.stringify({ zh_cn: { ...(title ? { title: clip(title) } : {}), content } });
}

async function requestsFor(batch: MessageBatch, c: FeishuAppConfig, ctx: DeliveryContext): Promise<Request[]> {
  const { appId } = appCredentials(c, ctx);
  const secret = resolveReplySecret(ctx.resolveSecret, c.replySecretEnv);
  if (!secret && c.replyPolicy !== 'disabled' && batch.messages.some(message => messageReply(message.content) !== undefined)) {
    throw new FeishuInputError('飞书回复需要配置 ' + (c.replySecretEnv ?? 'NOTIFS_REPLY_SECRET'));
  }
  const groups = new Map<string, { target: Target; messages: MessageBatch['messages'] }>();
  for (const message of batch.messages) {
    let target: Target;
    try {
      target = targetFor(c, ctx.endpoint, message.content, appId, secret ?? '');
      richFields(recordOf(message.content)?.feishu);
      requestsForGroup({ ...batch, messages: [message] }, c, target);
    } catch (error) {
      if (!(error instanceof FeishuInputError) || !ctx.isolate) throw error;
      await ctx.isolate([message.id], error.message);
      continue;
    }
    const group = groups.get(target.path);
    if (group) group.messages.push(message);
    else groups.set(target.path, { target, messages: [message] });
  }
  return [...groups.values()].flatMap(({ target, messages }) => requestsForGroup({ ...batch, messages }, c, target));
}

function requestsForGroup(group: MessageBatch, c: FeishuAppConfig, target: Target): Request[] {
  const batch = group;
  const { sections, severity, title } = sectionsOf(group);
  const requests: Request[] = [];
  const append = (msg_type: string, content: string) => {
    const uuid = createHash('sha256').update(JSON.stringify([batch.id, target, requests.length, msg_type, content])).digest('hex').slice(0, 48);
    const body = { ...target.addressing, msg_type, content, uuid };
    if (Buffer.byteLength(JSON.stringify(body)) > (msg_type === 'interactive' || msg_type === 'post' ? 30_000 : 150_000)) {
      throw new FeishuInputError('飞书消息请求超出大小限制');
    }
    requests.push({ path: target.path, body });
  };
  if (c.msgType === 'card' || c.msgType === 'post') {
    const limit = c.maxCardChars ?? DEFAULT_MAX_CARD_CHARS;
    for (const section of sections) {
      const fixedContent = c.msgType === 'card'
        ? JSON.stringify(buildCard([{ ...section, markdown: '' }], { title, severity }))
        : postContent([{ ...section, markdown: '' }], title);
      if (Buffer.byteLength(JSON.stringify({ ...target.addressing, msg_type: c.msgType, content: fixedContent, uuid: '0'.repeat(48) })) > 29_000) {
        throw new FeishuInputError('飞书固定标题、链接或媒体元数据超出单片限制');
      }
    }
    let parts = packCards(sections, Math.min(limit, 6000));
    const contentFor = (portion: CardSection[], index: number) => {
      const page = parts.length > 1 ? { index: index + 1, total: parts.length } : undefined;
      return c.msgType === 'card'
        ? JSON.stringify(buildCard(portion, { title, severity, page }))
        : postContent(portion, title, page);
    };
    // Measure the full, double-encoded HTTP body. Recheck every page when totals change.
    for (let index = 0; index < parts.length;) {
      const body = { ...target.addressing, msg_type: c.msgType === 'card' ? 'interactive' : 'post', content: contentFor(parts[index]!, index), uuid: '0'.repeat(48) };
      if (Buffer.byteLength(JSON.stringify(body)) <= 30_000) { index++; continue; }
      const portion = parts[index]!;
      let split: CardSection[][];
      if (portion.length > 1) {
        const half = Math.ceil(portion.length / 2);
        split = [portion.slice(0, half), portion.slice(half)];
      } else {
        const section = portion[0]!;
        const points = Array.from(section.markdown);
        if (points.length < 2) throw new FeishuInputError('飞书固定标题、链接或媒体元数据超出单片限制');
        const half = Math.ceil(points.length / 2);
        split = [
          [{ ...section, markdown: points.slice(0, half).join(''), url: undefined }],
          [{ ...section, markdown: points.slice(half).join(''), extra: undefined }],
        ];
      }
      parts.splice(index, 1, ...split);
      index = 0;
    }
    for (const [index] of parts.entries()) append(c.msgType === 'card' ? 'interactive' : 'post', contentFor(parts[index]!, index));
  } else {
    const rendered = renderBatch(group);
    const mentions = sections.flatMap(section => section.extra?.mentions ?? [])
      .map(id => `<at user_id="${id}"></at>`).join(' ');
    append('text', textContent({ ...rendered, body: [rendered.body, mentions].filter(Boolean).join('\n') }));
  }
  for (const section of sections) {
    if (c.msgType !== 'post') {
      for (const image_key of section.extra?.images ?? []) append('image', JSON.stringify({ image_key }));
    }
    for (const file_key of section.extra?.files ?? []) append('file', JSON.stringify({ file_key }));
  }
  return requests;
}

async function sendRequest(c: FeishuAppConfig, ctx: SendContext, request: Request): Promise<SendResult> {
  try {
    for (const refresh of [false, true]) {
      const token = await tenantToken(c, ctx);
      const timeout = AbortSignal.timeout(10_000);
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
      const res = await fetch(domainOf(c) + request.path, {
        method: 'POST', signal, redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify(request.body),
      });
      const json = res.ok || res.status === 401
        ? await res.json().catch(() => null) as { code?: number; data?: { message_id?: string } } | null
        : null;
      if (res.ok && json?.code === 0) return { ok: true, providerId: json.data?.message_id };
      if (res.status === 401 || [99991661, 99991668].includes(json?.code ?? 0)) {
        if (refresh) return { ok: false, retryable: false, error: '飞书凭据刷新后仍被拒绝' };
        const key = `${domainOf(c)}|${ctx.resolveSecret(c.appIdSecret ?? 'FEISHU_APP_ID')}`;
        if (tokenCache.get(key)?.token === token) tokenCache.delete(key);
        continue;
      }
      const retryable = res.status >= 500 || res.status === 429 || json?.code === 9499 || (res.ok && !json);
      return { ok: false, retryable, error: json?.code === undefined ? `飞书 HTTP ${res.status}` : `飞书返回 code=${json.code}` };
    }
  } catch (err) {
    return { ok: false, retryable: true, error: `飞书请求失败：${(err as Error).message}` };
  }
  return { ok: false, retryable: false, error: '飞书凭据不可用' };
}

export async function deliverFeishuApp(batch: MessageBatch, c: FeishuAppConfig, ctx: DeliveryContext): Promise<SendResult> {
  let requests: Request[];
  try { requests = await requestsFor(batch, c, ctx); }
  catch (error) {
    return { ok: false, retryable: !(error instanceof FeishuInputError), error: error instanceof Error ? error.message : String(error) };
  }

  const progress = await openBatchState(ctx.state, batch.id);
  const sendCtx = {
    endpoint: ctx.endpoint, deliveryId: ctx.batchId, idempotencyKey: ctx.batchId, attempt: ctx.attempt,
    now: ctx.now, signal: ctx.signal, resolveSecret: ctx.resolveSecret,
  };
  let providerId: string | undefined;
  for (const request of requests) {
    const { uuid } = request.body;
    if (await progress.read(uuid) === true) continue;
    const result = await sendRequest(c, sendCtx, request);
    if (!result.ok) return result;
    providerId = result.providerId;
    await progress.write(uuid, true);
  }
  return { ok: true, providerId };
}

export const feishuAppDelivery: DeliveryAdapter = {
  kind: 'feishu-app',
  validateConfig(cfg) {
    const c = cfg as Partial<FeishuAppConfig> | null;
    if (!c || ((!c.receiveId && c.replyPolicy !== 'dynamic') || (c.receiveId !== undefined && (typeof c.receiveId !== 'string' || !c.receiveId.trim())))) {
      return { ok: false, error: '静态目标需要 receiveId（群用 chat_id，单聊用 open_id/email 等）' };
    }
    if (c.receiveIdType !== undefined && !['chat_id', 'open_id', 'user_id', 'union_id', 'email'].includes(c.receiveIdType)) {
      return { ok: false, error: '无效的 receiveIdType' };
    }
    if (c.replyPolicy !== undefined && !['disabled', 'thread_only', 'dynamic'].includes(c.replyPolicy)) {
      return { ok: false, error: 'replyPolicy 取 disabled / thread_only / dynamic' };
    }
    if (c.msgType !== undefined && !['text', 'post', 'card'].includes(c.msgType)) {
      return { ok: false, error: 'msgType 取 text / post / card' };
    }
    if (c.maxCardChars !== undefined && (!Number.isInteger(c.maxCardChars) || c.maxCardChars < 500 || c.maxCardChars > 20000)) {
      return { ok: false, error: 'maxCardChars 取 500 到 20000 的整数' };
    }
    return { ok: true };
  },
  deliver: (batch, config, context) => deliverFeishuApp(batch, config as FeishuAppConfig, context),
};
