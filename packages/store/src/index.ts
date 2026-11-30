import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import { HUB_SCHEMA, ADAPTER_STATE_SCHEMA } from './schema.ts';
import type { Statement } from 'better-sqlite3';
import {
  MessagingError, type EndpointSpec, type IncomingMessage, type MessageBatch,
  type MessageInput, type PublishResult, type SubscriptionSpec, type Json,
} from '@notify-hub/contracts';

export { acquireInstanceLock } from './instance-lock.ts';

export interface Identity { id: string; name: string; tokenHash: string; manager: boolean; enabled: boolean }
export const sha256 = (input: string) => createHash('sha256').update(input).digest('hex');

export interface MessageLimits {
  max_pending: number;
  max_stored_bytes: number;
  lease_ms: number;
  max_attempts: number;
}
export const DEFAULT_MESSAGE_LIMITS: MessageLimits = {
  max_pending: 100_000, max_stored_bytes: 512 * 1024 * 1024, lease_ms: 30_000, max_attempts: 20,
};

/** SQLite online backup; safe while the center is running. */
export async function backupDatabase(path: string, target: string): Promise<void> {
  const db = new Database(path, { readonly: true });
  try { await db.backup(target); } finally { db.close(); }
  chmodSync(target, 0o600);
}
/** Owns the entire durable operation. Used only by the kernel's writer thread. */
export class MessageStore {
  readonly db: Database.Database;
  readonly limits: MessageLimits;
  private statements = new Map<string, Statement>();
  constructor(path: string, limits: Partial<MessageLimits> = {}) {
    this.limits = { ...DEFAULT_MESSAGE_LIMITS, ...limits };
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path);
    try {
      const tables = (this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as {name: string}[]).map(t => t.name);
      if (tables.length && (!tables.includes('identities') || tables.includes('sources'))) throw new Error('旧数据库不属于统一通信内核；请设置新的 NOTIFS_DATA_DIR。原库未修改。');
      const version = this.db.pragma('user_version', { simple: true }) as number;
      if (version > 4) throw new Error('数据库版本高于当前程序');
      this.db.pragma('journal_mode = WAL'); this.db.pragma('foreign_keys = ON');
      this.db.pragma('busy_timeout = 5000'); this.db.pragma('synchronous = FULL');
      if (version < 4) this.db.transaction(() => {
        if (!tables.length) this.db.exec(HUB_SCHEMA);
        else if (version < 2) this.db.exec('ALTER TABLE endpoints ADD COLUMN removed INTEGER NOT NULL DEFAULT 0');
        if (!tables.length || version < 3) this.db.exec(ADAPTER_STATE_SCHEMA);
        if (tables.length && version < 4) {
          this.db.exec("ALTER TABLE batches ADD COLUMN isolated INTEGER NOT NULL DEFAULT 0; ALTER TABLE batches ADD COLUMN reason TEXT; DROP INDEX idx_message_active_batch; CREATE UNIQUE INDEX idx_message_active_batch ON batches(endpoint) WHERE state != 'received' AND isolated=0;");
        }
        this.db.pragma('user_version = 4');
      })();
    } catch (err) { this.db.close(); throw err; }
  }

  ensureController(token: string): void {
    const old = this.identityById('controller');
    if (old) {
      if (old.tokenHash !== sha256(token)) throw new Error('控制者凭据与数据库不匹配；不会静默轮换');
      return;
    }
    this.sql('INSERT INTO identities(id,name,token_hash,manager) VALUES(?,?,?,1)').run('controller', 'owner', sha256(token));
  }
  private identity(row: unknown): Identity | undefined {
    if (!row) return;
    const r = row as {id: string; name: string; token_hash: string; manager: number; enabled: number};
    return { id: r.id, name: r.name, tokenHash: r.token_hash, manager: !!r.manager, enabled: !!r.enabled };
  }
  identityByName(name: string): Identity | undefined { return this.identity(this.sql('SELECT * FROM identities WHERE name=?').get(name)); }
  identityById(id: string): Identity | undefined { return this.identity(this.sql('SELECT * FROM identities WHERE id=?').get(id)); }
  identityByToken(token: string): Identity | undefined { return this.identity(this.sql('SELECT * FROM identities WHERE token_hash=?').get(sha256(token))); }
  identities(): Omit<Identity,'tokenHash'>[] {
    return (this.sql('SELECT * FROM identities ORDER BY name').all()).map(r => { const {tokenHash, ...visible} = this.identity(r)!; return visible; });
  }
  createIdentity(name: string, manager: boolean): {name: string; token: string; manager: boolean} {
    if (this.identityByName(name)) throw new MessagingError('conflict', '身份已存在；不会覆盖已有凭据', 409);
    const token = randomBytes(32).toString('base64url');
    this.sql('INSERT INTO identities(id,name,token_hash,manager) VALUES(?,?,?,?)').run(randomUUID(), name, sha256(token), manager ? 1 : 0);
    return { name, token, manager };
  }
  rotateIdentity(name: string): {name: string; token: string} {
    const identity = this.identityByName(name);
    if (!identity) throw new MessagingError('not_found', '身份不存在', 404);
    if (identity.id === 'controller') throw new MessagingError('conflict', '根控制者凭据由 controller-token 文件维护', 409);
    const token = randomBytes(32).toString('base64url');
    this.sql('UPDATE identities SET token_hash=? WHERE id=?').run(sha256(token), identity.id);
    return {name, token};
  }
  enableIdentity(name: string, enabled: boolean): void {
    const identity = this.identityByName(name);
    if (!identity) throw new MessagingError('not_found', '身份不存在', 404);
    if (identity.id === 'controller') throw new MessagingError('conflict', '不能停用根控制者', 409);
    this.sql('UPDATE identities SET enabled=? WHERE id=?').run(enabled ? 1 : 0, identity.id);
  }

  private sql(text: string): Statement {
    let s = this.statements.get(text);
    if (!s) { s = this.db.prepare(text); this.statements.set(text, s); }
    return s;
  }
  private transaction<T>(fn: () => T): T { return this.db.transaction(fn).immediate(); }
  changeTopology<T>(apply: () => T, dryRun: boolean): T {
    // Execute identical validation and writes for preview; abort the outer transaction to preview.
    const rollback = new Error('topology preview rollback');
    let result!: T;
    try {
      return this.transaction(() => {
        result = apply();
        if (dryRun) throw rollback;
        return result;
      });
    } catch (error) {
      if (error !== rollback) throw error;
      return result;
    }
  }
  close(): void { this.db.close(); }
  importAdapterState(entries: { hash: string; value: Json }[], now: number): void {
    this.transaction(() => {
      if (this.sql('SELECT 1 FROM adapter_state_migration WHERE id=1').get()) return;
      const batches = this.sql(`SELECT b.id,b.endpoint,e.spec FROM batches b JOIN endpoints e ON e.name=b.endpoint WHERE b.state!='received' AND e.removed=0`)
        .all() as { id: string; endpoint: string; spec: string }[];
      const progress = new Map(batches.map(batch => {
        const kind = (JSON.parse(batch.spec) as EndpointSpec).delivery.kind;
        const key = `batch:${batch.id}`;
        return [sha256(JSON.stringify([kind, batch.endpoint, key])), { ...batch, kind, key }];
      }));
      for (const { hash, value } of entries) {
        const batch = progress.get(hash);
        if (batch) {
          this.sql('INSERT OR IGNORE INTO adapter_state(kind,endpoint,key,value,updated_at,batch_id) VALUES(?,?,?,?,?,?)')
            .run(batch.kind, batch.endpoint, batch.key, JSON.stringify(value), now, batch.id);
        } else this.sql('INSERT INTO legacy_adapter_state(hash,value,updated_at) VALUES(?,?,?)').run(hash, JSON.stringify(value), now);
      }
      this.sql('INSERT INTO adapter_state_migration(id) VALUES(1)').run();
    });
  }
  readAdapterState(endpoint: string, kind: string, key: string, now: number): Json | undefined {
    return this.transaction(() => {
      if (this.endpoint(endpoint).spec.delivery.kind !== kind) throw new MessagingError('conflict', '目标适配器已更改', 409);
      let row = this.sql('SELECT value FROM adapter_state WHERE kind=? AND endpoint=? AND key=?').get(kind, endpoint, key) as { value: string } | undefined;
      if (!row) {
        const hash = sha256(JSON.stringify([kind, endpoint, key]));
        row = this.sql('SELECT value FROM legacy_adapter_state WHERE hash=?').get(hash) as { value: string } | undefined;
        if (row) {
          // Opaque legacy filenames are claimed once when their original key is accessed.
          const batchId = key.startsWith('batch:') ? key.slice(6) : null;
          const pending = batchId && this.sql("SELECT 1 FROM batches WHERE id=? AND endpoint=? AND state!='received'").get(batchId, endpoint);
          if (batchId && !pending) {
            this.sql('DELETE FROM legacy_adapter_state WHERE hash=?').run(hash);
            return;
          }
          this.sql('INSERT INTO adapter_state(kind,endpoint,key,value,updated_at,batch_id) VALUES(?,?,?,?,?,?)')
            .run(kind, endpoint, key, row.value, now, batchId);
          this.sql('DELETE FROM legacy_adapter_state WHERE hash=?').run(hash);
        }
      }
      if (!row) return;
      this.sql('UPDATE adapter_state SET updated_at=? WHERE kind=? AND endpoint=? AND key=?').run(now, kind, endpoint, key);
      return JSON.parse(row.value) as Json;
    });
  }
  writeAdapterState(endpoint: string, kind: string, key: string, value: Json, id: string, lease: string, now: number): void {
    this.transaction(() => {
      if (this.endpoint(endpoint).spec.delivery.kind !== kind) throw new MessagingError('conflict', '目标适配器已更改', 409);
      if (!this.sql("SELECT 1 FROM batches WHERE id=? AND endpoint=? AND lease=? AND lease_until>? AND state='leased'").get(id, endpoint, lease, now)) {
        throw new MessagingError('stale_lease', '交付租约已失效', 409);
      }
      const batchId = key.startsWith('batch:') ? key.slice(6) : null;
      if (batchId && batchId !== id) throw new MessagingError('invalid_input', '只能写入当前批次进度');
      this.sql(`INSERT INTO adapter_state(kind,endpoint,key,value,updated_at,batch_id) VALUES(?,?,?,?,?,?)
        ON CONFLICT(kind,endpoint,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
        .run(kind, endpoint, key, JSON.stringify(value), now, batchId);
    });
  }
  endpoint(name: string): { owner_id: string; spec: EndpointSpec; next_send_at: number } {
    const row = this.sql('SELECT owner_id,spec,next_send_at FROM endpoints WHERE name=? AND removed=0').get(name) as { owner_id: string; spec: string; next_send_at: number } | undefined;
    if (!row) throw new MessagingError('not_found', '接收目标不存在', 404);
    return { ...row, spec: JSON.parse(row.spec) as EndpointSpec };
  }
  endpoints(ownerId?: string): EndpointSpec[] {
    return (this.sql('SELECT spec FROM endpoints WHERE removed=0 AND (? IS NULL OR owner_id=?) ORDER BY name')
      .all(ownerId ?? null, ownerId ?? null) as { spec: string }[]).map(r => JSON.parse(r.spec) as EndpointSpec);
  }
  subscriptions(): SubscriptionSpec[] {
    return (this.sql('SELECT spec FROM subscriptions ORDER BY name').all() as { spec: string }[]).map(r => JSON.parse(r.spec) as SubscriptionSpec);
  }
  putEndpoint(spec: EndpointSpec): void {
    this.transaction(() => {
      const owner = this.identityByName(spec.owner);
      if (!owner) throw new MessagingError('not_found', '接收目标的所属身份不存在', 404);
      const old = this.sql('SELECT owner_id,spec FROM endpoints WHERE name=?').get(spec.name) as { owner_id: string; spec: string } | undefined;
      if (old && old.owner_id !== owner.id) throw new MessagingError('conflict', '已有接收目标不能转交给其他身份', 409);
      if (old && JSON.stringify((JSON.parse(old.spec) as EndpointSpec).delivery) !== JSON.stringify(spec.delivery) && this.sql("SELECT 1 FROM deliveries WHERE endpoint=? AND state!='received' LIMIT 1").get(spec.name)) throw new MessagingError('conflict', '尚有未接管消息，先排空或暂停处理后再更换投递方式', 409);
      this.sql(`INSERT INTO endpoints(name,owner_id,spec) VALUES(?,?,?)
        ON CONFLICT(name) DO UPDATE SET spec=excluded.spec, removed=0,
          next_send_at=CASE WHEN endpoints.removed=1 THEN 0 ELSE endpoints.next_send_at END`).run(spec.name, owner.id, JSON.stringify(spec));
      this.sql('UPDATE hub_state SET revision=revision+1 WHERE id=1').run();
    });
  }
  removeEndpoint(name: string, force: boolean): void {
    this.transaction(() => {
      this.endpoint(name);
      if (this.sql("SELECT 1 FROM deliveries WHERE endpoint=? AND state!='received' LIMIT 1").get(name)) {
        throw new MessagingError('conflict', '目标还有未接管消息，排空后才能删除', 409);
      }
      if (!force && this.sql('SELECT 1 FROM subscriptions WHERE endpoint=? LIMIT 1').get(name)) {
        throw new MessagingError('conflict', '请先解除目标的关联订阅', 409);
      }
      if (force) this.sql('DELETE FROM subscriptions WHERE endpoint=?').run(name);
      // Keep the owner and foreign keys for historical message inspection, discard obsolete configuration.
      this.sql("UPDATE endpoints SET removed=1,spec='{}' WHERE name=?").run(name);
      this.sql('DELETE FROM adapter_state WHERE endpoint=?').run(name);
      this.sql('UPDATE hub_state SET revision=revision+1 WHERE id=1').run();
    });
  }
  putSubscription(spec: SubscriptionSpec): void {
    this.transaction(() => {
      this.endpoint(spec.endpoint);
      this.sql(`INSERT INTO subscriptions(name,endpoint,spec) VALUES(?,?,?)
        ON CONFLICT(name) DO UPDATE SET endpoint=excluded.endpoint,spec=excluded.spec`).run(spec.name, spec.endpoint, JSON.stringify(spec));
      this.sql('UPDATE hub_state SET revision=revision+1 WHERE id=1').run();
    });
  }
  removeSubscription(name: string): void {
    this.transaction(() => {
      this.sql('DELETE FROM subscriptions WHERE name=?').run(name);
      this.sql('UPDATE hub_state SET revision=revision+1 WHERE id=1').run();
    });
  }
  existing(sourceId: string, clientId: string, fingerprint: string): PublishResult | undefined {
    const row = this.sql('SELECT id,fingerprint,recipients FROM messages WHERE source_id=? AND client_id=?').get(sourceId, clientId) as { id: string; fingerprint: string; recipients: string } | undefined;
    if (!row) return;
    if (row.fingerprint !== fingerprint) throw new MessagingError('idempotency_conflict', '同一重试标识不能用于不同消息或目标', 409);
    return { id: row.id, deduplicated: true, recipients: JSON.parse(row.recipients) as string[] };
  }
  publish(source: Identity, input: MessageInput, clientId: string, fingerprint: string, recipients: string[], now: number): PublishResult {
    const content = JSON.stringify(input.content);
    const id = randomUUID();
    const bytes = Buffer.byteLength(JSON.stringify({ id, type: input.type, content: input.content, source: source.name, received_at: new Date(now).toISOString() }));
    return this.transaction(() => {
      const existing = this.existing(source.id, clientId, fingerprint);
      if (existing) return existing;
      if (!recipients.length) throw new MessagingError('unrouted', '没有匹配的订阅；消息未被接受', 422);
      const counts = this.sql('SELECT pending,stored_bytes FROM hub_state WHERE id=1').get() as { pending: number; stored_bytes: number };
      if (counts.pending + recipients.length > this.limits.max_pending || counts.stored_bytes + bytes > this.limits.max_stored_bytes) {
        throw new MessagingError('overloaded', '队列或存储已达上限；请保留消息并稍后重试', 429);
      }
      const inserted = this.sql(`INSERT INTO messages(id,source_id,client_id,fingerprint,type,content,received_at,bytes,recipients)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(id, source.id, clientId, fingerprint, input.type, content, now, bytes, JSON.stringify(recipients));
      for (const endpoint of recipients) this.sql("INSERT INTO deliveries(message_id,message_seq,endpoint,state) VALUES(?,?,?,'pending')").run(id, inserted.lastInsertRowid, endpoint);
      this.sql('UPDATE hub_state SET pending=pending+?,stored_bytes=stored_bytes+? WHERE id=1').run(recipients.length, bytes);
      return { id, recipients, deduplicated: false };
    });
  }
  /** Fixed batches, one unacknowledged batch per target. An expired lease gets a new token. */
  receive(endpoint: string, now: number): { batch: MessageBatch | null; next_at?: number } {
    return this.transaction(() => {
      const target = this.endpoint(endpoint);
      if (target.spec.paused) return { batch: null };
      const owner = this.identityById(target.owner_id);
      if (!owner?.enabled) return { batch: null };
      const old = this.sql("SELECT * FROM batches WHERE endpoint=? AND state!='received' AND isolated=0").get(endpoint) as BatchRow | undefined;
      if (old) {
        if (old.state === 'held') return { batch: null };
        if (old.lease_until > now) return { batch: null, next_at: old.lease_until };
        if (old.attempts >= this.limits.max_attempts) {
          this.sql("UPDATE batches SET state='held' WHERE id=?").run(old.id);
          this.sql("UPDATE deliveries SET state='held' WHERE batch_id=? AND state!='received'").run(old.id);
          return { batch: null };
        }
        const lease = randomUUID(), until = now + this.limits.lease_ms;
        this.sql('UPDATE batches SET lease=?,lease_until=?,attempts=attempts+1 WHERE id=?').run(lease, until, old.id);
        return { batch: this.batch({ ...old, lease, lease_until: until, attempts: old.attempts + 1 }) };
      }
      const rows = this.sql(`SELECT m.* FROM deliveries d JOIN messages m ON m.id=d.message_id
        WHERE d.endpoint=? AND d.state='pending' ORDER BY d.message_seq LIMIT ?`).all(endpoint, target.spec.max_messages + 1) as MessageRow[];
      if (!rows.length) return { batch: null };
      const chosen: MessageRow[] = [];
      let bytes = 0;
      for (const row of rows) {
        if (chosen.length >= target.spec.max_messages || bytes + row.bytes > target.spec.max_bytes - 1024) break;
        chosen.push(row); bytes += row.bytes;
      }
      if (!chosen.length) throw new MessagingError('message_too_large', '队首消息超过接收能力', 413);
      const full = chosen.length >= target.spec.max_messages || chosen.length < rows.length || bytes >= target.spec.max_bytes - 1024;
      const due = Math.max(target.next_send_at, full ? 0 : rows[0]!.received_at + target.spec.max_wait_ms);
      if (now < due) return { batch: null, next_at: due };
      const batch: BatchRow = { id: randomUUID(), endpoint, state: 'leased', lease: randomUUID(), lease_until: now + this.limits.lease_ms, attempts: 1 };
      this.sql("INSERT INTO batches(id,endpoint,state,lease,lease_until) VALUES(?,?,'leased',?,?)").run(batch.id, endpoint, batch.lease, batch.lease_until);
      for (const row of chosen) this.sql("UPDATE deliveries SET state='leased',batch_id=? WHERE endpoint=? AND message_id=?").run(batch.id, endpoint, row.id);
      this.sql('UPDATE endpoints SET next_send_at=? WHERE name=?').run(now + target.spec.min_interval_ms, endpoint);
      return { batch: this.batch(batch) };
    });
  }
  private batch(row: BatchRow): MessageBatch {
    const rows = this.sql(`SELECT m.*,s.name AS source FROM deliveries d JOIN messages m ON m.id=d.message_id
      JOIN identities s ON s.id=m.source_id WHERE d.batch_id=? ORDER BY m.seq`).all(row.id) as (MessageRow & { source: string })[];
    return {
      id: row.id, endpoint: row.endpoint, lease: row.lease, lease_until: row.lease_until, attempt: row.attempts,
      messages: rows.map(m => ({ id: m.id, type: m.type, content: JSON.parse(m.content), source: m.source, received_at: new Date(m.received_at).toISOString() })),
    };
  }
  batchEndpoint(id: string): string {
    const row = this.sql('SELECT endpoint FROM batches WHERE id=?').get(id) as { endpoint: string } | undefined;
    if (!row) throw new MessagingError('not_found', '批次不存在', 404);
    return row.endpoint;
  }
  ack(id: string, lease: string, now: number): { received: true } {
    return this.transaction(() => {
      const row = this.sql('SELECT * FROM batches WHERE id=?').get(id) as BatchRow | undefined;
      if (!row) throw new MessagingError('not_found', '批次不存在', 404);
      if (row.lease !== lease) throw new MessagingError('stale_lease', '交付租约已失效', 409);
      if (row.state === 'received') return { received: true };
      if (row.state !== 'leased' || row.lease_until <= now) throw new MessagingError('stale_lease', '交付租约已失效', 409);
      const changed = this.sql("UPDATE deliveries SET state='received' WHERE batch_id=? AND state!='received'").run(id).changes;
      this.sql("UPDATE batches SET state='received' WHERE id=?").run(id);
      this.sql('DELETE FROM adapter_state WHERE batch_id=?').run(id);
      this.sql('UPDATE hub_state SET pending=pending-? WHERE id=1').run(changed);
      return { received: true };
    });
  }
  renew(id: string, lease: string, now: number): { lease_until: number } {
    const until = now + this.limits.lease_ms;
    if (!this.sql("UPDATE batches SET lease_until=? WHERE id=? AND lease=? AND state='leased' AND lease_until>?").run(until, id, lease, now).changes) {
      throw new MessagingError('stale_lease', '交付租约已失效', 409);
    }
    return { lease_until: until };
  }
  /** 不可重试的投递失败：立即把批次保留为 held，等待 resume，不再消耗重试次数。 */
  fail(id: string, lease: string, now: number): { held: true } {
    return this.transaction(() => {
      const row = this.sql('SELECT * FROM batches WHERE id=?').get(id) as BatchRow | undefined;
      if (!row) throw new MessagingError('not_found', '批次不存在', 404);
      if (row.lease !== lease) throw new MessagingError('stale_lease', '交付租约已失效', 409);
      if (row.state === 'held') return { held: true };
      if (row.state !== 'leased' || row.lease_until <= now) throw new MessagingError('stale_lease', '交付租约已失效', 409);
      this.sql("UPDATE batches SET state='held' WHERE id=?").run(id);
      this.sql("UPDATE deliveries SET state='held' WHERE batch_id=? AND state!='received'").run(id);
      return { held: true };
    });
  }
  /** 可重试失败：立刻释放租约，让调度器按退避节奏重新领取同一批。 */
  release(id: string, lease: string, now: number): { released: true } {
    if (!this.sql("UPDATE batches SET lease_until=0 WHERE id=? AND lease=? AND state='leased' AND lease_until>?").run(id, lease, now).changes) {
      throw new MessagingError('stale_lease', '交付租约已失效', 409);
    }
    return { released: true };
  }
  isolate(id: string, lease: string, messages: string[], reason: string, now: number): void {
    this.transaction(() => {
      const batch = this.sql("SELECT * FROM batches WHERE id=? AND lease=? AND lease_until>? AND state='leased'").get(id, lease, now) as BatchRow | undefined;
      if (!batch) throw new MessagingError('stale_lease', '交付租约已失效', 409);
      const rows = this.sql('SELECT message_id FROM deliveries WHERE batch_id=?').all(id) as { message_id: string }[];
      const selected = new Set(messages);
      if (messages.some(message => !rows.some(row => row.message_id === message))) throw new MessagingError('invalid_input', '隔离消息不属于当前批次');
      const held = randomUUID();
      this.sql("INSERT INTO batches(id,endpoint,state,lease,lease_until,isolated,reason) VALUES(?,?,'held',?,0,1,?)").run(held, batch.endpoint, randomUUID(), reason);
      for (const message of selected) {
        this.sql("UPDATE deliveries SET state='held',batch_id=? WHERE message_id=? AND batch_id=?").run(held, message, id);
      }
    });
  }
  resume(endpoint: string): void {
    this.transaction(() => {
      this.endpoint(endpoint);
      // Isolated input is explicitly retried through the ordinary queue; active deliveries stay intact.
      this.sql("UPDATE deliveries SET state='pending',batch_id=NULL WHERE endpoint=? AND batch_id IN (SELECT id FROM batches WHERE endpoint=? AND isolated=1)").run(endpoint, endpoint);
      this.sql("DELETE FROM batches WHERE endpoint=? AND isolated=1").run(endpoint);
      this.sql("UPDATE batches SET state='leased',lease_until=0,attempts=0 WHERE endpoint=? AND state='held'").run(endpoint);
      this.sql("UPDATE deliveries SET state='leased' WHERE endpoint=? AND state='held'").run(endpoint);
    });
  }
  /** Delete fully delivered messages older than the cutoff. Pending/leased/held deliveries are never pruned. */
  prune(before: number, limit = 1000): { deleted: number; bytes: number } {
    return this.transaction(() => {
      this.sql(`DELETE FROM adapter_state WHERE rowid IN (
        SELECT rowid FROM adapter_state WHERE updated_at<? AND batch_id IS NULL
        AND key NOT LIKE 'namespace:%' ORDER BY updated_at LIMIT ?)`).run(before, limit);
      this.sql('DELETE FROM legacy_adapter_state WHERE hash IN (SELECT hash FROM legacy_adapter_state WHERE updated_at<? ORDER BY updated_at LIMIT ?)').run(before, limit);
      const rows = this.sql(`SELECT m.id,m.bytes FROM messages m
        WHERE m.received_at < ?
          AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id=m.id AND d.state!='received')
        ORDER BY m.seq LIMIT ?`).all(before, limit) as { id: string; bytes: number }[];
      if (!rows.length) return { deleted: 0, bytes: 0 };
      let bytes = 0;
      for (const row of rows) {
        bytes += row.bytes;
        this.sql('DELETE FROM deliveries WHERE message_id=?').run(row.id);
        this.sql('DELETE FROM messages WHERE id=?').run(row.id);
      }
      this.sql('UPDATE hub_state SET stored_bytes=MAX(0,stored_bytes-?) WHERE id=1').run(bytes);
      this.sql(`DELETE FROM batches WHERE state='received'
        AND NOT EXISTS (SELECT 1 FROM deliveries WHERE batch_id=batches.id)`).run();
      return { deleted: rows.length, bytes };
    });
  }

  inspect(id: string, sourceId: string, admin: boolean): unknown {
    const row = this.sql('SELECT m.*,s.name AS source FROM messages m JOIN identities s ON s.id=m.source_id WHERE m.id=?').get(id) as (MessageRow & { source: string }) | undefined;
    if (!row) throw new MessagingError('not_found', '消息不存在', 404);
    const own = row.source_id === sourceId;
    const deliveries = this.sql(`SELECT d.endpoint,d.state,b.reason FROM deliveries d LEFT JOIN batches b ON b.id=d.batch_id JOIN endpoints e ON e.name=d.endpoint
      WHERE d.message_id=? AND (? OR e.owner_id=?)`).all(id, admin || own ? 1 : 0, sourceId) as { endpoint: string; state: string; reason: string | null }[];
    if (!admin && !own && !deliveries.length) throw new MessagingError('not_found', '消息不存在', 404);
    return { id, source: row.source, type: row.type, content: JSON.parse(row.content), received_at: new Date(row.received_at).toISOString(), deliveries: deliveries.map(({ reason, ...delivery }) => ({ ...delivery, ...(reason ? { error: reason } : {}) })) };
  }
  status(ownerId?: string): unknown {
    const endpoints = this.endpoints(ownerId).map(({ name, paused, delivery }) => ({ name, paused, kind: delivery.kind }));
    const queues = this.sql(`SELECT d.endpoint,d.state,COUNT(*) AS count FROM deliveries d
      JOIN endpoints e ON e.name=d.endpoint WHERE e.removed=0 AND (? IS NULL OR e.owner_id=?)
      GROUP BY d.endpoint,d.state`).all(ownerId ?? null, ownerId ?? null);
    return { ...(ownerId === undefined ? { config: this.sql('SELECT * FROM hub_state WHERE id=1').get() } : {}), endpoints, queues };
  }
}
interface MessageRow {
  id: string; seq: number; source_id: string; type: string; content: string; received_at: number; bytes: number;
}
interface BatchRow {
  id: string; endpoint: string; state: 'leased' | 'received' | 'held'; lease: string; lease_until: number; attempts: number;
}
