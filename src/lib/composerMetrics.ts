export type ComposerScrollMask = 'none' | 'top' | 'bottom' | 'both';

export interface ComposerHeightInput {
  scrollHeight: number;
  viewportHeight: number;
  isBlank: boolean;
  isExpandedSheet: boolean;
  isKeyboardOpen: boolean;
  compact: boolean;
}

export interface ComposerHeightResult {
  height: number;
  maxHeight: number;
  isOverflowing: boolean;
  canOfferExpand: boolean;
}

const MIN_COMPOSER_HEIGHT = 28;
const EXPAND_OFFER_THRESHOLD = 112;

/**
 * Computes comfortable adaptive height bounds for the AI chat composer so short prompts stay
 * crisp while multi-paragraph drafts grow smoothly without cramping or colliding with chrome.
 */
export function computeComposerMaxHeight(params: Omit<ComposerHeightInput, 'scrollHeight'>): number {
  const vh = Math.max(320, Math.round(params.viewportHeight || 800));
  if (params.compact) {
    return params.isExpandedSheet ? Math.min(340, Math.round(vh * 0.48)) : Math.min(200, Math.round(vh * 0.34));
  }
  if (params.isExpandedSheet) {
    const ratio = params.isKeyboardOpen ? 0.46 : 0.56;
    const cap = params.isKeyboardOpen ? 340 : 460;
    return Math.max(180, Math.min(cap, Math.round(vh * ratio)));
  }
  if (params.isBlank) {
    const ratio = params.isKeyboardOpen ? 0.36 : 0.42;
    const cap = params.isKeyboardOpen ? 220 : 280;
    return Math.max(132, Math.min(cap, Math.round(vh * ratio)));
  }
  const ratio = params.isKeyboardOpen ? 0.32 : 0.36;
  const cap = params.isKeyboardOpen ? 188 : 220;
  return Math.max(120, Math.min(cap, Math.round(vh * ratio)));
}

export function computeComposerHeight(input: ComposerHeightInput): ComposerHeightResult {
  const maxHeight = computeComposerMaxHeight(input);
  const measured = Math.max(MIN_COMPOSER_HEIGHT, Math.ceil(input.scrollHeight));
  const minForMode = input.isExpandedSheet ? Math.min(maxHeight, Math.max(168, Math.round(maxHeight * 0.65))) : MIN_COMPOSER_HEIGHT;
  const height = Math.min(maxHeight, Math.max(minForMode, measured));
  const isOverflowing = measured > maxHeight + 2;
  const canOfferExpand = input.isExpandedSheet || isOverflowing || measured >= EXPAND_OFFER_THRESHOLD;

  return {
    height,
    maxHeight,
    isOverflowing,
    canOfferExpand,
  };
}

/**
 * Determines soft top/bottom overflow fade masks for a scrollable textarea.
 */
export function computeScrollMask(params: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}): ComposerScrollMask {
  const { scrollTop, scrollHeight, clientHeight } = params;
  if (scrollHeight <= clientHeight + 3) return 'none';
  const hasTop = scrollTop > 4;
  const hasBottom = scrollHeight - scrollTop - clientHeight > 4;
  if (hasTop && hasBottom) return 'both';
  if (hasTop) return 'top';
  if (hasBottom) return 'bottom';
  return 'none';
}
