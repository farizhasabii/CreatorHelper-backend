import { z } from 'zod';
import type { AppConfig } from '../config.js';

export const META_OAUTH_SCOPES = [
  'instagram_basic',
  'instagram_content_publish',
  'instagram_manage_insights',
  'pages_show_list',
  'pages_read_engagement',
  'pages_manage_posts',
  'read_insights',
];

export type MetaOAuthErrorCode =
  | 'meta_secret_invalid'
  | 'meta_redirect_mismatch'
  | 'meta_token_failed'
  | 'meta_accounts_failed';

export class MetaOAuthError extends Error {
  readonly code: MetaOAuthErrorCode;

  constructor(code: MetaOAuthErrorCode, message: string) {
    super(message);
    this.name = 'MetaOAuthError';
    this.code = code;
  }
}

const metaTokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive().optional(),
});

const igAccountNodeSchema = z
  .object({
    id: z.string().min(1),
    username: z.string().nullish(),
    name: z.string().nullish(),
    profile_picture_url: z.string().nullish(),
  })
  .nullish();

const metaPagesResponseSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string().min(1),
        name: z.string().min(1),
        access_token: z.string().min(1).nullish(),
        picture: z
          .object({
            data: z.object({ url: z.string().nullish() }).nullish(),
          })
          .nullish(),
        instagram_business_account: igAccountNodeSchema,
        connected_instagram_account: igAccountNodeSchema,
      })
    )
    .default([]),
});

function classifyMetaTokenError(rawBody: string, status: number): MetaOAuthError {
  if (/client\s*secret|invalid.*secret|error validating client/i.test(rawBody)) {
    return new MetaOAuthError(
      'meta_secret_invalid',
      `Meta rejected App Secret (${status})`
    );
  }
  if (/redirect_uri/i.test(rawBody)) {
    return new MetaOAuthError(
      'meta_redirect_mismatch',
      `Meta redirect URI mismatch (${status})`
    );
  }
  return new MetaOAuthError(
    'meta_token_failed',
    `Meta code exchange failed (${status})`
  );
}

export interface MetaPageCandidate {
  pageId: string;
  pageName: string;
  pageAvatarUrl: string | null;
  pageAccessToken: string;
  instagramAccount: {
    id: string;
    username: string;
    avatarUrl: string | null;
  } | null;
}

export interface MetaPendingSelectionPayload {
  userAccessToken: string;
  expiresAtIso: string | null;
  scopes: string[];
  pages: MetaPageCandidate[];
}

export function isMetaConfigured(config: AppConfig): boolean {
  return Boolean(config.metaAppId && config.metaAppSecret);
}

export function getMetaRedirectUri(config: AppConfig): string {
  return `${config.backendPublicUrl}/api/v1/oauth/meta/callback`;
}

export function buildMetaAuthUrl(config: AppConfig, state: string): string {
  if (!config.metaAppId) {
    throw new Error('Meta OAuth is not configured');
  }
  const url = new URL(
    `https://www.facebook.com/${config.metaGraphVersion}/dialog/oauth`
  );
  url.searchParams.set('client_id', config.metaAppId);
  url.searchParams.set('redirect_uri', getMetaRedirectUri(config));
  url.searchParams.set('scope', META_OAUTH_SCOPES.join(','));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', state);
  return url.toString();
}

export async function exchangeMetaCodeAndFetchAccounts(
  config: AppConfig,
  code: string,
  fetchImpl: typeof fetch = fetch
): Promise<MetaPendingSelectionPayload> {
  if (!config.metaAppId || !config.metaAppSecret) {
    throw new Error('Meta OAuth is not configured');
  }

  // Step 1: Exchange authorization code for short-lived user token (POST body keeps secret out of URLs)
  const shortBody = new URLSearchParams({
    client_id: config.metaAppId,
    client_secret: config.metaAppSecret,
    redirect_uri: getMetaRedirectUri(config),
    code,
  });

  const shortRes = await fetchImpl(
    `https://graph.facebook.com/${config.metaGraphVersion}/oauth/access_token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: shortBody.toString(),
      signal: AbortSignal.timeout(20_000),
    }
  );
  if (!shortRes.ok) {
    const errText = await shortRes.text().catch(() => '');
    throw classifyMetaTokenError(errText, shortRes.status);
  }

  const shortParsed = metaTokenSchema.safeParse(await shortRes.json());
  if (!shortParsed.success) {
    throw new MetaOAuthError(
      'meta_token_failed',
      'Meta returned an unexpected short-lived token response'
    );
  }

  // Step 2: Upgrade to 60-day long-lived user access token (gracefully fall back to short token if exchange is rejected)
  const longBody = new URLSearchParams({
    grant_type: 'fb_exchange_token',
    client_id: config.metaAppId,
    client_secret: config.metaAppSecret,
    fb_exchange_token: shortParsed.data.access_token,
  });

  let longUserToken = shortParsed.data.access_token;
  let expiresAtIso: string | null = shortParsed.data.expires_in
    ? new Date(Date.now() + shortParsed.data.expires_in * 1000).toISOString()
    : null;

  try {
    const longRes = await fetchImpl(
      `https://graph.facebook.com/${config.metaGraphVersion}/oauth/access_token`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: longBody.toString(),
        signal: AbortSignal.timeout(20_000),
      }
    );
    if (longRes.ok) {
      const longParsed = metaTokenSchema.safeParse(await longRes.json());
      if (longParsed.success) {
        longUserToken = longParsed.data.access_token;
        expiresAtIso = longParsed.data.expires_in
          ? new Date(Date.now() + longParsed.data.expires_in * 1000).toISOString()
          : expiresAtIso;
      }
    }
  } catch {
    // Keep short-lived token if long-lived upgrade temporarily fails
  }

  // Step 3: Discover managed Facebook Pages and linked Instagram Business/Creator accounts
  const fields =
    'id,name,access_token,picture{url},instagram_business_account{id,username,name,profile_picture_url},connected_instagram_account{id,username,name,profile_picture_url}';
  const accountsUrl = new URL(
    `https://graph.facebook.com/${config.metaGraphVersion}/me/accounts`
  );
  accountsUrl.searchParams.set('fields', fields);
  accountsUrl.searchParams.set('limit', '50');

  const accountsRes = await fetchImpl(accountsUrl.toString(), {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${longUserToken}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!accountsRes.ok) {
    throw new MetaOAuthError(
      'meta_accounts_failed',
      `Meta accounts discovery failed (${accountsRes.status})`
    );
  }

  const pagesParsed = metaPagesResponseSchema.safeParse(
    await accountsRes.json()
  );
  if (!pagesParsed.success) {
    throw new MetaOAuthError(
      'meta_accounts_failed',
      'Meta returned an unexpected pages payload'
    );
  }

  const pages: MetaPageCandidate[] = pagesParsed.data.data
    .filter((p): p is typeof p & { access_token: string } => Boolean(p.access_token))
    .map((p) => {
      const ig = p.instagram_business_account ?? p.connected_instagram_account;
      return {
        pageId: p.id,
        pageName: p.name,
        pageAvatarUrl: p.picture?.data?.url || null,
        pageAccessToken: p.access_token,
        instagramAccount: ig
          ? {
              id: ig.id,
              username: ig.username ?? ig.name ?? ig.id,
              avatarUrl: ig.profile_picture_url || null,
            }
          : null,
      };
    });

  return {
    userAccessToken: longUserToken,
    expiresAtIso,
    scopes: META_OAUTH_SCOPES,
    pages,
  };
}
