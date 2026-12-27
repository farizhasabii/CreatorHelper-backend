import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createRequireAuth, createRequireCsrf } from '../auth/session.js';
import type { AppConfig } from '../config.js';
import {
  decryptSecret,
  encryptSecret,
  generatePkcePair,
  generateRandomToken,
  sha256,
} from '../crypto.js';
import type { DbPool } from '../db.js';
import {
  listOAuthAppStatuses,
  resolveOAuthCredentials,
  withOAuthCredentials,
} from '../oauth/credentials.js';
import {
  buildMetaAuthUrl,
  exchangeMetaCodeAndFetchAccounts,
  MetaOAuthError,
  type MetaPendingSelectionPayload,
} from '../oauth/meta.js';
import {
  buildTikTokAuthUrl,
  exchangeTikTokCode,
  fetchTikTokCreatorInfo,
} from '../oauth/tiktok.js';
import {
  buildYouTubeAuthUrl,
  exchangeYouTubeCode,
  YouTubeOAuthError,
} from '../oauth/youtube.js';

const OAUTH_STATE_TTL_MS = 10 * 60_000;
const PENDING_SELECTION_TTL_MS = 15 * 60_000;

const providerParamSchema = z.object({
  provider: z.enum(['youtube', 'meta', 'tiktok']),
});

const callbackQuerySchema = z.object({
  code: z.string().min(1).optional(),
  state: z.string().min(1).optional(),
  error: z.string().optional(),
});

const uuidParamSchema = z.object({
  id: z.string().uuid(),
});

const metaSelectBodySchema = z.object({
  selectionId: z.string().uuid(),
  pageId: z.string().min(1),
  connectFacebook: z.boolean().default(true),
  connectInstagram: z.boolean().default(true),
});

const oauthAppUpsertSchema = z.object({
  clientId: z
    .string()
    .trim()
    .min(4, 'Client ID / App ID is required')
    .max(256)
    .refine((v) => !/\s/.test(v), 'Client ID must not contain whitespace'),
  clientSecret: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined))
    .refine(
      (v) => v === undefined || (v.length >= 6 && v.length <= 256 && !/\s/.test(v)),
      'Client Secret must be 6–256 characters with no whitespace'
    ),
});

interface SocialAccountRow {
  id: string;
  provider: 'youtube' | 'instagram' | 'facebook' | 'tiktok';
  external_account_id: string;
  account_name: string;
  avatar_url: string | null;
  token_expires_at: Date | null;
  scopes: string[];
  status: string;
  updated_at: Date;
}

function serializeAccount(row: SocialAccountRow) {
  return {
    id: row.id,
    provider: row.provider,
    externalAccountId: row.external_account_id,
    accountName: row.account_name,
    avatarUrl: row.avatar_url,
    tokenExpiresAt: row.token_expires_at
      ? row.token_expires_at.toISOString()
      : null,
    scopes: row.scopes,
    status: row.status,
    updatedAt: row.updated_at.toISOString(),
  };
}

function redirectToConnections(
  config: AppConfig,
  params: Record<string, string>
): string {
  const url = new URL(`${config.frontendUrl}/connections`);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, v);
  }
  return url.toString();
}

