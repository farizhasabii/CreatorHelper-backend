import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { createPool } from './db.js';
import { createStorageAdapter } from './storage/storage.js';
import { PublishWorker } from './worker/worker.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  const storage = createStorageAdapter(config);
  const app = await buildApp(config, pool, storage);
  const worker = config.workerEnabled
    ? new PublishWorker({ pool, config, storage })
    : null;

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'Shutting down server');
    worker?.stop();
    await app.close();
    await pool.end();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  await app.listen({ port: config.port, host: config.host });
  worker?.start();
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[fatal] ${message}`);
  process.exit(1);
});
