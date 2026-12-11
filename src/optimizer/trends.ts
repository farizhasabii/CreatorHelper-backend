import { z } from 'zod';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'your', 'you', 'are',
  'was', 'were', 'have', 'has', 'had', 'not', 'but', 'all', 'can', 'just',
  'how', 'what', 'when', 'where', 'why', 'who', 'our', 'out', 'about', 'into',
  'more', 'very', 'here', 'there', 'they', 'them', 'their', 'will', 'would',
  'reels', 'reel', 'instagram', 'shorts', 'short', 'viral', 'fyp', 'foryou',
  'foryoupage', 'trending', 'explore', 'explorepage', 'video', 'post', 'follow',
  'like', 'share', 'comment', 'link', 'bio', 'tiktok', 'facebook',
]);

export interface TrendSample {
  title: string;
  views: number;
  likes: number;
  tags: string[];
}

const searchSchema = z.object({
  items: z
    .array(z.object({ id: z.object({ videoId: z.string().optional() }).optional() }))
    .optional()
    .default([]),
});

const videosSchema = z.object({
  items: z
    .array(
      z.object({
        snippet: z
          .object({
            title: z.string().optional(),
            tags: z.array(z.string()).optional(),
          })
          .optional(),
        statistics: z
          .object({
            viewCount: z.string().optional(),
            likeCount: z.string().optional(),
          })
          .optional(),
      })
    )
    .optional()
    .default([]),
});

export function extractSearchQuery(caption: string): string {
  const cleaned = caption
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/@[\w.]+/g, ' ')
    .replace(/#/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .toLowerCase();

  const words: string[] = [];
  const seen = new Set<string>();

  for (const token of cleaned.split(/\s+/)) {
    if (token.length < 3 || STOP_WORDS.has(token) || seen.has(token)) {
      continue;
    }
    seen.add(token);
    words.push(token);
    if (words.length >= 5) break;
  }

  return words.join(' ');
}

export async function fetchYouTubeTrendsWithToken(
  accessToken: string,
  caption: string,
  regionCode = 'US',
  fetchImpl: typeof fetch = fetch
): Promise<{ query: string; samples: TrendSample[] }> {
  const query = extractSearchQuery(caption);
  if (!query) return { query: '', samples: [] };

  const publishedAfter = new Date(
    Date.now() - 30 * 24 * 60 * 60 * 1000
  ).toISOString();

  try {
    const searchUrl = new URL('https://www.googleapis.com/youtube/v3/search');
    searchUrl.searchParams.set('part', 'id');
    searchUrl.searchParams.set('q', query);
    searchUrl.searchParams.set('type', 'video');
    searchUrl.searchParams.set('videoDuration', 'short');
    searchUrl.searchParams.set('order', 'viewCount');
    searchUrl.searchParams.set('publishedAfter', publishedAfter);
    searchUrl.searchParams.set('regionCode', regionCode);
    searchUrl.searchParams.set('maxResults', '8');

    const searchRes = await fetchImpl(searchUrl.toString(), {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!searchRes.ok) return { query, samples: [] };

    const parsedSearch = searchSchema.safeParse(await searchRes.json());
    if (!parsedSearch.success) return { query, samples: [] };

    const ids = parsedSearch.data.items
      .map((item) => item.id?.videoId)
      .filter((id): id is string => Boolean(id));
    if (ids.length === 0) return { query, samples: [] };

    const videosUrl = new URL('https://www.googleapis.com/youtube/v3/videos');
    videosUrl.searchParams.set('part', 'snippet,statistics');
    videosUrl.searchParams.set('id', ids.join(','));

    const videosRes = await fetchImpl(videosUrl.toString(), {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!videosRes.ok) return { query, samples: [] };

    const parsedVideos = videosSchema.safeParse(await videosRes.json());
    if (!parsedVideos.success) return { query, samples: [] };

    const samples = parsedVideos.data.items
      .map((item): TrendSample => ({
        title: item.snippet?.title ?? '',
        views: Number(item.statistics?.viewCount ?? 0),
        likes: Number(item.statistics?.likeCount ?? 0),
        tags: (item.snippet?.tags ?? []).slice(0, 12),
      }))
      .filter((s) => s.title.length > 0)
      .sort((a, b) => b.views - a.views)
      .slice(0, 6);

    return { query, samples };
  } catch {
    return { query, samples: [] };
  }
}
