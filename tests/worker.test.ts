import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../dist/app.js';
import type { AppConfig } from '../dist/config.js';
import { encryptSecret } from '../dist/crypto.js';
import type { DbPool } from '../dist/db.js';
import type { PublisherRegistry } from '../dist/publishers/index.js';
import { PermanentPublishError } from '../dist/publishers/types.js';
import type { StorageAdapter } from '../dist/storage/storage.js';
import { PublishWorker, sanitizeErrorMessage } from '../dist/worker/worker.js';

const testConfig: AppConfig = {
  nodeEnv: 'test',
  port: 4000,
  host: '127.0.0.1',
  frontendUrl: 'http://localhost:5173',
  backendPublicUrl: 'http://localhost:4000',
  databaseUrl: 'postgres://localhost/test',
  tokenEncryptionKey: Buffer.alloc(32, 11),
  sessionCookieName: 'sp_session',
  sessionTtlDays: 14,
  metaGraphVersion: 'v21.0',
  geminiModel: 'gemini-2.5-flash',
  storageDriver: 'local',
  localUploadDir: './uploads',
  maxVideoBytes: 500 * 1024 * 1024,
  s3Region: 'auto',
  s3ForcePathStyle: true,
  workerEnabled: false,
  workerPollMs: 3000,
};

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

test('sanitizeErrorMessage redacts Bearer, OAuth, and access_token secrets', () => {
  const cleaned = sanitizeErrorMessage(
    new Error('Auth failed: Bearer ya29.abc123_XYZ and access_token=secret999')
  );
  assert.equal(cleaned.includes('ya29.abc123_XYZ'), false);
  assert.equal(cleaned.includes('secret999'), false);
  assert.ok(cleaned.includes('[REDACTED]'));
});

