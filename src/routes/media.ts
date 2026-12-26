import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createRequireAuth, createRequireCsrf } from '../auth/session.js';
import type { AppConfig } from '../config.js';
import { decryptSecret } from '../crypto.js';
import type { DbPool } from '../db.js';
import {
  downloadSafeRemoteVideo,
  extractInstagramShortcode,
  fetchConnectedInstagramReels,
  isYouTubeUrl,
  type DnsLookupFn,
} from '../media/importer.js';
import {
  ALLOWED_VIDEO_MIME_TYPES,
  buildVideoStorageKey,
  type StorageAdapter,
} from '../storage/storage.js';
import { sanitizeErrorMessage } from '../worker/worker.js';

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

const importMediaBodySchema = z.discriminatedUnion('source', [
  z.object({
    source: z.literal('url'),
    url: z.string().trim().url('Enter a valid HTTPS video URL').max(2048),
  }),
  z.object({
    source: z.literal('instagram_reel'),
    reelId: z.string().trim().min(1).max(128),
  }),
]);

export interface MediaRouteDeps {
  fetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupFn;
}

const MAX_REMOTE_IMPORT_BYTES = 100 * 1024 * 1024;

export async function registerMediaRoutes(
  app: FastifyInstance,
  pool: DbPool,
  config: AppConfig,
  storage: StorageAdapter,
  deps: MediaRouteDeps = {}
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

  app.get(
    '/api/v1/media/instagram-reels',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const userId = req.authUser!.id;
      const igRes = await pool.query<{
        external_account_id: string;
        account_name: string;
        access_token_enc: Buffer;
      }>(
        `SELECT external_account_id, account_name, access_token_enc
         FROM social_accounts
         WHERE user_id = $1 AND provider = 'instagram' AND status = 'active'
         ORDER BY updated_at DESC
         LIMIT 1`,
        [userId]
      );

      const igAccount = igRes.rows[0];
      if (!igAccount) {
        return reply.send({
          connected: false,
          accountName: null,
          reels: [],
        });
      }

      try {
        const accessToken = decryptSecret(
          igAccount.access_token_enc,
          config.tokenEncryptionKey
        );
        const reels = await fetchConnectedInstagramReels(
          {
            igUserId: igAccount.external_account_id,
            accessToken,
            metaGraphVersion: config.metaGraphVersion,
            limit: 25,
          },
          deps.fetchImpl
        );
        return reply.send({
          connected: true,
          accountName: igAccount.account_name,
          reels: reels.map((r) => ({
            id: r.id,
            caption: r.caption,
            permalink: r.permalink,
            thumbnailUrl: r.thumbnailUrl,
            timestamp: r.timestamp,
          })),
        });
      } catch (err) {
        const cleaned = sanitizeErrorMessage(err);
        req.log.warn({ err: cleaned }, 'Failed to list connected Instagram Reels');
        return reply.code(502).send({
          error: `Could not load Instagram Reels: ${cleaned}`,
        });
      }
    }
  );

  app.post(
    '/api/v1/media/import',
    {
      preHandler: [requireCsrf, requireAuth],
      config: { rateLimit: { max: 10, timeWindow: '5 minutes' } },
    },
    async (req, reply) => {
      const parsed = importMediaBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: parsed.error.issues[0]?.message ?? 'Invalid import request',
        });
      }

      const userId = req.authUser!.id;
      const maxImportBytes = Math.min(config.maxVideoBytes, MAX_REMOTE_IMPORT_BYTES);

      let downloadUrl: string;
      let importedCaption: string | null = null;
      let filenameHint: string | undefined;
      let importSource: 'instagram_reel' | 'direct_url' = 'direct_url';

      const loadConnectedInstagramReels = async () => {
        const igRes = await pool.query<{
          external_account_id: string;
          access_token_enc: Buffer;
        }>(
          `SELECT external_account_id, access_token_enc
           FROM social_accounts
           WHERE user_id = $1 AND provider = 'instagram' AND status = 'active'
           ORDER BY updated_at DESC
           LIMIT 1`,
          [userId]
        );
        const igAccount = igRes.rows[0];
        if (!igAccount) {
          return null;
        }
        const accessToken = decryptSecret(
          igAccount.access_token_enc,
          config.tokenEncryptionKey
        );
        return fetchConnectedInstagramReels(
          {
            igUserId: igAccount.external_account_id,
            accessToken,
            metaGraphVersion: config.metaGraphVersion,
            limit: 50,
          },
          deps.fetchImpl
        );
      };

      if (parsed.data.source === 'instagram_reel') {
        const targetReelId = parsed.data.reelId;
        const reels = await loadConnectedInstagramReels().catch((err) => {
          throw new Error(`Instagram API error: ${sanitizeErrorMessage(err)}`);
        });
        if (!reels) {
          return reply.code(400).send({
            error: 'Connect your Instagram account in Connections first to import your Reels.',
          });
        }
        const match = reels.find((r) => r.id === targetReelId);
        if (!match) {
          return reply.code(404).send({
            error: 'Instagram Reel not found on your connected account.',
          });
        }
        downloadUrl = match.mediaUrl;
        importedCaption = match.caption || null;
        filenameHint = `instagram-reel-${match.id}.mp4`;
        importSource = 'instagram_reel';
      } else {
        const rawUrl = parsed.data.url;
        if (isYouTubeUrl(rawUrl)) {
          return reply.code(400).send({
            error:
              'YouTube does not allow automated raw video downloads. Upload your exported .mp4/.mov file directly, or paste a direct video URL / your own Instagram Reel link.',
          });
        }

        const igShortcode = extractInstagramShortcode(rawUrl);
        if (igShortcode) {
          let reels;
          try {
            reels = await loadConnectedInstagramReels();
          } catch (err) {
            return reply.code(502).send({
              error: `Could not reach Instagram API: ${sanitizeErrorMessage(err)}`,
            });
          }
          if (!reels) {
            return reply.code(400).send({
              error:
                'Connect your Instagram account in Connections first to import your own Instagram Reel by link.',
            });
          }
          const match = reels.find(
            (r) => r.permalink && extractInstagramShortcode(r.permalink) === igShortcode
          );
          if (!match) {
            return reply.code(404).send({
              error:
                'That Instagram Reel was not found on your connected Instagram account. Only your own Reels can be imported via official Meta API.',
            });
          }
          downloadUrl = match.mediaUrl;
          importedCaption = match.caption || null;
          filenameHint = `instagram-reel-${igShortcode}.mp4`;
          importSource = 'instagram_reel';
        } else {
          downloadUrl = rawUrl;
        }
      }

      try {
        const downloaded = await downloadSafeRemoteVideo(downloadUrl, {
          maxBytes: maxImportBytes,
          filenameHint,
          fetchImpl: deps.fetchImpl,
          dnsLookup: deps.dnsLookup,
        });

        const mediaAssetId = randomUUID();
        const storageKey = buildVideoStorageKey(
          userId,
          mediaAssetId,
          downloaded.mimeType
        );
        const safeFilename = downloaded.filename.replace(/[/\\]/g, '_').slice(0, 200);
        const storedBytes = await storage.uploadBuffer(
          storageKey,
          downloaded.buffer,
          downloaded.mimeType
        );

        await pool.query(
          `INSERT INTO media_assets (id, user_id, storage_key, original_filename, mime_type, size_bytes, status)
           VALUES ($1, $2, $3, $4, $5, $6, 'uploaded')`,
          [
            mediaAssetId,
            userId,
            storageKey,
            safeFilename,
            downloaded.mimeType,
            storedBytes,
          ]
        );

        let previewUrl: string | null = null;
        if (storage.driver === 's3') {
          previewUrl = await storage
            .getPresignedReadUrl(storageKey, 1800)
            .catch(() => null);
        }

        return reply.code(201).send({
          mediaAsset: {
            id: mediaAssetId,
            filename: safeFilename,
            mimeType: downloaded.mimeType,
            sizeBytes: storedBytes,
            status: 'uploaded' as const,
            storageDriver: storage.driver,
          },
          importedCaption,
          previewUrl,
          source: importSource,
        });
      } catch (err) {
        const cleaned = sanitizeErrorMessage(err);
        req.log.warn({ err: cleaned, importSource }, 'Media remote import failed');
        return reply.code(400).send({ error: cleaned });
      }
    }
  );
}
