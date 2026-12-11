import { publishToFacebook } from './facebook.js';
import { publishToInstagram } from './instagram.js';
import { publishToTikTok } from './tiktok.js';
import type { PublisherFn, PublishProvider } from './types.js';
import { publishToYouTube } from './youtube.js';

export type PublisherRegistry = Record<PublishProvider, PublisherFn>;

export const defaultPublishers: PublisherRegistry = {
  youtube: publishToYouTube,
  instagram: (ctx) => publishToInstagram(ctx),
  facebook: (ctx) => publishToFacebook(ctx),
  tiktok: (ctx) => publishToTikTok(ctx),
};
