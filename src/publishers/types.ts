import type { AppConfig } from '../config.js';
import type { StorageAdapter } from '../storage/storage.js';

export type PublishProvider = 'youtube' | 'instagram' | 'facebook' | 'tiktok';

export interface DecryptedSocialAccount {
  id: string;
  provider: PublishProvider;
  externalAccountId: string;
  accountName: string;
  accessToken: string;
  refreshToken: string | null;
  metadata: Record<string, unknown>;
}

export interface PublishContext {
  config: AppConfig;
  storage: StorageAdapter;
  storageKey: string;
  mimeType: string;
  sizeBytes: number;
  account: DecryptedSocialAccount;
  title: string;
  description: string;
  hashtags: string[];
  tags: string[];
  platformOptions: Record<string, unknown>;
}

export interface PublishResult {
  remotePostId: string;
  remoteUrl: string | null;
  refreshedAccessToken?: string;
  refreshedExpiresAt?: Date;
}

export type PublisherFn = (ctx: PublishContext) => Promise<PublishResult>;

export class PermanentPublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentPublishError';
  }
}
