import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import { generateRandomToken, sha256 } from '../crypto.js';
import type { DbPool } from '../db.js';

export interface SessionUser {
  id: string;
  email: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    authUser?: SessionUser;
  }
}

export async function createSession(
  pool: DbPool,
  userId: string,
  ttlDays: number
): Promise<{ rawToken: string; expiresAt: Date }> {
  const rawToken = generateRandomToken(32);
  const tokenHash = sha256(rawToken);
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);

  await pool.query(
    `INSERT INTO sessions (user_id, token_hash, expires_at)
     VALUES ($1, $2, $3)`,
    [userId, tokenHash, expiresAt]
  );

  return { rawToken, expiresAt };
}

export async function getSessionUser(
  pool: DbPool,
  rawToken: string
): Promise<SessionUser | null> {
  if (!rawToken) return null;
  const tokenHash = sha256(rawToken);
  const res = await pool.query<SessionUser>(
    `SELECT u.id, u.email
     FROM sessions s
     INNER JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > now()
     LIMIT 1`,
    [tokenHash]
  );
  return res.rows[0] ?? null;
}

export async function deleteSession(
  pool: DbPool,
  rawToken: string
): Promise<void> {
  if (!rawToken) return;
  await pool.query('DELETE FROM sessions WHERE token_hash = $1', [
    sha256(rawToken),
  ]);
}

export function setSessionCookie(
  reply: FastifyReply,
  config: AppConfig,
  rawToken: string,
  expiresAt: Date
): void {
  reply.setCookie(config.sessionCookieName, rawToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.nodeEnv === 'production',
    path: '/',
    expires: expiresAt,
  });
}

export function clearSessionCookie(
  reply: FastifyReply,
  config: AppConfig
): void {
  reply.clearCookie(config.sessionCookieName, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.nodeEnv === 'production',
    path: '/',
  });
}

function getAllowedOrigins(config: AppConfig): Set<string> {
  const origins = new Set<string>();
  try {
    origins.add(new URL(config.frontendUrl).origin);
  } catch {
    // ignore
  }
  try {
    origins.add(new URL(config.backendPublicUrl).origin);
  } catch {
    // ignore
  }
  return origins;
}

export function verifyCsrfOrigin(
  req: FastifyRequest,
  config: AppConfig
): boolean {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }

  const allowed = getAllowedOrigins(config);
  const originHeader = req.headers.origin;
  if (typeof originHeader === 'string' && originHeader.length > 0) {
    return allowed.has(originHeader);
  }

  const refererHeader = req.headers.referer;
  if (typeof refererHeader === 'string' && refererHeader.length > 0) {
    try {
      return allowed.has(new URL(refererHeader).origin);
    } catch {
      return false;
    }
  }

  // Allow non-browser test/API clients only when no browser Fetch metadata indicates cross-site
  const secFetchSite = req.headers['sec-fetch-site'];
  if (typeof secFetchSite === 'string') {
    return secFetchSite === 'same-origin' || secFetchSite === 'same-site';
  }

  return config.nodeEnv !== 'production';
}

export function createRequireCsrf(config: AppConfig) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (!verifyCsrfOrigin(req, config)) {
      reply.code(403).send({ error: 'Cross-site request blocked' });
      return reply;
    }
  };
}

export function createRequireAuth(pool: DbPool, config: AppConfig) {
  return async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const rawToken = req.cookies[config.sessionCookieName];
    if (!rawToken) {
      reply.code(401).send({ error: 'Authentication required' });
      return reply;
    }

    const user = await getSessionUser(pool, rawToken);
    if (!user) {
      clearSessionCookie(reply, config);
      reply.code(401).send({ error: 'Session expired or invalid' });
      return reply;
    }

    req.authUser = user;
  };
}
