import { z } from 'zod';
import type { AppConfig } from '../config.js';
import type { PublishProvider } from '../publishers/types.js';

export interface VideoInsightSnapshot {
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
  reach: number | null;
  engagementRate: number | null;
  rawMetrics: Record<string, unknown>;
}

const ytVideosSchema = z.object({
  items: z
    .array(
      z.object({
        statistics: z
          .object({
            viewCount: z.string().optional(),
            likeCount: z.string().optional(),
            commentCount: z.string().optional(),
          })
          .optional(),
      })
    )
    .optional()
    .default([]),
});

const igMediaFieldsSchema = z.object({
  like_count: z.number().optional(),
  comments_count: z.number().optional(),
});

const metaInsightsListSchema = z.object({
  data: z
    .array(
      z.object({
        name: z.string(),
        values: z
          .array(z.object({ value: z.unknown() }))
          .optional()
          .default([]),
      })
    )
    .optional()
    .default([]),
});

const fbVideoFieldsSchema = z.object({
  views: z.number().optional(),
  likes: z.object({ summary: z.object({ total_count: z.number().optional() }).optional() }).optional(),
  comments: z
    .object({ summary: z.object({ total_count: z.number().optional() }).optional() })
    .optional(),
});

const tiktokQuerySchema = z.object({
  data: z
    .object({
      videos: z
        .array(
          z.object({
            id: z.string(),
            view_count: z.number().optional(),
            like_count: z.number().optional(),
            comment_count: z.number().optional(),
            share_count: z.number().optional(),
          })
        )
        .optional()
        .default([]),
    })
    .optional(),
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

function toNullableInt(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.trunc(val);
  if (typeof val === 'string' && /^\d+$/.test(val.trim())) {
    return Number.parseInt(val.trim(), 10);
  }
  return null;
}

export function computeEngagementRate(metrics: {
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
}): number | null {
  if (!metrics.views || metrics.views <= 0) return null;
  const interactions =
    (metrics.likes ?? 0) +
    (metrics.comments ?? 0) +
    (metrics.shares ?? 0) +
    (metrics.saves ?? 0);
  return Math.round((interactions / metrics.views) * 10_000) / 100;
}

export async function fetchYouTubeVideoInsights(
  accessToken: string,
  videoId: string,
  fetchImpl: typeof fetch = fetch
): Promise<VideoInsightSnapshot> {
  const url = new URL('https://www.googleapis.com/youtube/v3/videos');
  url.searchParams.set('part', 'statistics');
  url.searchParams.set('id', videoId);

  const res = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
  });

  if (!res.ok) {
    throw new Error(`YouTube insights failed (${res.status})`);
  }

  const parsed = ytVideosSchema.safeParse(await res.json());
  const stats = parsed.success ? parsed.data.items[0]?.statistics : undefined;
  if (!stats) {
    throw new Error('YouTube video statistics not found');
  }

  const views = toNullableInt(stats.viewCount);
  const likes = toNullableInt(stats.likeCount);
  const comments = toNullableInt(stats.commentCount);

  return {
    views,
    likes,
    comments,
    shares: null,
    saves: null,
    reach: null,
    engagementRate: computeEngagementRate({
      views,
      likes,
      comments,
      shares: null,
      saves: null,
    }),
    rawMetrics: stats,
  };
}

