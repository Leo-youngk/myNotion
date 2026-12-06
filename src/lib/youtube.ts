import type { PersonalAgent } from '../types/workspace';

export const DEEP_READ_AGENT_ID = 'agent-deep-read';
export const YOUTUBE_ATTACHMENT_PREFIX = 'YouTube · ';

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const URL_SCAN_RE = /https?:\/\/(?:[\w-]+\.)?(?:youtube\.com|youtu\.be|youtube-nocookie\.com)\/[^\s<>()[\]"'，。！？；、）】》]+/gi;

/**
 * Single source of truth (frontend + backend) for whether an AI agent has YouTube search &
 * transcript extraction enabled. Honors explicit `enableYoutube` first; otherwise only enables
 * for the built-in deep-reading agent or user agents named with "深度解读".
 */
export function isYoutubeEnabledForAgent(
  agent?: Pick<PersonalAgent, 'id' | 'name' | 'enableYoutube'> | null,
): boolean {
  if (!agent) return false;
  if (typeof agent.enableYoutube === 'boolean') return agent.enableYoutube;
  if (agent.id === DEEP_READ_AGENT_ID) return true;
  return /深度解读/.test(agent.name || '');
}

/** Parses a YouTube video ID from any supported YouTube URL or a raw 11-character ID. */
export function extractYoutubeVideoId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (VIDEO_ID_RE.test(trimmed)) return trimmed;

  let normalized = trimmed;
  if (!/^https?:\/\//i.test(normalized) && /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(normalized)) {
    normalized = 'https://' + normalized;
  }

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'youtu.be') {
    const candidate = parsed.pathname.split('/').filter(Boolean)[0] || '';
    return VIDEO_ID_RE.test(candidate) ? candidate : null;
  }

  if (
    host === 'youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com' ||
    host === 'youtube-nocookie.com'
  ) {
    const vParam = parsed.searchParams.get('v');
    if (vParam && VIDEO_ID_RE.test(vParam)) return vParam;

    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length >= 2 && ['shorts', 'embed', 'live', 'v', 'e'].includes(segments[0])) {
      const candidate = segments[1];
      return VIDEO_ID_RE.test(candidate) ? candidate : null;
    }
  }

  return null;
}

/** Extracts all unique YouTube video IDs referenced by URLs in freeform text. */
export function extractYoutubeVideoIdsFromText(text: string, limit = 3): string[] {
  if (!text) return [];
  const matches = text.match(URL_SCAN_RE);
  if (!matches) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?)}\]]+$/, '');
    const id = extractYoutubeVideoId(cleaned);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
      if (out.length >= limit) break;
    }
  }
  return out;
}

export function isYoutubeUrl(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed || VIDEO_ID_RE.test(trimmed)) return false;
  return extractYoutubeVideoId(trimmed) !== null;
}

export function formatYoutubeDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function buildYoutubeAttachmentFileName(title: string, videoId: string): string {
  const cleanTitle = title
    .replace(/[\x00-\x1f\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 72);
  const base = cleanTitle || videoId;
  return `${YOUTUBE_ATTACHMENT_PREFIX}${base} [${videoId}].txt`;
}

export function isYoutubeTranscriptFileName(fileName: string): boolean {
  return fileName.startsWith(YOUTUBE_ATTACHMENT_PREFIX);
}

/** Extracts the embedded [videoId] from a saved YouTube transcript attachment filename, if present. */
export function extractVideoIdFromAttachmentName(fileName: string): string | null {
  if (!isYoutubeTranscriptFileName(fileName)) return null;
  const m = /\[([A-Za-z0-9_-]{11})\]\.txt$/i.exec(fileName);
  return m ? m[1] : null;
}

/** Friendly display title for YouTube transcript chips in composer & message bubbles. */
export function displayYoutubeAttachmentName(fileName: string): string {
  if (!isYoutubeTranscriptFileName(fileName)) return fileName;
  return fileName
    .slice(YOUTUBE_ATTACHMENT_PREFIX.length)
    .replace(/\s*\[[A-Za-z0-9_-]{11}\]\.txt$/i, '')
    .replace(/\.txt$/i, '')
    .trim() || fileName;
}
