import { buildApp } from '../dist/app.js';
import { loadConfig } from '../dist/config.js';
import { createPool } from '../dist/db.js';
import { createStorageAdapter } from '../dist/storage/storage.js';

let appPromise = null;

function getApp() {
  if (!appPromise) {
    appPromise = (async () => {
      const config = loadConfig();
      const pool = createPool(config.databaseUrl);
      const storage = createStorageAdapter(config);
      const app = await buildApp(config, pool, storage);
      await app.ready();
      return app;
    })().catch((err) => {
      appPromise = null;
      throw err;
    });
  }
  return appPromise;
}

export default async function handler(req, res) {
  let app;
  try {
    app = await getApp();
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Initialization failed';
    console.error('[vercel-init]', message);
    const safeHint =
      message.startsWith('Invalid configuration:') ||
      message.startsWith('TOKEN_ENCRYPTION_KEY') ||
      message.startsWith('STORAGE_DRIVER=s3')
        ? message
        : 'Server startup error (check Vercel Runtime Logs)';
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: false, error: safeHint }));
    return;
  }

  await new Promise((resolve) => {
    res.once('finish', resolve);
    res.once('close', resolve);
    app.server.emit('request', req, res);
  });
}
