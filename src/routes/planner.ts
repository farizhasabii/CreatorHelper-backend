import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createRequireAuth, createRequireCsrf } from '../auth/session.js';
import type { AppConfig } from '../config.js';
import type { DbPool } from '../db.js';
import { SUPPORTED_PLATFORMS } from '../optimizer/optimizer.js';
import { processDueReminders } from '../worker/reminders.js';

const taskBodySchema = z.object({
  title: z.string().trim().min(1, 'Content title is required').max(140),
  notes: z.string().max(2000).default(''),
  platforms: z.array(z.enum(SUPPORTED_PLATFORMS)).max(4).default([]),
  dueAt: z
    .string()
    .datetime({ offset: true, message: 'dueAt must be a valid ISO-8601 datetime' }),
  status: z.enum(['todo', 'in_progress', 'done']).optional(),
});

const statusBodySchema = z.object({
  status: z.enum(['todo', 'in_progress', 'done']),
});

const pushSubscribeSchema = z.object({
  endpoint: z
    .string()
    .url()
    .refine((v) => v.startsWith('https://'), 'Push endpoint must use HTTPS'),
  keys: z.object({
    p256dh: z.string().min(10).max(512),
    auth: z.string().min(6).max(256),
  }),
});

const pushUnsubscribeSchema = z.object({
  endpoint: z.string().url(),
});

const uuidParamSchema = z.object({
  id: z.string().uuid(),
});

interface TaskRow {
  id: string;
  title: string;
  notes: string;
  platforms: string[];
  due_at: Date;
  status: 'todo' | 'in_progress' | 'done';
  h1_notified_at: Date | null;
  h0_notified_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface NotificationRow {
  id: string;
  task_id: string | null;
  kind: 'h_minus_1' | 'h_day' | 'system';
  title: string;
  body: string;
  read_at: Date | null;
  created_at: Date;
}

function serializeTask(row: TaskRow) {
  return {
    id: row.id,
    title: row.title,
    notes: row.notes,
    platforms: row.platforms,
    dueAt: row.due_at.toISOString(),
    status: row.status,
    h1NotifiedAt: row.h1_notified_at ? row.h1_notified_at.toISOString() : null,
    h0NotifiedAt: row.h0_notified_at ? row.h0_notified_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function serializeNotification(row: NotificationRow) {
  return {
    id: row.id,
    taskId: row.task_id,
    kind: row.kind,
    title: row.title,
    body: row.body,
    readAt: row.read_at ? row.read_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  };
}

export async function registerPlannerRoutes(
  app: FastifyInstance,
  pool: DbPool,
  config: AppConfig
): Promise<void> {
  const requireAuth = createRequireAuth(pool, config);
  const requireCsrf = createRequireCsrf(config);

  app.get(
    '/api/v1/tasks',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const userId = req.authUser!.id;
      await processDueReminders(pool, config, userId).catch(() => undefined);

      const res = await pool.query<TaskRow>(
        `SELECT id, title, notes, platforms, due_at, status,
                h1_notified_at, h0_notified_at, created_at, updated_at
         FROM content_tasks
         WHERE user_id = $1
         ORDER BY (status = 'done') ASC, due_at ASC
         LIMIT 100`,
        [userId]
      );
      return reply.send({ tasks: res.rows.map(serializeTask) });
    }
  );

  app.post(
    '/api/v1/tasks',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const parsed = taskBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: parsed.error.issues[0]?.message ?? 'Invalid content task',
        });
      }

      const userId = req.authUser!.id;
      const d = parsed.data;

      const res = await pool.query<TaskRow>(
        `INSERT INTO content_tasks (user_id, title, notes, platforms, due_at, status)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, title, notes, platforms, due_at, status,
                   h1_notified_at, h0_notified_at, created_at, updated_at`,
        [
          userId,
          d.title,
          d.notes.trim(),
          [...new Set(d.platforms)],
          new Date(d.dueAt),
          d.status ?? 'todo',
        ]
      );

      await processDueReminders(pool, config, userId).catch(() => undefined);

