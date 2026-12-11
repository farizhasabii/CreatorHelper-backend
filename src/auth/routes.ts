import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { hashPassword, verifyPassword } from '../crypto.js';
import type { DbPool } from '../db.js';
import {
  clearSessionCookie,
  createRequireAuth,
  createRequireCsrf,
  createSession,
  deleteSession,
  setSessionCookie,
} from './session.js';

const credentialsSchema = z.object({
  email: z.string().trim().email('Valid email is required').max(255),
  password: z
    .string()
    .min(10, 'Password must be at least 10 characters')
    .max(128, 'Password must be at most 128 characters'),
});

const loginSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(1).max(128),
});

// Precomputed dummy scrypt hash to equalize timing when email does not exist
const DUMMY_PASSWORD_HASH =
  'scrypt$000102030405060708090a0b0c0d0e0f$' + '00'.repeat(64);

export async function registerAuthRoutes(
  app: FastifyInstance,
  pool: DbPool,
  config: AppConfig
): Promise<void> {
  const requireAuth = createRequireAuth(pool, config);
  const requireCsrf = createRequireCsrf(config);

  app.post(
    '/api/v1/auth/register',
    {
      preHandler: [requireCsrf],
      config: { rateLimit: { max: 15, timeWindow: '15 minutes' } },
    },
    async (req, reply) => {
      const parsed = credentialsSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: parsed.error.issues[0]?.message ?? 'Invalid registration data',
        });
      }

      const email = parsed.data.email.toLowerCase();
      const passwordHash = await hashPassword(parsed.data.password);

      try {
        const res = await pool.query<{ id: string; email: string }>(
          `INSERT INTO users (email, password_hash)
           VALUES ($1, $2)
           RETURNING id, email`,
          [email, passwordHash]
        );
        const user = res.rows[0]!;
        const session = await createSession(pool, user.id, config.sessionTtlDays);
        setSessionCookie(reply, config, session.rawToken, session.expiresAt);
        return reply.code(201).send({ user });
      } catch (error) {
        const pgCode = (error as { code?: string }).code;
        if (pgCode === '23505') {
          return reply.code(409).send({ error: 'Email is already registered' });
        }
        throw error;
      }
    }
  );

  app.post(
    '/api/v1/auth/login',
    {
      preHandler: [requireCsrf],
      config: { rateLimit: { max: 20, timeWindow: '15 minutes' } },
    },
    async (req, reply) => {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'Invalid email or password' });
      }

      const email = parsed.data.email.toLowerCase();
      const res = await pool.query<{
        id: string;
        email: string;
        password_hash: string;
      }>(
        'SELECT id, email, password_hash FROM users WHERE email = $1 LIMIT 1',
        [email]
      );

      const user = res.rows[0];
      const valid = await verifyPassword(
        parsed.data.password,
        user ? user.password_hash : DUMMY_PASSWORD_HASH
      );

      if (!user || !valid) {
        return reply.code(401).send({ error: 'Invalid email or password' });
      }

      const session = await createSession(pool, user.id, config.sessionTtlDays);
      setSessionCookie(reply, config, session.rawToken, session.expiresAt);
      return reply.send({ user: { id: user.id, email: user.email } });
    }
  );

  app.post(
    '/api/v1/auth/logout',
    { preHandler: [requireCsrf] },
    async (req, reply) => {
      const rawToken = req.cookies[config.sessionCookieName];
      if (rawToken) {
        await deleteSession(pool, rawToken);
      }
      clearSessionCookie(reply, config);
      return reply.send({ ok: true });
    }
  );

  app.get(
    '/api/v1/auth/me',
    { preHandler: [requireAuth] },
    async (req, reply) => {
      return reply.send({ user: req.authUser });
    }
  );
}