export async function fetchInstagramVideoInsights(
  accessToken: string,
  graphVersion: string,
  mediaId: string,
  fetchImpl: typeof fetch = fetch
): Promise<VideoInsightSnapshot> {
  const baseUrl = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(mediaId)}`;
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
  };

  let likes: number | null = null;
  let comments: number | null = null;
  let views: number | null = null;
  let reach: number | null = null;
  let saves: number | null = null;
  let shares: number | null = null;
  const rawMetrics: Record<string, unknown> = {};

  // 1. Basic counts on the media object
  const fieldsRes = await fetchImpl(
    `${baseUrl}?fields=like_count,comments_count`,
    { method: 'GET', headers, signal: AbortSignal.timeout(15_000) }
  );
  if (fieldsRes.ok) {
    const parsed = igMediaFieldsSchema.safeParse(await fieldsRes.json());
    if (parsed.success) {
      likes = toNullableInt(parsed.data.like_count);
      comments = toNullableInt(parsed.data.comments_count);
      rawMetrics.fields = parsed.data;
    }
  }

  // 2. Reels insights edge (views, reach, saved, shares)
  const insightsRes = await fetchImpl(
    `${baseUrl}/insights?metric=views,reach,saved,shares`,
    { method: 'GET', headers, signal: AbortSignal.timeout(15_000) }
  );

  if (insightsRes.ok) {
    const parsed = metaInsightsListSchema.safeParse(await insightsRes.json());
    if (parsed.success) {
      const map = new Map<string, number | null>();
      for (const metric of parsed.data.data) {
        map.set(metric.name, toNullableInt(metric.values[0]?.value));
      }
      views = map.get('views') ?? null;
      reach = map.get('reach') ?? null;
      saves = map.get('saved') ?? null;
      shares = map.get('shares') ?? null;
      rawMetrics.insights = Object.fromEntries(map);
    }
  } else if (!fieldsRes.ok) {
    throw new Error(
      `Instagram insights failed (${insightsRes.status}). Reconnect Meta to grant instagram_manage_insights.`
    );
  }

  return {
    views,
    likes,
    comments,
    shares,
    saves,
    reach,
    engagementRate: computeEngagementRate({
      views,
      likes,
      comments,
      shares,
      saves,
    }),
    rawMetrics,
  };
}

export async function fetchFacebookVideoInsights(
  pageAccessToken: string,
  graphVersion: string,
  videoId: string,
  fetchImpl: typeof fetch = fetch
): Promise<VideoInsightSnapshot> {
  const baseUrl = `https://graph.facebook.com/${graphVersion}/${encodeURIComponent(videoId)}`;
  const headers = {
    Authorization: `Bearer ${pageAccessToken}`,
    Accept: 'application/json',
  };

  let views: number | null = null;
  let likes: number | null = null;
  let comments: number | null = null;
  let shares: number | null = null;
  let reach: number | null = null;
  const rawMetrics: Record<string, unknown> = {};

  // 1. Video insights edge (plays, unique reach, social actions)
  const insightsRes = await fetchImpl(
    `${baseUrl}/video_insights?metric=blue_reels_play_count,post_impressions_unique,post_video_social_actions`,
    { method: 'GET', headers, signal: AbortSignal.timeout(15_000) }
  );

  if (insightsRes.ok) {
    const parsed = metaInsightsListSchema.safeParse(await insightsRes.json());
    if (parsed.success) {
      for (const metric of parsed.data.data) {
        const val = metric.values[0]?.value;
        rawMetrics[metric.name] = val;
        if (metric.name === 'blue_reels_play_count') {
          views = toNullableInt(val);
        } else if (metric.name === 'post_impressions_unique') {
          reach = toNullableInt(val);
        } else if (
          metric.name === 'post_video_social_actions' &&
          val &&
          typeof val === 'object'
        ) {
          const obj = val as Record<string, unknown>;
          shares = toNullableInt(obj.share);
          if (comments === null) comments = toNullableInt(obj.comment);
          if (likes === null) likes = toNullableInt(obj.like);
        }
      }
    }
  }

  // 2. Fallback/supplement basic counts from video object
  const fieldsRes = await fetchImpl(
    `${baseUrl}?fields=views,likes.summary(true),comments.summary(true)`,
    { method: 'GET', headers, signal: AbortSignal.timeout(15_000) }
  );
  if (fieldsRes.ok) {
    const parsed = fbVideoFieldsSchema.safeParse(await fieldsRes.json());
    if (parsed.success) {
      if (views === null) views = toNullableInt(parsed.data.views);
      if (likes === null) likes = toNullableInt(parsed.data.likes?.summary?.total_count);
      if (comments === null) {
        comments = toNullableInt(parsed.data.comments?.summary?.total_count);
      }
      rawMetrics.fields = parsed.data;
    }
  } else if (!insightsRes.ok) {
    throw new Error(
      `Facebook insights failed (${insightsRes.status}). Reconnect Meta to grant read_insights.`
    );
  }

  return {
    views,
    likes,
    comments,
    shares,
    saves: null,
    reach,
    engagementRate: computeEngagementRate({
      views,
      likes,
      comments,
      shares,
      saves: null,
    }),
    rawMetrics,
  };
}

export async function fetchTikTokVideoInsights(
  accessToken: string,
  videoId: string,
  fetchImpl: typeof fetch = fetch
): Promise<VideoInsightSnapshot> {
  if (!/^\d+$/.test(videoId)) {
    throw new Error(
      'TikTok insights require a public video ID (private/inbox drafts do not expose stats yet).'
    );
  }

  const res = await fetchImpl(
    'https://open.tiktokapis.com/v2/video/query/?fields=id,view_count,like_count,comment_count,share_count',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({ filters: { video_ids: [videoId] } }),
      signal: AbortSignal.timeout(15_000),
    }
  );

  if (!res.ok) {
    throw new Error(
      `TikTok insights failed (${res.status}). Ensure video.list scope is granted.`
    );
  }

  const parsed = tiktokQuerySchema.safeParse(await res.json());
  const video = parsed.success ? parsed.data.data?.videos[0] : undefined;
  if (!video) {
    const msg = parsed.success ? parsed.data.error?.message : undefined;
    throw new Error(msg || 'TikTok video statistics not available yet');
  }

  const views = toNullableInt(video.view_count);
  const likes = toNullableInt(video.like_count);
  const comments = toNullableInt(video.comment_count);
  const shares = toNullableInt(video.share_count);

  return {
    views,
    likes,
    comments,
    shares,
    saves: null,
    reach: null,
    engagementRate: computeEngagementRate({
      views,
      likes,
      comments,
      shares,
      saves: null,
    }),
    rawMetrics: video,
  };
}

export async function fetchPlatformVideoInsights(
  provider: PublishProvider,
  config: AppConfig,
  accessToken: string,
  remotePostId: string,
  fetchImpl: typeof fetch = fetch
): Promise<VideoInsightSnapshot> {
  switch (provider) {
    case 'youtube':
      return fetchYouTubeVideoInsights(accessToken, remotePostId, fetchImpl);
    case 'instagram':
      return fetchInstagramVideoInsights(
        accessToken,
        config.metaGraphVersion,
        remotePostId,
        fetchImpl
      );
    case 'facebook':
      return fetchFacebookVideoInsights(
        accessToken,
        config.metaGraphVersion,
        remotePostId,
        fetchImpl
      );
    case 'tiktok':
      return fetchTikTokVideoInsights(accessToken, remotePostId, fetchImpl);
  }
}
