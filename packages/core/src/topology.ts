import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  MessagingError, TopologyBlueprintSchema, type TopologyApplyInput, type EndpointSpec, type Json, type SubscriptionSpec, type TopologyBlueprint, type TopologyResult,
} from '@notify-hub/contracts';
import type { MessageStore } from '@notify-hub/store';
import { validateDelivery } from '@notify-hub/adapters';

export function validateEndpoint(spec: EndpointSpec): void {
  const valid = validateDelivery(spec.delivery.kind, spec.delivery.config);
  if (!valid.ok) throw new MessagingError('invalid_delivery', valid.error);
}

export function validateSubscription(spec: SubscriptionSpec): void {
  for (const rule of spec.all) {
    if (rule.op === 'exists' && typeof rule.value !== 'boolean') throw new MessagingError('invalid_input', 'exists 条件要求布尔值');
    if (rule.op === 'in' && !Array.isArray(rule.value)) throw new MessagingError('invalid_input', 'in 条件要求数组');
    if (['gt', 'lt'].includes(rule.op) && typeof rule.value !== 'number') throw new MessagingError('invalid_input', '数值比较要求数字');
    if ((rule.op === 'prefix' || rule.op === 'contains') && (typeof rule.value !== 'string' || !rule.value.length)) {
      throw new MessagingError('invalid_input', `${rule.op} 条件要求非空字符串`);
    }
  }
}

// Known portable fields. Other config values become variables even if their names look harmless.
const portable = new Map<string, Set<string>>(Object.entries({
  local: ['prefix', 'logOnly'],
  stream: [],
  webhook: [],
  opencode: ['session', 'session_mode', 'session_key', 'session_key_scope', 'delivery', 'resume', 'user_prompt', 'headers_env', 'reply_secret_env'],
  codex: ['thread', 'session_mode', 'session_key', 'session_key_scope', 'delivery', 'cwd', 'user_prompt', 'reply_secret_env'],
  feishu: ['msgType', 'mentions'],
  'feishu-app': ['receiveId', 'receiveIdType', 'msgType', 'maxCardChars', 'replyPolicy', 'replySecretEnv', 'appIdSecret', 'appSecretSecret'],
  bark: ['group', 'sound', 'level'],
  ntfy: ['priority', 'tags'],
  wecom: ['msgtype', 'mentionedList'],
}).map(([kind, fields]) => [kind, new Set(fields)]));

export function exportTopology(storage: MessageStore, prefix?: string): TopologyBlueprint {
  const vars = new Set<string>();
  const endpointScope = storage.endpoints().filter(endpoint => !prefix || endpoint.name.startsWith(prefix));
  const names = new Set(endpointScope.map(endpoint => endpoint.name));
  const subscriptions = storage.subscriptions().filter(spec => names.has(spec.endpoint));
  const involved = new Set([...endpointScope.map(endpoint => endpoint.owner), ...subscriptions.map(spec => spec.source)]);
  const identities = storage.identities().filter(identity => !prefix || involved.has(identity.name))
    .map(({ name, manager, enabled }) => ({ name, manager, enabled }));
  const secret = (scope: string, field: string) => {
    const label = (scope + '_' + field).toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 78);
    const hash = createHash('sha256').update(JSON.stringify([scope, field])).digest('hex').slice(0, 12).toUpperCase();
    const variable = `NOTIFS_${label}_${hash}`;
    vars.add(variable);
    return '${' + variable + '}';
  };
  const endpoints = endpointScope.map(endpoint => {
    const { kind, config } = endpoint.delivery;
    const safe = portable.get(kind);
    // Plain origins in host configuration carry no URL credentials, query values or path capabilities.
    const portableValue = (field: string, value: Json) => {
      if (safe?.has(field) && (value === null || typeof value !== 'object' || (Array.isArray(value) && value.every(item => typeof item === 'string')))) return value;
      if (((kind === 'opencode' && field === 'url') || (kind === 'feishu-app' && field === 'domain')) && typeof value === 'string') {
        try {
          const url = new URL(value);
          if (value === url.origin || value === url.origin + '/') return value;
        } catch { /* variable below */ }
      }
      return secret(endpoint.name, field);
    };
    return { ...endpoint, delivery: { kind, config: Object.fromEntries(Object.entries(config).map(([field, value]) => [field, portableValue(field, value)])) } };
  });
  return { version: 1, vars: [...vars].sort(), identities, endpoints, subscriptions };
}

function substitute(value: Json, values: Record<string, Json>, declared: Set<string>, used: Set<string>, path: string[] = []): Json {
  if (path.length === 5 && path[0] === 'subscriptions' && path[2] === 'all' && path[4] === 'value') return value;
  if (typeof value === 'string') {
    const matches = [...value.matchAll(/\$\{([A-Z_][A-Z0-9_]{0,127})\}/g)];
    if (matches.length === 0) return value;
    const get = (key: string) => {
      if (!declared.has(key)) throw new MessagingError('invalid_input', `拓扑变量 ${key} 未声明`);
      used.add(key);
      if (!Object.hasOwn(values, key)) throw new MessagingError('invalid_input', `拓扑变量 ${key} 未赋值`);
      return values[key]!;
    };
    if (matches.length === 1 && matches[0]![0] === value) return get(matches[0]![1]!);
    return value.replace(/\$\{([A-Z_][A-Z0-9_]{0,127})\}/g, (_match, key: string) => {
      const resolved = get(key);
      if (typeof resolved !== 'string') throw new MessagingError('invalid_input', `插入字符串的拓扑变量 ${key} 必须是字符串`);
      return resolved;
    });
  }
  if (Array.isArray(value)) return value.map((item, index) => substitute(item, values, declared, used, [...path, String(index)]));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item, values, declared, used, [...path, key])]));
  return value;
}

