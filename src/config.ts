import 'dotenv/config';
import { z } from 'zod';

const PLACEHOLDER_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const optionalNonEmpty = z
  .string()
  .optional()
  .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  HOST: z.string().min(1).default('127.0.0.1'),
  FRONTEND_URL: z.string().url().default('http://localhost:5173'),
  BACKEND_PUBLIC_URL: z.string().url().default('http://localhost:4000'),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'TOKEN_ENCRYPTION_KEY must be 64 hex chars (32 bytes)'),

  SESSION_COOKIE_NAME: z.string().min(1).default('sp_session'),
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),

  YOUTUBE_CLIENT_ID: optionalNonEmpty,
  YOUTUBE_CLIENT_SECRET: optionalNonEmpty,

  META_APP_ID: optionalNonEmpty,
  META_APP_SECRET: optionalNonEmpty,
  META_GRAPH_VERSION: z
    .string()
    .regex(/^v\d+\.\d+$/)
    .default('v21.0'),

  TIKTOK_CLIENT_KEY: optionalNonEmpty,
  TIKTOK_CLIENT_SECRET: optionalNonEmpty,

  GEMINI_API_KEY: optionalNonEmpty,
  GEMINI_MODEL: z.string().min(1).default('gemini-3.5-flash-lite'),

  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  LOCAL_UPLOAD_DIR: z.string().min(1).default('./uploads'),
  MAX_VIDEO_BYTES: z.coerce
    .number()
    .int()
    .min(1024 * 1024)
    .max(2 * 1024 * 1024 * 1024)
    .default(500 * 1024 * 1024),

  S3_BUCKET: optionalNonEmpty,
  S3_REGION: z.string().trim().min(1).default('auto'),
  S3_ENDPOINT: optionalNonEmpty,
  S3_ACCESS_KEY_ID: optionalNonEmpty,
  S3_SECRET_ACCESS_KEY: optionalNonEmpty,
  S3_FORCE_PATH_STYLE: z
    .enum(['true', 'false', '1', '0', ''])
    .optional()
    .transform((v) => v !== 'false' && v !== '0'),

  WORKER_ENABLED: z
    .enum(['true', 'false', '1', '0', ''])
    .optional()
    .transform((v) => v !== 'false' && v !== '0'),
  WORKER_POLL_MS: z.coerce.number().int().min(500).max(60_000).default(3000),
  WORKER_CRON_SECRET: optionalNonEmpty,

  VAPID_PUBLIC_KEY: optionalNonEmpty,
  VAPID_PRIVATE_KEY: optionalNonEmpty,
  VAPID_SUBJECT: z.string().default('mailto:admin@shortspublisher.local'),
});

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  host: string;
  frontendUrl: string;
  backendPublicUrl: string;
  databaseUrl: string;
  tokenEncryptionKey: Buffer;
  sessionCookieName: string;
  sessionTtlDays: number;
  youtubeClientId?: string;
  youtubeClientSecret?: string;
  metaAppId?: string;
  metaAppSecret?: string;
  metaGraphVersion: string;
  tiktokClientKey?: string;
  tiktokClientSecret?: string;
  geminiApiKey?: string;
  geminiModel: string;
  storageDriver: 'local' | 's3';
  localUploadDir: string;
  maxVideoBytes: number;
  s3Bucket?: string;
  s3Region: string;
  s3Endpoint?: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  s3ForcePathStyle: boolean;
  workerEnabled: boolean;
  workerPollMs: number;
  workerCronSecret?: string;
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  vapidSubject?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((i) => `${i.path.join('.') || 'env'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${details}`);
  }

  const d = parsed.data;
  if (
    d.NODE_ENV === 'production' &&
    d.TOKEN_ENCRYPTION_KEY.toLowerCase() === PLACEHOLDER_KEY
  ) {
    throw new Error('TOKEN_ENCRYPTION_KEY must not use the example placeholder in production');
  }

  return {
    nodeEnv: d.NODE_ENV,
    port: d.PORT,
    host: d.HOST,
    frontendUrl: d.FRONTEND_URL.replace(/\/+$/, ''),
    backendPublicUrl: d.BACKEND_PUBLIC_URL.replace(/\/+$/, ''),
    databaseUrl: d.DATABASE_URL,
    tokenEncryptionKey: Buffer.from(d.TOKEN_ENCRYPTION_KEY, 'hex'),
    sessionCookieName: d.SESSION_COOKIE_NAME,
    sessionTtlDays: d.SESSION_TTL_DAYS,
    youtubeClientId: d.YOUTUBE_CLIENT_ID,
    youtubeClientSecret: d.YOUTUBE_CLIENT_SECRET,
    metaAppId: d.META_APP_ID,
    metaAppSecret: d.META_APP_SECRET,
    metaGraphVersion: d.META_GRAPH_VERSION,
    tiktokClientKey: d.TIKTOK_CLIENT_KEY,
    tiktokClientSecret: d.TIKTOK_CLIENT_SECRET,
    geminiApiKey: d.GEMINI_API_KEY,
    geminiModel: d.GEMINI_MODEL,
    storageDriver: d.STORAGE_DRIVER,
    localUploadDir: d.LOCAL_UPLOAD_DIR,
    maxVideoBytes: d.MAX_VIDEO_BYTES,
    s3Bucket: d.S3_BUCKET,
    s3Region: d.S3_REGION,
    s3Endpoint: d.S3_ENDPOINT,
    s3AccessKeyId: d.S3_ACCESS_KEY_ID,
    s3SecretAccessKey: d.S3_SECRET_ACCESS_KEY,
    s3ForcePathStyle: d.S3_FORCE_PATH_STYLE,
    workerEnabled: d.WORKER_ENABLED,
    workerPollMs: d.WORKER_POLL_MS,
    workerCronSecret: d.WORKER_CRON_SECRET,
    vapidPublicKey: d.VAPID_PUBLIC_KEY,
    vapidPrivateKey: d.VAPID_PRIVATE_KEY,
    vapidSubject: d.VAPID_SUBJECT,
  };
}
