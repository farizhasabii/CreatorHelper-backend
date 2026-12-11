import type { AppConfig } from '../config.js';
import { decryptSecret, encryptSecret } from '../crypto.js';
import type { DbPool } from '../db.js';
import {
  mapPublishProviderToOAuthApp,
  resolveOAuthCredentials,
  withOAuthCredentials,
} from '../oauth/credentials.js';
import {
  isTokenExpiringSoon,
  refreshProviderToken,
  type RefreshedTokenResult,
} from '../oauth/refresh.js';
import {
  defaultPublishers,
  type PublisherRegistry,
} from '../publishers/index.js';
import {
  PermanentPublishError,
  type PublishProvider,
} from '../publishers/types.js';
import type { StorageAdapter } from '../storage/storage.js';

const MAX_ATTEMPTS = 3;

interface ClaimedJobRow {
  target_id: string;
  post_id: string;
  user_id: string;
  provider: PublishProvider;
  optimized_title: string;
  optimized_description: string;
  hashtags: string[];
  tags: string[];
  platform_options: Record<string, unknown>;
  attempts: number;
  media_asset_id: string;
  storage_key: string;
  mime_type: string;
  size_bytes: string;
  media_status: string;
  social_account_id: string;
  external_account_id: string;
  account_name: string;
  access_token_enc: Buffer;
  refresh_token_enc: Buffer | null;
  token_expires_at: Date | null;
  account_metadata: Record<string, unknown>;
  account_status: string;
}

export function sanitizeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/(Bearer|OAuth)\s+[A-Za-z0-9._~+/-]+=*/gi, '$1 [REDACTED]')
    .replace(/access_token=[^&\s]+/gi, 'access_token=[REDACTED]')
    .slice(0, 400);
}

export class PublishWorker {
  private readonly pool: DbPool;
  private readonly config: AppConfig;
  private readonly storage: StorageAdapter;
  private readonly publishers: PublisherRegistry;
  private readonly refreshTokenFn: (
    provider: PublishProvider,
    config: AppConfig,
    refreshToken: string | null
  ) => Promise<RefreshedTokenResult | null>;
  private readonly pollMs: number;
  private readonly logger: Pick<Console, 'info' | 'warn' | 'error'>;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;