function namesOf(items: { name: string }[], kind: string): Set<string> {
  const names = new Set<string>();
  for (const { name } of items) {
    if (names.has(name)) throw new MessagingError('invalid_input', `${kind}名称重复：${name}`);
    names.add(name);
  }
  return names;
}

export function applyTopology(storage: MessageStore, input: TopologyApplyInput): TopologyResult {
  const declaration = TopologyBlueprintSchema.pick({ vars: true }).passthrough().safeParse(input.blueprint);
  if (!declaration.success) throw new MessagingError('invalid_input', '拓扑蓝图或 vars 声明无效');
  const declared = new Set(declaration.data.vars);
  if (declared.size !== declaration.data.vars.length) throw new MessagingError('invalid_input', '拓扑 vars 声明重复');
  const used = new Set<string>();
  const parsed = TopologyBlueprintSchema.safeParse(substitute(input.blueprint, input.variables, declared, used));
  for (const key of declared) if (!used.has(key)) throw new MessagingError('invalid_input', `拓扑变量 ${key} 未被引用`);
  for (const key of Object.keys(input.variables)) if (!declared.has(key)) throw new MessagingError('invalid_input', `拓扑变量 ${key} 未声明`);
  if (!parsed.success) {
    const details = parsed.error.issues.map(issue => issue.path.join('.') || 'blueprint').join(', ');
    throw new MessagingError('invalid_input', `拓扑蓝图字段无效：${details}`);
  }
  const { identities, endpoints, subscriptions } = parsed.data;
  const result: TopologyResult = {
    dry_run: input.dry_run, created_identities: [], updated_identities: [], updated_endpoints: [], updated_subscriptions: [],
    removed_endpoints: [], removed_subscriptions: [],
    ...(!input.dry_run && input.return_credentials ? { credentials: [] } : {}),
  };
  namesOf(identities, '身份');
  const endpointNames = namesOf(endpoints, '目标');
  const subscriptionNames = namesOf(subscriptions, '订阅');
  const prefix = input.prune_prefix;
  if (prefix && (endpoints.some(item => !item.name.startsWith(prefix)) || subscriptions.some(item => !item.endpoint.startsWith(prefix)))) {
    throw new MessagingError('invalid_input', '启用精确清理时，蓝图的目标和订阅须位于前缀范围内');
  }
  for (const endpoint of endpoints) validateEndpoint(endpoint);
  for (const subscription of subscriptions) validateSubscription(subscription);

  return storage.changeTopology(() => {
    const currentEndpoints = new Map(storage.endpoints().map(spec => [spec.name, spec]));
    const currentSubscriptions = new Map(storage.subscriptions().map(spec => [spec.name, spec]));
    for (const { name, manager, enabled } of identities) {
      const existing = storage.identityByName(name);
      if (existing) {
        if (existing.manager !== manager) throw new MessagingError('conflict', `身份 ${name} 的管理权限与现有配置冲突`, 409);
        if (enabled !== undefined && existing.enabled !== enabled) {
          storage.enableIdentity(name, enabled);
          result.updated_identities.push(name);
        }
        continue;
      }
      const { token } = storage.createIdentity(name, manager);
      if (enabled === false) storage.enableIdentity(name, false);
      result.credentials?.push({ name, token });
      result.created_identities.push(name);
    }
    for (const spec of endpoints) {
      if (isDeepStrictEqual(currentEndpoints.get(spec.name), spec)) continue;
      storage.putEndpoint(spec);
      result.updated_endpoints.push(spec.name);
    }
    for (const spec of subscriptions) {
      const current = currentSubscriptions.get(spec.name);
      if (prefix && current && !current.endpoint.startsWith(prefix)) {
        throw new MessagingError('conflict', `订阅 ${spec.name} 位于清理范围之外`, 409);
      }
      if (isDeepStrictEqual(current, spec)) continue;
      storage.putSubscription(spec);
      result.updated_subscriptions.push(spec.name);
    }
    if (prefix) {
      for (const spec of currentSubscriptions.values()) {
        if (!spec.endpoint.startsWith(prefix) || subscriptionNames.has(spec.name)) continue;
        storage.removeSubscription(spec.name);
        result.removed_subscriptions.push(spec.name);
      }
      for (const endpoint of currentEndpoints.values()) {
        if (!endpoint.name.startsWith(prefix) || endpointNames.has(endpoint.name)) continue;
        storage.removeEndpoint(endpoint.name, false);
        result.removed_endpoints.push(endpoint.name);
      }
    }
    return result;
  }, input.dry_run);
}
