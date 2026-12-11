import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../dist/app.js';
import type { AppConfig } from '../dist/config.js';
import { decryptSecret } from '../dist/crypto.js';
import type { DbPool } from '../dist/db.js';

const testConfig: AppConfig = {
  nodeEnv: 'test',
  port: 4000,
  host: '127.0.0.1',
  frontendUrl: 'https://creator-helper-frz.vercel.app',
  backendPublicUrl: 'https://creator-helper-frz.vercel.app',
  databaseUrl: 'postgres://localhost/test',
  tokenEncryptionKey: Buffer.alloc(32, 23),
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

test('PUT /api/v1/connections/oauth-apps/:provider encrypts secret and enables direct OAuth start', async () => {
  const saved = new Map<
    string,
    { provider: string; client_id: string; client_secret_enc: Buffer; secret_last4: string }
  >();

  const stubPool = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM sessions')) {
        return {
          rows: [{ id: '11111111-1111-1111-1111-111111111111', email: 'u@example.com' }],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO user_oauth_apps')) {
        const provider = String(params?.[1]);
        saved.set(provider, {
          provider,
          client_id: String(params?.[2]),
          client_secret_enc: params?.[3] as Buffer,
          secret_last4: String(params?.[4]),
        });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM user_oauth_apps') && sql.includes('AND provider = $2')) {
        const row = saved.get(String(params?.[1]));
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes('FROM user_oauth_apps')) {
        return { rows: [...saved.values()], rowCount: saved.size };
      }
      if (sql.includes('DELETE FROM user_oauth_apps')) {
        saved.delete(String(params?.[1]));
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as DbPool;

  const app = await buildApp(testConfig, stubPool);
  const sampleSecret = 'GOCSPX-MyVerySecretYouTubeKey9876';

  try {
    const putRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/connections/oauth-apps/youtube',
      headers: {
        origin: 'https://creator-helper-frz.vercel.app',
        cookie: 'sp_session=valid',
        'content-type': 'application/json',
      },
      payload: {
        clientId: '123456-test.apps.googleusercontent.com',
        clientSecret: sampleSecret,
      },
    });
    assert.equal(putRes.statusCode, 200);
    assert.equal(putRes.body.includes(sampleSecret), false);
    const putBody = putRes.json() as {
      providers: {
        youtube: { configured: boolean; source: string; secretMask: string; redirectUri: string };
      };
    };
    assert.equal(putBody.providers.youtube.configured, true);
    assert.equal(putBody.providers.youtube.source, 'user');
    assert.equal(putBody.providers.youtube.secretMask, '••••••••9876');
    assert.equal(
      putBody.providers.youtube.redirectUri,
      'https://creator-helper-frz.vercel.app/api/v1/oauth/youtube/callback'
    );

    // Stored ciphertext decrypts to original secret
    const row = saved.get('youtube');
    assert.ok(row);
    assert.equal(
      decryptSecret(row!.client_secret_enc, testConfig.tokenEncryptionKey),
      sampleSecret
    );

    // OAuth start immediately uses the saved in-app client ID without server env vars!
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/v1/oauth/youtube/start',
      headers: {
        origin: 'https://creator-helper-frz.vercel.app',
        cookie: 'sp_session=valid',
      },
    });
    assert.equal(startRes.statusCode, 200);
    const { authUrl } = startRes.json() as { authUrl: string };
    const parsedUrl = new URL(authUrl);
    assert.equal(
      parsedUrl.searchParams.get('client_id'),
      '123456-test.apps.googleusercontent.com'
    );
    assert.equal(
      parsedUrl.searchParams.get('redirect_uri'),
      'https://creator-helper-frz.vercel.app/api/v1/oauth/youtube/callback'
    );
  } finally {
    await app.close();
  }
});
