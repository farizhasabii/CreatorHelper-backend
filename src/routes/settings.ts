import { GoogleGenAI } from '@google/genai';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createRequireAuth, createRequireCsrf } from '../auth/session.js';
import type { AppConfig } from '../config.js';
import { decryptSecret, encryptSecret } from '../crypto.js';
import type { DbPool } from '../db.js';
import { sanitizeErrorMessage } from '../worker/worker.js';

export const RECOMMENDED_GEMINI_MODELS = [
  'gemini-3.5-flash-lite',
  'gemini-3.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-pro',
] as const;

const modelSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9._-]{3,64}$/, 'Invalid Gemini model name');

const apiKeySchema = z
  .string()
  .trim()
  .min(20, 'Gemini API key looks too short')
  .max(256, 'Gemini API key is too long')
  .refine((v) => !/\s/.test(v), 'Gemini API key must not contain whitespace');

const updateSettingsSchema = z.object({
  geminiApiKey: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined))
    .pipe(apiKeySchema.optional()),
  geminiModel: modelSchema.optional(),
});

const testKeySchema = z
  .object({
    geminiApiKey: z
      .string()
      .optional()
      .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined))
      .pipe(apiKeySchema.optional()),
    geminiModel: modelSchema.optional(),
  })
  .optional()
  .default({});

interface AiSettingsRow {
  gemini_api_key_enc: Buffer | null;
  gemini_key_last4: string | null;
  gemini_model: string;
  updated_at: Date;
}

export type GeminiKeyTesterFn = (
  apiKey: string,
  model: string
) => Promise<void>;

async function defaultTestGeminiKey(
  apiKey: string,
  model: string
): Promise<void> {
  const ai = new GoogleGenAI({ apiKey });
  const res = await ai.models.generateContent({
    model,
    contents: 'Reply with OK',
    config: { maxOutputTokens: 8, temperature: 0 },
  });
  if (!res.text) {
    throw new Error('Gemini returned an empty response');
  }
}

function buildStatusResponse(
  row: AiSettingsRow | undefined,
  config: AppConfig
) {
  const hasPersonalKey = Boolean(row?.gemini_api_key_enc);
  const hasServerFallbackKey = Boolean(config.geminiApiKey);
  const effectiveSource = hasPersonalKey
    ? 'user'
    : hasServerFallbackKey
      ? 'server'
      : 'offline';

  return {
    hasPersonalKey,
    keyMask:
      hasPersonalKey && row?.gemini_key_last4
        ? `••••••••${row.gemini_key_last4}`
        : null,
    model: row?.gemini_model ?? config.geminiModel,
    hasServerFallbackKey,
    effectiveSource,
    recommendedModels: RECOMMENDED_GEMINI_MODELS,
    updatedAt: row?.updated_at ? row.updated_at.toISOString() : null,
  };
}

export async function registerSettingsRoutes(
  app: FastifyInstance,
  pool: DbPool,
  config: AppConfig,
  testGeminiKey: GeminiKeyTesterFn = defaultTestGeminiKey
): Promise<void> {
  const requireAuth = createRequireAuth(pool, config);
  const requireCsrf = createRequireCsrf(config);

  app.get(
    '/api/v1/settings/ai',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const res = await pool.query<AiSettingsRow>(
        `SELECT gemini_api_key_enc, gemini_key_last4, gemini_model, updated_at
         FROM user_ai_settings
         WHERE user_id = $1
         LIMIT 1`,
        [req.authUser!.id]
      );
      return reply.send({
        settings: buildStatusResponse(res.rows[0], config),
      });
    }
  );

  app.put(
    '/api/v1/settings/ai',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const parsed = updateSettingsSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: parsed.error.issues[0]?.message ?? 'Invalid AI settings',
        });
      }

      const { geminiApiKey, geminiModel } = parsed.data;
      if (!geminiApiKey && !geminiModel) {
        return reply.code(400).send({
          error: 'Provide a Gemini API key or model to update',
        });
      }

      const userId = req.authUser!.id;
      const keyEnc = geminiApiKey
        ? encryptSecret(geminiApiKey, config.tokenEncryptionKey)
        : null;
      const keyLast4 = geminiApiKey ? geminiApiKey.slice(-4) : null;
      const modelToSave = geminiModel ?? config.geminiModel;

      const res = await pool.query<AiSettingsRow>(
        `INSERT INTO user_ai_settings (user_id, gemini_api_key_enc, gemini_key_last4, gemini_model, updated_at)
         VALUES ($1, $2, $3, $4, now())
         ON CONFLICT (user_id)
         DO UPDATE SET
           gemini_api_key_enc = COALESCE(EXCLUDED.gemini_api_key_enc, user_ai_settings.gemini_api_key_enc),
           gemini_key_last4 = COALESCE(EXCLUDED.gemini_key_last4, user_ai_settings.gemini_key_last4),
           gemini_model = COALESCE($5, user_ai_settings.gemini_model),
           updated_at = now()
         RETURNING gemini_api_key_enc, gemini_key_last4, gemini_model, updated_at`,
        [
          userId,
          keyEnc,
          keyLast4,
          modelToSave,
          geminiModel ?? null,
        ]
      );

      return reply.send({
        settings: buildStatusResponse(res.rows[0], config),
      });
    }
  );

  app.post(
    '/api/v1/settings/ai/test',
    {
      preHandler: [requireCsrf, requireAuth],
      config: { rateLimit: { max: 10, timeWindow: '5 minutes' } },
    },
    async (req, reply) => {
      const parsed = testKeySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: parsed.error.issues[0]?.message ?? 'Invalid API key format',
        });
      }

      let apiKey = parsed.data.geminiApiKey;
      let model = parsed.data.geminiModel;

      if (!apiKey || !model) {
        const res = await pool.query<AiSettingsRow>(
          `SELECT gemini_api_key_enc, gemini_key_last4, gemini_model, updated_at
           FROM user_ai_settings
           WHERE user_id = $1
           LIMIT 1`,
          [req.authUser!.id]
        );
        const row = res.rows[0];
        if (!apiKey && row?.gemini_api_key_enc) {
          apiKey = decryptSecret(
            row.gemini_api_key_enc,
            config.tokenEncryptionKey
          );
        }
        if (!model) {
          model = row?.gemini_model ?? config.geminiModel;
        }
      }

      if (!apiKey) {
        return reply.code(400).send({
          error: 'Enter a Gemini API key or save one first before testing.',
        });
      }

      try {
        await testGeminiKey(apiKey, model);
        return reply.send({ ok: true, model });
      } catch (err) {
        const cleaned = sanitizeErrorMessage(err).replace(apiKey, '[REDACTED]');
        return reply.code(400).send({
          error: `Gemini API key test failed: ${cleaned}`,
        });
      }
    }
  );

  app.delete(
    '/api/v1/settings/ai/key',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const res = await pool.query<AiSettingsRow>(
        `UPDATE user_ai_settings
         SET gemini_api_key_enc = NULL,
             gemini_key_last4 = NULL,
             updated_at = now()
         WHERE user_id = $1
         RETURNING gemini_api_key_enc, gemini_key_last4, gemini_model, updated_at`,
        [req.authUser!.id]
      );

      return reply.send({
        settings: buildStatusResponse(res.rows[0], config),
      });
    }
  );
}
