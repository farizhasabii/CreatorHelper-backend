import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerAuthRoutes } from './auth/routes.js';
import type { AppConfig } from './config.js';
import type { DbPool } from './db.js';
import { registerConnectionRoutes } from './routes/connections.js';
import { registerDraftRoutes } from './routes/drafts.js';
import { registerInsightsRoutes } from './routes/insights.js';
import { registerMediaRoutes } from './routes/media.js';
import { registerOptimizeRoutes } from './routes/optimize.js';
import { registerPlannerRoutes } from './routes/planner.js';
import { registerPostRoutes } from './routes/posts.js';
import { registerPresetRoutes } from './routes/presets.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerWorkerRoutes } from './routes/worker.js';
import {
  createStorageAdapter,
  type StorageAdapter,
} from './storage/storage.js';

export async function buildApp(
  config: AppConfig,
  pool: DbPool,
  storageOverride?: StorageAdapter
): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      config.nodeEnv === 'test'
        ? false
        : {
            level: 'info',
            redact: [
              'req.headers.cookie',
              'req.headers.authorization',
              'res.headers["set-cookie"]',
            ],
          },
    trustProxy: config.nodeEnv === 'production',
  });

  await app.register(cookie);
  await app.register(cors, {
    origin: config.frontendUrl,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });
  await app.register(rateLimit, {
    max: 120,
    timeWindow: '1 minute',
  });

  app.setErrorHandler((err, req, reply) => {
    const statusCode =
      typeof err === 'object' &&
      err !== null &&
      'statusCode' in err &&
      typeof (err as { statusCode?: unknown }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;

    if (statusCode >= 500) {
      req.log.error({ err }, 'Unhandled server error');
      return reply.code(500).send({ error: 'Internal server error' });
    }

    const message =
      err instanceof Error && err.message ? err.message : 'Request failed';
    return reply.code(statusCode).send({ error: message });
  });

  const storage = storageOverride ?? createStorageAdapter(config);

  app.get('/api/v1/health', async (req, reply) => {
    try {
      await pool.query('SELECT 1');
      const query = req.query as { check?: string };
      if (query?.check === 'storage') {
        const storageCheck = storage.checkHealth
          ? await storage.checkHealth()
          : { ok: true };
        return reply.send({
          ok: true,
          db: 'connected',
          storageDriver: storage.driver,
          s3Region: config.s3Region,
          storageOk: storageCheck.ok,
          ...(storageCheck.code ? { storageErrorCode: storageCheck.code } : {}),
        });
      }
      return reply.send({ ok: true, db: 'connected' });
    } catch (err) {
      req.log.error({ err }, 'Health DB check failed');
      const code =
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'DB_ERROR';
      return reply.code(503).send({ ok: false, db: 'disconnected', code });
    }
  });

  await registerAuthRoutes(app, pool, config);
  await registerConnectionRoutes(app, pool, config);
  await registerMediaRoutes(app, pool, config, storage);
  await registerOptimizeRoutes(app, pool, config);
  await registerPostRoutes(app, pool, config, storage);
  await registerInsightsRoutes(app, pool, config);
  await registerSettingsRoutes(app, pool, config);
  await registerPresetRoutes(app, pool, config);
  await registerDraftRoutes(app, pool, config);
  await registerPlannerRoutes(app, pool, config);
  await registerWorkerRoutes(app, pool, config, storage);

  return app;
}
