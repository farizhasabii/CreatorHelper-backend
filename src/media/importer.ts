import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { z } from 'zod';
import { isValidMp4OrMovHeader } from '../storage/storage.js';

const MAX_REDIRECTS = 3;
const DEFAULT_IMPORT_TIMEOUT_MS = 45_000;

export type DnsLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
};

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
  if (a >= 224) return true; // multicast + reserved
  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const version = net.isIP(trimmed);
  if (version === 4) {
    return isPrivateIpv4(trimmed);
  }
  if (version === 6) {
    if (trimmed === '::' || trimmed === '::1') return true;
    if (trimmed.startsWith('fc') || trimmed.startsWith('fd')) return true; // fc00::/7 ULA
    if (/^fe[89ab]/.test(trimmed)) return true; // fe80::/10 link-local
    if (trimmed.startsWith('ff')) return true; // multicast
    if (trimmed.startsWith('::ffff:')) {
      const mapped = trimmed.slice('::ffff:'.length);
      if (net.isIP(mapped) === 4) {
        return isPrivateIpv4(mapped);
      }
      return true;
    }
    return false;
  }
  return true;
}

export function normalizeDirectVideoUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid URL format');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS video URLs are allowed');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed');
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error('Private or local hostnames are not allowed');
  }

  // Convert Dropbox shared view links to direct download links automatically
  if (host === 'www.dropbox.com' || host === 'dropbox.com') {
    parsed.searchParams.set('dl', '1');
  }

  // Convert public Google Drive share links to direct download links automatically
  if (host === 'drive.google.com') {
    const fileMatch = parsed.pathname.match(/^\/file\/d\/([A-Za-z0-9_-]{10,})/);
    const driveId = fileMatch?.[1] ?? parsed.searchParams.get('id');
    if (driveId && /^[A-Za-z0-9_-]{10,}$/.test(driveId)) {
      return new URL(
        `https://drive.usercontent.google.com/download?id=${encodeURIComponent(driveId)}&export=download&confirm=t`
      );
    }
  }

  return parsed;
}

export async function assertSafePublicUrl(
  url: URL,
  dnsLookup: DnsLookupFn = defaultDnsLookup
): Promise<void> {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('Private or reserved IP addresses are blocked');
    }
    return;
  }

  const records = await dnsLookup(host);
  if (!records.length) {
    throw new Error('Could not resolve video host');
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error('Resolved video host points to a private network address');
    }
  }
}

export function extractInstagramShortcode(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (
      host !== 'instagram.com' &&
      host !== 'www.instagram.com' &&
      host !== 'm.instagram.com'
    ) {
      return null;
    }
    const match = parsed.pathname.match(/^\/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]{5,32})(?:\/|$)/);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

export function isYouTubeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'youtube.com' ||
      host === 'www.youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'youtu.be'
    );
  } catch {
    return false;
  }
}

export interface ImportedVideoPayload {
  buffer: Buffer;
  mimeType: 'video/mp4' | 'video/quicktime';
  filename: string;
}

