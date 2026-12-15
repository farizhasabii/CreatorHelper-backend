import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createRequireAuth, createRequireCsrf } from '../auth/session.js';
import type { AppConfig } from '../config.js';
import { decryptSecret, encryptSecret } from '../crypto.js';
import type { DbPool } from '../db.js';
import {
  analyzePerformanceOffline,
  analyzePerformanceWithGemini,
  groupInsightsByVideo,
} from '../insights/analyzer.js';
import {
  computeEngagementRate,
  fetchPlatformVideoInsights,
  type VideoInsightSnapshot,
} from '../insights/fetchers.js';
import {
  mapPublishProviderToOAuthApp,
  resolveOAuthCredentials,
  withOAuthCredentials,
} from '../oauth/credentials.js';
import { isTokenExpiringSoon, refreshProviderToken } from '../oauth/refresh.js';
import { SUPPORTED_PLATFORMS } from '../optimizer/optimizer.js';
import type { PublishProvider } from '../publishers/types.js';
import { sanitizeErrorMessage } from '../worker/worker.js';

const listQuerySchema = z.object({
  provider: z.enum(SUPPORTED_PLATFORMS).optional(),
});

const refreshBodySchema = z
  .object({
    postTargetId: z.string().uuid().optional(),
  })
  .optional()
  .default({});

const analyzeBodySchema = z
  .object({
    postId: z.string().uuid().optional(),
  })
  .optional()
  .default({});

interface InsightRow {
  post_target_id: string;
  post_id: string;
  provider: PublishProvider;
  account_name: string;
  optimized_title: string;
  base_description: string;
  remote_post_id: string | null;
  remote_url: string | null;
  published_at: Date;
  original_filename: string;
  views: string | null;
  likes: string | null;
  comments: string | null;
  shares: string | null;
  saves: string | null;
  reach: string | null;
  engagement_rate: string | null;
  fetch_error: string | null;
  fetched_at: Date | null;
}

interface RefreshCandidateRow {
  post_target_id: string;
  provider: PublishProvider;
  remote_post_id: string;
  social_account_id: string;
  access_token_enc: Buffer;
  refresh_token_enc: Buffer | null;
  token_expires_at: Date | null;
}

