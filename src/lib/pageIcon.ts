/**
 * Page icons are a single emoji. Anything else (e.g. Notion-style names such as `symbol:sun-horizon`,
 * words, long text) is not renderable as an icon: the UI falls back to the default page glyph and the
 * write paths (REST + AI tools) reject it.
 */

type GraphemeSegmenter = { segment(input: string): Iterable<unknown> };

const segmenter: GraphemeSegmenter | null = (() => {
  const Ctor = (Intl as unknown as { Segmenter?: new (locale?: string, options?: { granularity: 'grapheme' }) => GraphemeSegmenter })
    .Segmenter;
  return Ctor ? new Ctor(undefined, { granularity: 'grapheme' }) : null;
})();

export function isValidPageIcon(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (!v || v.length > 16) return false;
  // Pure ASCII (words, `symbol:xxx`, digits) is never an emoji icon.
  if (/^[\x00-\x7F]+$/.test(v)) return false;
  if (segmenter) return Array.from(segmenter.segment(v)).length === 1;
  return Array.from(v).length <= 8;
}

/** The icon to render, or null when the stored value is not a valid single emoji. */
export function safeIcon(value: string | null | undefined): string | null {
  return isValidPageIcon(value) ? value.trim() : null;
}

export const PAGE_ICON_RULE_TEXT = '页面图标只能是单个 emoji（如 📄），不能使用 symbol:xxx 之类的名称或文字';
