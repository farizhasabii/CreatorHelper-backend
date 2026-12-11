import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createRequireAuth, createRequireCsrf } from '../auth/session.js';
import type { AppConfig } from '../config.js';
import type { DbPool } from '../db.js';
import { SUPPORTED_PLATFORMS } from '../optimizer/optimizer.js';

const draftBodySchema = z.object({
  title: z.string().trim().max(150).default(''),
  baseDescription: z.string().max(4500).default(''),
  mediaAssetId: z.string().uuid().nullable().optional(),
  selectedPlatforms: z.array(z.enum(SUPPORTED_PLATFORMS)).max(4).default([]),
  platformDrafts: z.record(z.string(), z.unknown()).default({}),
  platformOptions: z.record(z.string(), z.unknown()).default({}),
  scheduledAt: z
    .string()
    .datetime({ offset: true })
    .nullable()
    .optional(),
});

const uuidParamSchema = z.object({
  id: z.string().uuid(),
});

interface DraftRow {
  id: string;
  title: string;
  base_description: string;
  media_asset_id: string | null;
  selected_platforms: string[];
  platform_drafts: Record<string, unknown>;
  platform_options: Record<string, unknown>;
  scheduled_at: Date | null;
  created_at: Date;
  updated_at: Date;
  original_filename: string | null;
  mime_type: string | null;
  size_bytes: string | null;
  media_status: string | null;
}

