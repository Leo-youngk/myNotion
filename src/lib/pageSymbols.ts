/** Stable, backwards-compatible page icon identifiers; only the token is stored in the workspace. */
export const PAGE_SYMBOL_GROUPS = [
  { id: 'cosmos', name: '星际漫游', symbols: [
    ['planet', '行星'], ['shooting-star', '流星'], ['sparkle', '星芒'], ['moon-stars', '星月'],
    ['sun-horizon', '日出'], ['star-four', '四芒星'], ['cloud-moon', '云月'], ['atom', '原子轨道'],
    ['sun-dim', '微光'], ['rainbow', '虹'], ['rocket-launch', '升空'], ['star-half', '半颗星'],
  ] },
  { id: 'organic', name: '流动形态', symbols: [
    ['spiral', '螺旋'], ['waves', '波纹'], ['wind', '风'], ['flower-lotus', '莲'],
    ['flower-tulip', '郁金香'], ['mountains', '山丘'], ['snowflake', '雪晶'], ['butterfly', '蝴蝶'],
    ['feather', '羽毛'], ['leaf', '叶片'], ['clover', '四叶草'], ['drop', '水滴'],
  ] },
  { id: 'play', name: '异想小物', symbols: [
    ['ghost', '小幽灵'], ['alien', '外星访客'], ['magic-wand', '魔法棒'], ['cube', '方块'],
    ['diamonds-four', '菱形阵列'], ['infinity', '无限'], ['intersect', '交叠'], ['circles-three', '三重圆'],
    ['disco-ball', '迪斯科球'], ['balloon', '气球'], ['paper-plane-tilt', '纸飞机'], ['puzzle-piece', '拼图'],
  ] },
] as const;
export const PAGE_SYMBOLS = PAGE_SYMBOL_GROUPS.flatMap((group) => group.symbols.map(([id, name]) => ({ id, name, group: group.id })));
export type PageSymbolId = typeof PAGE_SYMBOLS[number]['id'];
const byId = new Map<string, typeof PAGE_SYMBOLS[number]>(PAGE_SYMBOLS.map((symbol) => [symbol.id, symbol]));
export function parsePageSymbol(icon?: string | null) {
  const value = icon?.trim().toLowerCase();
  if (!value) return null;
  const id = value.replace(/^symbol\s*:\s*/, '');
  return byId.get(id) ?? null;
}
export const formatPageSymbol = (id: PageSymbolId) => 'symbol:' + id;

/** Icon slots accept one grapheme, never an internal identifier or arbitrary label. */
const iconGraphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export function pageIconText(icon?: string | null): string {
  const value = icon?.trim() || '';
  if (!value || value.length > 32 || /[\r\n<>]/u.test(value)) return '';
  let count = 0;
  for (const _ of iconGraphemes.segment(value)) if (++count > 1) return '';
  return value;
}

/** Display compatibility only; canonical stored identifiers are preserved. */
const legacySymbols: Record<PageSymbolId, string> = {
  planet:'🪐', 'shooting-star':'☄️',sparkle:'✨','moon-stars':'🌙','sun-horizon':'🌅','star-four':'✦','cloud-moon':'🌙',atom:'⚛️',
  'sun-dim':'🌤️',rainbow:'🌈','rocket-launch':'🚀','star-half':'⭐',spiral:'🌀',waves:'🌊',wind:'💨','flower-lotus':'🪷',
  'flower-tulip':'🌷',mountains:'🏔️',snowflake:'❄️',butterfly:'🦋',feather:'🪶',leaf:'🍃',clover:'🍀',drop:'💧',
  ghost:'👻',alien:'👽','magic-wand':'🪄',cube:'🧊','diamonds-four':'💠',infinity:'♾️',intersect:'🪢','circles-three':'🫧',
  'disco-ball':'🪩',balloon:'🎈','paper-plane-tilt':'🛩️','puzzle-piece':'🧩',
};
export function legacyPageIcon(icon: string): string {
  const symbol = parsePageSymbol(icon);
  return symbol ? legacySymbols[symbol.id] : pageIconText(icon) || '📄';
}
export const PAGE_ICON_FORMAT_HEADER = 'X-MyNotion-Icons';
export const PAGE_ICON_FORMAT = 'symbol-v1';