  constructor(params: {
    pool: DbPool;
    config: AppConfig;
    storage: StorageAdapter;
    publishers?: PublisherRegistry;
    refreshTokenFn?: (
      provider: PublishProvider,
      config: AppConfig,
      refreshToken: string | null
    ) => Promise<RefreshedTokenResult | null>;
    pollMs?: number;
    logger?: Pick<Console, 'info' | 'warn' | 'error'>;
  }) {
    this.pool = params.pool;
    this.config = params.config;
    this.storage = params.storage;
    this.publishers = params.publishers ?? defaultPublishers;
    this.refreshTokenFn = params.refreshTokenFn ?? refreshProviderToken;
    this.pollMs = params.pollMs ?? params.config.workerPollMs;
    this.logger = params.logger ?? console;
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.logger.info(`[worker] Started publish worker (poll every ${this.pollMs}ms)`);
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollMs);
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      // Drain available jobs one at a time until queue is empty
      while (!this.stopped) {
        const processed = await this.processOne();
        if (!processed) break;
      }
    } catch (error) {
      this.logger.error(`[worker] Loop error: ${sanitizeErrorMessage(error)}`);
    } finally {
      this.ticking = false;
    }
  }

  private async claimNextTarget(): Promise<{ id: string; attempts: number } | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const selectRes = await client.query<{ id: string }>(
        `SELECT id
         FROM post_targets
         WHERE (
           status = 'queued'
           AND (next_retry_at IS NULL OR next_retry_at <= now())
         ) OR (
           status = 'scheduled'
           AND scheduled_at IS NOT NULL
           AND scheduled_at <= now()
         )
         ORDER BY COALESCE(scheduled_at, created_at) ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1`
      );

      const candidate = selectRes.rows[0];
      if (!candidate) {
        await client.query('COMMIT');
        return null;
      }

      const updateRes = await client.query<{ id: string; attempts: number }>(
        `UPDATE post_targets
         SET status = 'uploading', attempts = attempts + 1, updated_at = now()
         WHERE id = $1
         RETURNING id, attempts`,
        [candidate.id]
      );
      await client.query('COMMIT');
      return updateRes.rows[0] ?? null;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async processOne(): Promise<boolean> {
    const claimed = await this.claimNextTarget();
    if (!claimed) return false;

    const detailRes = await this.pool.query<ClaimedJobRow>(
      `SELECT
         pt.id AS target_id,
         pt.post_id,
         p.user_id,
         pt.provider,
         pt.optimized_title,
         pt.optimized_description,
         pt.hashtags,
         pt.tags,
         pt.platform_options,
         pt.attempts,
         ma.id AS media_asset_id,
         ma.storage_key,
         ma.mime_type,
         ma.size_bytes,
         ma.status AS media_status,
         sa.id AS social_account_id,
         sa.external_account_id,
         sa.account_name,
         sa.access_token_enc,
         sa.refresh_token_enc,
         sa.token_expires_at,
         sa.metadata AS account_metadata,
         sa.status AS account_status
       FROM post_targets pt
       INNER JOIN posts p ON p.id = pt.post_id
       INNER JOIN media_assets ma ON ma.id = p.media_asset_id
       INNER JOIN social_accounts sa ON sa.id = pt.social_account_id
       WHERE pt.id = $1
       LIMIT 1`,
      [claimed.id]
    );

    const job = detailRes.rows[0];
    if (!job) {
      await this.pool.query(
        `UPDATE post_targets
         SET status = 'failed', last_error = 'Associated post, media, or account missing', updated_at = now()
         WHERE id = $1`,
        [claimed.id]
      );
      return true;
    }

    try {
      if (job.media_status !== 'uploaded') {
        throw new PermanentPublishError(
          'Source video is no longer available in storage'
        );
      }
      if (job.account_status !== 'active') {
        throw new PermanentPublishError(
          `Connected ${job.provider} account requires re-authorization`
        );
      }

      let accessToken = decryptSecret(
        job.access_token_enc,
        this.config.tokenEncryptionKey
      );
      let refreshToken = job.refresh_token_enc
        ? decryptSecret(job.refresh_token_enc, this.config.tokenEncryptionKey)
        : null;

      const oauthAppProvider = mapPublishProviderToOAuthApp(job.provider);
      const oauthCreds = job.user_id
        ? await resolveOAuthCredentials(
            this.pool,
            this.config,
            job.user_id,
            oauthAppProvider
          )
        : null;
      const scopedConfig = withOAuthCredentials(
        this.config,
        oauthAppProvider,
        oauthCreds
      );

      if (isTokenExpiringSoon(job.token_expires_at) && refreshToken) {
        try {
          const refreshed = await this.refreshTokenFn(
            job.provider,
            scopedConfig,
            refreshToken
          );
          if (refreshed) {
            accessToken = refreshed.accessToken;
            if (refreshed.refreshToken) {
              refreshToken = refreshed.refreshToken;
            }
            const accessEnc = encryptSecret(
              accessToken,
              this.config.tokenEncryptionKey
            );
            const refreshEnc = refreshed.refreshToken
              ? encryptSecret(refreshed.refreshToken, this.config.tokenEncryptionKey)
              : null;
            await this.pool.query(
              `UPDATE social_accounts
               SET access_token_enc = $1,
                   refresh_token_enc = COALESCE($2, refresh_token_enc),
                   token_expires_at = COALESCE($3, token_expires_at),
                   updated_at = now()
               WHERE id = $4`,
              [accessEnc, refreshEnc, refreshed.expiresAt, job.social_account_id]
            );
          }
        } catch (refreshError) {
          await this.pool.query(
            `UPDATE social_accounts SET status = 'needs_reauth', updated_at = now() WHERE id = $1`,
            [job.social_account_id]
          );
          throw new PermanentPublishError(
            `${job.provider} token refresh failed; please reconnect your account (${sanitizeErrorMessage(refreshError)})`
          );
        }
      }

      const publisher = this.publishers[job.provider];
      const result = await publisher({
        config: scopedConfig,
        storage: this.storage,
        storageKey: job.storage_key,
        mimeType: job.mime_type,
        sizeBytes: Number(job.size_bytes),
        account: {
          id: job.social_account_id,
          provider: job.provider,
          externalAccountId: job.external_account_id,
          accountName: job.account_name,
          accessToken,
          refreshToken,
          metadata: job.account_metadata ?? {},
        },
        title: job.optimized_title,
        description: job.optimized_description,
        hashtags: job.hashtags ?? [],
        tags: job.tags ?? [],
        platformOptions: job.platform_options ?? {},
      });

      if (result.refreshedAccessToken) {
        const encrypted = encryptSecret(
          result.refreshedAccessToken,
          this.config.tokenEncryptionKey
        );
        await this.pool.query(
          `UPDATE social_accounts
           SET access_token_enc = $1,
               token_expires_at = COALESCE($2, token_expires_at),
               updated_at = now()
           WHERE id = $3`,
          [encrypted, result.refreshedExpiresAt ?? null, job.social_account_id]
        );
      }

      await this.pool.query(
        `UPDATE post_targets
         SET status = 'published',
             remote_post_id = $2,
             remote_url = $3,
             last_error = NULL,
             next_retry_at = NULL,
             updated_at = now()
         WHERE id = $1`,
        [job.target_id, result.remotePostId, result.remoteUrl]
      );

      this.logger.info(
        `[worker] Published target ${job.target_id} (${job.provider}) -> ${result.remoteUrl ?? result.remotePostId}`
      );

      await this.cleanupMediaIfAllPublished(
        job.post_id,
        job.media_asset_id,
        job.storage_key
      );
    } catch (error) {
      const sanitized = sanitizeErrorMessage(error);
      const isPermanent =
        error instanceof PermanentPublishError || job.attempts >= MAX_ATTEMPTS;

      if (isPermanent) {
        await this.pool.query(
          `UPDATE post_targets
           SET status = 'failed',
               last_error = $2,
               next_retry_at = NULL,
               updated_at = now()
           WHERE id = $1`,
          [job.target_id, sanitized]
        );
        this.logger.error(
          `[worker] Target ${job.target_id} (${job.provider}) failed permanently: ${sanitized}`
        );
      } else {
        const backoffSeconds = 30 * 2 ** (job.attempts - 1);
        const nextRetryAt = new Date(Date.now() + backoffSeconds * 1000);
        await this.pool.query(
          `UPDATE post_targets
           SET status = 'queued',
               last_error = $2,
               next_retry_at = $3,
               updated_at = now()
           WHERE id = $1`,
          [job.target_id, sanitized, nextRetryAt]
        );
        this.logger.warn(
          `[worker] Target ${job.target_id} (${job.provider}) failed attempt ${job.attempts}/${MAX_ATTEMPTS}; retrying in ${backoffSeconds}s: ${sanitized}`
        );
      }
    }

    return true;
  }

  private async cleanupMediaIfAllPublished(
    postId: string,
    mediaAssetId: string,
    storageKey: string
  ): Promise<void> {
    const res = await this.pool.query<{ remaining: string }>(
      `SELECT COUNT(*) FILTER (WHERE status NOT IN ('published', 'cancelled'))::text AS remaining
       FROM post_targets
       WHERE post_id = $1`,
      [postId]
    );
    const remaining = Number(res.rows[0]?.remaining ?? '1');
    if (remaining > 0) return;

    try {
      await this.storage.delete(storageKey);
      await this.pool.query(
        `UPDATE media_assets SET status = 'deleted' WHERE id = $1`,
        [mediaAssetId]
      );
      this.logger.info(
        `[worker] Cleaned up video ${storageKey} after all targets published.`
      );
    } catch (error) {
      this.logger.warn(
        `[worker] Cleanup skipped for ${storageKey}: ${sanitizeErrorMessage(error)}`
      );
    }
  }
}
