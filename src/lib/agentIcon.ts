import { isValidPageIcon } from './pageIcon';

/** Built-in sparkle-face mark used by the default notes assistant. */
export const NOTION_AI_ICON = 'notion-ai';

export function isValidAgentIcon(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (v === NOTION_AI_ICON) return true;
  return isValidPageIcon(v);
}

export function safeAgentIcon(value: string | null | undefined, fallback = '✦'): string {
  const v = typeof value === 'string' ? value.trim() : '';
  return isValidAgentIcon(v) ? v : fallback;
}