export async function registerConnectionRoutes(
  app: FastifyInstance,
  pool: DbPool,
  config: AppConfig
): Promise<void> {
  const requireAuth = createRequireAuth(pool, config);
  const requireCsrf = createRequireCsrf(config);

  app.get(
    '/api/v1/connections',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const userId = req.authUser!.id;
      const [providers, res] = await Promise.all([
        listOAuthAppStatuses(pool, config, userId),
        pool.query<SocialAccountRow>(
          `SELECT id, provider, external_account_id, account_name, avatar_url,
                  token_expires_at, scopes, status, updated_at
           FROM social_accounts
           WHERE user_id = $1 AND status <> 'disconnected'
           ORDER BY provider ASC, updated_at DESC`,
          [userId]
        ),
      ]);

      return reply.send({
        providers,
        accounts: res.rows.map(serializeAccount),
      });
    }
  );

  app.put(
    '/api/v1/connections/oauth-apps/:provider',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const paramParsed = providerParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        return reply.code(400).send({ error: 'Unsupported OAuth provider' });
      }
      const bodyParsed = oauthAppUpsertSchema.safeParse(req.body);
      if (!bodyParsed.success) {
        return reply.code(400).send({
          error:
            bodyParsed.error.issues[0]?.message ??
            'Invalid OAuth app credentials',
        });
      }

      const { provider } = paramParsed.data;
      const { clientId, clientSecret } = bodyParsed.data;
      const userId = req.authUser!.id;

      if (!clientSecret) {
        // Allow updating clientId alone only if an encrypted secret is already saved
        const existing = await pool.query<{ client_id: string }>(
          `SELECT client_id FROM user_oauth_apps WHERE user_id = $1 AND provider = $2 LIMIT 1`,
          [userId, provider]
        );
        if (existing.rows.length === 0) {
          return reply.code(400).send({
            error: 'Client Secret / App Secret is required for first-time setup',
          });
        }
        await pool.query(
          `UPDATE user_oauth_apps
           SET client_id = $3, updated_at = now()
           WHERE user_id = $1 AND provider = $2`,
          [userId, provider, clientId]
        );
      } else {
        const secretEnc = encryptSecret(clientSecret, config.tokenEncryptionKey);
        const secretLast4 = clientSecret.slice(-4);
        await pool.query(
          `INSERT INTO user_oauth_apps (user_id, provider, client_id, client_secret_enc, secret_last4, updated_at)
           VALUES ($1, $2, $3, $4, $5, now())
           ON CONFLICT (user_id, provider)
           DO UPDATE SET
             client_id = EXCLUDED.client_id,
             client_secret_enc = EXCLUDED.client_secret_enc,
             secret_last4 = EXCLUDED.secret_last4,
             updated_at = now()`,
          [userId, provider, clientId, secretEnc, secretLast4]
        );
      }

      const providers = await listOAuthAppStatuses(pool, config, userId);
      return reply.send({ ok: true, providers });
    }
  );

  app.delete(
    '/api/v1/connections/oauth-apps/:provider',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const paramParsed = providerParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        return reply.code(400).send({ error: 'Unsupported OAuth provider' });
      }
      const userId = req.authUser!.id;
      await pool.query(
        'DELETE FROM user_oauth_apps WHERE user_id = $1 AND provider = $2',
        [userId, paramParsed.data.provider]
      );
      const providers = await listOAuthAppStatuses(pool, config, userId);
      return reply.send({ ok: true, providers });
    }
  );

  app.post(
    '/api/v1/oauth/:provider/start',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const parsed = providerParamSchema.safeParse(req.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Unsupported OAuth provider' });
      }

      const { provider } = parsed.data;
      const userId = req.authUser!.id;

      const creds = await resolveOAuthCredentials(pool, config, userId, provider);
      if (!creds) {
        return reply.code(503).send({
          error: `${provider.toUpperCase()} OAuth app keys are not configured yet. Click Configure Keys to add your Client ID & Secret.`,
        });
      }

      const scopedConfig = withOAuthCredentials(config, provider, creds);
      const state = generateRandomToken(32);
      const stateHash = sha256(state);
      const expiresAt = new Date(Date.now() + OAUTH_STATE_TTL_MS);

      let authUrl: string;
      let codeVerifierEnc: Buffer | null = null;

      if (provider === 'youtube') {
        const pkce = generatePkcePair();
        codeVerifierEnc = encryptSecret(pkce.verifier, config.tokenEncryptionKey);
        authUrl = buildYouTubeAuthUrl(scopedConfig, state, pkce.challenge);
      } else if (provider === 'tiktok') {
        const pkce = generatePkcePair();
        codeVerifierEnc = encryptSecret(pkce.verifier, config.tokenEncryptionKey);
        authUrl = buildTikTokAuthUrl(scopedConfig, state, pkce.challenge);
      } else {
        authUrl = buildMetaAuthUrl(scopedConfig, state);
      }

      await pool.query(
        `INSERT INTO oauth_states (user_id, provider, state_hash, code_verifier_enc, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [userId, provider, stateHash, codeVerifierEnc, expiresAt]
      );

      return reply.send({ authUrl });
    }
  );

  app.get(
    '/api/v1/oauth/:provider/callback',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const paramParsed = providerParamSchema.safeParse(req.params);
      if (!paramParsed.success) {
        return reply.redirect(
          redirectToConnections(config, { error: 'unsupported_provider' })
        );
      }

      const { provider } = paramParsed.data;
      const queryParsed = callbackQuerySchema.safeParse(req.query);
      if (!queryParsed.success) {
        return reply.redirect(
          redirectToConnections(config, { error: 'invalid_callback' })
        );
      }

      const { code, state, error } = queryParsed.data;
      if (error || !code || !state) {
        return reply.redirect(
          redirectToConnections(config, {
            error: error ? 'access_denied' : 'missing_code',
          })
        );
      }

      const userId = req.authUser!.id;
      const stateRes = await pool.query<{
        id: string;
        code_verifier_enc: Buffer | null;
      }>(
        `DELETE FROM oauth_states
         WHERE state_hash = $1
           AND user_id = $2
           AND provider = $3
           AND expires_at > now()
         RETURNING id, code_verifier_enc`,
        [sha256(state), userId, provider]
      );

      const stateRow = stateRes.rows[0];
      if (!stateRow) {
        return reply.redirect(
          redirectToConnections(config, { error: 'invalid_state' })
        );
      }

      try {
        const creds = await resolveOAuthCredentials(pool, config, userId, provider);
        if (!creds) {
          throw new Error(`Missing OAuth credentials for ${provider}`);
        }
        const scopedConfig = withOAuthCredentials(config, provider, creds);

        if (provider === 'youtube') {
          if (!stateRow.code_verifier_enc) {
            throw new Error('Missing PKCE verifier');
          }
          const codeVerifier = decryptSecret(
            stateRow.code_verifier_enc,
            config.tokenEncryptionKey
          );
          const account = await exchangeYouTubeCode(
            scopedConfig,
            code,
            codeVerifier
          );

          const accessEnc = encryptSecret(
            account.accessToken,
            config.tokenEncryptionKey
          );
          const refreshEnc = account.refreshToken
            ? encryptSecret(account.refreshToken, config.tokenEncryptionKey)
            : null;

          await pool.query(
            `INSERT INTO social_accounts (
               user_id, provider, external_account_id, account_name, avatar_url,
               access_token_enc, refresh_token_enc, token_expires_at, scopes, metadata, status
             )
             VALUES ($1, 'youtube', $2, $3, $4, $5, $6, $7, $8, $9, 'active')
             ON CONFLICT (user_id, provider, external_account_id)
             DO UPDATE SET
               account_name = EXCLUDED.account_name,
               avatar_url = EXCLUDED.avatar_url,
               access_token_enc = EXCLUDED.access_token_enc,
               refresh_token_enc = COALESCE(EXCLUDED.refresh_token_enc, social_accounts.refresh_token_enc),
               token_expires_at = EXCLUDED.token_expires_at,
               scopes = EXCLUDED.scopes,
               metadata = EXCLUDED.metadata,
               status = 'active',
               updated_at = now()`,
            [
              userId,
              account.externalAccountId,
              account.accountName,
              account.avatarUrl,
              accessEnc,
              refreshEnc,
              account.expiresAt,
              account.scopes,
              JSON.stringify(account.metadata),
            ]
          );

          return reply.redirect(
            redirectToConnections(config, { connected: 'youtube' })
          );
        }

        if (provider === 'tiktok') {
          if (!stateRow.code_verifier_enc) {
            throw new Error('Missing PKCE verifier');
          }
          const codeVerifier = decryptSecret(
            stateRow.code_verifier_enc,
            config.tokenEncryptionKey
          );
          const account = await exchangeTikTokCode(
            scopedConfig,
            code,
            codeVerifier
          );

          const accessEnc = encryptSecret(
            account.accessToken,
            config.tokenEncryptionKey
          );
          const refreshEnc = account.refreshToken
            ? encryptSecret(account.refreshToken, config.tokenEncryptionKey)
            : null;

          await pool.query(
            `INSERT INTO social_accounts (
               user_id, provider, external_account_id, account_name, avatar_url,
               access_token_enc, refresh_token_enc, token_expires_at, scopes, metadata, status
             )
             VALUES ($1, 'tiktok', $2, $3, $4, $5, $6, $7, $8, $9, 'active')
             ON CONFLICT (user_id, provider, external_account_id)
             DO UPDATE SET
               account_name = EXCLUDED.account_name,
               avatar_url = EXCLUDED.avatar_url,
               access_token_enc = EXCLUDED.access_token_enc,
               refresh_token_enc = COALESCE(EXCLUDED.refresh_token_enc, social_accounts.refresh_token_enc),
               token_expires_at = EXCLUDED.token_expires_at,
               scopes = EXCLUDED.scopes,
               metadata = EXCLUDED.metadata,
               status = 'active',
               updated_at = now()`,
            [
              userId,
              account.externalAccountId,
              account.accountName,
              account.avatarUrl,
              accessEnc,
              refreshEnc,
              account.expiresAt,
              account.scopes,
              JSON.stringify(account.metadata),
            ]
          );

          return reply.redirect(
            redirectToConnections(config, { connected: 'tiktok' })
          );
        }

        // Meta OAuth: store candidate Facebook Pages & IG accounts encrypted server-side
        const payload = await exchangeMetaCodeAndFetchAccounts(scopedConfig, code);
        if (payload.pages.length === 0) {
          return reply.redirect(
            redirectToConnections(config, { error: 'meta_no_pages' })
          );
        }

        const payloadEnc = encryptSecret(
          JSON.stringify(payload),
          config.tokenEncryptionKey
        );
        const expiresAt = new Date(Date.now() + PENDING_SELECTION_TTL_MS);

        const selRes = await pool.query<{ id: string }>(
          `INSERT INTO oauth_pending_selections (user_id, provider, payload_enc, expires_at)
           VALUES ($1, 'meta', $2, $3)
           RETURNING id`,
          [userId, payloadEnc, expiresAt]
        );

        return reply.redirect(
          redirectToConnections(config, { meta_select: selRes.rows[0]!.id })
        );
      } catch (err) {
        req.log.error({ err, provider }, 'OAuth callback exchange failed');
        const errorCode =
          err instanceof YouTubeOAuthError || err instanceof MetaOAuthError
            ? err.code
            : `${provider}_exchange_failed`;
        return reply.redirect(
          redirectToConnections(config, { error: errorCode })
        );
      }
    }
  );

  app.get(
    '/api/v1/connections/meta/pending/:id',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const parsed = uuidParamSchema.safeParse(req.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid selection ID' });
      }

      const res = await pool.query<{ payload_enc: Buffer }>(
        `SELECT payload_enc
         FROM oauth_pending_selections
         WHERE id = $1 AND user_id = $2 AND provider = 'meta' AND expires_at > now()
         LIMIT 1`,
        [parsed.data.id, req.authUser!.id]
      );

      const row = res.rows[0];
      if (!row) {
        return reply.code(404).send({ error: 'Pending Meta selection expired or not found' });
      }

      const payload = JSON.parse(
        decryptSecret(row.payload_enc, config.tokenEncryptionKey)
      ) as MetaPendingSelectionPayload;

      // Return ONLY safe display fields — never return access tokens
      return reply.send({
        selectionId: parsed.data.id,
        pages: payload.pages.map((p) => ({
          pageId: p.pageId,
          pageName: p.pageName,
          pageAvatarUrl: p.pageAvatarUrl,
          instagramAccount: p.instagramAccount,
        })),
      });
    }
  );

  app.post(
    '/api/v1/connections/meta/select',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const parsed = metaSelectBodySchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid Meta account selection' });
      }

      const { selectionId, pageId, connectFacebook, connectInstagram } = parsed.data;
      if (!connectFacebook && !connectInstagram) {
        return reply.code(400).send({
          error: 'Select at least one account (Facebook Page or Instagram)',
        });
      }

      const userId = req.authUser!.id;
      const selRes = await pool.query<{ payload_enc: Buffer }>(
        `SELECT payload_enc
         FROM oauth_pending_selections
         WHERE id = $1 AND user_id = $2 AND provider = 'meta' AND expires_at > now()
         LIMIT 1`,
        [selectionId, userId]
      );

      const row = selRes.rows[0];
      if (!row) {
        return reply.code(404).send({ error: 'Pending Meta selection expired or not found' });
      }

      const payload = JSON.parse(
        decryptSecret(row.payload_enc, config.tokenEncryptionKey)
      ) as MetaPendingSelectionPayload;

      const selectedPage = payload.pages.find((p) => p.pageId === pageId);
      if (!selectedPage) {
        return reply.code(400).send({ error: 'Selected Facebook Page not found' });
      }

      if (connectInstagram && !selectedPage.instagramAccount) {
        return reply.code(400).send({
          error: 'Selected Facebook Page has no linked Instagram Business/Creator account',
        });
      }

      const expiresAt = payload.expiresAtIso
        ? new Date(payload.expiresAtIso)
        : null;
      const userTokenEnc = encryptSecret(
        payload.userAccessToken,
        config.tokenEncryptionKey
      );
      const pageTokenEnc = encryptSecret(
        selectedPage.pageAccessToken,
        config.tokenEncryptionKey
      );

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        if (connectFacebook) {
          await client.query(
            `INSERT INTO social_accounts (
               user_id, provider, external_account_id, account_name, avatar_url,
               access_token_enc, refresh_token_enc, token_expires_at, scopes, metadata, status
             )
             VALUES ($1, 'facebook', $2, $3, $4, $5, $6, $7, $8, $9, 'active')
             ON CONFLICT (user_id, provider, external_account_id)
             DO UPDATE SET
               account_name = EXCLUDED.account_name,
               avatar_url = EXCLUDED.avatar_url,
               access_token_enc = EXCLUDED.access_token_enc,
               refresh_token_enc = EXCLUDED.refresh_token_enc,
               token_expires_at = EXCLUDED.token_expires_at,
               scopes = EXCLUDED.scopes,
               metadata = EXCLUDED.metadata,
               status = 'active',
               updated_at = now()`,
            [
              userId,
              selectedPage.pageId,
              selectedPage.pageName,
              selectedPage.pageAvatarUrl,
              pageTokenEnc,
              userTokenEnc,
              expiresAt,
              payload.scopes,
              JSON.stringify({ pageId: selectedPage.pageId }),
            ]
          );
        }

        if (connectInstagram && selectedPage.instagramAccount) {
          const ig = selectedPage.instagramAccount;
          await client.query(
            `INSERT INTO social_accounts (
               user_id, provider, external_account_id, account_name, avatar_url,
               access_token_enc, refresh_token_enc, token_expires_at, scopes, metadata, status
             )
             VALUES ($1, 'instagram', $2, $3, $4, $5, $6, $7, $8, $9, 'active')
             ON CONFLICT (user_id, provider, external_account_id)
             DO UPDATE SET
               account_name = EXCLUDED.account_name,
               avatar_url = EXCLUDED.avatar_url,
               access_token_enc = EXCLUDED.access_token_enc,
               refresh_token_enc = EXCLUDED.refresh_token_enc,
               token_expires_at = EXCLUDED.token_expires_at,
               scopes = EXCLUDED.scopes,
               metadata = EXCLUDED.metadata,
               status = 'active',
               updated_at = now()`,
            [
              userId,
              ig.id,
              `@${ig.username}`,
              ig.avatarUrl,
              userTokenEnc,
              pageTokenEnc,
              expiresAt,
              payload.scopes,
              JSON.stringify({
                linkedPageId: selectedPage.pageId,
                linkedPageName: selectedPage.pageName,
              }),
            ]
          );
        }

        await client.query(
          'DELETE FROM oauth_pending_selections WHERE id = $1 AND user_id = $2',
          [selectionId, userId]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      const updated = await pool.query<SocialAccountRow>(
        `SELECT id, provider, external_account_id, account_name, avatar_url,
                token_expires_at, scopes, status, updated_at
         FROM social_accounts
         WHERE user_id = $1 AND status <> 'disconnected'
         ORDER BY provider ASC, updated_at DESC`,
        [userId]
      );

      return reply.send({ accounts: updated.rows.map(serializeAccount) });
    }
  );

  app.get(
    '/api/v1/connections/tiktok/:id/creator-info',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      const parsed = uuidParamSchema.safeParse(req.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid connection ID' });
      }

      const res = await pool.query<{ access_token_enc: Buffer }>(
        `SELECT access_token_enc
         FROM social_accounts
         WHERE id = $1 AND user_id = $2 AND provider = 'tiktok' AND status = 'active'
         LIMIT 1`,
        [parsed.data.id, req.authUser!.id]
      );
      const row = res.rows[0];
      if (!row) {
        return reply.code(404).send({ error: 'TikTok connection not found' });
      }

      const accessToken = decryptSecret(
        row.access_token_enc,
        config.tokenEncryptionKey
      );
      const info = await fetchTikTokCreatorInfo(accessToken);
      return reply.send({ creatorInfo: info });
    }
  );

  app.delete(
    '/api/v1/connections/:id',
    { preHandler: [requireCsrf, requireAuth] },
    async (req, reply) => {
      const parsed = uuidParamSchema.safeParse(req.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid connection ID' });
      }

      const res = await pool.query(
        'DELETE FROM social_accounts WHERE id = $1 AND user_id = $2 RETURNING id',
        [parsed.data.id, req.authUser!.id]
      );

      if (res.rowCount === 0) {
        return reply.code(404).send({ error: 'Connection not found' });
      }

      return reply.send({ ok: true });
    }
  );
}
