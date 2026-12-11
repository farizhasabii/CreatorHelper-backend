import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import type { AppConfig } from '../dist/config.js';
import type { DbPool } from '../dist/db.js';
import { registerWorkerRoutes } from '../dist/routes/worker.js';
import type { StorageAdapter } from '../dist/storage/storage.js';

const baseConfig: AppConfig = {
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
  maxVideoBytes: 500 * 1024 * 1024,
  s3Region: 'auto',
  s3ForcePathStyle: true,
  workerEnabled: false,
  workerPollMs: 3000,
};

test('POST /api/v1/worker/run requires WORKER_CRON_SECRET and drains queued jobs', async () => {
  const stubPool = {} as DbPool;
  const stubStorage = { driver: 'local' } as StorageAdapter;

  // Unconfigured secret -> 503
  const appUnconfigured = Fastify({ logger: false });
  await registerWorkerRoutes(appUnconfigured, stubPool, baseConfig, stubStorage, {
    processOne: async () => false,
  });
  try {
    const res = await appUnconfigured.inject({
      method: 'POST',
      url: '/api/v1/worker/run',
    });
    assert.equal(res.statusCode, 503);
  } finally {
    await appUnconfigured.close();
  }

  // Configured secret -> 401 on wrong token, 200 on valid Bearer token
  let remaining = 2;
  const app = Fastify({ logger: false });
  await registerWorkerRoutes(
    app,
    stubPool,
    { ...baseConfig, workerCronSecret: 'super-secret-cron-token-123456' },
    stubStorage,
    {
      processOne: async () => {
        if (remaining > 0) {
          remaining -= 1;
          return true;
        }
        return false;
      },
    }
  );

  try {
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/v1/worker/run',
      headers: { authorization: 'Bearer wrong-token' },
    });
    assert.equal(unauth.statusCode, 401);

    const ok = await app.inject({
      method: 'POST',
      url: '/api/v1/worker/run',
      headers: { authorization: 'Bearer super-secret-cron-token-123456' },
    });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { ok: true, processed: 2, remindersSent: 0 });
  } finally {
    await app.close();
  }
});
