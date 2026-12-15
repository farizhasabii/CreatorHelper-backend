import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createRequireAuth, createRequireCsrf } from '../auth/session.js';
import type { AppConfig } from '../config.js';
import { decryptSecret } from '../crypto.js';
import type { DbPool } from '../db.js';
import {
  generateOfflineOptimizations,
  MultiPlatformOptimizer,
  SUPPORTED_PLATFORMS,
} from '../optimizer/optimizer.js';
import {
  extractSearchQuery,
  fetchYouTubeTrendsWithToken,
  type TrendSample,
} from '../optimizer/trends.js';
import { sanitizeErrorMessage } from '../worker/worker.js';

const optimizeBodySchema = z.object({
  baseDescription: z.string().max(4500).default(''),
  platforms: z
    .array(z.enum(SUPPORTED_PLATFORMS))
    .min(1, 'Select at least one platform')
    .default(['youtube', 'instagram', 'facebook', 'tiktok']),
  regionCode: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .default('US'),
});

export async function registerOptimizeRoutes(
  app: FastifyInstance,
  pool: DbPool,
  config: AppConfig
): Promise<void> {
  const requireAuth = createRequireAuth(pool, config);
  const requireCsrf = createRequireCsrf(config);

  app.post(
    '/api/v1/optimize',
    {
      preHandler: [requireCsrf, requireAuth],
      config: { rateLimit: { max: 30, timeWindow: '5 minutes' } },
    },
    async (req, reply) => {
      const parsed = optimizeBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: parsed.error.issues[0]?.message ?? 'Invalid optimization input',
        });
      }

      const { baseDescription, platforms, regionCode } = parsed.data;
      const uniquePlatforms = [...new Set(platforms)];
      const userId = req.authUser!.id;

      let trendQuery = extractSearchQuery(baseDescription);
      let trends: TrendSample[] = [];

      // Use connected YouTube account for live Shorts trend lookup if available
      const ytRes = await pool.query<{ access_token_enc: Buffer }>(
        `SELECT access_token_enc
         FROM social_accounts
         WHERE user_id = $1 AND provider = 'youtube' AND status = 'active'
         ORDER BY updated_at DESC
         LIMIT 1`,
        [userId]
      );

      const ytRow = ytRes.rows[0];
      if (ytRow) {
        try {
          const accessToken = decryptSecret(
            ytRow.access_token_enc,
            config.tokenEncryptionKey
          );
          const trendData = await fetchYouTubeTrendsWithToken(
            accessToken,
            baseDescription,
            regionCode
          );
          trendQuery = trendData.query;
          trends = trendData.samples;
        } catch {
          // Degrade gracefully when token needs refresh or quota is exhausted
        }
      }

      // Resolve Gemini API key priority: user personal key -> server .env key -> offline preview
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

      if (!activeApiKey) {
        const results = generateOfflineOptimizations(
          baseDescription,
          uniquePlatforms
        );
        return reply.send({
          mode: 'offline',
          keySource,
          model: null,
          trendQuery,
          trendsCount: trends.length,
          results,
        });
      }

      try {
        const optimizer = new MultiPlatformOptimizer(activeApiKey, activeModel);
        const results = await optimizer.optimize(
          baseDescription,
          uniquePlatforms,
          trends
        );

        return reply.send({
          mode: 'gemini',
          keySource,
          model: activeModel,
          trendQuery,
          trendsCount: trends.length,
          results,
        });
      } catch (err) {
        const cleaned = sanitizeErrorMessage(err).replaceAll(
          activeApiKey,
          '[REDACTED]'
        );
        req.log.error(
          { err: cleaned, model: activeModel, keySource },
          'Gemini optimization failed'
        );
        return reply.code(502).send({
          error: `Gemini optimization failed (${activeModel}): ${cleaned}`,
        });
      }
    }
  );
}
