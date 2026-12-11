import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import type { AppConfig } from '../dist/config.js';
import {
  buildTikTokAuthUrl,
  exchangeTikTokCode,
  refreshTikTokToken,
} from '../dist/oauth/tiktok.js';
import {
  isAllowedTikTokUploadUrl,
  publishToTikTok,
} from '../dist/publishers/tiktok.js';
import type { PublishContext } from '../dist/publishers/types.js';
import type { StorageAdapter } from '../dist/storage/storage.js';

const testConfig: AppConfig = {
  nodeEnv: 'test',
  port: 4000,
  host: '127.0.0.1',
  frontendUrl: 'http://localhost:5173',
  backendPublicUrl: 'http://localhost:4000',
  databaseUrl: 'postgres://localhost/test',
  tokenEncryptionKey: Buffer.alloc(32, 6),
  sessionCookieName: 'sp_session',
  sessionTtlDays: 14,
  metaGraphVersion: 'v21.0',
  tiktokClientKey: 'tt_client_key',
  tiktokClientSecret: 'tt_client_secret',
  geminiModel: 'gemini-2.5-flash',
  storageDriver: 'local',
  localUploadDir: './uploads',
  maxVideoBytes: 500 * 1024 * 1024,
  s3Region: 'auto',
  s3ForcePathStyle: true,
  workerEnabled: false,
  workerPollMs: 3000,
};

test('buildTikTokAuthUrl, exchangeTikTokCode, and refreshTikTokToken use PKCE and POST bodies', async () => {
  const url = new URL(buildTikTokAuthUrl(testConfig, 'st_1', 'chal_1'));
  assert.equal(url.searchParams.get('client_key'), 'tt_client_key');
  assert.equal(url.searchParams.get('code_challenge'), 'chal_1');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(url.searchParams.get('scope')?.includes('video.publish'));

  let step = 0;
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const reqUrl = String(input);
    assert.equal(reqUrl.includes('tt_client_secret'), false);
    step += 1;

    if (step === 1) {
      assert.equal(init?.method, 'POST');
      return new Response(
        JSON.stringify({
          access_token: 'tt_access_1',
          refresh_token: 'tt_refresh_1',
          expires_in: 86400,
          open_id: 'open_id_99',
          scope: 'user.info.basic,video.publish',
        }),
        { status: 200 }
      );
    }
    if (step === 2) {
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer tt_access_1');
      return new Response(
        JSON.stringify({
          data: { user: { open_id: 'open_id_99', display_name: 'TikTok Creator' } },
        }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        access_token: 'tt_access_2',
        refresh_token: 'tt_refresh_2',
        expires_in: 86400,
        open_id: 'open_id_99',
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const account = await exchangeTikTokCode(
    testConfig,
    'tt_code',
    'tt_verifier',
    mockFetch
  );
  assert.equal(account.externalAccountId, 'open_id_99');
  assert.equal(account.accountName, 'TikTok Creator');

  const refreshed = await refreshTikTokToken(testConfig, 'tt_refresh_1', mockFetch);
  assert.equal(refreshed.accessToken, 'tt_access_2');
  assert.equal(refreshed.refreshToken, 'tt_refresh_2');
});

test('publishToTikTok blocks SSRF URLs, enforces creator privacy options, and completes chunk upload', async () => {
  assert.equal(
    isAllowedTikTokUploadUrl('https://open-upload.tiktokapis.com/video/?upload_id=1'),
    true
  );
  assert.equal(isAllowedTikTokUploadUrl('https://127.0.0.1/upload'), false);
  assert.equal(isAllowedTikTokUploadUrl('http://open-upload.tiktokapis.com/v'), false);

  const payload = Buffer.from('0123456789abcdef');
  const storage = {
    driver: 'local',
    getReadStream: async () => Readable.from([payload]),
  } as unknown as StorageAdapter;

  const ctx: PublishContext = {
    config: testConfig,
    storage,
    storageKey: 'videos/u1/t1.mp4',
    mimeType: 'video/mp4',
    sizeBytes: payload.length,
    account: {
      id: 'acc-tt',
      provider: 'tiktok',
      externalAccountId: 'open_id_99',
      accountName: 'TikTok Creator',
      accessToken: 'tt_access_valid',
      refreshToken: 'tt_refresh_valid',
      metadata: {},
    },
    title: 'Quick Tip',
    description: 'Watch this!\n\n#tips #creator',
    hashtags: ['#tips', '#creator'],
    tags: [],
    platformOptions: {
      // Unaudited app only allows SELF_ONLY — publisher must clamp safely
      privacyLevel: 'PUBLIC_TO_EVERYONE',
      allowComment: true,
      allowDuet: false,
      allowStitch: true,
    },
  };

  let initPrivacySent = '';
  let contentRangeSent = '';
  let call = 0;

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    call += 1;

    if (call === 1) {
      assert.ok(url.endsWith('/creator_info/query/'));
      return new Response(
        JSON.stringify({
          data: {
            creator_nickname: 'TikTok Creator',
            privacy_level_options: ['SELF_ONLY'],
            comment_disabled: false,
            duet_disabled: false,
            stitch_disabled: false,
          },
        }),
        { status: 200 }
      );
    }
    if (call === 2) {
      assert.ok(url.endsWith('/video/init/'));
      const body = JSON.parse(String(init?.body)) as {
        post_info: { privacy_level: string };
      };
      initPrivacySent = body.post_info.privacy_level;
      return new Response(
        JSON.stringify({
          data: {
            publish_id: 'v_pub_123',
            upload_url: 'https://open-upload.tiktokapis.com/video/?upload_id=abc',
          },
        }),
        { status: 200 }
      );
    }
    if (call === 3) {
      assert.equal(init?.method, 'PUT');
      contentRangeSent = new Headers(init?.headers).get('content-range') ?? '';
      return new Response('', { status: 201 });
    }
    if (call === 4) {
      assert.ok(url.endsWith('/status/fetch/'));
      return new Response(
        JSON.stringify({ data: { status: 'PROCESSING_UPLOAD' } }),
        { status: 200 }
      );
    }
    return new Response(
      JSON.stringify({
        data: {
          status: 'PUBLISH_COMPLETE',
          publicaly_available_post_id: ['744000111222333'],
        },
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const result = await publishToTikTok(ctx, mockFetch, 1);
  assert.equal(initPrivacySent, 'SELF_ONLY');
  assert.equal(contentRangeSent, `bytes 0-${payload.length - 1}/${payload.length}`);
  assert.equal(result.remotePostId, '744000111222333');
  assert.equal(result.remoteUrl, 'https://www.tiktok.com/@/video/744000111222333');
});
