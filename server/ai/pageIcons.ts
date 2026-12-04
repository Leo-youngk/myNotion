import { PAGE_SYMBOL_GROUPS, PAGE_SYMBOLS, formatPageSymbol, parsePageSymbol } from '../../src/lib/pageSymbols';

/** The same catalog as the picker; no separate AI list to drift out of date. */
export const PAGE_ICON_DESCRIPTION = '页面图标优先选择与“编辑图标”面板相同的矢量图标，填写 symbol:英文ID（如 symbol:planet）。省略保留原图标；空字符串清除。仅用户明确要求时用旧 emoji。可选项（中文名称=英文ID）：'
  + PAGE_SYMBOL_GROUPS.map((group) => group.name + '：' + group.symbols.map(([id, name]) => name + '=' + id).join('、')).join('；');

export const PAGE_ICON_RULES = '页面图标按 icon 参数里的矢量目录选 symbol:ID，与编辑图标面板一致；清除传空字符串；仅用户明确要 emoji 时才用旧表情。';

/** Accept canonical tokens and recover exact catalog IDs/names, preserving legacy custom icons. */
export function normalizeAiPageIcon(input: unknown): string | null | undefined {
  if (input === undefined) return undefined;
  if (input === null) return null;
  if (typeof input !== 'string') throw new Error('页面图标必须是 symbol:ID 或空字符串');
  const value = input.trim();
  if (!value) return null;
  const lower = value.toLowerCase();
  const symbol = parsePageSymbol(lower) ?? PAGE_SYMBOLS.find((item) => item.id === lower || item.name === value.replace(/图标$/u, ''));
  if (symbol) return formatPageSymbol(symbol.id);
  if (lower.startsWith('symbol:')) throw new Error('未知页面图标，请从 icon 参数的可选目录选择有效的 symbol:ID');
  return value;
}
