/**
 * Fast, edge-compatible (Node + Cloudflare Workers) YouTube search and transcript extractor.
 *
 * Uses YouTube's InnerTube API directly (no YouTube Data API key, no native binaries):
 * - Search: POST /youtubei/v1/search (WEB client, videos-only filter) with HTML ytInitialData fallback.
 * - Transcript: cached visitorData (/youtubei/v1/visitor_id) + ANDROID InnerTube player (~200ms total),
 *   automatically falling back to watch-page key/cookies + IOS client if YouTube challenges the session.
 * - Captions: requests json3 first and seamlessly parses XML (srv3 <p>/<s> and legacy <text>) when returned.
 */
import type { YoutubeTranscriptLanguage, YoutubeVideoSummary } from '../../src/types/workspace';
import { extractYoutubeVideoId, formatYoutubeDuration } from '../../src/lib/youtube';
import { XMLParser } from 'fast-xml-parser';
import { transcribeYoutubeWithGemini, VideoReaderError } from './gemini';

export interface TranscriptSegment {
  startMs: number;
  durationMs: number;
  text: string;
}

export interface YoutubeTranscriptResult {
  source?: 'youtube_captions' | 'gemini_transcription';
  warning?: string;
  video: YoutubeVideoSummary;
  language: YoutubeTranscriptLanguage;
  availableLanguages: YoutubeTranscriptLanguage[];
  segments: TranscriptSegment[];
  formattedText: string;
  plainText: string;
  elapsedMs: number;
  cached: boolean;
}

export interface YoutubeSearchResult {
  videos: YoutubeVideoSummary[];
  elapsedMs: number;
  cached: boolean;
  source?: 'youtube' | 'web_index';
  stale?: boolean;
  warning?: string;
}

export interface YoutubeServiceOptions {
  fetchFn?: typeof fetch;
  proxyUrl?: string;
  now?: () => number;
  cache?: { get<T>(key: string): T | undefined; set(key: string, value: unknown, ttlMs: number): void };
  videoReaderKey?: () => string | undefined;
}
type SearchPayload = Pick<YoutubeSearchResult, 'videos' | 'source' | 'stale' | 'warning'>;

/** One canceled UI consumer must not abort a shared upstream request used by another consumer. */
function waitForShared<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('已取消'));
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason ?? new Error('已取消')); };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    work.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
  });
}

interface InnerTubeSession {
  visitorData: string;
  apiKey?: string;
  cookies?: string;
  expiresAt: number;
}

interface RawCaptionTrack {
  baseUrl?: string;
  languageCode?: string;
  kind?: string;
  vssId?: string;
  name?: { simpleText?: string; runs?: Array<{ text?: string }> };
}

interface RawAudioTrack {
  defaultCaptionTrackIndex?: number;
  captionTrackIndices?: number[];
}

interface RawPlayerResponse {
  playabilityStatus?: { status?: string; reason?: string };
  videoDetails?: {
    videoId?: string;
    title?: string;
    author?: string;
    lengthSeconds?: string;
    viewCount?: string;
    shortDescription?: string;
  };
  captions?: {
    playerCaptionsTracklistRenderer?: {
      captionTracks?: RawCaptionTrack[];
      audioTracks?: RawAudioTrack[];
      defaultAudioTrackIndex?: number;
    };
  };
  playerCaptionsTracklistRenderer?: {
    captionTracks?: RawCaptionTrack[];
    audioTracks?: RawAudioTrack[];
    defaultAudioTrackIndex?: number;
  };
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const WEB_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const ANDROID_USER_AGENT = 'com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip';
const IOS_USER_AGENT = 'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)';
const WEB_CLIENT_VERSION = '2.20261203.03.00';
const ANDROID_CLIENT_VERSION = '20.10.38';
const IOS_CLIENT_VERSION = '20.10.4';

const SESSION_TTL_MS = 15 * 60_000;
const SEARCH_CACHE_TTL_MS = 5 * 60_000;
const TRANSCRIPT_CACHE_TTL_MS = 30 * 60_000;
const MAX_SEARCH_CACHE = 64;
const MAX_TRANSCRIPT_CACHE = 48;
const UPSTREAM_TIMEOUT_MS = 12_000;

export class YoutubeError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'INVALID_INPUT'
      | 'UNAVAILABLE'
      | 'NO_CAPTIONS'
      | 'RATE_LIMITED'
      | 'AUTH_REQUIRED'
      | 'ACCESS_RESTRICTED'
      | 'READER_KEY_INVALID'
      | 'READER_QUOTA'
      | 'READER_FAILED'
      | 'UPSTREAM_ERROR',
    readonly retryAfterSeconds?: number,
    readonly source: 'youtube' | 'google_video_reader' = 'youtube',
  ) {
    super(message);
    this.name = 'YoutubeError';
  }
}

class TtlLruCache<T> {
  private entries = new Map<string, CacheEntry<T>>();
  constructor(
    private readonly maxEntries: number,
    private readonly now: () => number,
  ) {}

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: T, ttlMs: number): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

export function isAllowedCaptionUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'youtube.com' ||
      host === 'www.youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'video.google.com' ||
      host.endsWith('.youtube.com') ||
      host.endsWith('.googlevideo.com')
    );
  } catch {
    return false;
  }
}

