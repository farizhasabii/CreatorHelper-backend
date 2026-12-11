import type { AppConfig } from '../config.js';
import { decryptSecret } from '../crypto.js';
import type { DbPool } from '../db.js';
import type { PublishProvider } from '../publishers/types.js';
import { getMetaRedirectUri, isMetaConfigured } from './meta.js';
import { getTikTokRedirectUri, isTikTokConfigured } from './tiktok.js';
import { getYouTubeRedirectUri, isYouTubeConfigured } from './youtube.js';

export type OAuthAppProvider = 'youtube' | 'meta' | 'tiktok';

export interface ResolvedOAuthCredentials {
  clientId: string;
  clientSecret: string;
  source: 'user' | 'server';
}

export interface OAuthAppStatus {
  configured: boolean;
  source: 'user' | 'server' | 'none';
  clientId: string | null;
  secretMask: string | null;
  redirectUri: string;
}

export function mapPublishProviderToOAuthApp(
  provider: PublishProvider
): OAuthAppProvider {
  if (provider === 'instagram' || provider === 'facebook') return 'meta';
  return provider;
}

export function getRedirectUriForProvider(
  config: AppConfig,
  provider: OAuthAppProvider
): string {
  if (provider === 'youtube') return getYouTubeRedirectUri(config);
  if (provider === 'meta') return getMetaRedirectUri(config);
  return getTikTokRedirectUri(config);
}

export function getServerCredentials(
  config: AppConfig,
  provider: OAuthAppProvider
): ResolvedOAuthCredentials | null {
  if (provider === 'youtube' && isYouTubeConfigured(config)) {
    return {
      clientId: config.youtubeClientId!,
      clientSecret: config.youtubeClientSecret!,
      source: 'server',
    };
  }
  if (provider === 'meta' && isMetaConfigured(config)) {
    return {
      clientId: config.metaAppId!,
      clientSecret: config.metaAppSecret!,
      source: 'server',
    };
  }
  if (provider === 'tiktok' && isTikTokConfigured(config)) {
    return {
      clientId: config.tiktokClientKey!,
      clientSecret: config.tiktokClientSecret!,
      source: 'server',
    };
  }
  return null;
}

export async function resolveOAuthCredentials(
  pool: DbPool,
  config: AppConfig,
  userId: string,
  provider: OAuthAppProvider
): Promise<ResolvedOAuthCredentials | null> {
  const res = await pool.query<{
    client_id: string;
    client_secret_enc: Buffer;
  }>(
    `SELECT client_id, client_secret_enc
     FROM user_oauth_apps
     WHERE user_id = $1 AND provider = $2
     LIMIT 1`,
    [userId, provider]
  );

  const row = res.rows[0];
  if (row) {
    return {
      clientId: row.client_id,
      clientSecret: decryptSecret(
        row.client_secret_enc,
        config.tokenEncryptionKey
      ),
      source: 'user',
    };
  }

  return getServerCredentials(config, provider);
}

export function withOAuthCredentials(
  config: AppConfig,
  provider: OAuthAppProvider,
  creds: ResolvedOAuthCredentials | null
): AppConfig {
  if (!creds) return config;
  if (provider === 'youtube') {
    return {
      ...config,
      youtubeClientId: creds.clientId,
      youtubeClientSecret: creds.clientSecret,
    };
  }
  if (provider === 'meta') {
    return {
      ...config,
      metaAppId: creds.clientId,
      metaAppSecret: creds.clientSecret,
    };
  }
  return {
    ...config,
    tiktokClientKey: creds.clientId,
    tiktokClientSecret: creds.clientSecret,
  };
}

export async function listOAuthAppStatuses(
  pool: DbPool,
  config: AppConfig,
  userId: string
): Promise<Record<OAuthAppProvider, OAuthAppStatus>> {
  const res = await pool.query<{
    provider: OAuthAppProvider;
    client_id: string;
    secret_last4: string;
  }>(
    `SELECT provider, client_id, secret_last4
     FROM user_oauth_apps
     WHERE user_id = $1`,
    [userId]
  );

  const userRows = new Map(res.rows.map((r) => [r.provider, r]));

  const build = (provider: OAuthAppProvider): OAuthAppStatus => {
    const redirectUri = getRedirectUriForProvider(config, provider);
    const userRow = userRows.get(provider);
    if (userRow) {
      return {
        configured: true,
        source: 'user',
        clientId: userRow.client_id,
        secretMask: `••••••••${userRow.secret_last4}`,
        redirectUri,
      };
    }
    const serverCreds = getServerCredentials(config, provider);
    if (serverCreds) {
      return {
        configured: true,
        source: 'server',
        clientId: serverCreds.clientId,
        secretMask: 'Configured in server env',
        redirectUri,
      };
    }
    return {
      configured: false,
      source: 'none',
      clientId: null,
      secretMask: null,
      redirectUri,
    };
  };

  return {
    youtube: build('youtube'),
    meta: build('meta'),
    tiktok: build('tiktok'),
  };
}
