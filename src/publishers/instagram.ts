import { z } from 'zod';
import {
  PermanentPublishError,
  type PublishContext,
  type PublishResult,
} from './types.js';

const createContainerSchema = z.object({ id: z.string().min(1) });
const statusSchema = z.object({
  status_code: z.string().optional(),
  status: z.string().optional(),
});
const publishSchema = z.object({ id: z.string().min(1) });
const permalinkSchema = z.object({ permalink: z.string().url().optional() });

const MAX_POLL_ATTEMPTS = 24;
const POLL_DELAY_MS = 5_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function publishToInstagram(
  ctx: PublishContext,
  fetchImpl: typeof fetch = fetch,
  pollDelayMs = POLL_DELAY_MS
): Promise<PublishResult> {
  if (ctx.storage.driver !== 's3') {
    throw new PermanentPublishError(
      'Instagram Reels publishing requires a public HTTPS video URL. Configure STORAGE_DRIVER=s3 (Cloudflare R2 or Supabase Storage).'
    );
  }

  const videoUrl = await ctx.storage.getPresignedReadUrl(ctx.storageKey, 1800);
  const igUserId = ctx.account.externalAccountId;
  const baseUrl = `https://graph.facebook.com/${ctx.config.metaGraphVersion}`;
  const authHeader = {
    Authorization: `Bearer ${ctx.account.accessToken}`,
    Accept: 'application/json',
  };

  // 1. Create Reels media container
  const createBody = new URLSearchParams({
    media_type: 'REELS',
    video_url: videoUrl,
    caption: ctx.description.slice(0, 2200),
    share_to_feed: 'true',
  });

  const createRes = await fetchImpl(`${baseUrl}/${encodeURIComponent(igUserId)}/media`, {
    method: 'POST',
    headers: {
      ...authHeader,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: createBody.toString(),
    signal: AbortSignal.timeout(30_000),
  });

  if (!createRes.ok) {
    const text = await createRes.text().catch(() => '');
    throw new Error(
      `Instagram container creation failed (${createRes.status}): ${text.slice(0, 200)}`
    );
  }

  const created = createContainerSchema.safeParse(await createRes.json());
  if (!created.success) {
    throw new Error('Instagram returned unexpected container response');
  }
  const creationId = created.data.id;

  // 2. Poll container processing status until FINISHED
  let finished = false;
  for (let i = 0; i < MAX_POLL_ATTEMPTS; i += 1) {
    const statusRes = await fetchImpl(
      `${baseUrl}/${encodeURIComponent(creationId)}?fields=status_code,status`,
      {
        method: 'GET',
        headers: authHeader,
        signal: AbortSignal.timeout(15_000),
      }
    );

    if (!statusRes.ok) {
      throw new Error(`Instagram container status poll failed (${statusRes.status})`);
    }

    const statusParsed = statusSchema.safeParse(await statusRes.json());
    const code = statusParsed.success ? statusParsed.data.status_code : undefined;

    if (code === 'FINISHED' || code === 'PUBLISHED') {
      finished = true;
      break;
    }
    if (code === 'ERROR' || code === 'EXPIRED') {
      throw new PermanentPublishError(
        `Instagram rejected video processing (${code}: ${statusParsed.success ? statusParsed.data.status ?? 'unknown' : 'unknown'})`
      );
    }

    if (i < MAX_POLL_ATTEMPTS - 1) {
      await sleep(pollDelayMs);
    }
  }

  if (!finished) {
    throw new Error('Timed out waiting for Instagram Reels container processing');
  }

  // 3. Publish finished container
  const publishBody = new URLSearchParams({ creation_id: creationId });
  const publishRes = await fetchImpl(
    `${baseUrl}/${encodeURIComponent(igUserId)}/media_publish`,
    {
      method: 'POST',
      headers: {
        ...authHeader,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: publishBody.toString(),
      signal: AbortSignal.timeout(30_000),
    }
  );

  if (!publishRes.ok) {
    const text = await publishRes.text().catch(() => '');
    throw new Error(
      `Instagram publish failed (${publishRes.status}): ${text.slice(0, 200)}`
    );
  }

  const published = publishSchema.safeParse(await publishRes.json());
  if (!published.success) {
    throw new Error('Instagram publish returned unexpected payload');
  }
  const mediaId = published.data.id;

  // 4. Fetch permalink (best-effort)
  let permalink: string | null = null;
  try {
    const linkRes = await fetchImpl(
      `${baseUrl}/${encodeURIComponent(mediaId)}?fields=permalink`,
      {
        method: 'GET',
        headers: authHeader,
        signal: AbortSignal.timeout(10_000),
      }
    );
    if (linkRes.ok) {
      const parsed = permalinkSchema.safeParse(await linkRes.json());
      if (parsed.success && parsed.data.permalink) {
        permalink = parsed.data.permalink;
      }
    }
  } catch {
    // non-fatal
  }

  return {
    remotePostId: mediaId,
    remoteUrl: permalink,
  };
}
