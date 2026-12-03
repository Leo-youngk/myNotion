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
  if (!icon?.startsWith('symbol:')) return null;
  return byId.get(icon.slice(7)) ?? null;
}
export const formatPageSymbol = (id: PageSymbolId) => 'symbol:' + id;
