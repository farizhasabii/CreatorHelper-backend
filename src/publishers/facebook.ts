import { Readable } from 'node:stream';
import { z } from 'zod';
import type { PublishContext, PublishResult } from './types.js';

const startResponseSchema = z.object({
  video_id: z.string().min(1),
  upload_url: z.string().url(),
});

const uploadResponseSchema = z.object({
  success: z.boolean().optional(),
});

const finishResponseSchema = z.object({
  success: z.boolean().optional(),
  post_id: z.string().optional(),
});

export function isAllowedFacebookUploadUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'rupload.facebook.com' || host.endsWith('.facebook.com');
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

export async function publishToFacebook(
  ctx: PublishContext,
  fetchImpl: typeof fetch = fetch
): Promise<PublishResult> {
  const pageId = ctx.account.externalAccountId;
  const pageToken = ctx.account.accessToken;
  const baseUrl = `https://graph.facebook.com/${ctx.config.metaGraphVersion}`;

  // 1. Initialize Facebook Reels upload session
  const startBody = new URLSearchParams({ upload_phase: 'start' });
  const startRes = await fetchImpl(
    `${baseUrl}/${encodeURIComponent(pageId)}/video_reels`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${pageToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: startBody.toString(),
      signal: AbortSignal.timeout(30_000),
    }
  );

  if (!startRes.ok) {
    const text = await startRes.text().catch(() => '');
    throw new Error(
      `Facebook Reels start failed (${startRes.status}): ${text.slice(0, 200)}`
    );
  }

  const started = startResponseSchema.safeParse(await startRes.json());
  if (!started.success) {
    throw new Error('Facebook Reels start returned unexpected response');
  }

  const { video_id: videoId, upload_url: uploadUrl } = started.data;
  if (!isAllowedFacebookUploadUrl(uploadUrl)) {
    throw new Error('Blocked Facebook upload URL outside facebook.com');
  }

  // 2. Upload binary video payload to rupload.facebook.com
  const videoStream = await ctx.storage.getReadStream(ctx.storageKey);
  const binaryBody = await streamToBuffer(videoStream);

  const uploadRes = await fetchImpl(uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: `OAuth ${pageToken}`,
      offset: '0',
      file_size: String(binaryBody.length),
      'Content-Type': 'application/octet-stream',
    },
    body: new Uint8Array(binaryBody),
    signal: AbortSignal.timeout(180_000),
  });

  if (!uploadRes.ok) {
    const text = await uploadRes.text().catch(() => '');
    throw new Error(
      `Facebook Reels binary upload failed (${uploadRes.status}): ${text.slice(0, 200)}`
    );
  }

  const uploaded = uploadResponseSchema.safeParse(
    await uploadRes.json().catch(() => ({}))
  );
  if (uploaded.success && uploaded.data.success === false) {
    throw new Error('Facebook Reels binary upload reported success=false');
  }

  // 3. Finish & publish the Reel on the Facebook Page
  const finishBody = new URLSearchParams({
    upload_phase: 'finish',
    video_id: videoId,
    video_state: 'PUBLISHED',
    description: ctx.description.slice(0, 2200),
    title: ctx.title.slice(0, 90),
  });

  const finishRes = await fetchImpl(
    `${baseUrl}/${encodeURIComponent(pageId)}/video_reels`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${pageToken}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: finishBody.toString(),
      signal: AbortSignal.timeout(30_000),
    }
  );

  if (!finishRes.ok) {
    const text = await finishRes.text().catch(() => '');
    throw new Error(
      `Facebook Reels finish failed (${finishRes.status}): ${text.slice(0, 200)}`
    );
  }

  const finished = finishResponseSchema.safeParse(
    await finishRes.json().catch(() => ({}))
  );
  const finalId = (finished.success && finished.data.post_id) || videoId;

  return {
    remotePostId: finalId,
    remoteUrl: `https://www.facebook.com/reel/${videoId}`,
  };
}
