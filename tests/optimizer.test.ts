import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../dist/app.js';
import type { AppConfig } from '../dist/config.js';
import type { DbPool } from '../dist/db.js';
import {
  generateOfflineOptimizations,
  normalizePlatformOptimization,
} from '../dist/optimizer/optimizer.js';

const testConfig: AppConfig = {
  nodeEnv: 'test',
  port: 4000,
  host: '127.0.0.1',
  frontendUrl: 'http://localhost:5173',
  backendPublicUrl: 'http://localhost:4000',
  databaseUrl: 'postgres://localhost/test',
  tokenEncryptionKey: Buffer.alloc(32, 3),
  sessionCookieName: 'sp_session',
  sessionTtlDays: 14,
  metaGraphVersion: 'v21.0',
  geminiModel: 'gemini-2.5-flash',
  storageDriver: 'local',
  localUploadDir: './uploads',
  maxVideoBytes: 50 * 1024 * 1024,
  s3Region: 'auto',
  s3ForcePathStyle: true,
  workerEnabled: false,
  workerPollMs: 3000,
};

test('normalizePlatformOptimization enforces #shorts on YouTube only and preserves caption', () => {
  const caption = 'Crispy garlic potatoes in 15 mins! #cooking';
  const yt = normalizePlatformOptimization('youtube', caption, {
    title: 'Crispy 15-Minute Garlic Potatoes',
    hashtags: ['#cooking', '#garlicpotatoes', '#easyrecipes'],
    tags: ['garlic potatoes', 'quick dinner'],
    rationale: 'Searchable hook',
  });
  assert.ok(yt.hashtags.includes('#shorts'));
  assert.ok(yt.description.startsWith(`${caption}\n\n`));
  assert.equal(yt.description.includes('#cooking #cooking'), false);

  const ig = normalizePlatformOptimization('instagram', caption, {
    title: 'Garlic Potatoes Hack',
    hashtags: ['#shorts', '#reels', '#cooking'],
    tags: ['ignored on ig'],
    rationale: 'Reels hook',
  });
  assert.equal(ig.hashtags.includes('#shorts'), false);
  assert.deepEqual(ig.tags, []);
  assert.ok(ig.description.startsWith(caption));
});

test('POST /api/v1/optimize returns offline preview and POST /api/v1/media/presign validates MIME and size', async () => {
  const stubPool = {
    query: async (sql: string) => {
      if (sql.includes('FROM sessions')) {
        return {
          rows: [{ id: '11111111-1111-1111-1111-111111111111', email: 'u@example.com' }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as DbPool;

  const app = await buildApp(testConfig, stubPool);
  try {
    const optRes = await app.inject({
      method: 'POST',
      url: '/api/v1/optimize',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid_session',
        'content-type': 'application/json',
      },
      payload: {
        baseDescription: 'Home espresso latte art tutorial',
        platforms: ['youtube', 'instagram', 'tiktok'],
        regionCode: 'US',
      },
    });

    assert.equal(optRes.statusCode, 200);
    const optBody = optRes.json() as {
      mode: string;
      results: Record<string, { title: string; hashtags: string[]; description: string }>;
    };
    assert.equal(optBody.mode, 'offline');
    assert.ok(optBody.results.youtube?.hashtags.includes('#shorts'));
    assert.ok(optBody.results.instagram?.description.startsWith('Home espresso latte art tutorial'));

    const badMimeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/media/presign',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid_session',
        'content-type': 'application/json',
      },
      payload: {
        filename: 'malware.exe',
        mimeType: 'application/x-msdownload',
        sizeBytes: 1024,
      },
    });
    assert.equal(badMimeRes.statusCode, 400);

    const goodPresignRes = await app.inject({
      method: 'POST',
      url: '/api/v1/media/presign',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid_session',
        'content-type': 'application/json',
      },
      payload: {
        filename: 'reel.mp4',
        mimeType: 'video/mp4',
        sizeBytes: 5_000_000,
      },
    });
    assert.equal(goodPresignRes.statusCode, 201);
    const presignBody = goodPresignRes.json() as { mediaAssetId: string; storageDriver: string };
    assert.equal(presignBody.storageDriver, 'local');
    assert.ok(presignBody.mediaAssetId.length > 0);
  } finally {
    await app.close();
  }
});

test('generateOfflineOptimizations covers all four platforms cleanly', () => {
  const res = generateOfflineOptimizations('Quick street photography tips', [
    'youtube',
    'instagram',
    'facebook',
    'tiktok',
  ]);
  assert.equal(Object.keys(res).length, 4);
  assert.ok(res.youtube.hashtags.includes('#shorts'));
  assert.equal(res.tiktok.hashtags.includes('#shorts'), false);
});
