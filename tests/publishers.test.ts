import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import type { AppConfig } from '../dist/config.js';
import {
  isAllowedFacebookUploadUrl,
  publishToFacebook,
} from '../dist/publishers/facebook.js';
import { publishToInstagram } from '../dist/publishers/instagram.js';
import {
  PermanentPublishError,
  type PublishContext,
} from '../dist/publishers/types.js';
import type { StorageAdapter } from '../dist/storage/storage.js';

const testConfig: AppConfig = {
  nodeEnv: 'test',
  port: 4000,
  host: '127.0.0.1',
  frontendUrl: 'http://localhost:5173',
  backendPublicUrl: 'http://localhost:4000',
  databaseUrl: 'postgres://localhost/test',
  tokenEncryptionKey: Buffer.alloc(32, 5),
  sessionCookieName: 'sp_session',
  sessionTtlDays: 14,
  metaGraphVersion: 'v21.0',
  geminiModel: 'gemini-2.5-flash',
  storageDriver: 's3',
  localUploadDir: './uploads',
  maxVideoBytes: 500 * 1024 * 1024,
  s3Region: 'auto',
  s3ForcePathStyle: true,
  workerEnabled: false,
  workerPollMs: 3000,
};

function makeContext(storage: StorageAdapter, provider: 'instagram' | 'facebook'): PublishContext {
  return {
    config: testConfig,
    storage,
    storageKey: 'videos/u1/v1.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 16,
    account: {
      id: 'acc-1',
      provider,
      externalAccountId: provider === 'instagram' ? '178414001' : '999888777',
      accountName: provider === 'instagram' ? '@creator' : 'Creator Page',
      accessToken: 'meta_token_secret',
      refreshToken: null,
      metadata: {},
    },
    title: 'Crispy Potatoes Hack',
    description: 'Try this tonight!\n\n#reels #cooking',
    hashtags: ['#reels', '#cooking'],
    tags: [],
    platformOptions: {},
  };
}

test('publishToInstagram requires S3 storage and executes container -> poll -> publish flow', async () => {
  const localStorage = {
    driver: 'local',
  } as unknown as StorageAdapter;

  await assert.rejects(
    publishToInstagram(makeContext(localStorage, 'instagram'), fetch, 1),
    PermanentPublishError
  );

  const s3Storage = {
    driver: 's3',
    getPresignedReadUrl: async () => 'https://r2.example.com/signed/v1.mp4',
  } as unknown as StorageAdapter;

  let call = 0;
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const auth = new Headers(init?.headers).get('authorization');
    assert.equal(auth, 'Bearer meta_token_secret');
    call += 1;

    if (call === 1) {
      assert.ok(url.endsWith('/178414001/media'));
      return new Response(JSON.stringify({ id: 'container_1' }), { status: 200 });
    }
    if (call === 2) {
      assert.ok(url.includes('/container_1?fields=status_code'));
      return new Response(JSON.stringify({ status_code: 'IN_PROGRESS' }), { status: 200 });
    }
    if (call === 3) {
      return new Response(JSON.stringify({ status_code: 'FINISHED' }), { status: 200 });
    }
    if (call === 4) {
      assert.ok(url.endsWith('/178414001/media_publish'));
      return new Response(JSON.stringify({ id: 'ig_media_777' }), { status: 200 });
    }
    return new Response(
      JSON.stringify({ permalink: 'https://www.instagram.com/reel/ABC123/' }),
      { status: 200 }
    );
  }) as typeof fetch;

  const result = await publishToInstagram(
    makeContext(s3Storage, 'instagram'),
    mockFetch,
    1
  );
  assert.equal(result.remotePostId, 'ig_media_777');
  assert.equal(result.remoteUrl, 'https://www.instagram.com/reel/ABC123/');
});

test('publishToFacebook blocks SSRF upload URLs and completes 3-phase Reels upload', async () => {
  assert.equal(
    isAllowedFacebookUploadUrl('https://rupload.facebook.com/video-upload/v21.0/123'),
    true
  );
  assert.equal(isAllowedFacebookUploadUrl('https://169.254.169.254/upload'), false);
  assert.equal(isAllowedFacebookUploadUrl('http://rupload.facebook.com/upload'), false);

  const storage = {
    driver: 'local',
    getReadStream: async () => Readable.from([Buffer.from('fake-mp4-binary')]),
  } as unknown as StorageAdapter;

  let step = 0;
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    step += 1;
    if (step === 1) {
      assert.ok(url.endsWith('/999888777/video_reels'));
      return new Response(
        JSON.stringify({
          video_id: 'fb_vid_42',
          upload_url: 'https://rupload.facebook.com/video-upload/v21.0/fb_vid_42',
        }),
        { status: 200 }
      );
    }
    if (step === 2) {
      assert.equal(url, 'https://rupload.facebook.com/video-upload/v21.0/fb_vid_42');
      assert.equal(new Headers(init?.headers).get('authorization'), 'OAuth meta_token_secret');
      return new Response(JSON.stringify({ success: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, post_id: 'fb_post_42' }), {
      status: 200,
    });
  }) as typeof fetch;

  const result = await publishToFacebook(
    makeContext(storage, 'facebook'),
    mockFetch
  );
  assert.equal(result.remotePostId, 'fb_post_42');
  assert.equal(result.remoteUrl, 'https://www.facebook.com/reel/fb_vid_42');
});