export function decodeHtmlEntities(input: string): string {
  if (!input.includes('&')) return input;
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function normalizeSegmentText(raw: string): string {
  return decodeHtmlEntities(raw)
    .replace(/<[^>]+>/g, '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseJson3Transcript(rawJson: string): TranscriptSegment[] {
  const parsed = JSON.parse(rawJson) as {
    events?: Array<{ tStartMs?: number; dDurationMs?: number; segs?: Array<{ utf8?: string }> }>;
  };
  const out: TranscriptSegment[] = [];
  for (const event of parsed.events || []) {
    if (!Array.isArray(event.segs) || event.segs.length === 0) continue;
    const text = normalizeSegmentText(event.segs.map((s) => s.utf8 || '').join(''));
    if (!text) continue;
    out.push({
      startMs: typeof event.tStartMs === 'number' && Number.isFinite(event.tStartMs) ? Math.max(0, event.tStartMs) : 0,
      durationMs: typeof event.dDurationMs === 'number' && Number.isFinite(event.dDurationMs) ? Math.max(0, event.dDurationMs) : 0,
      text,
    });
  }
  return deduplicateSegments(out);
}

export function parseXmlTranscript(xml: string): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  // Format 3 (srv3): <p t="300" d="3900"><s>word</s>...</p> or <p t="300" d="3900">text</p>
  const pRegex = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
  let match: RegExpExecArray | null;
  while ((match = pRegex.exec(xml)) !== null) {
    const attrs = match[1];
    const body = match[2];
    const tMatch = /\bt="(\d+)"/.exec(attrs);
    const dMatch = /\bd="(\d+)"/.exec(attrs);
    let rawText = '';
    const sRegex = /<s\b[^>]*>([\s\S]*?)<\/s>/g;
    let sMatch: RegExpExecArray | null;
    while ((sMatch = sRegex.exec(body)) !== null) {
      rawText += sMatch[1];
    }
    if (!rawText) rawText = body;
    const text = normalizeSegmentText(rawText);
    if (!text) continue;
    out.push({
      startMs: tMatch ? Number.parseInt(tMatch[1], 10) : 0,
      durationMs: dMatch ? Number.parseInt(dMatch[1], 10) : 0,
      text,
    });
  }
  if (out.length > 0) return deduplicateSegments(out);

  // Legacy format: <text start="1.23" dur="4.56">...</text>
  const textRegex = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  while ((match = textRegex.exec(xml)) !== null) {
    const attrs = match[1];
    const startMatch = /\bstart="([\d.]+)"/.exec(attrs);
    const durMatch = /\bdur="([\d.]+)"/.exec(attrs);
    const text = normalizeSegmentText(match[2]);
    if (!text) continue;
    out.push({
      startMs: startMatch ? Math.round(Number.parseFloat(startMatch[1]) * 1000) : 0,
      durationMs: durMatch ? Math.round(Number.parseFloat(durMatch[1]) * 1000) : 0,
      text,
    });
  }
  return deduplicateSegments(out);
}

function deduplicateSegments(segments: TranscriptSegment[]): TranscriptSegment[] {
  const out: TranscriptSegment[] = [];
  for (const seg of segments) {
    const prev = out[out.length - 1];
    if (prev && prev.text === seg.text && Math.abs(seg.startMs - prev.startMs) < 5000) continue;
    out.push(seg);
  }
  return out;
}

function trackLabel(track: RawCaptionTrack): string {
  return (
    track.name?.simpleText ||
    track.name?.runs?.map((r) => r.text || '').join('') ||
    track.languageCode ||
    'unknown'
  ).trim();
}

function normalizeLangCode(code?: string): string {
  return (code || '').trim().toLowerCase().replace(/_/g, '-');
}

function baseLang(code: string): string {
  return normalizeLangCode(code).split('-')[0] || '';
}

export function selectBestCaptionTrack(
  tracks: RawCaptionTrack[],
  preferredLang?: string,
  audioTracks?: RawAudioTrack[],
  defaultAudioTrackIndex?: number,
): RawCaptionTrack | null {
  const valid = tracks.filter((t) => typeof t.baseUrl === 'string' && t.baseUrl.length > 0);
  if (valid.length === 0) return null;

  const isManual = (t: RawCaptionTrack) => t.kind !== 'asr';
  const matchLang = (t: RawCaptionTrack, target: string, exact: boolean) => {
    const norm = normalizeLangCode(t.languageCode);
    const targetNorm = normalizeLangCode(target);
    return exact ? norm === targetNorm : baseLang(norm) === baseLang(targetNorm);
  };

  if (preferredLang && preferredLang.trim()) {
    const pref = preferredLang.trim();
    return (
      valid.find((t) => isManual(t) && matchLang(t, pref, true)) ||
      valid.find((t) => !isManual(t) && matchLang(t, pref, true)) ||
      valid.find((t) => isManual(t) && matchLang(t, pref, false)) ||
      valid.find((t) => !isManual(t) && matchLang(t, pref, false)) ||
      null
    );
  }

  // Prefer the video's original spoken language: YouTube's ASR track (when present) reflects the spoken audio language.
  const asrTrack = valid.find((t) => t.kind === 'asr' && t.languageCode);
  if (asrTrack?.languageCode) {
    const manualOriginal =
      valid.find((t) => isManual(t) && matchLang(t, asrTrack.languageCode!, true)) ||
      valid.find((t) => isManual(t) && matchLang(t, asrTrack.languageCode!, false));
    if (manualOriginal) return manualOriginal;
    return asrTrack;
  }

  // Next, honor YouTube's default caption track index on the default audio track when available.
  if (Array.isArray(audioTracks) && audioTracks.length > 0) {
    const audioIdx =
      typeof defaultAudioTrackIndex === 'number' && defaultAudioTrackIndex >= 0 && defaultAudioTrackIndex < audioTracks.length
        ? defaultAudioTrackIndex
        : 0;
    const defaultCapIdx = audioTracks[audioIdx]?.defaultCaptionTrackIndex;
    if (typeof defaultCapIdx === 'number' && tracks[defaultCapIdx]?.baseUrl) {
      return tracks[defaultCapIdx];
    }
  }

  // Fallback preference: manual English / Chinese -> any manual -> first track.
  return (
    valid.find((t) => isManual(t) && matchLang(t, 'en', false)) ||
    valid.find((t) => isManual(t) && matchLang(t, 'zh', false)) ||
    valid.find((t) => isManual(t)) ||
    valid[0]
  );
}

/** Formats timestamped segments into readable paragraphs with [MM:SS] markers for AI & human reading. */
export function formatTranscriptBody(segments: TranscriptSegment[]): { formatted: string; plain: string } {
  if (segments.length === 0) return { formatted: '', plain: '' };
  const paragraphs: string[] = [];
  const plainParts: string[] = [];
  let currentStartMs = segments[0].startMs;
  let buffer: string[] = [];
  let charCount = 0;

  const flush = () => {
    if (buffer.length === 0) return;
    const joined = buffer.join(' ').replace(/\s+([,.;:!?，。！？；：])/g, '$1').trim();
    if (joined) {
      const stamp = formatYoutubeDuration(Math.floor(currentStartMs / 1000)) || '0:00';
      paragraphs.push(`[${stamp}] ${joined}`);
      plainParts.push(joined);
    }
    buffer = [];
    charCount = 0;
  };

  for (const seg of segments) {
    const elapsed = seg.startMs - currentStartMs;
    const endsSentence = /[.!?。！？]$/.test(buffer[buffer.length - 1] || '');
    const shouldBreak =
      buffer.length > 0 &&
      ((elapsed >= 45_000 && (endsSentence || charCount >= 220)) || elapsed >= 75_000 || charCount >= 520);
    if (shouldBreak) {
      flush();
      currentStartMs = seg.startMs;
    }
    if (buffer.length === 0) currentStartMs = seg.startMs;
    buffer.push(seg.text);
    charCount += seg.text.length + 1;
  }
  flush();

  return {
    formatted: paragraphs.join('\n\n'),
    plain: plainParts.join('\n\n'),
  };
}

export function formatTranscriptDocument(
  video: YoutubeVideoSummary,
  language: YoutubeTranscriptLanguage,
  segments: TranscriptSegment[],
): { formattedText: string; plainText: string } {
  const { formatted, plain } = formatTranscriptBody(segments);
  const metaLines = [
    'YouTube 视频原文',
    `标题：${video.title}`,
    video.channel ? `频道：${video.channel}` : '',
    video.duration ? `时长：${video.duration}` : '',
    `链接：${video.url}`,
    `字幕语言：${language.name} (${language.code}${language.isAutoGenerated ? ', 自动生成' : ''})`,
    '---',
  ].filter(Boolean);
  return {
    formattedText: metaLines.join('\n') + '\n' + formatted,
    plainText: plain,
  };
}

function extractTextRuns(node: unknown): string {
  if (!node || typeof node !== 'object') return '';
  const record = node as { simpleText?: unknown; runs?: Array<{ text?: unknown }> };
  if (typeof record.simpleText === 'string') return record.simpleText.trim();
  if (Array.isArray(record.runs)) {
    return record.runs.map((r) => (typeof r?.text === 'string' ? r.text : '')).join('').trim();
  }
  return '';
}

function parseDurationTextToSeconds(text: string): number | undefined {
  const parts = text
    .trim()
    .split(':')
    .map((p) => Number.parseInt(p, 10));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}

export function parseSearchResponseVideos(json: unknown, limit: number): YoutubeVideoSummary[] {
  const videos: YoutubeVideoSummary[] = [];
  const seen = new Set<string>();

  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object' || videos.length >= limit) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (videos.length >= limit) break;
        walk(item);
      }
      return;
    }
    const obj = node as Record<string, unknown>;
    const vr = obj.videoRenderer as Record<string, unknown> | undefined;
    if (vr && typeof vr.videoId === 'string' && !seen.has(vr.videoId)) {
      const videoId = vr.videoId;
      const title = extractTextRuns(vr.title);
      if (title) {
        seen.add(videoId);
        const duration = extractTextRuns(vr.lengthText);
        videos.push({
          videoId,
          title,
          channel: extractTextRuns(vr.ownerText) || extractTextRuns(vr.longBylineText) || extractTextRuns(vr.shortBylineText),
          duration,
          durationSeconds: duration ? parseDurationTextToSeconds(duration) : undefined,
          publishedText: extractTextRuns(vr.publishedTimeText),
          viewCountText: extractTextRuns(vr.shortViewCountText) || extractTextRuns(vr.viewCountText),
          thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
          url: `https://www.youtube.com/watch?v=${videoId}`,
        });
      }
      return;
    }
    for (const val of Object.values(obj)) {
      if (videos.length >= limit) break;
      if (val && typeof val === 'object') walk(val);
    }
  };

  walk(json);
  return videos;
}

