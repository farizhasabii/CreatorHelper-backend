import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../dist/app.js';
import type { AppConfig } from '../dist/config.js';
import type { DbPool } from '../dist/db.js';

const testConfig: AppConfig = {
  nodeEnv: 'test',
  port: 4000,
  host: '127.0.0.1',
  frontendUrl: 'http://localhost:5173',
  backendPublicUrl: 'http://localhost:4000',
  databaseUrl: 'postgres://localhost/test',
  tokenEncryptionKey: Buffer.alloc(32, 9),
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

function createStubPool(
  handler: (sql: string, params?: unknown[]) => { rows: unknown[]; rowCount: number }
): DbPool {
  return {
    query: async (sql: string, params?: unknown[]) => handler(sql, params),
  } as unknown as DbPool;
}

test('CSRF guard blocks cross-site POST requests with 403', async () => {
  const app = await buildApp(
    testConfig,
    createStubPool(() => ({ rows: [], rowCount: 0 }))
  );
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: {
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      payload: { email: 'a@b.com', password: 'password1234' },
    });
    assert.equal(res.statusCode, 403);
  } finally {
    await app.close();
  }
});

test('Protected routes reject unauthenticated requests with 401', async () => {
  const app = await buildApp(
    testConfig,
    createStubPool(() => ({ rows: [], rowCount: 0 }))
  );
  try {
    const meRes = await app.inject({ method: 'GET', url: '/api/v1/auth/me' });
    assert.equal(meRes.statusCode, 401);

    const connRes = await app.inject({
      method: 'GET',
      url: '/api/v1/connections',
    });
    assert.equal(connRes.statusCode, 401);
  } finally {
    await app.close();
  }
});

test('Register rejects weak passwords with 400 and unconfigured OAuth returns 503', async () => {
  const app = await buildApp(
    testConfig,
    createStubPool((sql) => {
      if (sql.includes('FROM sessions')) {
        return {
          rows: [{ id: '11111111-1111-1111-1111-111111111111', email: 'u@example.com' }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    })
  );

  try {
    const regRes = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      headers: {
        origin: 'http://localhost:5173',
        'content-type': 'application/json',
      },
      payload: { email: 'user@example.com', password: 'short' },
    });
    assert.equal(regRes.statusCode, 400);

    const oauthRes = await app.inject({
      method: 'POST',
      url: '/api/v1/oauth/youtube/start',
      headers: {
        origin: 'http://localhost:5173',
        cookie: 'sp_session=valid_session_token',
      },
    });
    assert.equal(oauthRes.statusCode, 503);
  } finally {
    await app.close();
  }
});
