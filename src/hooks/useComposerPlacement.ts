import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';

/** Move the existing input surface between blank/conversation positions without scaling its text. */
export function useComposerPlacement(surface: RefObject<HTMLElement | null>, blank: boolean, keyboard: boolean) {
  const animation = useRef<Animation | null>(null);
  const previous = useRef<{ rect: DOMRect; blank: boolean; keyboard: boolean } | null>(null);
  const capture = useCallback(() => {
    if (previous.current && surface.current) previous.current.rect = surface.current.getBoundingClientRect();
  }, [surface]);

  useLayoutEffect(() => {
    const el = surface.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const from = previous.current;
    animation.current?.cancel();
    previous.current = { rect, blank, keyboard };
    if (!from || from.blank === blank || from.keyboard !== keyboard ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const scale = el.offsetWidth > 0 ? rect.width / el.offsetWidth : 1;
    const dx = (from.rect.left - rect.left) / Math.max(0.1, scale);
    const dy = (from.rect.top - rect.top) / Math.max(0.1, scale);
    if (Math.abs(dx) + Math.abs(dy) < 1 || typeof el.animate !== 'function') return;
    animation.current = el.animate([
      { translate: `${dx}px ${dy}px` }, { translate: '0px 0px' },
    ], { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
  }, [surface, blank, keyboard]);

  useLayoutEffect(() => () => animation.current?.cancel(), []);
  return capture;
}
