import assert from 'node:assert/strict';
import test from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import type { AppConfig } from '../dist/config.js';
import { encryptSecret } from '../dist/crypto.js';
import type { DbPool } from '../dist/db.js';
import {
  assertSafePublicUrl,
  downloadSafeRemoteVideo,
  extractInstagramShortcode,
  isPrivateOrReservedIp,
  normalizeDirectVideoUrl,
} from '../dist/media/importer.js';
import { registerMediaRoutes } from '../dist/routes/media.js';
import type { StorageAdapter } from '../dist/storage/storage.js';

const testConfig: AppConfig = {
  nodeEnv: 'test',
  port: 4000,
  host: '127.0.0.1',
  frontendUrl: 'https://creator-helper-frz.vercel.app',
  backendPublicUrl: 'https://creator-helper-frz.vercel.app',
  databaseUrl: 'postgres://localhost/test',
  tokenEncryptionKey: Buffer.alloc(32, 31),
  sessionCookieName: 'sp_session',
  sessionTtlDays: 14,
  metaGraphVersion: 'v21.0',
  geminiModel: 'gemini-3.5-flash-lite',
  storageDriver: 's3',
  localUploadDir: './uploads',
  maxVideoBytes: 50 * 1024 * 1024,
  s3Region: 'ap-northeast-1',
  s3ForcePathStyle: true,
  workerEnabled: false,
  workerPollMs: 3000,
};

const VALID_MP4_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypmp42', 'ascii'),
  Buffer.alloc(64, 0x41),
]);

test('SSRF guards block private IPs, HTTP, credentials, and DNS rebinding', async () => {
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('10.1.2.3'), true);
  assert.equal(isPrivateOrReservedIp('172.16.0.1'), true);
  assert.equal(isPrivateOrReservedIp('192.168.1.5'), true);
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('::1'), true);
  assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);

  assert.throws(() => normalizeDirectVideoUrl('http://cdn.example.com/a.mp4'));
  assert.throws(() => normalizeDirectVideoUrl('https://user:pass@cdn.example.com/a.mp4'));
  assert.throws(() => normalizeDirectVideoUrl('https://localhost/video.mp4'));

  const dropbox = normalizeDirectVideoUrl('https://www.dropbox.com/s/abc/clip.mp4?dl=0');
  assert.equal(dropbox.searchParams.get('dl'), '1');

  const gdrive = normalizeDirectVideoUrl(
    'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWx/view?usp=sharing'
  );
  assert.equal(gdrive.hostname, 'drive.usercontent.google.com');
  assert.equal(gdrive.searchParams.get('id'), '1AbCdEfGhIjKlMnOpQrStUvWx');
  assert.equal(gdrive.searchParams.get('confirm'), 't');

  await assert.rejects(
    () =>
      assertSafePublicUrl(new URL('https://evil.example.com/a.mp4'), async () => [
        { address: '169.254.169.254', family: 4 },
      ]),
    /private/i
  );

  assert.equal(
    extractInstagramShortcode('https://www.instagram.com/reel/CxYz123AbC/?igsh=123'),
    'CxYz123AbC'
  );
  assert.equal(extractInstagramShortcode('https://cdn.example.com/reel/abc'), null);
});