test('PublishWorker publishes a job and cleans up video once all targets finish', async () => {
  const executedSql: string[] = [];
  let deletedKey: string | null = null;
  let claimedOnce = false;

  const accessEnc = encryptSecret('yt_access', testConfig.tokenEncryptionKey);
  const stubPool = {
    connect: async () => ({
      query: async (sql: string) => {
        if (sql.includes('FOR UPDATE SKIP LOCKED')) {
          if (claimedOnce) return { rows: [], rowCount: 0 };
          claimedOnce = true;
          return { rows: [{ id: 'target-1' }], rowCount: 1 };
        }
        if (sql.includes("SET status = 'uploading'")) {
          return { rows: [{ id: 'target-1', attempts: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => undefined,
    }),
    query: async (sql: string) => {
      executedSql.push(sql);
      if (sql.includes('FROM post_targets pt')) {
        return {
          rows: [
            {
              target_id: 'target-1',
              post_id: 'post-1',
              provider: 'youtube',
              optimized_title: 'My Short',
              optimized_description: 'Desc\n\n#shorts',
              hashtags: ['#shorts'],
              tags: ['tips'],
              platform_options: { privacyStatus: 'private' },
              attempts: 1,
              media_asset_id: 'media-1',
              storage_key: 'videos/u1/m1.mp4',
              mime_type: 'video/mp4',
              size_bytes: '1234',
              media_status: 'uploaded',
              social_account_id: 'acc-1',
              external_account_id: 'UC1',
              account_name: 'My Channel',
              access_token_enc: accessEnc,
              refresh_token_enc: null,
              token_expires_at: null,
              account_metadata: {},
              account_status: 'active',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FILTER (WHERE status')) {
        return { rows: [{ remaining: '0' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  } as unknown as DbPool;

  const storage = {
    driver: 'local',
    delete: async (key: string) => {
      deletedKey = key;
    },
  } as unknown as StorageAdapter;

  const publishers = {
    youtube: async () => ({
      remotePostId: 'yt_vid_99',
      remoteUrl: 'https://youtube.com/shorts/yt_vid_99',
    }),
    instagram: async () => {
      throw new PermanentPublishError('unused');
    },
    facebook: async () => {
      throw new PermanentPublishError('unused');
    },
    tiktok: async () => {
      throw new PermanentPublishError('unused');
    },
  } as PublisherRegistry;

  const worker = new PublishWorker({
    pool: stubPool,
    config: testConfig,
    storage,
    publishers,
    logger: silentLogger,
  });

  const didWork = await worker.processOne();
  assert.equal(didWork, true);
  assert.equal(deletedKey, 'videos/u1/m1.mp4');
  assert.ok(executedSql.some((s) => s.includes("SET status = 'published'")));
  assert.ok(executedSql.some((s) => s.includes("SET status = 'deleted'")));
});

test('POST /api/v1/posts enforces media ownership and retry rejects non-failed targets', async () => {
  const stubPool = {
    query: async (sql: string) => {
      if (sql.includes('FROM sessions')) {
        return {
          rows: [{ id: '11111111-1111-1111-1111-111111111111', email: 'u@example.com' }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM post_targets pt')) {
        return {
          rows: [
            {
              id: '22222222-2222-2222-2222-222222222222',
              status: 'published',
              media_status: 'deleted',
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as DbPool;

  const app = await buildApp(testConfig, stubPool);
  try {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/posts',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid_session',
        'content-type': 'application/json',
      },
      payload: {
        mediaAssetId: '33333333-3333-3333-3333-333333333333',
        baseDescription: 'Hello world',
        targets: [
          {
            socialAccountId: '44444444-4444-4444-4444-444444444444',
            provider: 'youtube',
            title: 'Test Title',
            description: 'Hello world\n\n#shorts',
            hashtags: ['#shorts'],
            tags: [],
            platformOptions: {},
          },
        ],
      },
    });
    assert.equal(createRes.statusCode, 404);

    const retryRes = await app.inject({
      method: 'POST',
      url: '/api/v1/post-targets/22222222-2222-2222-2222-222222222222/retry',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid_session',
      },
    });
    assert.equal(retryRes.statusCode, 409);
  } finally {
    await app.close();
  }
});

test('PublishWorker proactively refreshes expiring OAuth tokens before publishing', async () => {
  const executedSql: string[] = [];
  let tokenUsedByPublisher = '';
  let claimedOnce = false;

  const accessEnc = encryptSecret('expired_tt_access', testConfig.tokenEncryptionKey);
  const refreshEnc = encryptSecret('valid_tt_refresh', testConfig.tokenEncryptionKey);

  const stubPool = {
    connect: async () => ({
      query: async (sql: string) => {
        if (sql.includes('FOR UPDATE SKIP LOCKED')) {
          if (claimedOnce) return { rows: [], rowCount: 0 };
          claimedOnce = true;
          return { rows: [{ id: 'target-tt' }], rowCount: 1 };
        }
        if (sql.includes("SET status = 'uploading'")) {
          return { rows: [{ id: 'target-tt', attempts: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => undefined,
    }),
    query: async (sql: string) => {
      executedSql.push(sql);
      if (sql.includes('FROM post_targets pt')) {
        return {
          rows: [
            {
              target_id: 'target-tt',
              post_id: 'post-tt',
              provider: 'tiktok',
              optimized_title: 'TikTok Short',
              optimized_description: 'Desc',
              hashtags: ['#tips'],
              tags: [],
              platform_options: { privacyLevel: 'SELF_ONLY' },
              attempts: 1,
              media_asset_id: 'media-tt',
              storage_key: 'videos/u1/m2.mp4',
              mime_type: 'video/mp4',
              size_bytes: '1234',
              media_status: 'uploaded',
              social_account_id: 'acc-tt',
              external_account_id: 'open_1',
              account_name: 'TT User',
              access_token_enc: accessEnc,
              refresh_token_enc: refreshEnc,
              token_expires_at: new Date(Date.now() - 60_000),
              account_metadata: {},
              account_status: 'active',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FILTER (WHERE status')) {
        return { rows: [{ remaining: '1' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  } as unknown as DbPool;

  const storage = { driver: 'local' } as unknown as StorageAdapter;
  const publishers = {
    youtube: async () => {
      throw new PermanentPublishError('unused');
    },
    instagram: async () => {
      throw new PermanentPublishError('unused');
    },
    facebook: async () => {
      throw new PermanentPublishError('unused');
    },
    tiktok: async (ctx) => {
      tokenUsedByPublisher = ctx.account.accessToken;
      return { remotePostId: 'tt_999', remoteUrl: null };
    },
  } as PublisherRegistry;

  const worker = new PublishWorker({
    pool: stubPool,
    config: testConfig,
    storage,
    publishers,
    refreshTokenFn: async () => ({
      accessToken: 'fresh_tt_access',
      refreshToken: 'fresh_tt_refresh',
      expiresAt: new Date(Date.now() + 86_400_000),
    }),
    logger: silentLogger,
  });

  await worker.processOne();
  assert.equal(tokenUsedByPublisher, 'fresh_tt_access');
  assert.ok(executedSql.some((s) => s.includes('UPDATE social_accounts')));
  assert.ok(executedSql.some((s) => s.includes("SET status = 'published'")));
});
