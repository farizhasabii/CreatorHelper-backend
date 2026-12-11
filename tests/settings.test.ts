import assert from 'node:assert/strict';
import test from 'node:test';
import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import type { AppConfig } from '../dist/config.js';
import { decryptSecret } from '../dist/crypto.js';
import type { DbPool } from '../dist/db.js';
import { registerSettingsRoutes } from '../dist/routes/settings.js';

const testConfig: AppConfig = {
  nodeEnv: 'test',
  port: 4000,
  host: '127.0.0.1',
  frontendUrl: 'http://localhost:5173',
  backendPublicUrl: 'http://localhost:4000',
  databaseUrl: 'postgres://localhost/test',
  tokenEncryptionKey: Buffer.alloc(32, 17),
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

test('AI settings routes encrypt Gemini API key at rest, never echo plaintext, and redact errors', async () => {
  let savedRow: {
    gemini_api_key_enc: Buffer | null;
    gemini_key_last4: string | null;
    gemini_model: string;
    updated_at: Date;
  } | null = null;

  const stubPool = {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM sessions')) {
        return {
          rows: [{ id: '11111111-1111-1111-1111-111111111111', email: 'u@example.com' }],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO user_ai_settings')) {
        const keyEnc = (params?.[1] as Buffer | null) ?? savedRow?.gemini_api_key_enc ?? null;
        const last4 = (params?.[2] as string | null) ?? savedRow?.gemini_key_last4 ?? null;
        const model =
          (params?.[4] as string | null) ??
          savedRow?.gemini_model ??
          String(params?.[3]);
        savedRow = {
          gemini_api_key_enc: keyEnc,
          gemini_key_last4: last4,
          gemini_model: model,
          updated_at: new Date(),
        };
        return { rows: [savedRow], rowCount: 1 };
      }
      if (sql.includes('UPDATE user_ai_settings')) {
        savedRow = {
          gemini_api_key_enc: null,
          gemini_key_last4: null,
          gemini_model: savedRow?.gemini_model ?? 'gemini-2.5-flash',
          updated_at: new Date(),
        };
        return { rows: [savedRow], rowCount: 1 };
      }
      if (sql.includes('FROM user_ai_settings')) {
        return { rows: savedRow ? [savedRow] : [], rowCount: savedRow ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  } as unknown as DbPool;

  const app = Fastify({ logger: false });
  await app.register(cookie);
  await registerSettingsRoutes(app, stubPool, testConfig, async (apiKey) => {
    if (apiKey.includes('BADKEY')) {
      throw new Error(`Invalid key: ${apiKey}`);
    }
  });

  const sampleKey = 'AIzaSyTestPersonalGeminiKey9876';

  try {
    // Reject short key
    const badRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/settings/ai',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
        'content-type': 'application/json',
      },
      payload: { geminiApiKey: 'too-short' },
    });
    assert.equal(badRes.statusCode, 400);

    // Save valid personal key + pro model
    const putRes = await app.inject({
      method: 'PUT',
      url: '/api/v1/settings/ai',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
        'content-type': 'application/json',
      },
      payload: { geminiApiKey: sampleKey, geminiModel: 'gemini-2.5-pro' },
    });
    assert.equal(putRes.statusCode, 200);
    const putText = putRes.body;
    assert.equal(putText.includes(sampleKey), false);
    const putBody = putRes.json() as {
      settings: {
        hasPersonalKey: boolean;
        keyMask: string;
        model: string;
        effectiveSource: string;
      };
    };
    assert.equal(putBody.settings.hasPersonalKey, true);
    assert.equal(putBody.settings.keyMask, '••••••••9876');
    assert.equal(putBody.settings.model, 'gemini-2.5-pro');
    assert.equal(putBody.settings.effectiveSource, 'user');

    // Verify stored ciphertext decrypts cleanly to original key
    assert.ok(savedRow?.gemini_api_key_enc);
    assert.equal(
      decryptSecret(savedRow!.gemini_api_key_enc!, testConfig.tokenEncryptionKey),
      sampleKey
    );

    // Test saved key succeeds
    const testOk = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/ai/test',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
        'content-type': 'application/json',
      },
      payload: {},
    });
    assert.equal(testOk.statusCode, 200);

    // Test failing key redacts raw API key from error response
    const badKey = 'AIzaSyBADKEY1234567890123456';
    const testFail = await app.inject({
      method: 'POST',
      url: '/api/v1/settings/ai/test',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
        'content-type': 'application/json',
      },
      payload: { geminiApiKey: badKey },
    });
    assert.equal(testFail.statusCode, 400);
    assert.equal(testFail.body.includes(badKey), false);
    assert.ok(testFail.body.includes('[REDACTED]'));

    // Delete saved key
    const delRes = await app.inject({
      method: 'DELETE',
      url: '/api/v1/settings/ai/key',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid',
      },
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(
      (delRes.json() as { settings: { hasPersonalKey: boolean; effectiveSource: string } })
        .settings.effectiveSource,
      'offline'
    );
  } finally {
    await app.close();
  }
});
