import { google } from 'googleapis';
import { getYouTubeRedirectUri } from '../oauth/youtube.js';
import {
  PermanentPublishError,
  type PublishContext,
  type PublishResult,
} from './types.js';

const ALLOWED_PRIVACY = new Set(['private', 'unlisted', 'public']);

export async function publishToYouTube(
  ctx: PublishContext
): Promise<PublishResult> {
  if (!ctx.config.youtubeClientId || !ctx.config.youtubeClientSecret) {
    throw new PermanentPublishError('YouTube OAuth is not configured on server');
  }

  const oauth2Client = new google.auth.OAuth2(
    ctx.config.youtubeClientId,
    ctx.config.youtubeClientSecret,
    getYouTubeRedirectUri(ctx.config)
  );

  oauth2Client.setCredentials({
    access_token: ctx.account.accessToken,
    refresh_token: ctx.account.refreshToken ?? undefined,
  });

  let refreshedAccessToken: string | undefined;
  let refreshedExpiresAt: Date | undefined;
  oauth2Client.on('tokens', (tokens) => {
    if (tokens.access_token) {
      refreshedAccessToken = tokens.access_token;
    }
    if (tokens.expiry_date) {
      refreshedExpiresAt = new Date(tokens.expiry_date);
    }
  });

  const rawPrivacy = String(ctx.platformOptions.privacyStatus ?? 'private');
  const privacyStatus = ALLOWED_PRIVACY.has(rawPrivacy)
    ? (rawPrivacy as 'private' | 'unlisted' | 'public')
    : 'private';
  const categoryId =
    typeof ctx.platformOptions.categoryId === 'string' &&
    /^\d+$/.test(ctx.platformOptions.categoryId)
      ? ctx.platformOptions.categoryId
      : '22';

  const youtube = google.youtube({ version: 'v3', auth: oauth2Client });
  const bodyStream = await ctx.storage.getReadStream(ctx.storageKey);

  const response = await youtube.videos.insert({
    part: ['snippet', 'status'],
    requestBody: {
      snippet: {
        title: ctx.title.slice(0, 100),
        description: ctx.description.slice(0, 5000),
        tags: ctx.tags.slice(0, 15),
        categoryId,
      },
      status: {
        privacyStatus,
        selfDeclaredMadeForKids: false,
      },
    },
    media: {
      mimeType: ctx.mimeType,
      body: bodyStream,
    },
  });

  const videoId = response.data.id;
  if (!videoId) {
    throw new Error('YouTube upload succeeded without returning a video ID');
  }

  return {
    remotePostId: videoId,
    remoteUrl: `https://youtube.com/shorts/${videoId}`,
    refreshedAccessToken,
    refreshedExpiresAt,
  };
}
