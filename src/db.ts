import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';

const { Pool } = pg;

export type DbPool = pg.Pool;

export function createPool(databaseUrl: string): DbPool {
  const isServerless = process.env.VERCEL === '1';
  let connectionString = databaseUrl;
  let ssl: boolean | { rejectUnauthorized: boolean } | undefined;

  try {
    const parsed = new URL(databaseUrl);
    const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase();
    const isSupabase =
      parsed.hostname.endsWith('.supabase.com') ||
      parsed.hostname.endsWith('.supabase.co');

    if (sslMode === 'verify-full' || sslMode === 'verify-ca') {
      ssl = { rejectUnauthorized: true };
    } else if (sslMode === 'require' || isSupabase) {
      // Match libpq sslmode=require semantics for Supabase Supavisor pooler
      parsed.searchParams.delete('sslmode');
      connectionString = parsed.toString();
      ssl = { rejectUnauthorized: false };
    }
  } catch {
    // Keep raw connectionString if URL parsing fails
  }

  return new Pool({
    connectionString,
    ssl,
    max: isServerless ? 3 : 10,
    idleTimeoutMillis: isServerless ? 10_000 : 30_000,
    connectionTimeoutMillis: 10_000,
  });
}

export async function runMigrations(
  pool: DbPool,
  migrationsDir: string
): Promise<string[]> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  const appliedRes = await pool.query<{ version: string }>(
    'SELECT version FROM schema_migrations'
  );
  const applied = new Set(appliedRes.rows.map((r) => r.version));

  const files = (await readdir(migrationsDir))
    .filter((file) => file.endsWith('.sql'))
    .sort();

  const newlyApplied: string[] = [];

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await readFile(path.join(migrationsDir, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(
        'INSERT INTO schema_migrations (version) VALUES ($1)',
        [file]
      );
      await client.query('COMMIT');
      newlyApplied.push(file);
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  return newlyApplied;
}
