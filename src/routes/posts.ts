import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createRequireAuth, createRequireCsrf } from '../auth/session.js';
import type { AppConfig } from '../config.js';
import type { DbPool } from '../db.js';
import { SUPPORTED_PLATFORMS } from '../optimizer/optimizer.js';
import type { StorageAdapter } from '../storage/storage.js';

const MIN_SCHEDULE_LEAD_MS = 30_000;
const MAX_SCHEDULE_AHEAD_MS = 365 * 24 * 60 * 60 * 1000;

const isoDateString = z
  .string()
  .datetime({ offset: true, message: 'scheduledAt must be a valid ISO-8601 datetime with timezone' });

const targetInputSchema = z.object({
  socialAccountId: z.string().uuid(),
  provider: z.enum(SUPPORTED_PLATFORMS),
  title: z.string().trim().min(1, 'Title is required').max(120),
  description: z.string().trim().max(5000),
  hashtags: z.array(z.string().max(64)).max(15).default([]),
  tags: z.array(z.string().max(64)).max(15).default([]),
  platformOptions: z.record(z.string(), z.unknown()).default({}),
  scheduledAt: isoDateString.nullable().optional(),
});

const createPostBodySchema = z.object({
  mediaAssetId: z.string().uuid(),
  baseTitle: z.string().trim().max(150).default(''),
  baseDescription: z.string().max(4500).default(''),
  scheduledAt: isoDateString.nullable().optional(),
  targets: z
    .array(targetInputSchema)
    .min(1, 'Select at least one connected account to publish')
    .max(10),
});

const rescheduleBodySchema = z.object({
  scheduledAt: isoDateString,
});

const uuidParamSchema = z.object({
  id: z.string().uuid(),
});

interface PostRow {
  id: string;
  base_title: string;
  base_description: string;
  scheduled_at: Date | null;
  created_at: Date;
  media_asset_id: string;
  original_filename: string;
  size_bytes: string;
  media_status: string;
}

interface TargetRow {
  id: string;
  post_id: string;
  social_account_id: string;
  provider: string;
  account_name: string;
  optimized_title: string;
  optimized_description: string;
  hashtags: string[];
  tags: string[];
  status: string;
  scheduled_at: Date | null;
  remote_post_id: string | null;
  remote_url: string | null;
  attempts: number;
  last_error: string | null;
  updated_at: Date;
}

export function validateFutureScheduleDate(iso: string): Date {
  const date = new Date(iso);
  const ms = date.getTime();
  if (!Number.isFinite(ms)) {
    throw new Error('Invalid scheduledAt timestamp');
  }
  const now = Date.now();
  if (ms < now + MIN_SCHEDULE_LEAD_MS) {
    throw new Error('Scheduled time must be at least 1 minute in the future');
  }
  if (ms > now + MAX_SCHEDULE_AHEAD_MS) {
    throw new Error('Scheduled time cannot be more than 365 days in the future');
  }
  return date;
}

function serializePost(post: PostRow, targets: TargetRow[]) {
  return {
    id: post.id,
    baseTitle: post.base_title,
    baseDescription: post.base_description,
    scheduledAt: post.scheduled_at ? post.scheduled_at.toISOString() : null,
    createdAt: post.created_at.toISOString(),
    media: {
      id: post.media_asset_id,
      filename: post.original_filename,
      sizeBytes: Number(post.size_bytes),
      status: post.media_status,
    },
    targets: targets.map((t) => ({
      id: t.id,
      socialAccountId: t.social_account_id,
      provider: t.provider,
      accountName: t.account_name,
      title: t.optimized_title,
      description: t.optimized_description,
      hashtags: t.hashtags,
      tags: t.tags,
      status: t.status,
      scheduledAt: t.scheduled_at ? t.scheduled_at.toISOString() : null,
      remotePostId: t.remote_post_id,
      remoteUrl: t.remote_url,
      attempts: t.attempts,
      lastError: t.last_error,
      updatedAt: t.updated_at.toISOString(),
    })),
  };
}

