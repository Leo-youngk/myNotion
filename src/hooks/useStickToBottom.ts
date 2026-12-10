import { useCallback, useRef, useState } from 'react';

export interface StickToBottomState {
  sticky: boolean;
  isAwayFromBottom: boolean;
}

export interface StickToBottomInput {
  distanceFromBottom: number;
  wasSticky: boolean;
  isUserScrollingUp: boolean;
  isJumpingToLatest?: boolean;
  stickyThreshold?: number;
  awayThreshold?: number;
}

/**
 * Pure intent-aware scroll transition for chat feeds:
 * - Any upward user gesture immediately detaches sticky follow so reading earlier replies is never hijacked.
 * - Returning within `stickyThreshold` (28px) re-attaches sticky follow and hides the jump button.
 * - While detached and beyond `awayThreshold` (64px), shows the "回到底部" pill.
 */
export function computeStickToBottomTransition(input: StickToBottomInput): StickToBottomState {
  const stickyThreshold = input.stickyThreshold ?? 28;
  const awayThreshold = input.awayThreshold ?? 64;
  const dist = Math.max(0, Number.isFinite(input.distanceFromBottom) ? input.distanceFromBottom : 0);

  if (input.isUserScrollingUp) {
    return {
      sticky: false,
      isAwayFromBottom: dist > awayThreshold,
    };
  }

  if (dist <= stickyThreshold) {
    return {
      sticky: true,
      isAwayFromBottom: false,
    };
  }

  if (input.isJumpingToLatest) {
    return {
      sticky: true,
      isAwayFromBottom: false,
    };
  }

  return {
    sticky: input.wasSticky && dist <= awayThreshold,
    isAwayFromBottom: dist > awayThreshold,
  };
}

interface SavedThreadScroll {
  scrollTop: number;
  sticky: boolean;
}

/**
 * Intent-aware stick-to-bottom controller with per-thread scroll position memory.
 * Never fights upward wheel/touch gestures while AI is streaming.
 */
export function useStickToBottom() {
  const [isAwayFromBottom, setIsAwayFromBottom] = useState(false);
  const stickyRef = useRef(true);
  const jumpingRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const lastTouchYRef = useRef<number | null>(null);
  const savedPositionsRef = useRef(new Map<string, SavedThreadScroll>());

  const sync = useCallback((el: HTMLElement | null, userScrollingUp = false) => {
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const next = computeStickToBottomTransition({
      distanceFromBottom,
      wasSticky: stickyRef.current,
      isUserScrollingUp: userScrollingUp,
      isJumpingToLatest: jumpingRef.current,
    });
    if (distanceFromBottom <= 28) {
      jumpingRef.current = false;
    }
    stickyRef.current = next.sticky;
    lastScrollTopRef.current = el.scrollTop;
    setIsAwayFromBottom((prev) => (prev === next.isAwayFromBottom ? prev : next.isAwayFromBottom));
  }, []);

  const handleScroll = useCallback(
    (el: HTMLElement | null) => {
      if (!el) return;
      const movedUp = el.scrollTop < lastScrollTopRef.current - 2;
      if (movedUp) {
        jumpingRef.current = false;
      }
      sync(el, movedUp);
    },
    [sync],
  );

  const handleWheel = useCallback(
    (deltaY: number, el: HTMLElement | null) => {
      if (deltaY < 0) {
        jumpingRef.current = false;
        stickyRef.current = false;
        sync(el, true);
      } else {
        jumpingRef.current = false;
      }
    },
    [sync],
  );

  const handleTouchStart = useCallback((clientY: number | undefined) => {
    jumpingRef.current = false;
    lastTouchYRef.current = clientY ?? null;
  }, []);

  const handleTouchMove = useCallback(
    (clientY: number | undefined, el: HTMLElement | null) => {
      if (clientY === undefined || lastTouchYRef.current === null) return;
      // Finger dragging down scrolls content upward (towards older messages).
      const draggingDown = clientY - lastTouchYRef.current > 4;
      lastTouchYRef.current = clientY;
      if (draggingDown) {
        jumpingRef.current = false;
        stickyRef.current = false;
        sync(el, true);
      }
    },
    [sync],
  );

  const scrollToBottom = useCallback((el: HTMLElement | null, behavior: ScrollBehavior = 'instant') => {
    if (!el) return;
    stickyRef.current = true;
    if (behavior === 'smooth') {
      const reducedMotion =
        typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      jumpingRef.current = !reducedMotion;
      el.scrollTo({ top: el.scrollHeight, behavior: reducedMotion ? 'instant' : 'smooth' });
    } else {
      jumpingRef.current = false;
      el.scrollTop = el.scrollHeight;
    }
    lastScrollTopRef.current = el.scrollTop;
    setIsAwayFromBottom(false);
  }, []);

  const followIfSticky = useCallback(
    (el: HTMLElement | null) => {
      if (!el) return;
      if (stickyRef.current) {
        el.scrollTop = el.scrollHeight;
        lastScrollTopRef.current = el.scrollTop;
        setIsAwayFromBottom(false);
      } else {
        sync(el, false);
      }
    },
    [sync],
  );

  const saveThreadPosition = useCallback((threadId: string | null, el: HTMLElement | null) => {
    if (!threadId || !el) return;
    savedPositionsRef.current.set(threadId, {
      scrollTop: el.scrollTop,
      sticky: stickyRef.current,
    });
    if (savedPositionsRef.current.size > 40) {
      const oldest = savedPositionsRef.current.keys().next().value;
      if (oldest) savedPositionsRef.current.delete(oldest);
    }
  }, []);

  const restoreThreadPosition = useCallback(
    (threadId: string | null, el: HTMLElement | null): boolean => {
      if (!threadId || !el) return false;
      const saved = savedPositionsRef.current.get(threadId);
      if (!saved) return false;
      stickyRef.current = saved.sticky;
      if (saved.sticky) {
        el.scrollTop = el.scrollHeight;
      } else {
        el.scrollTop = saved.scrollTop;
      }
      lastScrollTopRef.current = el.scrollTop;
      sync(el, false);
      return true;
    },
    [sync],
  );

  const resetToSticky = useCallback(() => {
    stickyRef.current = true;
    jumpingRef.current = false;
    setIsAwayFromBottom(false);
  }, []);

  return {
    isAwayFromBottom,
    stickyRef,
    sync,
    handleScroll,
    handleWheel,
    handleTouchStart,
    handleTouchMove,
    scrollToBottom,
    followIfSticky,
    saveThreadPosition,
    restoreThreadPosition,
    resetToSticky,
  };
}
