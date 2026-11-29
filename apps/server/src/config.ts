import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
export function readRetentionDays(value: string | undefined): number {
  const days = Number(value ?? 30);
  if (!Number.isFinite(days) || days < 0) throw new Error('NOTIFS_RETENTION_DAYS 非法');
  return days;
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const dataDir = env.NOTIFS_DATA_DIR ?? join(env.XDG_DATA_HOME ?? join(homedir(), '.local/share'), 'notifs');
  const configDir = env.NOTIFS_CONFIG_DIR ?? join(env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'notifs');
  const host = env.NOTIFS_HOST ?? '127.0.0.1';
  const port = Number(env.NOTIFS_PORT ?? 7710);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('NOTIFS_PORT 非法');
  const retentionDays = readRetentionDays(env.NOTIFS_RETENTION_DAYS);
  const cleanupIntervalMs = Number(env.NOTIFS_CLEANUP_INTERVAL_MS ?? 3_600_000);
  if (!Number.isInteger(cleanupIntervalMs) || cleanupIntervalMs < 60_000) throw new Error('NOTIFS_CLEANUP_INTERVAL_MS 非法');
  const corsOrigins = new Set((env.NOTIFS_CORS_ORIGINS ?? '').split(',').map(value => value.trim()).filter(Boolean).map(value => {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || (value !== url.origin && value !== url.origin + '/')) {
      throw new Error('NOTIFS_CORS_ORIGINS 只接受 HTTP(S) origin');
    }
    return url.origin;
  }));
  return {
    host, port, dataDir, configDir, retentionDays, cleanupIntervalMs, corsOrigins,
    dbPath: env.NOTIFS_DB ?? resolve(dataDir, 'hub.db'),
    socketPath: env.NOTIFS_SOCKET ?? join(dataDir, 'notifs.sock'),
    baseUrl: env.NOTIFS_BASE_URL ?? `http://${host}:${port}`,
    logLevel: env.NOTIFS_LOG_LEVEL ?? 'info',
  };
}
