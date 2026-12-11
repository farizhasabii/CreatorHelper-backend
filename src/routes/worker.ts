import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DbPool } from '../db.js';
import type { StorageAdapter } from '../storage/storage.js';
import { processDueReminders } from '../worker/reminders.js';
import { PublishWorker } from '../worker/worker.js';

const MAX_JOBS_PER_TICK = 5;

function verifyBearerSecret(
  authHeader: string | undefined,
  expectedSecret: string
): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice('Bearer '.length).trim();
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedSecret, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

export async function registerWorkerRoutes(
  app: FastifyInstance,
  pool: DbPool,
  config: AppConfig,
  storage: StorageAdapter,
  workerOverride?: Pick<PublishWorker, 'processOne'>
): Promise<void> {
  const worker = workerOverride ?? new PublishWorker({ pool, config, storage });

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    if (!config.workerCronSecret || config.workerCronSecret.length < 16) {
      return reply.code(503).send({
        error: 'WORKER_CRON_SECRET is not configured on server (min 16 chars)',
      });
    }

    if (!verifyBearerSecret(req.headers.authorization, config.workerCronSecret)) {
      return reply.code(401).send({ error: 'Unauthorized worker trigger' });
    }

    let processed = 0;
    for (let i = 0; i < MAX_JOBS_PER_TICK; i += 1) {
      const didWork = await worker.processOne();
      if (!didWork) break;
      processed += 1;
    }

    let remindersSent = 0;
    if (!workerOverride) {
      remindersSent = await processDueReminders(pool, config).catch(() => 0);
    }

    return reply.send({ ok: true, processed, remindersSent });
  };

  app.post('/api/v1/worker/run', handler);
  app.get('/api/v1/worker/run', handler);
}