function serializeDraft(row: DraftRow) {
  return {
    id: row.id,
    title: row.title,
    baseDescription: row.base_description,
    mediaAsset:
      row.media_asset_id && row.media_status === 'uploaded'
        ? {
            id: row.media_asset_id,
            filename: row.original_filename ?? 'video.mp4',
            mimeType: row.mime_type ?? 'video/mp4',
            sizeBytes: Number(row.size_bytes ?? 0),
            status: 'uploaded' as const,
          }
        : null,
    selectedPlatforms: row.selected_platforms,
    platformDrafts: row.platform_drafts ?? {},
    platformOptions: row.platform_options ?? {},
    scheduledAt: row.scheduled_at ? row.scheduled_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

async function verifyOwnedMedia(
  pool: DbPool,
  userId: string,
  mediaAssetId: string | null | undefined
): Promise<boolean> {
  if (!mediaAssetId) return true;
  const res = await pool.query<{ id: string }>(
    `SELECT id FROM media_assets WHERE id = $1 AND user_id = $2 LIMIT 1`,
    [mediaAssetId, userId]
  );
  return res.rows.length > 0;
}

export async function registerDraftRoutes(
  app: FastifyInstance,
  pool: DbPool,
  config: AppConfig
): Promise<void> {
  const requireAuth = createRequireAuth(pool, config);
  const requireCsrf = createRequireCsrf(config);

  app.get(
    '/api/v1/drafts',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const res = await pool.query<DraftRow>(
        `SELECT
           d.id, d.title, d.base_description, d.media_asset_id,
           d.selected_platforms, d.platform_drafts, d.platform_options,
           d.scheduled_at, d.created_at, d.updated_at,
           ma.original_filename, ma.mime_type, ma.size_bytes, ma.status AS media_status
         FROM post_drafts d
         LEFT JOIN media_assets ma ON ma.id = d.media_asset_id
         WHERE d.user_id = $1
         ORDER BY d.updated_at DESC
         LIMIT 50`,
        [req.authUser!.id]
      );
      return reply.send({ drafts: res.rows.map(serializeDraft) });
    }
  );

  app.post(
    '/api/v1/drafts',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const parsed = draftBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: parsed.error.issues[0]?.message ?? 'Invalid draft payload',
        });
      }

      const userId = req.authUser!.id;
      const d = parsed.data;
      if (!(await verifyOwnedMedia(pool, userId, d.mediaAssetId))) {
        return reply.code(404).send({ error: 'Referenced video not found' });
      }

      const autoTitle =
        d.title ||
        d.baseDescription.split(/\r?\n/)[0]?.trim().slice(0, 80) ||
        'Untitled Draft';

      const insertRes = await pool.query<{ id: string }>(
        `INSERT INTO post_drafts (
           user_id, title, base_description, media_asset_id,
           selected_platforms, platform_drafts, platform_options, scheduled_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [
          userId,
          autoTitle,
          d.baseDescription,
          d.mediaAssetId ?? null,
          [...new Set(d.selectedPlatforms)],
          JSON.stringify(d.platformDrafts),
          JSON.stringify(d.platformOptions),
          d.scheduledAt ? new Date(d.scheduledAt) : null,
        ]
      );

      const loaded = await pool.query<DraftRow>(
        `SELECT
           d.id, d.title, d.base_description, d.media_asset_id,
           d.selected_platforms, d.platform_drafts, d.platform_options,
           d.scheduled_at, d.created_at, d.updated_at,
           ma.original_filename, ma.mime_type, ma.size_bytes, ma.status AS media_status
         FROM post_drafts d
         LEFT JOIN media_assets ma ON ma.id = d.media_asset_id
         WHERE d.id = $1 AND d.user_id = $2
         LIMIT 1`,
        [insertRes.rows[0]!.id, userId]
      );

      return reply.code(201).send({ draft: serializeDraft(loaded.rows[0]!) });
    }
  );

  app.put(
    '/api/v1/drafts/:id',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const paramParsed = uuidParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        return reply.code(400).send({ error: 'Invalid draft ID' });
      }
      const bodyParsed = draftBodySchema.safeParse(req.body);
      if (!bodyParsed.success) {
        return reply.code(400).send({
          error: bodyParsed.error.issues[0]?.message ?? 'Invalid draft payload',
        });
      }

      const userId = req.authUser!.id;
      const d = bodyParsed.data;
      if (!(await verifyOwnedMedia(pool, userId, d.mediaAssetId))) {
        return reply.code(404).send({ error: 'Referenced video not found' });
      }

      const autoTitle =
        d.title ||
        d.baseDescription.split(/\r?\n/)[0]?.trim().slice(0, 80) ||
        'Untitled Draft';

      const updRes = await pool.query<{ id: string }>(
        `UPDATE post_drafts
         SET title = $3,
             base_description = $4,
             media_asset_id = $5,
             selected_platforms = $6,
             platform_drafts = $7,
             platform_options = $8,
             scheduled_at = $9,
             updated_at = now()
         WHERE id = $1 AND user_id = $2
         RETURNING id`,
        [
          paramParsed.data.id,
          userId,
          autoTitle,
          d.baseDescription,
          d.mediaAssetId ?? null,
          [...new Set(d.selectedPlatforms)],
          JSON.stringify(d.platformDrafts),
          JSON.stringify(d.platformOptions),
          d.scheduledAt ? new Date(d.scheduledAt) : null,
        ]
      );

      if (updRes.rowCount === 0) {
        return reply.code(404).send({ error: 'Draft not found' });
      }

      const loaded = await pool.query<DraftRow>(
        `SELECT
           d.id, d.title, d.base_description, d.media_asset_id,
           d.selected_platforms, d.platform_drafts, d.platform_options,
           d.scheduled_at, d.created_at, d.updated_at,
           ma.original_filename, ma.mime_type, ma.size_bytes, ma.status AS media_status
         FROM post_drafts d
         LEFT JOIN media_assets ma ON ma.id = d.media_asset_id
         WHERE d.id = $1 AND d.user_id = $2
         LIMIT 1`,
        [paramParsed.data.id, userId]
      );

      return reply.send({ draft: serializeDraft(loaded.rows[0]!) });
    }
  );

  app.delete(
    '/api/v1/drafts/:id',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const paramParsed = uuidParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        return reply.code(400).send({ error: 'Invalid draft ID' });
      }

      const res = await pool.query(
        'DELETE FROM post_drafts WHERE id = $1 AND user_id = $2 RETURNING id',
        [paramParsed.data.id, req.authUser!.id]
      );
      if (res.rowCount === 0) {
        return reply.code(404).send({ error: 'Draft not found' });
      }
      return reply.send({ ok: true });
    }
  );
}
