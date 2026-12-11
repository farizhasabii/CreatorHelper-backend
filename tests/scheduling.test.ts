import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../dist/app.js';
import type { AppConfig } from '../dist/config.js';
import type { DbPool } from '../dist/db.js';
import { validateFutureScheduleDate } from '../dist/routes/posts.js';
import type { StorageAdapter } from '../dist/storage/storage.js';

const testConfig: AppConfig = {
  nodeEnv: 'test',
  port: 4000,
  host: '127.0.0.1',
  frontendUrl: 'http://localhost:5173',
  backendPublicUrl: 'http://localhost:4000',
  databaseUrl: 'postgres://localhost/test',
  tokenEncryptionKey: Buffer.alloc(32, 14),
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

test('validateFutureScheduleDate enforces 1-minute lead and 365-day cap', () => {
  const validFuture = new Date(Date.now() + 3600_000).toISOString();
  assert.ok(validateFutureScheduleDate(validFuture) instanceof Date);

  const past = new Date(Date.now() - 60_000).toISOString();
  assert.throws(() => validateFutureScheduleDate(past), /at least 1 minute/);

  const tooFar = new Date(Date.now() + 400 * 86_400_000).toISOString();
  assert.throws(() => validateFutureScheduleDate(tooFar), /365 days/);
});

test('POST /api/v1/posts schedules across all 4 platforms and rejects past dates', async () => {
  const insertedStatuses: string[] = [];

  const stubPool = {
    query: async (sql: string) => {
      if (sql.includes('FROM sessions')) {
        return {
          rows: [{ id: '11111111-1111-1111-1111-111111111111', email: 'u@example.com' }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM media_assets')) {
        return {
          rows: [{ id: '22222222-2222-2222-2222-222222222222', status: 'uploaded' }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM social_accounts')) {
        return {
          rows: [
            { id: 'aaaa1111-1111-1111-1111-111111111111', provider: 'youtube', status: 'active' },
            { id: 'aaaa2222-2222-2222-2222-222222222222', provider: 'instagram', status: 'active' },
            { id: 'aaaa3333-3333-3333-3333-333333333333', provider: 'facebook', status: 'active' },
            { id: 'aaaa4444-4444-4444-4444-444444444444', provider: 'tiktok', status: 'active' },
          ],
          rowCount: 4,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    connect: async () => ({
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('INSERT INTO posts')) {
          return { rows: [{ id: '99999999-9999-9999-9999-999999999999' }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO post_targets')) {
          const provider = String(params?.[2]);
          const status = String(params?.[8]);
          const sched = (params?.[9] as Date | null) ?? null;
          insertedStatuses.push(status);
          return {
            rows: [
              {
                id: `target-${provider}`,
                provider,
                status,
                scheduled_at: sched,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
      release: () => undefined,
    }),
  } as unknown as DbPool;

  const app = await buildApp(testConfig, stubPool);
  try {
    const pastRes = await app.inject({
      method: 'POST',
      url: '/api/v1/posts',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
        'content-type': 'application/json',
      },
      payload: {
        mediaAssetId: '22222222-2222-2222-2222-222222222222',
        baseDescription: 'Past schedule test',
        scheduledAt: new Date(Date.now() - 60_000).toISOString(),
        targets: [
          {
            socialAccountId: 'aaaa1111-1111-1111-1111-111111111111',
            provider: 'youtube',
            title: 'Test',
            description: 'Past schedule test',
            hashtags: ['#shorts'],
            tags: [],
            platformOptions: {},
          },
        ],
      },
    });
    assert.equal(pastRes.statusCode, 400);

    const futureIso = new Date(Date.now() + 2 * 3600_000).toISOString();
    const okRes = await app.inject({
      method: 'POST',
      url: '/api/v1/posts',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
        'content-type': 'application/json',
      },
      payload: {
        mediaAssetId: '22222222-2222-2222-2222-222222222222',
        baseDescription: 'Scheduled drop for all 4 platforms',
        scheduledAt: futureIso,
        targets: [
          {
            socialAccountId: 'aaaa1111-1111-1111-1111-111111111111',
            provider: 'youtube',
            title: 'YT Title',
            description: 'Scheduled drop\n\n#shorts',
            hashtags: ['#shorts'],
            tags: [],
            platformOptions: {},
          },
          {
            socialAccountId: 'aaaa2222-2222-2222-2222-222222222222',
            provider: 'instagram',
            title: 'IG Title',
            description: 'Scheduled drop\n\n#reels',
            hashtags: ['#reels'],
            tags: [],
            platformOptions: {},
          },
          {
            socialAccountId: 'aaaa3333-3333-3333-3333-333333333333',
            provider: 'facebook',
            title: 'FB Title',
            description: 'Scheduled drop',
            hashtags: [],
            tags: [],
            platformOptions: {},
          },
          {
            socialAccountId: 'aaaa4444-4444-4444-4444-444444444444',
            provider: 'tiktok',
            title: 'TT Title',
            description: 'Scheduled drop',
            hashtags: [],
            tags: [],
            platformOptions: {},
          },
        ],
      },
    });
    assert.equal(okRes.statusCode, 202);
    assert.deepEqual(insertedStatuses, [
      'scheduled',
      'scheduled',
      'scheduled',
      'scheduled',
    ]);
  } finally {
    await app.close();
  }
});

test('Reschedule, publish-now, and cancel routes manage scheduled targets and clean up storage', async () => {
  let deletedKey: string | null = null;
  let currentStatus = 'scheduled';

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
              id: '55555555-5555-5555-5555-555555555555',
              post_id: '66666666-6666-6666-6666-666666666666',
              status: currentStatus,
              media_asset_id: '77777777-7777-7777-7777-777777777777',
              storage_key: 'videos/u1/sched.mp4',
              media_status: 'uploaded',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FILTER (WHERE status NOT IN')) {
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

  const app = await buildApp(testConfig, stubPool, storage);
  try {
    const newIso = new Date(Date.now() + 4 * 3600_000).toISOString();
    const resched = await app.inject({
      method: 'PATCH',
      url: '/api/v1/post-targets/55555555-5555-5555-5555-555555555555/schedule',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
        'content-type': 'application/json',
      },
      payload: { scheduledAt: newIso },
    });
    assert.equal(resched.statusCode, 200);
    assert.equal((resched.json() as { status: string }).status, 'scheduled');

    const pubNow = await app.inject({
      method: 'POST',
      url: '/api/v1/post-targets/55555555-5555-5555-5555-555555555555/publish-now',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
      },
    });
    assert.equal(pubNow.statusCode, 200);
    assert.equal((pubNow.json() as { status: string }).status, 'queued');

    const cancel = await app.inject({
      method: 'POST',
      url: '/api/v1/post-targets/55555555-5555-5555-5555-555555555555/cancel',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
      },
    });
    assert.equal(cancel.statusCode, 200);
    assert.equal(deletedKey, 'videos/u1/sched.mp4');

    currentStatus = 'published';
    const cancelPublished = await app.inject({
      method: 'POST',
      url: '/api/v1/post-targets/55555555-5555-5555-5555-555555555555/cancel',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
      },
    });
    assert.equal(cancelPublished.statusCode, 409);
  } finally {
    await app.close();
  }
});
