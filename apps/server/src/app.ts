import Fastify from 'fastify';
import type { MessagingService } from '@notify-hub/contracts';
import { messagingRoutes } from './http.ts';
export function buildServer(options: { messaging: MessagingService; logLevel?: string; corsOrigins?: ReadonlySet<string> }) {
  const app = Fastify({ logger: options.logLevel ? {level: options.logLevel} : false, bodyLimit: 1_048_576 });
  const { corsOrigins } = options;
  if (corsOrigins?.size) {
    const methods = 'GET,POST,PUT,DELETE,OPTIONS';
    const headers = 'authorization,content-type,idempotency-key,x-notifs-to';
    app.addHook('onRequest', async (request, reply) => {
      if (!request.url.startsWith('/api/')) return;
      reply.header('Vary', 'Origin');
      const origin = request.headers.origin;
      const allowed = origin !== undefined && corsOrigins.has(origin);
      if (allowed) reply.header('Access-Control-Allow-Origin', origin);
      if (request.method !== 'OPTIONS') return;
      if (!allowed) return reply.code(403).send();
      return reply.header('Access-Control-Allow-Headers', headers)
        .header('Access-Control-Allow-Methods', methods).code(204).send();
    });
  }
  messagingRoutes(app, options.messaging);
  app.get('/health', async (_, reply) => {
    try { await options.messaging.call('authenticate', '', {}); }
    catch (err) {
      if ((err as {status?: number}).status === 401) return {ok: true};
      return reply.code(503).send({ok: false});
    }
    return {ok: true};
  });
  return app;
}
