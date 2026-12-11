import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createRequireAuth, createRequireCsrf } from '../auth/session.js';
import type { AppConfig } from '../config.js';
import type { DbPool } from '../db.js';
import {
  ALLOWED_VIDEO_MIME_TYPES,
  buildVideoStorageKey,
  type StorageAdapter,
} from '../storage/storage.js';

const presignBodySchema = z.object({
  filename: z.string().trim().min(1).max(255),
  mimeType: z
    .string()
    .trim()
    .toLowerCase()
    .refine((v) => ALLOWED_VIDEO_MIME_TYPES.has(v), {
      message: 'Only MP4 (video/mp4) and MOV (video/quicktime) videos are allowed',
    }),
  sizeBytes: z.number().int().positive(),
});

const idParamSchema = z.object({
  id: z.string().uuid(),
});

export async function registerMediaRoutes(
  app: FastifyInstance,
  pool: DbPool,
  config: AppConfig,
  storage: StorageAdapter
): Promise<void> {
  const requireAuth = createRequireAuth(pool, config);
  const requireCsrf = createRequireCsrf(config);

  app.post(
    '/api/v1/media/presign',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const parsed = presignBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: parsed.error.issues[0]?.message ?? 'Invalid upload metadata',
        });
      }

      const { filename, mimeType, sizeBytes } = parsed.data;
      if (sizeBytes > config.maxVideoBytes) {
        return reply.code(400).send({
          error: `Video exceeds maximum size of ${Math.round(config.maxVideoBytes / (1024 * 1024))} MB`,
        });
      }

      const userId = req.authUser!.id;
      const mediaAssetId = randomUUID();
      const storageKey = buildVideoStorageKey(userId, mediaAssetId, mimeType);
      const safeFilename = filename.replace(/[/\\]/g, '_').slice(0, 200);

      await pool.query(
        `INSERT INTO media_assets (id, user_id, storage_key, original_filename, mime_type, size_bytes, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'pending')`,
        [mediaAssetId, userId, storageKey, safeFilename, mimeType, sizeBytes]
      );

      const target = await storage.createUploadUrl({
        mediaAssetId,
        storageKey,
        mimeType,
        sizeBytes,
      });

      return reply.code(201).send({
        mediaAssetId,
        uploadUrl: target.uploadUrl,
        headers: target.headers,
        method: 'PUT',
        storageDriver: storage.driver,
        maxVideoBytes: config.maxVideoBytes,
      });
    }
  );

  // Encapsulated binary upload route for local development storage driver
  await app.register(async function localUploadPlugin(instance) {
    instance.addContentTypeParser(
      ['video/mp4', 'video/quicktime', 'application/octet-stream'],
      (_req, payload, done) => {
        done(null, payload);
      }
    );

    instance.put(
      '/api/v1/media/:id/upload',
      { preHandler: [requireCsrf, requireAuth] },
      async (req, reply) => {
        if (storage.driver !== 'local' || !storage.writeLocalStream) {
          return reply.code(400).send({
            error: 'Direct local upload is disabled when STORAGE_DRIVER=s3',
          });
        }

        const paramParsed = idParamSchema.safeParse(req.params);
        if (!paramParsed.success) {
          return reply.code(400).send({ error: 'Invalid media asset ID' });
        }

        const res = await pool.query<{
          id: string;
          storage_key: string;
          status: string;
        }>(
          `SELECT id, storage_key, status
           FROM media_assets
           WHERE id = $1 AND user_id = $2
           LIMIT 1`,
          [paramParsed.data.id, req.authUser!.id]
        );

        const asset = res.rows[0];
        if (!asset) {
          return reply.code(404).send({ error: 'Media asset not found' });
        }
        if (asset.status !== 'pending') {
          return reply.code(409).send({ error: 'Media asset already uploaded' });
        }

        try {
          const stream = req.body as Readable;
          const writtenBytes = await storage.writeLocalStream(
            asset.storage_key,
            stream,
            config.maxVideoBytes
          );
          return reply.send({ ok: true, sizeBytes: writtenBytes });
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Upload failed';
          return reply.code(400).send({ error: message });
        }
      }
    );
  });

  app.post(
    '/api/v1/media/:id/complete',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const paramParsed = idParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        return reply.code(400).send({ error: 'Invalid media asset ID' });
      }

      const res = await pool.query<{
        id: string;
        storage_key: string;
        original_filename: string;
        mime_type: string;
        size_bytes: string;
        status: string;
      }>(
        `SELECT id, storage_key, original_filename, mime_type, size_bytes, status
         FROM media_assets
         WHERE id = $1 AND user_id = $2
         LIMIT 1`,
        [paramParsed.data.id, req.authUser!.id]
      );

      const asset = res.rows[0];
      if (!asset) {
        return reply.code(404).send({ error: 'Media asset not found' });
      }

      const check = await storage.exists(asset.storage_key);
      if (!check.exists) {
        return reply.code(400).send({
          error: 'Uploaded video file was not found in storage',
        });
      }

      const finalSize = check.sizeBytes ?? Number(asset.size_bytes);
      await pool.query(
        `UPDATE media_assets
         SET status = 'uploaded', size_bytes = $1
         WHERE id = $2 AND user_id = $3`,
        [finalSize, asset.id, req.authUser!.id]
      );

      return reply.send({
        mediaAsset: {
          id: asset.id,
          filename: asset.original_filename,
          mimeType: asset.mime_type,
          sizeBytes: finalSize,
          status: 'uploaded',
          storageDriver: storage.driver,
        },
      });
    }
  );
}