function extractBalancedJson(source: string, marker: string): unknown | null {
  const idx = source.indexOf(marker);
  if (idx < 0) return null;
  const start = source.indexOf('{', idx + marker.length);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function combineSignal(signal?: AbortSignal, timeoutMs = UPSTREAM_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function formatViewCount(raw?: string): string {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M views`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}K views`;
  return `${n} views`;
}

export class YoutubeService {
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly proxyUrl?: string;
  private readonly durableCache?: YoutubeServiceOptions['cache'];
  private readonly videoReaderKey: () => string | undefined;
  private readerBlockedUntil = 0;
  private blockedUntil = 0;
  private sessions = new Map<'ANDROID' | 'IOS', InnerTubeSession>();
  private sessionPromises = new Map<'ANDROID' | 'IOS', Promise<InnerTubeSession>>();
  private readonly searchCache: TtlLruCache<SearchPayload>;
  private readonly transcriptCache: TtlLruCache<Omit<YoutubeTranscriptResult, 'elapsedMs' | 'cached'>>;
  private readonly inFlightSearches = new Map<string, Promise<SearchPayload>>();
  private readonly inFlightTranscripts = new Map<string, Promise<Omit<YoutubeTranscriptResult, 'elapsedMs' | 'cached'>>>();

  constructor(options: YoutubeServiceOptions = {}) {
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.proxyUrl = options.proxyUrl ?? (typeof process !== 'undefined' ? process.env?.YOUTUBE_TRANSCRIPT_PROXY_URL?.trim() || undefined : undefined);
    this.durableCache = options.cache;
    this.videoReaderKey = options.videoReaderKey ?? (() => undefined);
    this.searchCache = new TtlLruCache(MAX_SEARCH_CACHE, this.now);
    this.transcriptCache = new TtlLruCache(MAX_TRANSCRIPT_CACHE, this.now);
  }

  private invalidateSession(clientName: 'ANDROID' | 'IOS'): void {
    this.sessions.delete(clientName);
  }

  private clientMeta(clientName: 'ANDROID' | 'IOS') {
    return clientName === 'ANDROID'
      ? { clientName: 'ANDROID' as const, clientVersion: ANDROID_CLIENT_VERSION, userAgent: ANDROID_USER_AGENT }
      : { clientName: 'IOS' as const, clientVersion: IOS_CLIENT_VERSION, userAgent: IOS_USER_AGENT };
  }

  private async ensureSession(
    clientName: 'ANDROID' | 'IOS',
    signal?: AbortSignal,
    forceRefresh = false,
  ): Promise<InnerTubeSession> {
    const existing = this.sessions.get(clientName);
    if (!forceRefresh && existing && existing.expiresAt > this.now() && existing.visitorData) {
      return existing;
    }
    const inflight = this.sessionPromises.get(clientName);
    if (inflight) return inflight; // Recovery calls share one visitor refresh rather than multiplying it.

    const meta = this.clientMeta(clientName);
    const work = (async (): Promise<InnerTubeSession> => {
      const res = await this.fetchFn('https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': meta.userAgent,
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: meta.clientName,
              clientVersion: meta.clientVersion,
              hl: 'en',
              gl: 'US',
            },
          },
        }),
        signal: combineSignal(signal, 6_000),
      });
      if (res.status === 429) throw this.rateLimited(res, '会话初始化');
      if (!res.ok) throw new YoutubeError(`无法初始化 YouTube 会话 (HTTP ${res.status})`, 'UPSTREAM_ERROR');
      const json = (await res.json()) as { responseContext?: { visitorData?: string } };
      const visitorData = json?.responseContext?.visitorData;
      if (!visitorData) throw new YoutubeError('无法获取 YouTube 会话标识', 'UPSTREAM_ERROR');
      const next: InnerTubeSession = {
        visitorData,
        expiresAt: this.now() + SESSION_TTL_MS,
      };
      this.sessions.set(clientName, next);
      return next;
    })();

    this.sessionPromises.set(clientName, work);
    try {
      return await work;
    } finally {
      if (this.sessionPromises.get(clientName) === work) this.sessionPromises.delete(clientName);
    }
  }

  async searchVideos(
    rawQuery: string,
    options: { limit?: number; signal?: AbortSignal } = {},
  ): Promise<YoutubeSearchResult> {
    const started = this.now();
    const query = rawQuery.trim();
    if (!query || query.length > 300) {
      throw new YoutubeError('请输入有效的 YouTube 搜索关键词', 'INVALID_INPUT');
    }
    const limit = Math.max(1, Math.min(12, Math.trunc(options.limit ?? 8)));
    const cacheKey = `${query.toLowerCase()}::${limit}`;
    const durableKey = 'youtube-search:' + cacheKey;
    const saved = this.durableCache?.get<{ videos: YoutubeVideoSummary[]; at: number; source?: YoutubeSearchResult['source'] }>(durableKey);
    if (saved && this.now() - saved.at < SEARCH_CACHE_TTL_MS) return { videos: saved.videos.map((v) => ({ ...v })), cached: true, elapsedMs: 0, source: saved.source };
    const cached = this.searchCache.get(cacheKey);
    if (cached) return { ...cached, videos: cached.videos.map((v) => ({ ...v })), cached: true, elapsedMs: this.now() - started };
    let pending = this.inFlightSearches.get(cacheKey);
    if (!pending) {
      const work = this.assertAvailable().then(async (): Promise<SearchPayload> => ({ videos: await this.runSearch(query, limit), source: 'youtube' })).catch(async (error): Promise<SearchPayload> => {
        const fallback = await this.searchWebIndex(query, limit).catch(() => []);
        if (fallback.length) return { videos: fallback, source: 'web_index', warning: 'YouTube 暂不可直连，以下来自备用搜索索引；仅有视频信息，尚未读取字幕' };
        if (saved?.videos.length) return { videos: saved.videos, source: saved.source, stale: true, warning: '上游暂不可用，显示此前缓存的视频结果' };
        throw error;
      }).then((result) => {
        this.searchCache.set(cacheKey, result, SEARCH_CACHE_TTL_MS);
        if (!result.stale) this.durableCache?.set(durableKey, { videos: result.videos, at: this.now(), source: result.source }, 2 * 86_400_000);
        return result;
      }).finally(() => { if (this.inFlightSearches.get(cacheKey) === work) this.inFlightSearches.delete(cacheKey); });
      pending = work;
      this.inFlightSearches.set(cacheKey, pending);
    }
    const result = await waitForShared(pending, options.signal);
    return { ...result, videos: result.videos.map((v) => ({ ...v })), elapsedMs: Math.max(0, this.now() - started), cached: Boolean(result.stale) };
  }

  private async assertAvailable() {
    const until = Math.max(this.blockedUntil, this.durableCache?.get<number>('youtube-cooldown') ?? 0);
    if (until > this.now()) throw new YoutubeError('YouTube 暂时限制了服务器出口的请求；搜索将使用备用索引，字幕请稍后重试', 'RATE_LIMITED', Math.ceil((until - this.now()) / 1000));
  }

  private rateLimited(response: Response, stage: string): YoutubeError {
    const raw = response.headers.get('Retry-After');
    const seconds = raw && /^\d+$/.test(raw) ? Number(raw) : raw ? Math.ceil((Date.parse(raw) - this.now()) / 1000) : 60;
    const retry = Number.isFinite(seconds) ? Math.max(1, Math.min(600, seconds)) : 60;
    this.blockedUntil = this.now() + retry * 1000;
    this.durableCache?.set('youtube-cooldown', this.blockedUntil, retry * 1000);
    return new YoutubeError(`YouTube ${stage}被上游暂时限流（HTTP 429），约 ${retry} 秒后可重试；这不是 AI 模型限流`, 'RATE_LIMITED', retry);
  }

  private async searchWebIndex(query: string, limit: number): Promise<YoutubeVideoSummary[]> {
    const response = await this.fetchFn('https://www.bing.com/search?format=rss&q=' + encodeURIComponent('site:youtube.com/watch ' + query), {
      headers: { Accept: 'application/rss+xml, application/xml', 'User-Agent': WEB_USER_AGENT }, signal: combineSignal(undefined, 8_000),
    });
    if (!response.ok) return [];
    const parsed = new XMLParser({ ignoreAttributes: true }).parse(await response.text());
    const raw = parsed?.rss?.channel?.item;
    const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const seen = new Set<string>();
    return items.flatMap((item: { link?: unknown; title?: unknown }) => {
      if (typeof item.link !== 'string' || typeof item.title !== 'string') return [];
      const videoId = extractYoutubeVideoId(item.link);
      if (!videoId || seen.has(videoId)) return [];
      seen.add(videoId);
      return [{ videoId, title: decodeHtmlEntities(item.title).replace(/\s*[-–|]\s*YouTube\s*$/i, ''), channel: '', duration: '', publishedText: '', viewCountText: '',
        thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`, url: `https://www.youtube.com/watch?v=${videoId}` }];
    }).slice(0, limit);
  }

  private async runSearch(query: string, limit: number, signal?: AbortSignal): Promise<YoutubeVideoSummary[]> {
    // Strategy 1: Direct InnerTube WEB search (fast JSON, videos-only filter).
    // Note: Keep WEB visitorData separate from ANDROID/IOS player sessions so mobile clients never hit LOGIN_REQUIRED.
    try {
      const res = await this.fetchFn('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': WEB_USER_AGENT,
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB',
              clientVersion: WEB_CLIENT_VERSION,
              hl: 'en',
              gl: 'US',
            },
          },
          query,
          params: 'EgIQAQ%3D%3D',
        }),
        signal: combineSignal(signal),
      });
      if (res.status === 429) throw this.rateLimited(res, '搜索');
      if (res.ok) {
        const json = await res.json();
        const videos = parseSearchResponseVideos(json, limit);
        if (videos.length > 0) return videos;
      }
    } catch (err) {
      if (signal?.aborted || err instanceof YoutubeError && err.code === 'RATE_LIMITED') throw err;
    }

    // Strategy 2: Fallback to YouTube HTML results page ytInitialData.
    const htmlRes = await this.fetchFn(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAQ%253D%253D`,
      {
        headers: {
          'User-Agent': WEB_USER_AGENT,
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: combineSignal(signal),
      },
    );
    if (htmlRes.status === 429) throw this.rateLimited(htmlRes, '搜索');
    if (!htmlRes.ok) {
      throw new YoutubeError(`YouTube 搜索暂时不可用 (HTTP ${htmlRes.status})`, 'UPSTREAM_ERROR');
    }
    const html = await htmlRes.text();
    const initialData = extractBalancedJson(html, 'var ytInitialData =') || extractBalancedJson(html, 'ytInitialData =');
    if (!initialData) throw new YoutubeError('YouTube 搜索未返回可用结果，匿名访问可能被验证页面拦截', 'ACCESS_RESTRICTED');
    return parseSearchResponseVideos(initialData, limit);
  }

  async fetchTranscript(
    videoIdOrUrl: string,
    options: { lang?: string; signal?: AbortSignal } = {},
  ): Promise<YoutubeTranscriptResult> {
    const started = this.now();
    const videoId = extractYoutubeVideoId(videoIdOrUrl);
    if (!videoId) {
      throw new YoutubeError('请输入有效的 YouTube 视频链接或视频 ID', 'INVALID_INPUT');
    }
    const langKey = options.lang ? normalizeLangCode(options.lang) : 'auto';
    const cacheKey = `${videoId}::${langKey}`;
    const cached = this.transcriptCache.get(cacheKey) ?? this.durableCache?.get<Omit<YoutubeTranscriptResult, 'elapsedMs' | 'cached'>>('youtube-transcript:' + cacheKey);
    if (cached) return {
      ...cached, video: { ...cached.video }, language: { ...cached.language },
      availableLanguages: cached.availableLanguages.map((item) => ({ ...item })),
      segments: cached.segments.map((seg) => ({ ...seg })), elapsedMs: Math.max(0, this.now() - started), cached: true,
    };
    let pending = this.inFlightTranscripts.get(cacheKey);
    if (!pending) {
      const work = this.runFetchTranscript(videoId, options.lang).catch(async (error) => {
        const key = this.videoReaderKey();
        if (!key || error instanceof YoutubeError && (error.code === 'INVALID_INPUT' || error.code === 'UNAVAILABLE')) throw error;
        const until = Math.max(this.readerBlockedUntil, this.durableCache?.get<number>('youtube-reader-cooldown') ?? 0);
        if (until > this.now()) throw new YoutubeError('Google 视频读取额度正在冷却，请稍后重试', 'READER_QUOTA', Math.ceil((until - this.now()) / 1000), 'google_video_reader');
        try {
          const reading = await transcribeYoutubeWithGemini(this.fetchFn, key, videoId, options.lang);
          const info = await this.fetchFn('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + videoId), { signal: combineSignal(undefined, 3000) })
            .then(async (r) => r.ok ? await r.json() as { title?: string; author_name?: string } : {}).catch(() => ({} as { title?: string; author_name?: string }));
          const video: YoutubeVideoSummary = { videoId, title: info.title || 'YouTube 视频 ' + videoId, channel: info.author_name || '', duration: '', publishedText: '', viewCountText: '', thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`, url: `https://www.youtube.com/watch?v=${videoId}` };
          const language = { code: reading.languageCode, name: reading.languageCode, isAutoGenerated: true };
          const doc = formatTranscriptDocument(video, language, reading.segments);
          const warning = '来源：Gemini 根据视频音频生成的 AI 转写，并非 YouTube 原字幕；文字和时间戳可能有误，请勿当作逐字核验的引用。';
          return { video, language, availableLanguages: [language], segments: reading.segments, plainText: doc.plainText, formattedText: warning + '\n\n' + doc.formattedText, source: 'gemini_transcription' as const, warning };
        } catch (err) {
          if (err instanceof VideoReaderError) {
            if (err.code === 'READER_QUOTA') { this.readerBlockedUntil = this.now() + (err.retryAfterSeconds ?? 60) * 1000; this.durableCache?.set('youtube-reader-cooldown', this.readerBlockedUntil, (err.retryAfterSeconds ?? 60) * 1000); }
            throw new YoutubeError(err.message, err.code, err.retryAfterSeconds, 'google_video_reader');
          }
          throw err;
        }
      }).then((result) => {
        this.transcriptCache.set(cacheKey, result, TRANSCRIPT_CACHE_TTL_MS);
        this.durableCache?.set('youtube-transcript:' + cacheKey, result, 7 * 86_400_000);
        return result;
      }).finally(() => { if (this.inFlightTranscripts.get(cacheKey) === work) this.inFlightTranscripts.delete(cacheKey); });
      pending = work;
      this.inFlightTranscripts.set(cacheKey, pending);
    }
    const result = await waitForShared(pending, options.signal);
    return { ...result, elapsedMs: Math.max(0, this.now() - started), cached: false };
  }

  private async callPlayer(
    videoId: string,
    client: { clientName: 'ANDROID' | 'IOS'; clientVersion: string; userAgent: string },
    session: { visitorData?: string; apiKey?: string; cookies?: string },
    signal?: AbortSignal,
  ): Promise<RawPlayerResponse> {
    const endpoint = session.apiKey
      ? `https://www.youtube.com/youtubei/v1/player?key=${encodeURIComponent(session.apiKey)}&prettyPrint=false`
      : 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
    const res = await this.fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': client.userAgent,
        ...(session.cookies ? { Cookie: session.cookies } : {}),
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: client.clientName,
            clientVersion: client.clientVersion,
            hl: 'en',
            gl: 'US',
            ...(session.visitorData ? { visitorData: session.visitorData } : {}),
          },
        },
        videoId,
      }),
      signal: combineSignal(signal, 4_500),
    });
    if (res.status === 429) throw this.rateLimited(res, '视频信息请求');
    if (!res.ok) throw new YoutubeError(`获取视频信息失败 (HTTP ${res.status})`, 'UPSTREAM_ERROR');
    return (await res.json()) as RawPlayerResponse;
  }

  private extractTracklist(player: RawPlayerResponse) {
    return player.captions?.playerCaptionsTracklistRenderer ?? player.playerCaptionsTracklistRenderer;
  }

  private async tryClientOnce(
    videoId: string,
    clientName: 'ANDROID' | 'IOS',
    forceRefresh: boolean,
    signal?: AbortSignal,
  ): Promise<RawPlayerResponse> {
    const meta = this.clientMeta(clientName);
    const session = await this.ensureSession(clientName, signal, forceRefresh);
    const player = await this.callPlayer(videoId, meta, session, signal);
    const tracks = this.extractTracklist(player)?.captionTracks;
    if (Array.isArray(tracks) && tracks.length > 0) return player;
    if (player.playabilityStatus?.status === 'OK') return player;
    this.invalidateSession(clientName);
    throw player;
  }

  private async resolvePlayerWithFallback(videoId: string, signal?: AbortSignal): Promise<RawPlayerResponse> {
    let lastPlayer: RawPlayerResponse | null = null;

    const recordFailure = (reason: unknown) => {
      if (reason && typeof reason === 'object' && 'playabilityStatus' in reason) {
        lastPlayer = reason as RawPlayerResponse;
      }
    };

    // Tier 1 (Fast path ~130ms): ANDROID with cached ANDROID visitor_id.
    try {
      return await this.tryClientOnce(videoId, 'ANDROID', false, signal);
    } catch (err) {
      if (signal?.aborted || (err instanceof YoutubeError && err.code === 'RATE_LIMITED')) throw err;
      recordFailure(err);
    }

    // One bounded recovery wave. Repeated anonymous client refreshes amplify an upstream block.
    for (let wave = 0; wave < 1; wave++) {
      try {
        return await Promise.any([
          this.tryClientOnce(videoId, 'ANDROID', true, signal),
          this.tryClientOnce(videoId, 'IOS', wave > 0 || !this.sessions.has('IOS'), signal),
        ]);
      } catch (agg) {
        if (signal?.aborted) throw signal.reason ?? new Error('已取消');
        if (agg instanceof AggregateError) {
          for (const err of agg.errors) {
            if (err instanceof YoutubeError && err.code === 'RATE_LIMITED') throw err;
            recordFailure(err);
          }
        } else {
          recordFailure(agg);
        }
      }
    }

    // Tier 4 (Watch page recovery): extract INNERTUBE_API_KEY + cookies + inline ytInitialPlayerResponse.
    try {
      const watchRes = await this.fetchFn(`https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`, {
        headers: {
          'User-Agent': WEB_USER_AGENT,
          'Accept-Language': 'en-US,en;q=0.9',
          Cookie: 'CONSENT=PENDING+987; SOCS=CAI',
        },
        signal: combineSignal(signal),
      });
      if (watchRes.status === 429) throw this.rateLimited(watchRes, '视频页面请求');
      if (watchRes.ok) {
        const html = await watchRes.text();
        if (html.includes('class="g-recaptcha"')) {
          throw new YoutubeError('YouTube 匿名访问触发了验证，当前无法读取字幕；这不是模型限流', 'ACCESS_RESTRICTED');
        }
        const inlinePlayer = extractBalancedJson(html, 'var ytInitialPlayerResponse =') as RawPlayerResponse | null;
        if (inlinePlayer) {
          lastPlayer = inlinePlayer;
          const inlineTracks = this.extractTracklist(inlinePlayer)?.captionTracks;
          if (Array.isArray(inlineTracks) && inlineTracks.length > 0) return inlinePlayer;
        }
        const apiKey =
          /"INNERTUBE_API_KEY":"([^"]+)"/.exec(html)?.[1] ||
          /INNERTUBE_API_KEY\\":\\"([^\\"]+)\\"/.exec(html)?.[1];
        const visitorData = /"VISITOR_DATA":"([^"]+)"/.exec(html)?.[1];
        const setCookies = typeof watchRes.headers.getSetCookie === 'function' ? watchRes.headers.getSetCookie() : [];
        const cookies = setCookies.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
        if (apiKey || visitorData) {
          const recoveredSession = { visitorData, apiKey, cookies: cookies || undefined };
          for (const clientName of ['ANDROID', 'IOS'] as const) {
            const p = await this.callPlayer(videoId, this.clientMeta(clientName), recoveredSession, signal);
            lastPlayer = p;
            const t = this.extractTracklist(p)?.captionTracks;
            if (Array.isArray(t) && t.length > 0) return p;
            if (p.playabilityStatus?.status === 'OK') return p;
          }
        }
      }
    } catch (err) {
      if (signal?.aborted || (err instanceof YoutubeError && err.code === 'RATE_LIMITED')) throw err;
    }

    if (lastPlayer) return lastPlayer;
    throw new YoutubeError('无法连接 YouTube 获取视频信息', 'UPSTREAM_ERROR');
  }

  private async fetchCaptionSegments(
    baseUrl: string,
    signal?: AbortSignal,
  ): Promise<TranscriptSegment[]> {
    if (!isAllowedCaptionUrl(baseUrl)) {
      throw new YoutubeError('字幕地址不在允许的 YouTube 域名范围内', 'UPSTREAM_ERROR');
    }

    const json3Url = new URL(baseUrl);
    json3Url.searchParams.set('fmt', 'json3');

    const res = await this.fetchFn(json3Url.toString(), {
      headers: { 'User-Agent': ANDROID_USER_AGENT },
      signal: combineSignal(signal),
    });
    if (res.status === 429) throw this.rateLimited(res, '字幕请求');
    if (res.ok) {
      const body = await res.text();
      const trimmed = body.trim();
      if (trimmed.startsWith('{')) {
        try {
          const segments = parseJson3Transcript(trimmed);
          if (segments.length > 0) return segments;
        } catch {
          // Fall through to XML fetch below.
        }
      } else if (trimmed.startsWith('<')) {
        const segments = parseXmlTranscript(trimmed);
        if (segments.length > 0) return segments;
      }
    }

    // Fallback: fetch raw caption URL (XML / srv3).
    const xmlRes = await this.fetchFn(baseUrl, {
      headers: { 'User-Agent': ANDROID_USER_AGENT },
      signal: combineSignal(signal),
    });
    if (xmlRes.status === 429) throw this.rateLimited(xmlRes, '字幕请求');
    if (!xmlRes.ok) throw new YoutubeError(`下载字幕内容失败 (HTTP ${xmlRes.status})`, 'UPSTREAM_ERROR');
    const xml = await xmlRes.text();
    return parseXmlTranscript(xml);
  }

  private async fetchViaOptionalProxy(
    videoId: string,
    lang: string | undefined,
    signal?: AbortSignal,
  ): Promise<Omit<YoutubeTranscriptResult, 'elapsedMs' | 'cached'> | null> {
    if (!this.proxyUrl) return null;
    try {
      const endpoint = new URL(this.proxyUrl);
      endpoint.searchParams.set('videoId', videoId);
      if (lang) endpoint.searchParams.set('lang', lang);
      const res = await this.fetchFn(endpoint.toString(), { signal: combineSignal(signal) });
      if (!res.ok) return null;
      const data = (await res.json()) as {
        title?: string;
        channel?: string;
        durationSeconds?: number;
        languageCode?: string;
        languageName?: string;
        isAutoGenerated?: boolean;
        segments?: Array<{ startMs?: number; start?: number; durationMs?: number; duration?: number; text?: string }>;
        text?: string;
      };
      const segments: TranscriptSegment[] = Array.isArray(data.segments)
        ? data.segments
            .map((s) => ({
              startMs: typeof s.startMs === 'number' ? s.startMs : Math.round((s.start ?? 0) * 1000),
              durationMs: typeof s.durationMs === 'number' ? s.durationMs : Math.round((s.duration ?? 0) * 1000),
              text: normalizeSegmentText(s.text || ''),
            }))
            .filter((s) => s.text.length > 0)
        : typeof data.text === 'string' && data.text.trim()
          ? [{ startMs: 0, durationMs: 0, text: data.text.trim() }]
          : [];
      if (segments.length === 0) return null;
      const durationSeconds = typeof data.durationSeconds === 'number' ? data.durationSeconds : undefined;
      const video: YoutubeVideoSummary = {
        videoId,
        title: data.title?.trim() || `YouTube 视频 ${videoId}`,
        channel: data.channel?.trim() || '',
        duration: durationSeconds ? formatYoutubeDuration(durationSeconds) : '',
        durationSeconds,
        publishedText: '',
        viewCountText: '',
        thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
        url: `https://www.youtube.com/watch?v=${videoId}`,
      };
      const language: YoutubeTranscriptLanguage = {
        code: data.languageCode || lang || 'en',
        name: data.languageName || data.languageCode || 'Original',
        isAutoGenerated: Boolean(data.isAutoGenerated),
      };
      const { formattedText, plainText } = formatTranscriptDocument(video, language, segments);
      return { video, language, availableLanguages: [language], segments, formattedText, plainText };
    } catch {
      return null;
    }
  }

  private async runFetchTranscript(
    videoId: string,
    lang: string | undefined,
    signal?: AbortSignal,
  ): Promise<Omit<YoutubeTranscriptResult, 'elapsedMs' | 'cached'>> {
    let player: RawPlayerResponse;
    try {
      await this.assertAvailable();
      player = await this.resolvePlayerWithFallback(videoId, signal);
    } catch (err) {
      const proxied = await this.fetchViaOptionalProxy(videoId, lang, signal);
      if (proxied) return proxied;
      throw err;
    }

    const tracklist = this.extractTracklist(player);
    const tracks = tracklist?.captionTracks || [];
    const status = player.playabilityStatus?.status;

    if (tracks.length === 0) {
      const proxied = await this.fetchViaOptionalProxy(videoId, lang, signal);
      if (proxied) return proxied;
      if (status === 'LOGIN_REQUIRED') {
        throw new YoutubeError('该视频要求 YouTube 登录或限制了匿名访问，当前未读取到字幕；这不是 AI 模型限流', 'AUTH_REQUIRED');
      }
      if (status && status !== 'OK') {
        throw new YoutubeError(player.playabilityStatus?.reason || '该视频不可用、为私密视频或已删除', 'UNAVAILABLE');
      }
      throw new YoutubeError('该 YouTube 视频没有可用字幕，无法提取原文', 'NO_CAPTIONS');
    }

    const selected = selectBestCaptionTrack(
      tracks,
      lang,
      tracklist?.audioTracks,
      tracklist?.defaultAudioTrackIndex,
    );
    if (!selected?.baseUrl) {
      throw new YoutubeError(
        lang ? `该视频没有 ${lang} 语言的字幕` : '该 YouTube 视频没有可用字幕',
        'NO_CAPTIONS',
      );
    }

    const segments = await this.fetchCaptionSegments(selected.baseUrl, signal);
    if (segments.length === 0) {
      throw new YoutubeError('该视频字幕内容为空，无法提取原文', 'NO_CAPTIONS');
    }

    const details = player.videoDetails;
    const durationSeconds = details?.lengthSeconds ? Number.parseInt(details.lengthSeconds, 10) : undefined;
    const video: YoutubeVideoSummary = {
      videoId,
      title: details?.title?.trim() || `YouTube 视频 ${videoId}`,
      channel: details?.author?.trim() || '',
      duration: durationSeconds && Number.isFinite(durationSeconds) ? formatYoutubeDuration(durationSeconds) : '',
      durationSeconds: durationSeconds && Number.isFinite(durationSeconds) ? durationSeconds : undefined,
      publishedText: '',
      viewCountText: formatViewCount(details?.viewCount),
      thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`,
      url: `https://www.youtube.com/watch?v=${videoId}`,
    };

    const availableLanguages: YoutubeTranscriptLanguage[] = tracks
      .filter((t) => typeof t.languageCode === 'string' && t.languageCode.length > 0)
      .map((t) => ({
        code: t.languageCode!,
        name: trackLabel(t),
        isAutoGenerated: t.kind === 'asr',
      }));

    const language: YoutubeTranscriptLanguage = {
      code: selected.languageCode || 'unknown',
      name: trackLabel(selected),
      isAutoGenerated: selected.kind === 'asr',
    };

    const { formattedText, plainText } = formatTranscriptDocument(video, language, segments);
    return {
      video,
      language,
      availableLanguages,
      segments,
      formattedText,
      plainText,
    };
  }
}

export const defaultYoutubeService = new YoutubeService();
