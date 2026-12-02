/**
 * Native iPhone / Apple typography preferences (zero webfont download, zero FOUT).
 * Every stack leads with built-in iOS system fonts (SF Pro / PingFang SC, SF Rounded,
 * Apple New York / Songti SC, Baskerville / Kaiti SC, SF Mono) plus crisp cross-platform fallbacks.
 */

export type FontFamilyId = 'system' | 'rounded' | 'serif' | 'kaiti' | 'mono';
export type FontSizeId = 'sm' | 'md' | 'lg' | 'xl';

export interface FontFamilyPreset {
  id: FontFamilyId;
  label: string;
  subtitle: string;
  sample: string;
  cssStack: string;
}

export interface FontSizePreset {
  id: FontSizeId;
  label: string;
  scale: number;
  hint: string;
}

export const FONT_FAMILY_STORAGE_KEY = 'notion_pwa_font_family';
export const FONT_SIZE_STORAGE_KEY = 'notion_pwa_font_size';

export const NATIVE_IOS_FONTS: readonly FontFamilyPreset[] = [
  {
    id: 'system',
    label: '系统默认',
    subtitle: '苹方 · SF Pro',
    sample: 'Aa 苹',
    cssStack:
      'ui-sans-serif, -apple-system, BlinkMacSystemFont, "PingFang SC", "SF Pro Text", "Segoe UI Variable Display", "Segoe UI", "Microsoft YaHei", sans-serif',
  },
  {
    id: 'rounded',
    label: '苹果圆体',
    subtitle: 'SF Rounded',
    sample: 'Aa 圆',
    cssStack:
      'ui-rounded, "SF Pro Rounded", "Hiragino Maru Gothic ProN", "PingFang SC", -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif',
  },
  {
    id: 'serif',
    label: '书卷宋体',
    subtitle: 'New York · 宋体',
    sample: 'Aa 宋',
    cssStack:
      'ui-serif, "New York", "Songti SC", "STSong", Georgia, "Noto Serif SC", "SimSun", serif',
  },
  {
    id: 'kaiti',
    label: '雅致楷体',
    subtitle: '楷体 SC',
    sample: 'Aa 楷',
    cssStack:
      '"Baskerville", "Kaiti SC", "STKaiti", "KaiTi", "Songti SC", Georgia, serif',
  },
  {
    id: 'mono',
    label: '等宽极客',
    subtitle: 'SF Mono',
    sample: 'Aa 码',
    cssStack:
      'ui-monospace, "SF Mono", "SFMono-Regular", Menlo, "PingFang SC", Consolas, monospace',
  },
] as const;

export const FONT_SIZE_PRESETS: readonly FontSizePreset[] = [
  { id: 'sm', label: '紧凑', scale: 0.9, hint: '90%' },
  { id: 'md', label: '标准', scale: 1.0, hint: '100%' },
  { id: 'lg', label: '舒适', scale: 1.12, hint: '112%' },
  { id: 'xl', label: '大号', scale: 1.24, hint: '124%' },
] as const;

const FONT_FAMILY_MAP = new Map<FontFamilyId, FontFamilyPreset>(
  NATIVE_IOS_FONTS.map((f) => [f.id, f])
);
const FONT_SIZE_MAP = new Map<FontSizeId, FontSizePreset>(
  FONT_SIZE_PRESETS.map((s) => [s.id, s])
);

export function parseFontFamily(raw: unknown): FontFamilyId {
  if (typeof raw === 'string' && FONT_FAMILY_MAP.has(raw as FontFamilyId)) {
    return raw as FontFamilyId;
  }
  return 'system';
}

export function parseFontSize(raw: unknown): FontSizeId {
  if (typeof raw === 'string' && FONT_SIZE_MAP.has(raw as FontSizeId)) {
    return raw as FontSizeId;
  }
  return 'md';
}

export function getFontFamilyPreset(id: FontFamilyId): FontFamilyPreset {
  return FONT_FAMILY_MAP.get(id) ?? NATIVE_IOS_FONTS[0];
}

export function getFontSizePreset(id: FontSizeId): FontSizePreset {
  return FONT_SIZE_MAP.get(id) ?? FONT_SIZE_PRESETS[1];
}

export interface TypographyPreferences {
  fontFamily: FontFamilyId;
  fontSize: FontSizeId;
}

export function loadTypographyPreferences(): TypographyPreferences {
  if (typeof window === 'undefined') {
    return { fontFamily: 'system', fontSize: 'md' };
  }
  try {
    return {
      fontFamily: parseFontFamily(localStorage.getItem(FONT_FAMILY_STORAGE_KEY)),
      fontSize: parseFontSize(localStorage.getItem(FONT_SIZE_STORAGE_KEY)),
    };
  } catch {
    return { fontFamily: 'system', fontSize: 'md' };
  }
}

export function applyTypographyPreferences(prefs: TypographyPreferences): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const family = getFontFamilyPreset(prefs.fontFamily);
  const size = getFontSizePreset(prefs.fontSize);
  root.dataset.fontFamily = family.id;
  root.dataset.fontSize = size.id;
  root.style.setProperty('--app-font-family', family.cssStack);
  root.style.setProperty('--font-scale', String(size.scale));
}

export function saveTypographyPreferences(prefs: TypographyPreferences): void {
  applyTypographyPreferences(prefs);
  try {
    localStorage.setItem(FONT_FAMILY_STORAGE_KEY, prefs.fontFamily);
    localStorage.setItem(FONT_SIZE_STORAGE_KEY, prefs.fontSize);
  } catch {
    // ignore storage quota / private mode
  }
}