function parseBigIntNullable(val: string | null): number | null {
  if (val === null) return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

export type InsightsFetcherFn = (
  provider: PublishProvider,
  config: AppConfig,
  accessToken: string,
  remotePostId: string
) => Promise<VideoInsightSnapshot>;

export async function registerInsightsRoutes(
  app: FastifyInstance,
  pool: DbPool,
  config: AppConfig,
  fetcher: InsightsFetcherFn = fetchPlatformVideoInsights
): Promise<void> {
  const requireAuth = createRequireAuth(pool, config);
  const requireCsrf = createRequireCsrf(config);

  app.get(
    '/api/v1/insights',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const parsed = listQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid provider filter' });
      }

      const userId = req.authUser!.id;
      const res = await pool.query<InsightRow>(
        `SELECT
           pt.id AS post_target_id,
           pt.post_id,
           pt.provider,
           sa.account_name,
           pt.optimized_title,
           p.base_description,
           pt.remote_post_id,
           pt.remote_url,
           pt.updated_at AS published_at,
           ma.original_filename,
           ti.views::text AS views,
           ti.likes::text AS likes,
           ti.comments::text AS comments,
           ti.shares::text AS shares,
           ti.saves::text AS saves,
           ti.reach::text AS reach,
           ti.engagement_rate::text AS engagement_rate,
           ti.fetch_error,
           ti.fetched_at
         FROM post_targets pt
         INNER JOIN posts p ON p.id = pt.post_id
         INNER JOIN media_assets ma ON ma.id = p.media_asset_id
         INNER JOIN social_accounts sa ON sa.id = pt.social_account_id
         LEFT JOIN target_insights ti ON ti.post_target_id = pt.id
         WHERE p.user_id = $1 AND pt.status = 'published'
         ORDER BY pt.updated_at DESC
         LIMIT 100`,
        [userId]
      );

      const allItems = res.rows.map((r) => ({
        postTargetId: r.post_target_id,
        postId: r.post_id,
        provider: r.provider,
        accountName: r.account_name,
        title: r.optimized_title,
        baseDescription: r.base_description ?? '',
        filename: r.original_filename,
        remotePostId: r.remote_post_id,
        remoteUrl: r.remote_url,
        publishedAt: r.published_at.toISOString(),
        insights: r.fetched_at
          ? {
              views: parseBigIntNullable(r.views),
              likes: parseBigIntNullable(r.likes),
              comments: parseBigIntNullable(r.comments),
              shares: parseBigIntNullable(r.shares),
              saves: parseBigIntNullable(r.saves),
              reach: parseBigIntNullable(r.reach),
              engagementRate:
                r.engagement_rate !== null ? Number(r.engagement_rate) : null,
              fetchError: r.fetch_error,
              fetchedAt: r.fetched_at.toISOString(),
            }
          : null,
      }));

      // Per-platform breakdown always covers all 4 platforms
      const platformBuckets = new Map<
        PublishProvider,
        {
          provider: PublishProvider;
          publishedCount: number;
          views: number;
          likes: number;
          comments: number;
          shares: number;
          saves: number;
          avgEngagementRate: number | null;
        }
      >();

      for (const p of SUPPORTED_PLATFORMS) {
        platformBuckets.set(p, {
          provider: p,
          publishedCount: 0,
          views: 0,
          likes: 0,
          comments: 0,
          shares: 0,
          saves: 0,
          avgEngagementRate: null,
        });
      }

      let totalViews = 0;
      let totalLikes = 0;
      let totalComments = 0;
      let totalShares = 0;
      let totalSaves = 0;

      for (const item of allItems) {
        const bucket = platformBuckets.get(item.provider)!;
        bucket.publishedCount += 1;
        if (item.insights) {
          const v = item.insights.views ?? 0;
          const l = item.insights.likes ?? 0;
          const c = item.insights.comments ?? 0;
          const sh = item.insights.shares ?? 0;
          const sv = item.insights.saves ?? 0;

          bucket.views += v;
          bucket.likes += l;
          bucket.comments += c;
          bucket.shares += sh;
          bucket.saves += sv;

          totalViews += v;
          totalLikes += l;
          totalComments += c;
          totalShares += sh;
          totalSaves += sv;
        }
      }

      const byPlatform = SUPPORTED_PLATFORMS.map((p) => {
        const b = platformBuckets.get(p)!;
        b.avgEngagementRate = computeEngagementRate({
          views: b.views,
          likes: b.likes,
          comments: b.comments,
          shares: b.shares,
          saves: b.saves,
        });
        return b;
      });

      const filteredItems = parsed.data.provider
        ? allItems.filter((item) => item.provider === parsed.data.provider)
        : allItems;

      const byVideo = groupInsightsByVideo(allItems);

      return reply.send({
        summary: {
          publishedCount: allItems.length,
          totalViews,
          totalLikes,
          totalComments,
          totalShares,
          totalSaves,
          avgEngagementRate: computeEngagementRate({
            views: totalViews,
            likes: totalLikes,
            comments: totalComments,
            shares: totalShares,
            saves: totalSaves,
          }),
        },
        byPlatform,
        byVideo,
        items: filteredItems,
      });
    }
  );

  app.post(
    '/api/v1/insights/refresh',
    {
      preHandler: [requireCsrf, requireAuth],
      config: { rateLimit: { max: 15, timeWindow: '5 minutes' } },
    },
    async (req, reply) => {
      const parsed = refreshBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid refresh request' });
      }

      const userId = req.authUser!.id;
      const targetId = parsed.data.postTargetId;

      const res = await pool.query<RefreshCandidateRow>(
        targetId
          ? `SELECT
               pt.id AS post_target_id,
               pt.provider,
               pt.remote_post_id,
               sa.id AS social_account_id,
               sa.access_token_enc,
               sa.refresh_token_enc,
               sa.token_expires_at
             FROM post_targets pt
             INNER JOIN posts p ON p.id = pt.post_id
             INNER JOIN social_accounts sa ON sa.id = pt.social_account_id
             WHERE pt.id = $1
               AND p.user_id = $2
               AND pt.status = 'published'
               AND pt.remote_post_id IS NOT NULL
             LIMIT 1`
          : `SELECT
               pt.id AS post_target_id,
               pt.provider,
               pt.remote_post_id,
               sa.id AS social_account_id,
               sa.access_token_enc,
               sa.refresh_token_enc,
               sa.token_expires_at
             FROM post_targets pt
             INNER JOIN posts p ON p.id = pt.post_id
             INNER JOIN social_accounts sa ON sa.id = pt.social_account_id
             WHERE p.user_id = $1
               AND pt.status = 'published'
               AND pt.remote_post_id IS NOT NULL
             ORDER BY pt.updated_at DESC
             LIMIT 25`,
        targetId ? [targetId, userId] : [userId]
      );

      if (targetId && res.rows.length === 0) {
        return reply.code(404).send({ error: 'Published video target not found' });
      }

      let refreshedCount = 0;
      let failedCount = 0;

      for (const row of res.rows) {
        try {
          let accessToken = decryptSecret(
            row.access_token_enc,
            config.tokenEncryptionKey
          );
          const refreshToken = row.refresh_token_enc
            ? decryptSecret(row.refresh_token_enc, config.tokenEncryptionKey)
            : null;

          if (isTokenExpiringSoon(row.token_expires_at) && refreshToken) {
            const oauthProvider = mapPublishProviderToOAuthApp(row.provider);
            const oauthCreds = await resolveOAuthCredentials(
              pool,
              config,
              userId,
              oauthProvider
            );
            const scopedConfig = withOAuthCredentials(
              config,
              oauthProvider,
              oauthCreds
            );
            const refreshed = await refreshProviderToken(
              row.provider,
              scopedConfig,
              refreshToken
            );
            if (refreshed) {
              accessToken = refreshed.accessToken;
              const accessEnc = encryptSecret(
                accessToken,
                config.tokenEncryptionKey
              );
              const refreshEnc = refreshed.refreshToken
                ? encryptSecret(refreshed.refreshToken, config.tokenEncryptionKey)
                : null;
              await pool.query(
                `UPDATE social_accounts
                 SET access_token_enc = $1,
                     refresh_token_enc = COALESCE($2, refresh_token_enc),
                     token_expires_at = COALESCE($3, token_expires_at),
                     updated_at = now()
                 WHERE id = $4`,
                [accessEnc, refreshEnc, refreshed.expiresAt, row.social_account_id]
              );
            }
          }

          const metrics = await fetcher(
            row.provider,
            config,
            accessToken,
            row.remote_post_id
          );

          await pool.query(
            `INSERT INTO target_insights (
               post_target_id, views, likes, comments, shares, saves, reach,
               engagement_rate, raw_metrics, fetch_error, fetched_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULL, now())
             ON CONFLICT (post_target_id)
             DO UPDATE SET
               views = EXCLUDED.views,
               likes = EXCLUDED.likes,
               comments = EXCLUDED.comments,
               shares = EXCLUDED.shares,
               saves = EXCLUDED.saves,
               reach = EXCLUDED.reach,
               engagement_rate = EXCLUDED.engagement_rate,
               raw_metrics = EXCLUDED.raw_metrics,
               fetch_error = NULL,
               fetched_at = now()`,
            [
              row.post_target_id,
              metrics.views,
              metrics.likes,
              metrics.comments,
              metrics.shares,
              metrics.saves,
              metrics.reach,
              metrics.engagementRate,
              JSON.stringify(metrics.rawMetrics),
            ]
          );
          refreshedCount += 1;
        } catch (error) {
          failedCount += 1;
          const sanitized = sanitizeErrorMessage(error);
          await pool.query(
            `INSERT INTO target_insights (post_target_id, fetch_error, fetched_at)
             VALUES ($1, $2, now())
             ON CONFLICT (post_target_id)
             DO UPDATE SET fetch_error = EXCLUDED.fetch_error, fetched_at = now()`,
            [row.post_target_id, sanitized]
          );
        }
      }

      return reply.send({ refreshedCount, failedCount });
    }
  );

  app.post(
    '/api/v1/insights/analyze',
    {
      preHandler: [requireCsrf, requireAuth],
      config: { rateLimit: { max: 10, timeWindow: '5 minutes' } },
    },
    async (req, reply) => {
      const parsed = analyzeBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid analyze request' });
      }

      const userId = req.authUser!.id;
      const targetPostId = parsed.data.postId;

      const res = await pool.query<InsightRow>(
        targetPostId
          ? `SELECT
               pt.id AS post_target_id, pt.post_id, pt.provider,
               sa.account_name, pt.optimized_title, p.base_description,
               pt.remote_post_id, pt.remote_url, pt.updated_at AS published_at,
               ma.original_filename,
               ti.views::text AS views, ti.likes::text AS likes,
               ti.comments::text AS comments, ti.shares::text AS shares,
               ti.saves::text AS saves, ti.reach::text AS reach,
               ti.engagement_rate::text AS engagement_rate,
               ti.fetch_error, ti.fetched_at
             FROM post_targets pt
             INNER JOIN posts p ON p.id = pt.post_id
             INNER JOIN media_assets ma ON ma.id = p.media_asset_id
             INNER JOIN social_accounts sa ON sa.id = pt.social_account_id
             LEFT JOIN target_insights ti ON ti.post_target_id = pt.id
             WHERE p.user_id = $1 AND p.id = $2 AND pt.status = 'published'
             ORDER BY pt.updated_at DESC`
          : `SELECT
               pt.id AS post_target_id, pt.post_id, pt.provider,
               sa.account_name, pt.optimized_title, p.base_description,
               pt.remote_post_id, pt.remote_url, pt.updated_at AS published_at,
               ma.original_filename,
               ti.views::text AS views, ti.likes::text AS likes,
               ti.comments::text AS comments, ti.shares::text AS shares,
               ti.saves::text AS saves, ti.reach::text AS reach,
               ti.engagement_rate::text AS engagement_rate,
               ti.fetch_error, ti.fetched_at
             FROM post_targets pt
             INNER JOIN posts p ON p.id = pt.post_id
             INNER JOIN media_assets ma ON ma.id = p.media_asset_id
             INNER JOIN social_accounts sa ON sa.id = pt.social_account_id
             LEFT JOIN target_insights ti ON ti.post_target_id = pt.id
             WHERE p.user_id = $1 AND pt.status = 'published'
             ORDER BY pt.updated_at DESC
             LIMIT 60`,
        targetPostId ? [userId, targetPostId] : [userId]
      );

      if (targetPostId && res.rows.length === 0) {
        return reply.code(404).send({ error: 'Published video not found' });
      }

      const items = res.rows.map((r) => ({
        postTargetId: r.post_target_id,
        postId: r.post_id,
        provider: r.provider,
        accountName: r.account_name,
        title: r.optimized_title,
        baseDescription: r.base_description ?? '',
        filename: r.original_filename,
        remotePostId: r.remote_post_id,
        remoteUrl: r.remote_url,
        publishedAt: r.published_at.toISOString(),
        insights: r.fetched_at
          ? {
              views: parseBigIntNullable(r.views),
              likes: parseBigIntNullable(r.likes),
              comments: parseBigIntNullable(r.comments),
              shares: parseBigIntNullable(r.shares),
              saves: parseBigIntNullable(r.saves),
              reach: parseBigIntNullable(r.reach),
              engagementRate:
                r.engagement_rate !== null ? Number(r.engagement_rate) : null,
              fetchError: r.fetch_error,
              fetchedAt: r.fetched_at.toISOString(),
            }
          : null,
      }));

      const groups = groupInsightsByVideo(items);

      // Resolve Gemini key priority: user personal key -> server .env key -> offline
      let activeApiKey: string | undefined = config.geminiApiKey;
      let activeModel = config.geminiModel;
      let keySource: 'user' | 'server' | 'offline' = config.geminiApiKey
        ? 'server'
        : 'offline';

      const aiRes = await pool.query<{
        gemini_api_key_enc: Buffer | null;
        gemini_model: string;
      }>(
        `SELECT gemini_api_key_enc, gemini_model
         FROM user_ai_settings
         WHERE user_id = $1
         LIMIT 1`,
        [userId]
      );

      const aiRow = aiRes.rows[0];
      if (aiRow?.gemini_api_key_enc) {
        activeApiKey = decryptSecret(
          aiRow.gemini_api_key_enc,
          config.tokenEncryptionKey
        );
        activeModel = aiRow.gemini_model || config.geminiModel;
        keySource = 'user';
      } else if (aiRow?.gemini_model && activeApiKey) {
        activeModel = aiRow.gemini_model;
      }

      if (!activeApiKey || groups.length === 0) {
        return reply.send({
          mode: 'offline',
          keySource,
          model: null,
          postId: targetPostId ?? null,
          analysis: analyzePerformanceOffline(groups),
        });
      }

      try {
        const analysis = await analyzePerformanceWithGemini(
          activeApiKey,
          activeModel,
          groups
        );
        return reply.send({
          mode: 'gemini',
          keySource,
          model: activeModel,
          postId: targetPostId ?? null,
          analysis,
        });
      } catch (err) {
        const cleaned = sanitizeErrorMessage(err).replaceAll(
          activeApiKey,
          '[REDACTED]'
        );
        req.log.error(
          { err: cleaned, model: activeModel, keySource },
          'Gemini performance analysis failed'
        );
        return reply.code(502).send({
          error: `Gemini analysis failed (${activeModel}): ${cleaned}`,
        });
      }
    }
  );
}
