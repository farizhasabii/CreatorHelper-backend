import { z } from 'zod';
import type { AppConfig } from '../config.js';

export const TIKTOK_OAUTH_SCOPES = [
  'user.info.basic',
  'video.list',
  'video.publish',
  'video.upload',
];

const tiktokTokenSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().optional(),
  expires_in: z.number().int().positive().optional(),
  open_id: z.string().min(1),
  scope: z.string().optional(),
});

const tiktokUserInfoSchema = z.object({
  data: z
    .object({
      user: z
        .object({
          open_id: z.string().min(1),
          display_name: z.string().optional(),
          avatar_url: z.string().url().optional(),
        })
        .optional(),
    })
    .optional(),
});

const creatorInfoSchema = z.object({
  data: z
    .object({
      creator_nickname: z.string().optional(),
      privacy_level_options: z.array(z.string()).default(['SELF_ONLY']),
      comment_disabled: z.boolean().optional().default(false),
      duet_disabled: z.boolean().optional().default(false),
      stitch_disabled: z.boolean().optional().default(false),
      max_video_post_duration_sec: z.number().int().positive().optional(),
    })
    .optional(),
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

export interface TikTokOAuthAccount {
  externalAccountId: string;
  accountName: string;
  avatarUrl: string | null;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
  scopes: string[];
  metadata: Record<string, unknown>;
}

export interface TikTokCreatorInfo {
  creatorNickname: string;
  privacyLevelOptions: string[];
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
  maxVideoPostDurationSec: number | null;
}

export function isTikTokConfigured(config: AppConfig): boolean {
  return Boolean(config.tiktokClientKey && config.tiktokClientSecret);
}

export function getTikTokRedirectUri(config: AppConfig): string {
  return `${config.backendPublicUrl}/api/v1/oauth/tiktok/callback`;
}

export function buildTikTokAuthUrl(
  config: AppConfig,
  state: string,
  codeChallenge: string
): string {
  if (!config.tiktokClientKey) {
    throw new Error('TikTok OAuth is not configured');
  }
  const url = new URL('https://www.tiktok.com/v2/auth/authorize/');
  url.searchParams.set('client_key', config.tiktokClientKey);
  url.searchParams.set('redirect_uri', getTikTokRedirectUri(config));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', TIKTOK_OAUTH_SCOPES.join(','));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

export async function exchangeTikTokCode(
  config: AppConfig,
  code: string,
  codeVerifier: string,
  fetchImpl: typeof fetch = fetch
): Promise<TikTokOAuthAccount> {
  if (!config.tiktokClientKey || !config.tiktokClientSecret) {
    throw new Error('TikTok OAuth is not configured');
  }

  const body = new URLSearchParams({
    client_key: config.tiktokClientKey,
    client_secret: config.tiktokClientSecret,
    code,
    grant_type: 'authorization_code',
    redirect_uri: getTikTokRedirectUri(config),
    code_verifier: codeVerifier,
  });

  const tokenRes = await fetchImpl('https://open.tiktokapis.com/v2/oauth/token/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(20_000),
  });

  if (!tokenRes.ok) {
    throw new Error(`TikTok token exchange failed (${tokenRes.status})`);
  }

  const tokenParsed = tiktokTokenSchema.safeParse(await tokenRes.json());
  if (!tokenParsed.success) {
    throw new Error('TikTok returned an unexpected token payload');
  }
  const tokens = tokenParsed.data;

  // Fetch creator display name & avatar (best-effort)
  let accountName = `TikTok (${tokens.open_id.slice(0, 8)})`;
  let avatarUrl: string | null = null;
  try {
    const infoRes = await fetchImpl(
      'https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url',
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${tokens.access_token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
      }
    );
    if (infoRes.ok) {
      const parsed = tiktokUserInfoSchema.safeParse(await infoRes.json());
      const user = parsed.success ? parsed.data.data?.user : undefined;
      if (user?.display_name) accountName = user.display_name;
      if (user?.avatar_url) avatarUrl = user.avatar_url;
    }
  } catch {
    // non-fatal
  }

  const expiresAt = tokens.expires_in
    ? new Date(Date.now() + tokens.expires_in * 1000)
    : null;

  return {
    externalAccountId: tokens.open_id,
    accountName,
    avatarUrl,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? null,
    expiresAt,
    scopes: tokens.scope ? tokens.scope.split(/[,\s]+/) : TIKTOK_OAUTH_SCOPES,
    metadata: { openId: tokens.open_id },
  };
}

export async function refreshTikTokToken(
  config: AppConfig,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<{
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
}> {
  if (!config.tiktokClientKey || !config.tiktokClientSecret) {
    throw new Error('TikTok OAuth is not configured');
  }

  const body = new URLSearchParams({
    client_key: config.tiktokClientKey,
    client_secret: config.tiktokClientSecret,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });

  const res = await fetchImpl('https://open.tiktokapis.com/v2/oauth/token/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(20_000),
  });

  if (!res.ok) {
    throw new Error(`TikTok token refresh failed (${res.status})`);
  }

  const parsed = tiktokTokenSchema.safeParse(await res.json());
  if (!parsed.success) {
    throw new Error('TikTok returned an unexpected refresh payload');
  }

  return {
    accessToken: parsed.data.access_token,
    refreshToken: parsed.data.refresh_token ?? null,
    expiresAt: parsed.data.expires_in
      ? new Date(Date.now() + parsed.data.expires_in * 1000)
      : null,
  };
}

export async function fetchTikTokCreatorInfo(
  accessToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<TikTokCreatorInfo> {
  const res = await fetchImpl(
    'https://open.tiktokapis.com/v2/post/publish/creator_info/query/',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: '{}',
      signal: AbortSignal.timeout(15_000),
    }
  );

  if (!res.ok) {
    throw new Error(`TikTok creator_info query failed (${res.status})`);
  }

  const parsed = creatorInfoSchema.safeParse(await res.json());
  if (!parsed.success || !parsed.data.data) {
    const errMsg = parsed.success ? parsed.data.error?.message : undefined;
    throw new Error(
      `TikTok creator_info rejected: ${errMsg ?? 'unexpected response'}`
    );
  }

  const d = parsed.data.data;
  return {
    creatorNickname: d.creator_nickname ?? 'TikTok Creator',
    privacyLevelOptions:
      d.privacy_level_options.length > 0
        ? d.privacy_level_options
        : ['SELF_ONLY'],
    commentDisabled: d.comment_disabled,
    duetDisabled: d.duet_disabled,
    stitchDisabled: d.stitch_disabled,
    maxVideoPostDurationSec: d.max_video_post_duration_sec ?? null,
  };
}
