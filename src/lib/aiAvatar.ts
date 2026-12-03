export const AI_AVATAR_IDS = [
  'cloud',
  'note',
  'cat',
  'bot',
  'planet',
  'ghost',
  'blocks',
  'beret',
  'flower',
] as const;

export type AiAvatarId = (typeof AI_AVATAR_IDS)[number];

export const DEFAULT_AI_AVATAR: AiAvatarId = 'cloud';
export const AI_AVATAR_STORAGE_KEY = 'notion_pwa_ai_avatar';
export const AI_AVATAR_ICON_PREFIX = 'avatar:';

export interface AiAvatarMeta {
  id: AiAvatarId;
  name: string;
  tagline: string;
}

/** Ordered to match the 3×3 companion grid. */
export const AI_AVATAR_CATALOG: readonly AiAvatarMeta[] = [
  { id: 'cloud', name: '轻云', tagline: '轻盈飘浮，随时响应' },
  { id: 'note', name: '灵笺', tagline: '折角便签，善理笔记' },
  { id: 'cat', name: '墨猫', tagline: '好奇仰望，灵感闪现' },
  { id: 'bot', name: '机灵', tagline: '微笑信号，高效执行' },
  { id: 'planet', name: '星环', tagline: '轨环流转，全局视野' },
  { id: 'ghost', name: '幽灵', tagline: '灵动漫游，无声陪伴' },
  { id: 'blocks', name: '积木', tagline: '双块叠合，结构清晰' },
  { id: 'beret', name: '画家', tagline: '贝雷灵感，创意写作' },
  { id: 'flower', name: '灵花', tagline: '柔瓣呼吸，温和对话' },
] as const;

const AVATAR_ID_SET: ReadonlySet<string> = new Set(AI_AVATAR_IDS);

export function isAiAvatarId(value: unknown): value is AiAvatarId {
  return typeof value === 'string' && AVATAR_ID_SET.has(value);
}

export function normalizeAiAvatarId(value: unknown): AiAvatarId {
  return isAiAvatarId(value) ? value : DEFAULT_AI_AVATAR;
}

export function getAiAvatarMeta(id: unknown): AiAvatarMeta {
  const normalized = normalizeAiAvatarId(id);
  return AI_AVATAR_CATALOG.find((item) => item.id === normalized) ?? AI_AVATAR_CATALOG[0];
}

/**
 * Resolves an agent's `icon` field:
 * - `'notion-ai'` -> follows the user's global AI avatar preference (`{ kind: 'global' }`)
 * - `'avatar:<id>'` -> renders that specific animated avatar (`{ kind: 'avatar', avatarId }`)
 * - any other string (e.g. `'💬'`) -> renders as a plain emoji/text icon (`{ kind: 'emoji', text }`)
 */
export type ResolvedAgentIcon =
  | { kind: 'global' }
  | { kind: 'avatar'; avatarId: AiAvatarId }
  | { kind: 'emoji'; text: string };

export function parseAgentAvatarIcon(icon: string | null | undefined): ResolvedAgentIcon {
  const raw = (icon || '').trim();
  if (!raw || raw === 'notion-ai') return { kind: 'global' };
  if (raw.startsWith(AI_AVATAR_ICON_PREFIX)) {
    const candidate = raw.slice(AI_AVATAR_ICON_PREFIX.length);
    if (isAiAvatarId(candidate)) {
      return { kind: 'avatar', avatarId: candidate };
    }
    return { kind: 'global' };
  }
  return { kind: 'emoji', text: raw };
}

export function formatAgentAvatarIcon(avatarId: AiAvatarId): string {
  return `${AI_AVATAR_ICON_PREFIX}${avatarId}`;
}

// ---------------------------------------------------------------------------------------------
// Reactive client-side store (useSyncExternalStore) so every NotionAiAvatar in the app updates
// instantaneously with zero prop-drilling and zero unrelated tree re-renders.
// ---------------------------------------------------------------------------------------------

let currentAvatar: AiAvatarId = readStoredAiAvatar();
const listeners = new Set<() => void>();

export function readStoredAiAvatar(): AiAvatarId {
  if (typeof localStorage === 'undefined') return DEFAULT_AI_AVATAR;
  try {
    return normalizeAiAvatarId(localStorage.getItem(AI_AVATAR_STORAGE_KEY));
  } catch {
    return DEFAULT_AI_AVATAR;
  }
}

export function getGlobalAiAvatar(): AiAvatarId {
  return currentAvatar;
}

export function setGlobalAiAvatar(next: unknown): AiAvatarId {
  const normalized = normalizeAiAvatarId(next);
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(AI_AVATAR_STORAGE_KEY, normalized);
    } catch {
      // storage unavailable (private mode)
    }
  }
  if (normalized === currentAvatar) return normalized;
  currentAvatar = normalized;
  for (const listener of listeners) listener();
  return normalized;
}

export function subscribeGlobalAiAvatar(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
