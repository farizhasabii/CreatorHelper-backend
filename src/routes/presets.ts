import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createRequireAuth, createRequireCsrf } from '../auth/session.js';
import type { AppConfig } from '../config.js';
import type { DbPool } from '../db.js';
import { SUPPORTED_PLATFORMS } from '../optimizer/optimizer.js';

const presetBodySchema = z.object({
  name: z.string().trim().min(1, 'Preset name is required').max(80),
  footerText: z.string().max(1500).default(''),
  defaultHashtags: z.array(z.string().max(50)).max(10).default([]),
  defaultPlatforms: z
    .array(z.enum(SUPPORTED_PLATFORMS))
    .max(4)
    .default([]),
});

const uuidParamSchema = z.object({
  id: z.string().uuid(),
});

interface PresetRow {
  id: string;
  name: string;
  footer_text: string;
  default_hashtags: string[];
  default_platforms: string[];
  created_at: Date;
  updated_at: Date;
}

function normalizeHashtagList(raw: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tag of raw) {
    const cleaned = tag
      .trim()
      .replace(/^#+/, '')
      .replace(/[^\p{L}\p{N}_]/gu, '')
      .toLowerCase();
    if (!cleaned) continue;
    const formatted = `#${cleaned}`;
    if (seen.has(formatted)) continue;
    seen.add(formatted);
    out.push(formatted);
  }
  return out;
}

function serializePreset(row: PresetRow) {
  return {
    id: row.id,
    name: row.name,
    footerText: row.footer_text,
    defaultHashtags: row.default_hashtags,
    defaultPlatforms: row.default_platforms,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function registerPresetRoutes(
  app: FastifyInstance,
  pool: DbPool,
  config: AppConfig
): Promise<void> {
  const requireAuth = createRequireAuth(pool, config);
  const requireCsrf = createRequireCsrf(config);

  app.get(
    '/api/v1/presets',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const res = await pool.query<PresetRow>(
        `SELECT id, name, footer_text, default_hashtags, default_platforms, created_at, updated_at
         FROM caption_presets
         WHERE user_id = $1
         ORDER BY updated_at DESC
         LIMIT 50`,
        [req.authUser!.id]
      );
      return reply.send({ presets: res.rows.map(serializePreset) });
    }
  );

  app.post(
    '/api/v1/presets',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const parsed = presetBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: parsed.error.issues[0]?.message ?? 'Invalid preset data',
        });
      }

      const hashtags = normalizeHashtagList(parsed.data.defaultHashtags);
      const platforms = [...new Set(parsed.data.defaultPlatforms)];

      const res = await pool.query<PresetRow>(
        `INSERT INTO caption_presets (user_id, name, footer_text, default_hashtags, default_platforms)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, footer_text, default_hashtags, default_platforms, created_at, updated_at`,
        [
          req.authUser!.id,
          parsed.data.name,
          parsed.data.footerText.trim(),
          hashtags,
          platforms,
        ]
      );
      return reply.code(201).send({ preset: serializePreset(res.rows[0]!) });
    }
  );

  app.put(
    '/api/v1/presets/:id',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const paramParsed = uuidParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        return reply.code(400).send({ error: 'Invalid preset ID' });
      }
      const bodyParsed = presetBodySchema.safeParse(req.body);
      if (!bodyParsed.success) {
        return reply.code(400).send({
          error: bodyParsed.error.issues[0]?.message ?? 'Invalid preset data',
        });
      }

      const hashtags = normalizeHashtagList(bodyParsed.data.defaultHashtags);
      const platforms = [...new Set(bodyParsed.data.defaultPlatforms)];

      const res = await pool.query<PresetRow>(
        `UPDATE caption_presets
         SET name = $3,
             footer_text = $4,
             default_hashtags = $5,
             default_platforms = $6,
             updated_at = now()
         WHERE id = $1 AND user_id = $2
         RETURNING id, name, footer_text, default_hashtags, default_platforms, created_at, updated_at`,
        [
          paramParsed.data.id,
          req.authUser!.id,
          bodyParsed.data.name,
          bodyParsed.data.footerText.trim(),
          hashtags,
          platforms,
        ]
      );

      const row = res.rows[0];
      if (!row) {
        return reply.code(404).send({ error: 'Preset not found' });
      }
      return reply.send({ preset: serializePreset(row) });
    }
  );

  app.delete(
    '/api/v1/presets/:id',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const paramParsed = uuidParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        return reply.code(400).send({ error: 'Invalid preset ID' });
      }

      const res = await pool.query(
        'DELETE FROM caption_presets WHERE id = $1 AND user_id = $2 RETURNING id',
        [paramParsed.data.id, req.authUser!.id]
      );
      if (res.rowCount === 0) {
        return reply.code(404).send({ error: 'Preset not found' });
      }
      return reply.send({ ok: true });
    }
  );
}