export async function registerPostRoutes(
  app: FastifyInstance,
  pool: DbPool,
  config: AppConfig,
  storage?: StorageAdapter
): Promise<void> {
  const requireAuth = createRequireAuth(pool, config);
  const requireCsrf = createRequireCsrf(config);

  app.post(
    '/api/v1/posts',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const parsed = createPostBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: parsed.error.issues[0]?.message ?? 'Invalid publish request',
        });
      }

      const userId = req.authUser!.id;
      const { mediaAssetId, baseTitle, baseDescription, scheduledAt, targets } =
        parsed.data;

      let postScheduledDate: Date | null = null;
      const targetScheduleDates: Array<Date | null> = [];

      try {
        if (scheduledAt) {
          postScheduledDate = validateFutureScheduleDate(scheduledAt);
        }
        for (const t of targets) {
          if (t.scheduledAt) {
            targetScheduleDates.push(validateFutureScheduleDate(t.scheduledAt));
          } else {
            targetScheduleDates.push(postScheduledDate);
          }
        }
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Invalid scheduled time',
        });
      }

      // Verify media asset ownership and upload completion (BOLA-safe)
      const mediaRes = await pool.query<{ id: string; status: string }>(
        `SELECT id, status
         FROM media_assets
         WHERE id = $1 AND user_id = $2
         LIMIT 1`,
        [mediaAssetId, userId]
      );
      const media = mediaRes.rows[0];
      if (!media) {
        return reply.code(404).send({ error: 'Uploaded video not found' });
      }
      if (media.status !== 'uploaded') {
        return reply.code(400).send({
          error: 'Video upload is not complete or has already been cleaned up',
        });
      }

      // Verify all target social accounts belong to user and match provider
      const accountIds = [...new Set(targets.map((t) => t.socialAccountId))];
      const accRes = await pool.query<{
        id: string;
        provider: string;
        status: string;
      }>(
        `SELECT id, provider, status
         FROM social_accounts
         WHERE id = ANY($1::uuid[]) AND user_id = $2`,
        [accountIds, userId]
      );
      const accountMap = new Map(accRes.rows.map((row) => [row.id, row]));

      for (const target of targets) {
        const account = accountMap.get(target.socialAccountId);
        if (!account || account.status !== 'active') {
          return reply.code(400).send({
            error: `Selected ${target.provider} account is not active or not connected`,
          });
        }
        if (account.provider !== target.provider) {
          return reply.code(400).send({
            error: `Account provider mismatch for ${target.provider}`,
          });
        }
      }

      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const postRes = await client.query<{ id: string }>(
          `INSERT INTO posts (user_id, media_asset_id, base_title, base_description, scheduled_at)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id`,
          [userId, mediaAssetId, baseTitle, baseDescription, postScheduledDate]
        );
        const postId = postRes.rows[0]!.id;

        const createdTargets: Array<{
          id: string;
          provider: string;
          status: string;
          scheduledAt: string | null;
        }> = [];

        for (let i = 0; i < targets.length; i += 1) {
          const t = targets[i]!;
          const targetDate = targetScheduleDates[i] ?? null;
          const initialStatus = targetDate ? 'scheduled' : 'queued';

          const tRes = await client.query<{
            id: string;
            provider: string;
            status: string;
            scheduled_at: Date | null;
          }>(
            `INSERT INTO post_targets (
               post_id, social_account_id, provider,
               optimized_title, optimized_description,
               hashtags, tags, platform_options, status, scheduled_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING id, provider, status, scheduled_at`,
            [
              postId,
              t.socialAccountId,
              t.provider,
              t.title,
              t.description,
              t.hashtags,
              t.tags,
              JSON.stringify(t.platformOptions),
              initialStatus,
              targetDate,
            ]
          );
          const created = tRes.rows[0]!;
          createdTargets.push({
            id: created.id,
            provider: created.provider,
            status: created.status,
            scheduledAt: created.scheduled_at
              ? created.scheduled_at.toISOString()
              : null,
          });
        }

        await client.query('COMMIT');
        return reply.code(202).send({ postId, targets: createdTargets });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }
  );

  app.get(
    '/api/v1/posts',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const userId = req.authUser!.id;
      const postsRes = await pool.query<PostRow>(
        `SELECT
           p.id, p.base_title, p.base_description, p.scheduled_at, p.created_at,
           ma.id AS media_asset_id, ma.original_filename, ma.size_bytes, ma.status AS media_status
         FROM posts p
         INNER JOIN media_assets ma ON ma.id = p.media_asset_id
         WHERE p.user_id = $1
         ORDER BY p.created_at DESC
         LIMIT 50`,
        [userId]
      );

      if (postsRes.rows.length === 0) {
        return reply.send({ posts: [] });
      }

      const postIds = postsRes.rows.map((p) => p.id);
      const targetsRes = await pool.query<TargetRow>(
        `SELECT
           pt.id, pt.post_id, pt.social_account_id, pt.provider,
           sa.account_name, pt.optimized_title, pt.optimized_description,
           pt.hashtags, pt.tags, pt.status, pt.scheduled_at,
           pt.remote_post_id, pt.remote_url,
           pt.attempts, pt.last_error, pt.updated_at
         FROM post_targets pt
         INNER JOIN social_accounts sa ON sa.id = pt.social_account_id
         WHERE pt.post_id = ANY($1::uuid[])
         ORDER BY pt.provider ASC, pt.created_at ASC`,
        [postIds]
      );

      const byPost = new Map<string, TargetRow[]>();
      for (const row of targetsRes.rows) {
        const list = byPost.get(row.post_id) ?? [];
        list.push(row);
        byPost.set(row.post_id, list);
      }

      return reply.send({
        posts: postsRes.rows.map((p) => serializePost(p, byPost.get(p.id) ?? [])),
      });
    }
  );

  app.get(
    '/api/v1/posts/:id',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const parsed = uuidParamSchema.safeParse(req.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid post ID' });
      }

      const postRes = await pool.query<PostRow>(
        `SELECT
           p.id, p.base_title, p.base_description, p.scheduled_at, p.created_at,
           ma.id AS media_asset_id, ma.original_filename, ma.size_bytes, ma.status AS media_status
         FROM posts p
         INNER JOIN media_assets ma ON ma.id = p.media_asset_id
         WHERE p.id = $1 AND p.user_id = $2
         LIMIT 1`,
        [parsed.data.id, req.authUser!.id]
      );

      const post = postRes.rows[0];
      if (!post) {
        return reply.code(404).send({ error: 'Post not found' });
      }

      const targetsRes = await pool.query<TargetRow>(
        `SELECT
           pt.id, pt.post_id, pt.social_account_id, pt.provider,
           sa.account_name, pt.optimized_title, pt.optimized_description,
           pt.hashtags, pt.tags, pt.status, pt.scheduled_at,
           pt.remote_post_id, pt.remote_url,
           pt.attempts, pt.last_error, pt.updated_at
         FROM post_targets pt
         INNER JOIN social_accounts sa ON sa.id = pt.social_account_id
         WHERE pt.post_id = $1
         ORDER BY pt.provider ASC`,
        [post.id]
      );

      return reply.send({ post: serializePost(post, targetsRes.rows) });
    }
  );

  app.patch(
    '/api/v1/post-targets/:id/schedule',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const paramParsed = uuidParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        return reply.code(400).send({ error: 'Invalid target ID' });
      }
      const bodyParsed = rescheduleBodySchema.safeParse(req.body);
      if (!bodyParsed.success) {
        return reply.code(400).send({
          error: bodyParsed.error.issues[0]?.message ?? 'Invalid schedule time',
        });
      }

      let nextDate: Date;
      try {
        nextDate = validateFutureScheduleDate(bodyParsed.data.scheduledAt);
      } catch (err) {
        return reply.code(400).send({
          error: err instanceof Error ? err.message : 'Invalid schedule time',
        });
      }

      const checkRes = await pool.query<{
        id: string;
        status: string;
        media_status: string;
      }>(
        `SELECT pt.id, pt.status, ma.status AS media_status
         FROM post_targets pt
         INNER JOIN posts p ON p.id = pt.post_id
         INNER JOIN media_assets ma ON ma.id = p.media_asset_id
         WHERE pt.id = $1 AND p.user_id = $2
         LIMIT 1`,
        [paramParsed.data.id, req.authUser!.id]
      );

      const row = checkRes.rows[0];
      if (!row) {
        return reply.code(404).send({ error: 'Publish target not found' });
      }
      if (row.status !== 'scheduled' && row.status !== 'failed') {
        return reply.code(409).send({
          error: `Only scheduled or failed targets can be rescheduled (current status: ${row.status})`,
        });
      }
      if (row.media_status !== 'uploaded') {
        return reply.code(400).send({
          error: 'Source video was already cleaned up and cannot be scheduled',
        });
      }

      await pool.query(
        `UPDATE post_targets
         SET status = 'scheduled',
             scheduled_at = $2,
             attempts = 0,
             next_retry_at = NULL,
             last_error = NULL,
             updated_at = now()
         WHERE id = $1`,
        [row.id, nextDate]
      );

      return reply.send({
        ok: true,
        id: row.id,
        status: 'scheduled',
        scheduledAt: nextDate.toISOString(),
      });
    }
  );

  app.post(
    '/api/v1/post-targets/:id/publish-now',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const parsed = uuidParamSchema.safeParse(req.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid target ID' });
      }

      const checkRes = await pool.query<{
        id: string;
        status: string;
        media_status: string;
      }>(
        `SELECT pt.id, pt.status, ma.status AS media_status
         FROM post_targets pt
         INNER JOIN posts p ON p.id = pt.post_id
         INNER JOIN media_assets ma ON ma.id = p.media_asset_id
         WHERE pt.id = $1 AND p.user_id = $2
         LIMIT 1`,
        [parsed.data.id, req.authUser!.id]
      );

      const row = checkRes.rows[0];
      if (!row) {
        return reply.code(404).send({ error: 'Publish target not found' });
      }
      if (row.status !== 'scheduled') {
        return reply.code(409).send({
          error: `Only scheduled targets can be published immediately (current status: ${row.status})`,
        });
      }
      if (row.media_status !== 'uploaded') {
        return reply.code(400).send({
          error: 'Source video is no longer available in storage',
        });
      }

      await pool.query(
        `UPDATE post_targets
         SET status = 'queued',
             scheduled_at = NULL,
             next_retry_at = NULL,
             updated_at = now()
         WHERE id = $1`,
        [row.id]
      );

      return reply.send({ ok: true, id: row.id, status: 'queued' });
    }
  );

  app.post(
    '/api/v1/post-targets/:id/cancel',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const parsed = uuidParamSchema.safeParse(req.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid target ID' });
      }

      const checkRes = await pool.query<{
        id: string;
        post_id: string;
        status: string;
        media_asset_id: string;
        storage_key: string;
        media_status: string;
      }>(
        `SELECT pt.id, pt.post_id, pt.status,
                ma.id AS media_asset_id, ma.storage_key, ma.status AS media_status
         FROM post_targets pt
         INNER JOIN posts p ON p.id = pt.post_id
         INNER JOIN media_assets ma ON ma.id = p.media_asset_id
         WHERE pt.id = $1 AND p.user_id = $2
         LIMIT 1`,
        [parsed.data.id, req.authUser!.id]
      );

      const row = checkRes.rows[0];
      if (!row) {
        return reply.code(404).send({ error: 'Publish target not found' });
      }
      if (row.status !== 'scheduled' && row.status !== 'queued') {
        return reply.code(409).send({
          error: `Only scheduled or queued targets can be cancelled (current status: ${row.status})`,
        });
      }

      await pool.query(
        `UPDATE post_targets
         SET status = 'cancelled',
             next_retry_at = NULL,
             updated_at = now()
         WHERE id = $1`,
        [row.id]
      );

      // Clean up temporary video if no active/failed targets remain on this post
      if (storage && row.media_status === 'uploaded') {
        const remRes = await pool.query<{ remaining: string }>(
          `SELECT COUNT(*) FILTER (WHERE status NOT IN ('published', 'cancelled'))::text AS remaining
           FROM post_targets
           WHERE post_id = $1`,
          [row.post_id]
        );
        if (Number(remRes.rows[0]?.remaining ?? '1') === 0) {
          await storage.delete(row.storage_key).catch(() => undefined);
          await pool.query(
            `UPDATE media_assets SET status = 'deleted' WHERE id = $1`,
            [row.media_asset_id]
          );
        }
      }

      return reply.send({ ok: true, id: row.id, status: 'cancelled' });
    }
  );

  app.post(
    '/api/v1/post-targets/:id/retry',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const parsed = uuidParamSchema.safeParse(req.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid target ID' });
      }

      const checkRes = await pool.query<{
        id: string;
        status: string;
        media_status: string;
      }>(
        `SELECT pt.id, pt.status, ma.status AS media_status
         FROM post_targets pt
         INNER JOIN posts p ON p.id = pt.post_id
         INNER JOIN media_assets ma ON ma.id = p.media_asset_id
         WHERE pt.id = $1 AND p.user_id = $2
         LIMIT 1`,
        [parsed.data.id, req.authUser!.id]
      );

      const row = checkRes.rows[0];
      if (!row) {
        return reply.code(404).send({ error: 'Publish target not found' });
      }
      if (row.status !== 'failed') {
        return reply.code(409).send({
          error: `Only failed targets can be retried (current status: ${row.status})`,
        });
      }
      if (row.media_status !== 'uploaded') {
        return reply.code(400).send({
          error: 'Source video was already cleaned up and cannot be retried',
        });
      }

      await pool.query(
        `UPDATE post_targets
         SET status = 'queued',
             attempts = 0,
             next_retry_at = NULL,
             last_error = NULL,
             updated_at = now()
         WHERE id = $1`,
        [row.id]
      );

      return reply.send({ ok: true, id: row.id, status: 'queued' });
    }
  );
}
