import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { refreshTikTokToken } from './tiktok.js';

const googleRefreshSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive().optional(),
});

export interface RefreshedTokenResult {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
}

export async function refreshGoogleToken(
  config: AppConfig,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<RefreshedTokenResult> {
  if (!config.youtubeClientId || !config.youtubeClientSecret) {
    throw new Error('YouTube OAuth is not configured');
  }

  const body = new URLSearchParams({
    client_id: config.youtubeClientId,
    client_secret: config.youtubeClientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });

  const res = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(20_000),
  });

  if (!res.ok) {
    throw new Error(`Google token refresh failed (${res.status})`);
  }

  const parsed = googleRefreshSchema.safeParse(await res.json());
  if (!parsed.success) {
    throw new Error('Google returned unexpected refresh payload');
  }

  return {
    accessToken: parsed.data.access_token,
    refreshToken: null,
    expiresAt: parsed.data.expires_in
      ? new Date(Date.now() + parsed.data.expires_in * 1000)
      : null,
  };
}

export function isTokenExpiringSoon(
  expiresAt: Date | null,
  bufferMs = 5 * 60_000
): boolean {
  if (!expiresAt) return false;
  return expiresAt.getTime() <= Date.now() + bufferMs;
}

export async function refreshProviderToken(
  provider: 'youtube' | 'instagram' | 'facebook' | 'tiktok',
  config: AppConfig,
  refreshToken: string | null,
  fetchImpl: typeof fetch = fetch
): Promise<RefreshedTokenResult | null> {
  if (!refreshToken) return null;
  if (provider === 'youtube') {
    return refreshGoogleToken(config, refreshToken, fetchImpl);
  }
  if (provider === 'tiktok') {
    return refreshTikTokToken(config, refreshToken, fetchImpl);
  }
  return null;
}
