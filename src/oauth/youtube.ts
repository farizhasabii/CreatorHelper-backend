import { z } from 'zod';
import type { AppConfig } from '../config.js';

export const YOUTUBE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
];

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  expires_in: z.number().int().positive().optional(),
  scope: z.string().optional(),
});

const channelResponseSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().min(1),
        snippet: z
          .object({
            title: z.string().optional(),
            customUrl: z.string().optional(),
            thumbnails: z
              .object({
                default: z.object({ url: z.string().url() }).optional(),
              })
              .optional(),
          })
          .optional(),
      })
    )
    .optional()
    .default([]),
});

export type YouTubeOAuthErrorCode =
  | 'youtube_token_failed'
  | 'youtube_api_disabled'
  | 'youtube_no_channel';

export class YouTubeOAuthError extends Error {
  readonly code: YouTubeOAuthErrorCode;

  constructor(code: YouTubeOAuthErrorCode, message: string) {
    super(message);
    this.name = 'YouTubeOAuthError';
    this.code = code;
  }
}

export interface YouTubeOAuthAccount {
  externalAccountId: string;
  accountName: string;
  avatarUrl: string | null;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
  scopes: string[];
  metadata: Record<string, unknown>;
}

export function isYouTubeConfigured(config: AppConfig): boolean {
  return Boolean(config.youtubeClientId && config.youtubeClientSecret);
}

export function getYouTubeRedirectUri(config: AppConfig): string {
  return `${config.backendPublicUrl}/api/v1/oauth/youtube/callback`;
}

export function buildYouTubeAuthUrl(
  config: AppConfig,
  state: string,
  codeChallenge: string
): string {
  if (!config.youtubeClientId) {
    throw new Error('YouTube OAuth is not configured');
  }
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', config.youtubeClientId);
  url.searchParams.set('redirect_uri', getYouTubeRedirectUri(config));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', YOUTUBE_OAUTH_SCOPES.join(' '));
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export async function exchangeYouTubeCode(
  config: AppConfig,
  code: string,
  codeVerifier: string,
  fetchImpl: typeof fetch = fetch
): Promise<YouTubeOAuthAccount> {
  if (!config.youtubeClientId || !config.youtubeClientSecret) {
    throw new Error('YouTube OAuth is not configured');
  }

  const body = new URLSearchParams({
    client_id: config.youtubeClientId,
    client_secret: config.youtubeClientSecret,
    redirect_uri: getYouTubeRedirectUri(config),
    grant_type: 'authorization_code',
    code,
    code_verifier: codeVerifier,
  });

  const tokenRes = await fetchImpl('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(20_000),
  });

  if (!tokenRes.ok) {
    throw new YouTubeOAuthError(
      'youtube_token_failed',
      `Google token exchange failed (${tokenRes.status})`
    );
  }

  const tokenParsed = tokenResponseSchema.safeParse(await tokenRes.json());
  if (!tokenParsed.success) {
    throw new Error('Google returned an unexpected token response');
  }

  const tokens = tokenParsed.data;
  const channelRes = await fetchImpl(
    'https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true',
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(20_000),
    }
  );

  if (!channelRes.ok) {
    if (channelRes.status === 403) {
      throw new YouTubeOAuthError(
        'youtube_api_disabled',
        'YouTube Data API v3 returned 403 (API disabled or insufficient scope)'
      );
    }
    throw new Error(`YouTube channel lookup failed (${channelRes.status})`);
  }

  const channelParsed = channelResponseSchema.safeParse(await channelRes.json());
  if (!channelParsed.success || channelParsed.data.items.length === 0) {
    throw new YouTubeOAuthError(
      'youtube_no_channel',
      'No YouTube channel found on this Google account'
    );
  }

  const channel = channelParsed.data.items[0]!;
  const expiresAt = tokens.expires_in
    ? new Date(Date.now() + tokens.expires_in * 1000)
    : null;

  return {
    externalAccountId: channel.id,
    accountName: channel.snippet?.title ?? 'YouTube Channel',
    avatarUrl: channel.snippet?.thumbnails?.default?.url ?? null,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? null,
    expiresAt,
    scopes: tokens.scope ? tokens.scope.split(/\s+/) : YOUTUBE_OAUTH_SCOPES,
    metadata: {
      customUrl: channel.snippet?.customUrl ?? null,
    },
  };
}
