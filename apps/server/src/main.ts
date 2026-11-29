import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pino } from 'pino';
import { closeCodexHost } from '@notify-hub/adapters';
import { buildServer } from './app.ts';
import { loadConfig } from './config.ts';
import { controllerToken } from './credentials.ts';
import { KernelHost } from './kernel-host.ts';
import { listenMessagingIPC } from './ipc.ts';
import { startAdapters } from './adapters.ts';
import { importAdapterState } from './adapter-state.ts';
import { StreamGateway } from './stream-gateway.ts';

async function main(): Promise<void> {
  const config = loadConfig();
  mkdirSync(config.dataDir, {recursive: true, mode: 0o700});
  const logger = pino({level: config.logLevel});
  const token = controllerToken(config.configDir);
  const messaging = new KernelHost({dbPath: config.dbPath, adminToken: token});
  await messaging.call('authenticate', token);
  await importAdapterState(messaging, token, join(config.dataDir, 'adapter-state'));
  const streams = new StreamGateway(messaging, config.corsOrigins);
  const clientService = streams.service();
  const ipc = await listenMessagingIPC(config.socketPath, clientService);
  const adapters = startAdapters(messaging, token, err => logger.warn({err}, '适配器交付失败；消息保留等待重试'), {
    streams,
  });
  await adapters.ready;
  const app = buildServer({messaging: clientService, logLevel: config.logLevel, corsOrigins: config.corsOrigins});
  const detach = streams.attach(app.server);
  app.addHook('preClose', async () => { detach(); });
  await app.listen({host: config.host, port: config.port});
  logger.info({address: app.server.address(), socket: config.socketPath}, 'notifs started');
  let cleanup: NodeJS.Timeout | undefined;
  if (config.retentionDays > 0) {
    const prune = () => {
      const before = Date.now() - config.retentionDays * 86_400_000;
      void messaging.call('maintenance.prune', token, { before, limit: 5_000 })
        .then(result => logger.info({ result, before }, 'expired messages pruned'))
        .catch(err => logger.warn({ err }, 'message pruning failed'));
    };
    cleanup = setInterval(prune, config.cleanupIntervalMs);
    cleanup.unref();
  }
  let stopping = false;
  const stop = async () => {
    if (stopping) return; stopping = true;
    if (cleanup) clearInterval(cleanup);
    await ipc.close(); await app.close(); await adapters.stop(); closeCodexHost(); await messaging.close();
  };
  process.on('SIGINT', () => void stop()); process.on('SIGTERM', () => void stop());
}
main().catch(err => { console.error(err instanceof Error ? err.message : String(err)); process.exit(1); });