      return reply.code(201).send({ task: serializeTask(res.rows[0]!) });
    }
  );

  app.put(
    '/api/v1/tasks/:id',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const paramParsed = uuidParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        return reply.code(400).send({ error: 'Invalid task ID' });
      }
      const bodyParsed = taskBodySchema.safeParse(req.body);
      if (!bodyParsed.success) {
        return reply.code(400).send({
          error: bodyParsed.error.issues[0]?.message ?? 'Invalid content task',
        });
      }

      const d = bodyParsed.data;
      const newDue = new Date(d.dueAt);

      const res = await pool.query<TaskRow>(
        `UPDATE content_tasks
         SET title = $3,
             notes = $4,
             platforms = $5,
             due_at = $6,
             status = COALESCE($7, status),
             h1_notified_at = CASE WHEN due_at <> $6 THEN NULL ELSE h1_notified_at END,
             h0_notified_at = CASE WHEN due_at <> $6 THEN NULL ELSE h0_notified_at END,
             updated_at = now()
         WHERE id = $1 AND user_id = $2
         RETURNING id, title, notes, platforms, due_at, status,
                   h1_notified_at, h0_notified_at, created_at, updated_at`,
        [
          paramParsed.data.id,
          req.authUser!.id,
          d.title,
          d.notes.trim(),
          [...new Set(d.platforms)],
          newDue,
          d.status ?? null,
        ]
      );

      const row = res.rows[0];
      if (!row) {
        return reply.code(404).send({ error: 'Content task not found' });
      }
      return reply.send({ task: serializeTask(row) });
    }
  );

  app.patch(
    '/api/v1/tasks/:id/status',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const paramParsed = uuidParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        return reply.code(400).send({ error: 'Invalid task ID' });
      }
      const bodyParsed = statusBodySchema.safeParse(req.body);
      if (!bodyParsed.success) {
        return reply.code(400).send({ error: 'Invalid task status' });
      }

      const res = await pool.query<TaskRow>(
        `UPDATE content_tasks
         SET status = $3, updated_at = now()
         WHERE id = $1 AND user_id = $2
         RETURNING id, title, notes, platforms, due_at, status,
                   h1_notified_at, h0_notified_at, created_at, updated_at`,
        [paramParsed.data.id, req.authUser!.id, bodyParsed.data.status]
      );
      const row = res.rows[0];
      if (!row) {
        return reply.code(404).send({ error: 'Content task not found' });
      }
      return reply.send({ task: serializeTask(row) });
    }
  );

  app.delete(
    '/api/v1/tasks/:id',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const paramParsed = uuidParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        return reply.code(400).send({ error: 'Invalid task ID' });
      }
      const res = await pool.query(
        'DELETE FROM content_tasks WHERE id = $1 AND user_id = $2 RETURNING id',
        [paramParsed.data.id, req.authUser!.id]
      );
      if (res.rowCount === 0) {
        return reply.code(404).send({ error: 'Content task not found' });
      }
      return reply.send({ ok: true });
    }
  );

  app.get(
    '/api/v1/notifications',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const userId = req.authUser!.id;
      await processDueReminders(pool, config, userId).catch(() => undefined);

      const res = await pool.query<NotificationRow>(
        `SELECT id, task_id, kind, title, body, read_at, created_at
         FROM notifications
         WHERE user_id = $1
         ORDER BY created_at DESC
         LIMIT 40`,
        [userId]
      );

      const items = res.rows.map(serializeNotification);
      const unreadCount = items.filter((n) => !n.readAt).length;
      return reply.send({ unreadCount, notifications: items });
    }
  );

  app.post(
    '/api/v1/notifications/:id/read',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const paramParsed = uuidParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        return reply.code(400).send({ error: 'Invalid notification ID' });
      }
      await pool.query(
        `UPDATE notifications
         SET read_at = now()
         WHERE id = $1 AND user_id = $2 AND read_at IS NULL`,
        [paramParsed.data.id, req.authUser!.id]
      );
      return reply.send({ ok: true });
    }
  );

  app.post(
    '/api/v1/notifications/read-all',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      await pool.query(
        `UPDATE notifications
         SET read_at = now()
         WHERE user_id = $1 AND read_at IS NULL`,
        [req.authUser!.id]
      );
      return reply.send({ ok: true });
    }
  );

  app.get(
    '/api/v1/push/vapid-key',
    { preHandler: [requireAuth] },
    async (_req, reply) => {
      return reply.send({
        configured: Boolean(config.vapidPublicKey && config.vapidPrivateKey),
        publicKey: config.vapidPublicKey ?? null,
      });
    }
  );

  app.post(
    '/api/v1/push/subscribe',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const parsed = pushSubscribeSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: parsed.error.issues[0]?.message ?? 'Invalid push subscription',
        });
      }

      await pool.query(
        `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (endpoint)
         DO UPDATE SET
           user_id = EXCLUDED.user_id,
           p256dh = EXCLUDED.p256dh,
           auth = EXCLUDED.auth`,
        [
          req.authUser!.id,
          parsed.data.endpoint,
          parsed.data.keys.p256dh,
          parsed.data.keys.auth,
        ]
      );
      return reply.code(201).send({ ok: true });
    }
  );

  app.delete(
    '/api/v1/push/subscribe',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const parsed = pushUnsubscribeSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid endpoint' });
      }
      await pool.query(
        'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
        [req.authUser!.id, parsed.data.endpoint]
      );
      return reply.send({ ok: true });
    }
  );
}
