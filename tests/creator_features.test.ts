import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../dist/app.js';
import type { AppConfig } from '../dist/config.js';
import type { DbPool } from '../dist/db.js';
import {
  analyzePerformanceOffline,
  groupInsightsByVideo,
} from '../dist/insights/analyzer.js';

const testConfig: AppConfig = {
  nodeEnv: 'test',
  port: 4000,
  host: '127.0.0.1',
  frontendUrl: 'http://localhost:5173',
  backendPublicUrl: 'http://localhost:4000',
  databaseUrl: 'postgres://localhost/test',
  tokenEncryptionKey: Buffer.alloc(32, 21),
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

test('groupInsightsByVideo groups same video across platforms and picks winnerProvider', () => {
  const now = new Date().toISOString();
  const groups = groupInsightsByVideo([
    {
      postTargetId: 't1',
      postId: 'post-1',
      provider: 'youtube',
      accountName: 'YT',
      title: 'Potatoes YT',
      filename: 'potatoes.mp4',
      baseDescription: 'Crispy potatoes',
      remotePostId: 'yt1',
      remoteUrl: 'https://youtube.com/shorts/yt1',
      publishedAt: now,
      insights: {
        views: 2500,
        likes: 200,
        comments: 15,
        shares: null,
        saves: null,
        reach: null,
        engagementRate: 8.6,
        fetchError: null,
        fetchedAt: now,
      },
    },
    {
      postTargetId: 't2',
      postId: 'post-1',
      provider: 'tiktok',
      accountName: '@tt',
      title: 'Potatoes TT',
      filename: 'potatoes.mp4',
      baseDescription: 'Crispy potatoes',
      remotePostId: '7441',
      remoteUrl: null,
      publishedAt: now,
      insights: {
        views: 18000,
        likes: 2100,
        comments: 90,
        shares: 310,
        saves: null,
        reach: null,
        engagementRate: 13.89,
        fetchError: null,
        fetchedAt: now,
      },
    },
  ]);

  assert.equal(groups.length, 1);
  assert.equal(groups[0]?.totalViews, 20500);
  assert.equal(groups[0]?.winnerProvider, 'tiktok');
  assert.ok(groups[0]?.platforms.youtube);
  assert.ok(groups[0]?.platforms.tiktok);

  const analysis = analyzePerformanceOffline(groups);
  assert.ok(analysis.summary.includes('tiktok'));
  assert.equal(analysis.nextHookIdeas.length, 3);
});

test('Presets normalize hashtags, drafts verify media ownership, and /insights/analyze runs offline fallback', async () => {
  const now = new Date();
  const stubPool = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM sessions')) {
        return {
          rows: [{ id: '11111111-1111-1111-1111-111111111111', email: 'u@example.com' }],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO caption_presets')) {
        return {
          rows: [
            {
              id: 'aaaa1111-1111-1111-1111-111111111111',
              name: params?.[1],
              footer_text: params?.[2],
              default_hashtags: params?.[3],
              default_platforms: params?.[4],
              created_at: now,
              updated_at: now,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM media_assets')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes('LEFT JOIN target_insights')) {
        return {
          rows: [
            {
              post_target_id: 'bbbb1111-1111-1111-1111-111111111111',
              post_id: 'cccc1111-1111-1111-1111-111111111111',
              provider: 'youtube',
              account_name: 'My Channel',
              optimized_title: 'Hook Title',
              base_description: 'Desc',
              remote_post_id: 'yt1',
              remote_url: null,
              published_at: now,
              original_filename: 'clip.mp4',
              views: '5000',
              likes: '400',
              comments: '20',
              shares: null,
              saves: null,
              reach: null,
              engagement_rate: '8.40',
              fetch_error: null,
              fetched_at: now,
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
    const presetRes = await app.inject({
      method: 'POST',
      url: '/api/v1/presets',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
        'content-type': 'application/json',
      },
      payload: {
        name: 'Tech CTA',
        footerText: 'Gear links in bio!',
        defaultHashtags: ['TechTips', '#techTips', '#gadgets'],
        defaultPlatforms: ['youtube', 'tiktok'],
      },
    });
    assert.equal(presetRes.statusCode, 201);
    const presetBody = presetRes.json() as {
      preset: { defaultHashtags: string[]; defaultPlatforms: string[] };
    };
    assert.deepEqual(presetBody.preset.defaultHashtags, ['#techtips', '#gadgets']);

    const badDraftRes = await app.inject({
      method: 'POST',
      url: '/api/v1/drafts',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
        'content-type': 'application/json',
      },
      payload: {
        title: 'My Draft',
        baseDescription: 'Hello',
        mediaAssetId: 'dddd1111-1111-1111-1111-111111111111',
        selectedPlatforms: ['youtube'],
      },
    });
    assert.equal(badDraftRes.statusCode, 404);

    const analyzeRes = await app.inject({
      method: 'POST',
      url: '/api/v1/insights/analyze',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
        'content-type': 'application/json',
      },
      payload: {},
    });
    assert.equal(analyzeRes.statusCode, 200);
    const analyzeBody = analyzeRes.json() as {
      mode: string;
      analysis: { summary: string; nextHookIdeas: string[] };
    };
    assert.equal(analyzeBody.mode, 'offline');
    assert.ok(analyzeBody.analysis.nextHookIdeas.length >= 3);
  } finally {
    await app.close();
  }
});
