import type { Readable } from 'node:stream';
import { z } from 'zod';
import { fetchTikTokCreatorInfo } from '../oauth/tiktok.js';
import {
  PermanentPublishError,
  type PublishContext,
  type PublishResult,
} from './types.js';

const initResponseSchema = z.object({
  data: z
    .object({
      publish_id: z.string().min(1),
      upload_url: z.string().url(),
    })
    .optional(),
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

const statusResponseSchema = z.object({
  data: z
    .object({
      status: z.string().min(1),
      fail_reason: z.string().optional(),
      publicaly_available_post_id: z.array(z.union([z.string(), z.number()])).optional(),
    })
    .optional(),
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

const ALLOWED_TIKTOK_UPLOAD_SUFFIXES = [
  '.tiktokapis.com',
  '.tiktokv.com',
  '.tiktokcdn.com',
  '.tiktokcdn-us.com',
  '.tiktok.com',
];

const SINGLE_CHUNK_MAX_BYTES = 64 * 1024 * 1024;
const MULTI_CHUNK_SIZE_BYTES = 10 * 1024 * 1024;
const MAX_POLL_ATTEMPTS = 24;
const POLL_DELAY_MS = 5_000;

export function isAllowedTikTokUploadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_TIKTOK_UPLOAD_SUFFIXES.some(
      (suffix) => host.endsWith(suffix) && host.length > suffix.length
    );
  } catch {
    return false;
  }
}

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function publishToTikTok(
  ctx: PublishContext,
  fetchImpl: typeof fetch = fetch,
  pollDelayMs = POLL_DELAY_MS
): Promise<PublishResult> {
  const accessToken = ctx.account.accessToken;
  const authHeaders = {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json; charset=UTF-8',
  };

  // 1. Verify creator posting capability & allowed privacy levels
  const creatorInfo = await fetchTikTokCreatorInfo(accessToken, fetchImpl);
  const requestedPrivacy = String(
    ctx.platformOptions.privacyLevel ?? 'SELF_ONLY'
  );
  const privacyLevel = creatorInfo.privacyLevelOptions.includes(requestedPrivacy)
    ? requestedPrivacy
    : (creatorInfo.privacyLevelOptions[0] ?? 'SELF_ONLY');

  const allowComment =
    ctx.platformOptions.allowComment !== false && !creatorInfo.commentDisabled;
  const allowDuet =
    ctx.platformOptions.allowDuet !== false && !creatorInfo.duetDisabled;
  const allowStitch =
    ctx.platformOptions.allowStitch !== false && !creatorInfo.stitchDisabled;
  const brandOrganicToggle = ctx.platformOptions.brandOrganicToggle === true;
  const brandContentToggle = ctx.platformOptions.brandContentToggle === true;

  // 2. Read video buffer and compute TikTok chunking geometry
  const videoStream = await ctx.storage.getReadStream(ctx.storageKey);
  const videoBuffer = await streamToBuffer(videoStream);
  const videoSize = videoBuffer.length;
  if (videoSize === 0) {
    throw new PermanentPublishError('Video file is empty');
  }

  const chunkSize =
    videoSize <= SINGLE_CHUNK_MAX_BYTES ? videoSize : MULTI_CHUNK_SIZE_BYTES;
  const totalChunkCount =
    videoSize <= SINGLE_CHUNK_MAX_BYTES
      ? 1
      : Math.floor(videoSize / chunkSize);

  // 3. Initialize direct post via Content Posting API v2 (FILE_UPLOAD)
  const caption = (ctx.description || ctx.title).slice(0, 2200);
  const initRes = await fetchImpl(
    'https://open.tiktokapis.com/v2/post/publish/video/init/',
    {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        post_info: {
          title: caption,
          privacy_level: privacyLevel,
          disable_comment: !allowComment,
          disable_duet: !allowDuet,
          disable_stitch: !allowStitch,
          brand_organic_toggle: brandOrganicToggle,
          brand_content_toggle: brandContentToggle,
        },
        source_info: {
          source: 'FILE_UPLOAD',
          video_size: videoSize,
          chunk_size: chunkSize,
          total_chunk_count: totalChunkCount,
        },
      }),
      signal: AbortSignal.timeout(30_000),
    }
  );

  if (!initRes.ok) {
    const text = await initRes.text().catch(() => '');
    throw new Error(
      `TikTok publish init failed (${initRes.status}): ${text.slice(0, 200)}`
    );
  }

  const initParsed = initResponseSchema.safeParse(await initRes.json());
  if (!initParsed.success || !initParsed.data.data) {
    const msg = initParsed.success ? initParsed.data.error?.message : undefined;
    throw new Error(`TikTok publish init rejected: ${msg ?? 'unexpected response'}`);
  }

  const { publish_id: publishId, upload_url: uploadUrl } = initParsed.data.data;
  if (!isAllowedTikTokUploadUrl(uploadUrl)) {
    throw new PermanentPublishError(
      'Blocked TikTok upload URL outside allowed TikTok domains'
    );
  }

  // 4. Upload video chunk(s) with exact Content-Range headers
  for (let i = 0; i < totalChunkCount; i += 1) {
    const start = i * chunkSize;
    const isLast = i === totalChunkCount - 1;
    const endExclusive = isLast ? videoSize : start + chunkSize;
    const slice = videoBuffer.subarray(start, endExclusive);

    const putRes = await fetchImpl(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': ctx.mimeType || 'video/mp4',
        'Content-Length': String(slice.length),
        'Content-Range': `bytes ${start}-${endExclusive - 1}/${videoSize}`,
      },
      body: new Uint8Array(slice),
      signal: AbortSignal.timeout(180_000),
    });

    if (!putRes.ok) {
      throw new Error(
        `TikTok chunk upload ${i + 1}/${totalChunkCount} failed (${putRes.status})`
      );
    }
  }

  // 5. Poll publish status until PUBLISH_COMPLETE
  for (let i = 0; i < MAX_POLL_ATTEMPTS; i += 1) {
    const statusRes = await fetchImpl(
      'https://open.tiktokapis.com/v2/post/publish/status/fetch/',
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ publish_id: publishId }),
        signal: AbortSignal.timeout(15_000),
      }
    );

    if (!statusRes.ok) {
      throw new Error(`TikTok publish status check failed (${statusRes.status})`);
    }

    const parsed = statusResponseSchema.safeParse(await statusRes.json());
    const status = parsed.success ? parsed.data.data?.status : undefined;

    if (status === 'PUBLISH_COMPLETE') {
      const publicId = parsed.success
        ? parsed.data.data?.publicaly_available_post_id?.[0]
        : undefined;
      return {
        remotePostId: publicId ? String(publicId) : publishId,
        remoteUrl: publicId ? `https://www.tiktok.com/@/video/${publicId}` : null,
      };
    }

    if (status === 'FAILED') {
      const reason = parsed.success
        ? parsed.data.data?.fail_reason ?? 'unknown'
        : 'unknown';
      throw new PermanentPublishError(`TikTok publish failed: ${reason}`);
    }

    if (i < MAX_POLL_ATTEMPTS - 1) {
      await sleep(pollDelayMs);
    }
  }

  throw new Error('Timed out waiting for TikTok publish completion');
}
