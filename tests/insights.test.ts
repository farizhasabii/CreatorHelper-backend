import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../dist/app.js';
import type { AppConfig } from '../dist/config.js';
import type { DbPool } from '../dist/db.js';
import {
  computeEngagementRate,
  fetchFacebookVideoInsights,
  fetchInstagramVideoInsights,
  fetchTikTokVideoInsights,
  fetchYouTubeVideoInsights,
} from '../dist/insights/fetchers.js';

const testConfig: AppConfig = {
  nodeEnv: 'test',
  port: 4000,
  host: '127.0.0.1',
  frontendUrl: 'http://localhost:5173',
  backendPublicUrl: 'http://localhost:4000',
  databaseUrl: 'postgres://localhost/test',
  tokenEncryptionKey: Buffer.alloc(32, 12),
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

test('fetchYouTubeVideoInsights parses statistics and computes engagement rate', async () => {
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    assert.ok(String(input).includes('part=statistics'));
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer yt_tok');
    return new Response(
      JSON.stringify({
        items: [
          { statistics: { viewCount: '10000', likeCount: '800', commentCount: '50' } },
        ],
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const snap = await fetchYouTubeVideoInsights('yt_tok', 'vid123', mockFetch);
  assert.equal(snap.views, 10000);
  assert.equal(snap.likes, 800);
  assert.equal(snap.comments, 50);
  assert.equal(snap.engagementRate, 8.5);
});

test('fetchInstagramVideoInsights and fetchFacebookVideoInsights combine counts and insights edge', async () => {
  const igFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/insights?')) {
      return new Response(
        JSON.stringify({
          data: [
            { name: 'views', values: [{ value: 5000 }] },
            { name: 'reach', values: [{ value: 4200 }] },
            { name: 'saved', values: [{ value: 120 }] },
            { name: 'shares', values: [{ value: 80 }] },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ like_count: 300, comments_count: 50 }), {
      status: 200,
    });
  }) as typeof fetch;

  const ig = await fetchInstagramVideoInsights('ig_tok', 'v21.0', '178414', igFetch);
  assert.equal(ig.views, 5000);
  assert.equal(ig.likes, 300);
  assert.equal(ig.saves, 120);
  assert.equal(ig.shares, 80);
  assert.equal(ig.reach, 4200);
  assert.equal(ig.engagementRate, 11);

  const fbFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/video_insights?')) {
      return new Response(
        JSON.stringify({
          data: [
            { name: 'blue_reels_play_count', values: [{ value: 2000 }] },
            { name: 'post_impressions_unique', values: [{ value: 1800 }] },
            {
              name: 'post_video_social_actions',
              values: [{ value: { share: 20, comment: 10, like: 70 } }],
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({ views: 2000 }), { status: 200 });
  }) as typeof fetch;

  const fb = await fetchFacebookVideoInsights('fb_tok', 'v21.0', '98765', fbFetch);
  assert.equal(fb.views, 2000);
  assert.equal(fb.likes, 70);
  assert.equal(fb.comments, 10);
  assert.equal(fb.shares, 20);
  assert.equal(fb.engagementRate, 5);
});

test('fetchTikTokVideoInsights validates numeric video ID and parses v2 video query', async () => {
  await assert.rejects(
    fetchTikTokVideoInsights('tt_tok', 'v_pub_draft_id', fetch),
    /public video ID/
  );

  const ttFetch = (async () =>
    new Response(
      JSON.stringify({
        data: {
          videos: [
            {
              id: '744000111',
              view_count: 25000,
              like_count: 2000,
              comment_count: 150,
              share_count: 350,
            },
          ],
        },
      }),
      { status: 200 }
    )) as typeof fetch;

  const tt = await fetchTikTokVideoInsights('tt_tok', '744000111', ttFetch);
  assert.equal(tt.views, 25000);
  assert.equal(tt.shares, 350);
  assert.equal(tt.engagementRate, 10);
  assert.equal(
    computeEngagementRate({ views: 0, likes: 10, comments: 0, shares: 0, saves: 0 }),
    null
  );
});

test('GET /api/v1/insights aggregates summary and platform breakdown with filtering', async () => {
  const now = new Date();
  const stubPool = {
    query: async (sql: string) => {
      if (sql.includes('FROM sessions')) {
        return {
          rows: [{ id: '11111111-1111-1111-1111-111111111111', email: 'u@example.com' }],
          rowCount: 1,
        };
      }
      if (sql.includes('LEFT JOIN target_insights')) {
        return {
          rows: [
            {
              post_target_id: 'aaaa1111-1111-1111-1111-111111111111',
              post_id: 'bbbb1111-1111-1111-1111-111111111111',
              provider: 'youtube',
              account_name: 'My Channel',
              optimized_title: 'Crispy Potatoes',
              remote_post_id: 'yt1',
              remote_url: 'https://youtube.com/shorts/yt1',
              published_at: now,
              original_filename: 'reel.mp4',
              views: '1000',
              likes: '100',
              comments: '20',
              shares: null,
              saves: null,
              reach: null,
              engagement_rate: '12.00',
              fetch_error: null,
              fetched_at: now,
            },
            {
              post_target_id: 'aaaa2222-2222-2222-2222-222222222222',
              post_id: 'bbbb1111-1111-1111-1111-111111111111',
              provider: 'tiktok',
              account_name: '@creator',
              optimized_title: 'Crispy Potatoes TT',
              remote_post_id: '744000111',
              remote_url: 'https://www.tiktok.com/@/video/744000111',
              published_at: now,
              original_filename: 'reel.mp4',
              views: '3000',
              likes: '250',
              comments: '30',
              shares: '50',
              saves: null,
              reach: null,
              engagement_rate: '11.00',
              fetch_error: null,
              fetched_at: now,
            },
          ],
          rowCount: 2,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as DbPool;

  const app = await buildApp(testConfig, stubPool);
  try {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/insights?provider=youtube',
      headers: { cookie: 'sp_session=valid' },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as {
      summary: { totalViews: number; publishedCount: number };
      byPlatform: Array<{ provider: string; views: number }>;
      items: Array<{ provider: string }>;
    };

    assert.equal(body.summary.totalViews, 4000);
    assert.equal(body.summary.publishedCount, 2);
    assert.equal(body.byPlatform.length, 4);
    assert.equal(body.items.length, 1);
    assert.equal(body.items[0]?.provider, 'youtube');
  } finally {
    await app.close();
  }
});