function inferFilenameFromUrl(url: URL, mimeType: 'video/mp4' | 'video/quicktime'): string {
  const rawBase = decodeURIComponent(url.pathname.split('/').pop() || '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 120);
  const ext = mimeType === 'video/quicktime' ? '.mov' : '.mp4';
  if (rawBase && /\.(mp4|mov)$/i.test(rawBase)) {
    return rawBase;
  }
  if (rawBase && rawBase.length >= 3) {
    return `${rawBase}${ext}`;
  }
  return `imported-video${ext}`;
}

export async function downloadSafeRemoteVideo(
  rawUrl: string,
  options: {
    maxBytes: number;
    filenameHint?: string;
    fetchImpl?: typeof fetch;
    dnsLookup?: DnsLookupFn;
    timeoutMs?: number;
  }
): Promise<ImportedVideoPayload> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const timeoutMs = options.timeoutMs ?? DEFAULT_IMPORT_TIMEOUT_MS;

  let currentUrl = normalizeDirectVideoUrl(rawUrl);
  let response: Response | null = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertSafePublicUrl(currentUrl, dnsLookup);

    const res = await fetchImpl(currentUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'video/mp4,video/quicktime,application/octet-stream,*/*;q=0.5',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        throw new Error('Remote server returned an invalid redirect');
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error('Too many redirects while downloading video');
      }
      currentUrl = normalizeDirectVideoUrl(new URL(location, currentUrl).toString());
      continue;
    }

    response = res;
    break;
  }

  if (!response) {
    throw new Error('Failed to fetch remote video');
  }
  if (!response.ok) {
    throw new Error(`Remote video server returned HTTP ${response.status}`);
  }

  const contentTypeHeader = (response.headers.get('content-type') || '')
    .split(';')[0]
    ?.trim()
    .toLowerCase();

  if (
    contentTypeHeader &&
    (contentTypeHeader.startsWith('text/') || contentTypeHeader.includes('json'))
  ) {
    throw new Error(
      'Link returned a webpage instead of a direct video file (.mp4 or .mov)'
    );
  }

  const declaredLen = Number(response.headers.get('content-length') || '0');
  if (Number.isFinite(declaredLen) && declaredLen > options.maxBytes) {
    throw new Error(
      `Video exceeds import size limit of ${Math.round(options.maxBytes / (1024 * 1024))} MB`
    );
  }

  if (!response.body) {
    throw new Error('Remote video response had an empty body');
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let headerChecked = false;
  let headerBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      totalBytes += chunk.length;

      if (totalBytes > options.maxBytes) {
        await reader.cancel();
        throw new Error(
          `Video exceeds import size limit of ${Math.round(options.maxBytes / (1024 * 1024))} MB`
        );
      }

      if (!headerChecked) {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        if (headerBuf.length >= 12) {
          headerChecked = true;
          if (!isValidMp4OrMovHeader(headerBuf)) {
            await reader.cancel();
            throw new Error(
              'URL did not return a valid MP4 or MOV video file'
            );
          }
        }
      }

      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }

  const buffer = Buffer.concat(chunks);
  if (buffer.length < 12 || !isValidMp4OrMovHeader(buffer)) {
    throw new Error('URL did not return a valid MP4 or MOV video file');
  }

  const isQuickTime =
    contentTypeHeader === 'video/quicktime' ||
    buffer.subarray(8, 12).toString('ascii') === 'qt  ';
  const mimeType: 'video/mp4' | 'video/quicktime' = isQuickTime
    ? 'video/quicktime'
    : 'video/mp4';

  const filename =
    options.filenameHint?.replace(/[/\\]/g, '_').slice(0, 150) ||
    inferFilenameFromUrl(currentUrl, mimeType);

  return { buffer, mimeType, filename };
}

const igMediaListSchema = z.object({
  data: z
    .array(
      z.object({
        id: z.string().min(1),
        caption: z.string().optional(),
        media_type: z.string().optional(),
        media_product_type: z.string().optional(),
        media_url: z.string().url().optional(),
        thumbnail_url: z.string().url().optional(),
        permalink: z.string().url().optional(),
        timestamp: z.string().optional(),
      })
    )
    .default([]),
});

export interface ConnectedInstagramReel {
  id: string;
  caption: string;
  permalink: string | null;
  thumbnailUrl: string | null;
  mediaUrl: string;
  timestamp: string | null;
}

export async function fetchConnectedInstagramReels(
  params: {
    igUserId: string;
    accessToken: string;
    metaGraphVersion: string;
    limit?: number;
  },
  fetchImpl: typeof fetch = fetch
): Promise<ConnectedInstagramReel[]> {
  const limit = Math.min(Math.max(params.limit ?? 25, 1), 50);
  const url = new URL(
    `https://graph.facebook.com/${params.metaGraphVersion}/${encodeURIComponent(params.igUserId)}/media`
  );
  url.searchParams.set(
    'fields',
    'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp'
  );
  url.searchParams.set('limit', String(limit));

  const res = await fetchImpl(url.toString(), {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(20_000),
  });

  if (!res.ok) {
    throw new Error(`Instagram Graph API failed (${res.status})`);
  }

  const parsed = igMediaListSchema.safeParse(await res.json());
  if (!parsed.success) {
    throw new Error('Unexpected Instagram media response');
  }

  return parsed.data.data
    .filter(
      (item) =>
        Boolean(item.media_url) &&
        (item.media_type === 'VIDEO' || item.media_product_type === 'REELS')
    )
    .map((item) => ({
      id: item.id,
      caption: item.caption ?? '',
      permalink: item.permalink ?? null,
      thumbnailUrl: item.thumbnail_url ?? null,
      mediaUrl: item.media_url!,
      timestamp: item.timestamp ?? null,
    }));
}