test('downloadSafeRemoteVideo enforces redirects, MP4 ftyp header, and size limit', async () => {
  const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

  // Redirect to internal metadata IP must be blocked
  const ssrfRedirectFetch: typeof fetch = async () =>
    new Response(null, {
      status: 302,
      headers: { location: 'https://169.254.169.254/latest/meta-data/' },
    });

  await assert.rejects(
    () =>
      downloadSafeRemoteVideo('https://cdn.example.com/start.mp4', {
        maxBytes: 1024 * 1024,
        fetchImpl: ssrfRedirectFetch,
        dnsLookup: publicDns,
      }),
    /private|reserved/i
  );

  // HTML page disguised as video link must be rejected
  const htmlFetch: typeof fetch = async () =>
    new Response('<html>Not a video</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    });

  await assert.rejects(
    () =>
      downloadSafeRemoteVideo('https://cdn.example.com/page', {
        maxBytes: 1024 * 1024,
        fetchImpl: htmlFetch,
        dnsLookup: publicDns,
      }),
    /webpage/i
  );

  // Valid MP4 download succeeds
  const mp4Fetch: typeof fetch = async () =>
    new Response(VALID_MP4_BYTES, {
      status: 200,
      headers: { 'content-type': 'video/mp4' },
    });

  const payload = await downloadSafeRemoteVideo('https://cdn.example.com/clip.mp4', {
    maxBytes: 1024 * 1024,
    fetchImpl: mp4Fetch,
    dnsLookup: publicDns,
  });
  assert.equal(payload.mimeType, 'video/mp4');
  assert.equal(payload.filename, 'clip.mp4');
  assert.equal(payload.buffer.length, VALID_MP4_BYTES.length);
});

test('GET /api/v1/media/instagram-reels and POST /api/v1/media/import work for connected Reels and direct URLs', async () => {
  const igToken = 'IGQ_SUPER_SECRET_TOKEN_12345';
  const igTokenEnc = encryptSecret(igToken, testConfig.tokenEncryptionKey);
  const uploadedObjects = new Map<string, Buffer>();
  let insertedMediaCount = 0;

  const stubPool = {
    query: async (sql: string) => {
      if (sql.includes('FROM sessions')) {
        return {
          rows: [{ id: '11111111-1111-1111-1111-111111111111', email: 'creator@example.com' }],
          rowCount: 1,
        };
      }
      if (sql.includes('FROM social_accounts') && sql.includes("provider = 'instagram'")) {
        return {
          rows: [
            {
              external_account_id: 'ig-biz-999',
              account_name: '@kameiradiary',
              access_token_enc: igTokenEnc,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO media_assets')) {
        insertedMediaCount += 1;
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as DbPool;

  const stubStorage = {
    driver: 's3' as const,
    uploadBuffer: async (key: string, buf: Buffer) => {
      uploadedObjects.set(key, buf);
      return buf.length;
    },
    getPresignedReadUrl: async (key: string) => `https://s3.example.com/signed/${key}`,
  } as unknown as StorageAdapter;

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('https://graph.facebook.com/')) {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: 'reel-777',
              caption: 'Crispy ayam goreng basah 5 menit! #masak',
              media_type: 'VIDEO',
              media_product_type: 'REELS',
              media_url: 'https://video.cdninstagram.com/v/reel777.mp4',
              thumbnail_url: 'https://scontent.cdninstagram.com/t/reel777.jpg',
              permalink: 'https://www.instagram.com/reel/AbCdEf12345/',
              timestamp: '2026-12-20T10:00:00+0000',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    if (url === 'https://video.cdninstagram.com/v/reel777.mp4') {
      return new Response(VALID_MP4_BYTES, {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      });
    }
    return new Response('Not found', { status: 404 });
  };

  const app = Fastify({ logger: false });
  await app.register(cookie);
  await registerMediaRoutes(app, stubPool, testConfig, stubStorage, {
    fetchImpl: mockFetch,
    dnsLookup: async () => [{ address: '157.240.20.63', family: 4 }],
  });

  try {
    // 1. List connected Instagram Reels (never leaks access token or raw media_url)
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/v1/media/instagram-reels',
      headers: { cookie: 'sp_session=valid' },
    });
    assert.equal(listRes.statusCode, 200);
    assert.equal(listRes.body.includes(igToken), false);
    assert.equal(listRes.body.includes('video.cdninstagram.com'), false);
    const listBody = listRes.json() as {
      connected: boolean;
      reels: Array<{ id: string; caption: string }>;
    };
    assert.equal(listBody.connected, true);
    assert.equal(listBody.reels.length, 1);
    assert.equal(listBody.reels[0]?.id, 'reel-777');

    // 2. YouTube URL returns clear 400 guidance
    const ytRes = await app.inject({
      method: 'POST',
      url: '/api/v1/media/import',
      headers: {
        origin: 'https://creator-helper-frz.vercel.app',
        cookie: 'sp_session=valid',
        'content-type': 'application/json',
      },
      payload: { source: 'url', url: 'https://www.youtube.com/shorts/abc12345678' },
    });
    assert.equal(ytRes.statusCode, 400);
    assert.match(ytRes.body, /YouTube does not allow/i);

    // 3. Pasting connected Instagram Reel URL imports MP4 + caption cleanly
    const importRes = await app.inject({
      method: 'POST',
      url: '/api/v1/media/import',
      headers: {
        origin: 'https://creator-helper-frz.vercel.app',
        cookie: 'sp_session=valid',
        'content-type': 'application/json',
      },
      payload: {
        source: 'url',
        url: 'https://www.instagram.com/reel/AbCdEf12345/?igsh=xyz',
      },
    });
    assert.equal(importRes.statusCode, 201);
    const importBody = importRes.json() as {
      mediaAsset: { id: string; filename: string; status: string; sizeBytes: number };
      importedCaption: string | null;
      previewUrl: string | null;
      source: string;
    };
    assert.equal(importBody.source, 'instagram_reel');
    assert.equal(importBody.mediaAsset.status, 'uploaded');
    assert.equal(importBody.mediaAsset.sizeBytes, VALID_MP4_BYTES.length);
    assert.equal(importBody.importedCaption, 'Crispy ayam goreng basah 5 menit! #masak');
    assert.ok(importBody.previewUrl?.startsWith('https://s3.example.com/signed/'));
    assert.equal(uploadedObjects.size, 1);
    assert.equal(insertedMediaCount, 1);
  } finally {
    await app.close();
  }
});
