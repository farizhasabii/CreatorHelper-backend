import assert from 'node:assert/strict';
import test from 'node:test';
import type { AppConfig } from '../dist/config.js';
import {
  buildMetaAuthUrl,
  exchangeMetaCodeAndFetchAccounts,
} from '../dist/oauth/meta.js';
import {
  buildYouTubeAuthUrl,
  exchangeYouTubeCode,
} from '../dist/oauth/youtube.js';

const testConfig: AppConfig = {
  nodeEnv: 'test',
  port: 4000,
  host: '127.0.0.1',
  frontendUrl: 'http://localhost:5173',
  backendPublicUrl: 'http://localhost:4000',
  databaseUrl: 'postgres://localhost/test',
  tokenEncryptionKey: Buffer.alloc(32, 7),
  sessionCookieName: 'sp_session',
  sessionTtlDays: 14,
  youtubeClientId: 'yt-client-id',
  youtubeClientSecret: 'yt-client-secret',
  metaAppId: 'meta-app-id',
  metaAppSecret: 'meta-app-secret',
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

test('buildYouTubeAuthUrl includes PKCE S256, offline access, and state', () => {
  const url = new URL(buildYouTubeAuthUrl(testConfig, 'state123', 'chal456'));
  assert.equal(url.searchParams.get('client_id'), 'yt-client-id');
  assert.equal(url.searchParams.get('state'), 'state123');
  assert.equal(url.searchParams.get('code_challenge'), 'chal456');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('access_type'), 'offline');
});

test('exchangeYouTubeCode posts verifier and fetches channel with Bearer header', async () => {
  const calls: Array<{ url: string; method: string; auth: string | null }> = [];
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? 'GET',
      auth: headers.get('authorization'),
    });

    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(
        JSON.stringify({
          access_token: 'yt_access_tok',
          refresh_token: 'yt_refresh_tok',
          expires_in: 3600,
          scope: 'https://www.googleapis.com/auth/youtube.upload',
        }),
        { status: 200 }
      );
    }

    return new Response(
      JSON.stringify({
        items: [
          {
            id: 'UC_TEST_123',
            snippet: {
              title: 'Creator Channel',
              customUrl: '@creator',
              thumbnails: { default: { url: 'https://yt3.ggpht.com/avatar.jpg' } },
            },
          },
        ],
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const account = await exchangeYouTubeCode(
    testConfig,
    'auth_code',
    'pkce_verifier',
    mockFetch
  );

  assert.equal(account.externalAccountId, 'UC_TEST_123');
  assert.equal(account.accountName, 'Creator Channel');
  assert.equal(account.refreshToken, 'yt_refresh_tok');
  assert.equal(calls[1]?.auth, 'Bearer yt_access_tok');
});

test('buildMetaAuthUrl and exchangeMetaCodeAndFetchAccounts keep secrets out of URLs', async () => {
  const authUrl = new URL(buildMetaAuthUrl(testConfig, 'meta_state'));
  assert.equal(authUrl.searchParams.get('client_id'), 'meta-app-id');
  assert.equal(authUrl.searchParams.get('state'), 'meta_state');
  assert.ok(authUrl.searchParams.get('scope')?.includes('instagram_content_publish'));

  const urls: string[] = [];
  let step = 0;
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    step += 1;

    if (step === 1) {
      assert.equal(init?.method, 'POST');
      return new Response(JSON.stringify({ access_token: 'short_tok' }), { status: 200 });
    }
    if (step === 2) {
      assert.equal(init?.method, 'POST');
      return new Response(
        JSON.stringify({ access_token: 'long_tok_60d', expires_in: 5184000 }),
        { status: 200 }
      );
    }

    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer long_tok_60d');
    return new Response(
      JSON.stringify({
        data: [
          {
            id: 'page_1',
            name: 'My Creator Page',
            access_token: 'page_tok_1',
            instagram_business_account: {
              id: 'ig_999',
              username: 'mycreator',
            },
          },
        ],
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const result = await exchangeMetaCodeAndFetchAccounts(
    testConfig,
    'meta_code',
    mockFetch
  );

  for (const url of urls) {
    assert.ok(!url.includes('meta-app-secret'));
    assert.ok(!url.includes('long_tok_60d'));
  }
  assert.equal(result.pages.length, 1);
  assert.equal(result.pages[0]?.pageName, 'My Creator Page');
  assert.equal(result.pages[0]?.instagramAccount?.username, 'mycreator');
});
