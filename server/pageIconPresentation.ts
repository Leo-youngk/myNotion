import type { Context } from 'hono';
import { legacyPageIcon, parsePageSymbol, PAGE_ICON_FORMAT, PAGE_ICON_FORMAT_HEADER } from '../src/lib/pageSymbols';

export const supportsSymbolIcons = (c: Context) => c.req.header(PAGE_ICON_FORMAT_HEADER) === PAGE_ICON_FORMAT
  || (c.req.path.endsWith('/events') && c.req.query('iconFormat') === PAGE_ICON_FORMAT);

/** Never rewrite note text, model output, attachments or stored data. Only icon metadata changes. */
export function legacyIconMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(legacyIconMetadata);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key,item]) => [key,
    ['pendingArgs','args','modelOutput'].includes(key) ? item
      : key === 'icon' && typeof item === 'string' && (parsePageSymbol(item) || /^\s*symbol\s*:/i.test(item))
        ? legacyPageIcon(item) : legacyIconMetadata(item)]));
}
