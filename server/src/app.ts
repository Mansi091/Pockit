import Fastify, { type FastifyInstance } from 'fastify';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { createAuth } from './auth.js';
import { syncRoutes } from './routes/sync.js';
import { meRoutes } from './routes/me.js';
import { imageRoutes } from './routes/images.js';
import { rpcRoutes } from './routes/rpc.js';
import { teamRoutes } from './routes/team.js';
import { scanRoutes } from './routes/scan.js';
import { adminUserRoutes } from './routes/adminUsers.js';

/** Builds the API (no listening) — used by index.ts and by the tests. */
export async function buildApp(config: Config, db: Db): Promise<FastifyInstance> {
  const app = Fastify({
    logger: config.nodeEnv === 'test' ? false : { level: 'info', redact: ['req.headers.authorization', 'req.headers.cookie'] },
    bodyLimit: 1024 * 1024,
    trustProxy: true, // behind Caddy
  });

  // CORS: only Pockit's own websites get a browser-readable answer.
  app.addHook('onRequest', async (req, reply) => {
    const origin = req.headers.origin;
    if (origin) {
      if (!config.allowedOrigins.includes(origin.replace(/\/+$/, ''))) {
        return reply.code(403).send({ error: 'This website is not allowed to use the Pockit API.', code: 'origin_not_allowed' });
      }
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Headers', 'authorization, content-type');
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      reply.header('Access-Control-Max-Age', '600');
    }
    if (req.method === 'OPTIONS') return reply.code(204).send();
  });

  const auth = createAuth(config, db);

  app.get('/health', async (_req, reply) => {
    try {
      await db.pool.query('select 1');
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  await meRoutes(app, db, auth.requireUser as never);
  await syncRoutes(app, db, auth.requireUser as never);
  await imageRoutes(app, db, config, auth.requireUser as never);
  rpcRoutes(app, db, auth.requireUser as never);
  teamRoutes(app, db, config, auth.requireUser as never, auth.forget);
  scanRoutes(app, db, config, auth.requireUser as never);
  adminUserRoutes(app, db, config, auth.requireUser as never);

  return app;
}
