import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { HEAVY_TAIL_COMMIT_MS, isHeavyStreamTail, StreamTextPresenter } from '../lib/streamPresentation';

// One MediaQueryList for the lifetime of the page instead of a matchMedia call per animation frame.
let reducedMotionQuery: MediaQueryList | null = null;
const reducedMotion = () => (reducedMotionQuery ??= window.matchMedia('(prefers-reduced-motion: reduce)')).matches;

export function useSmoothStreamingText(source: string, streaming: boolean) {
  const presenter = useRef<StreamTextPresenter | null>(null);
  if (!presenter.current) presenter.current = new StreamTextPresenter(source);
  const latest = useRef(source);
  latest.current = source;
  const frame = useRef<number | null>(null);
  const [text, setText] = useState(source);
  const shown = useRef(source);
  const lastCommitAt = useRef(0);
  const commit = useCallback((now = performance.now()) => {
    const next = presenter.current!.text;
    if (shown.current === next) return;
    // A heavy tail (long code fence, math) is re-parsed on every commit; cap it at ~20 Hz while text is still arriving.
    if (presenter.current!.pending && now - lastCommitAt.current < HEAVY_TAIL_COMMIT_MS && isHeavyStreamTail(next)) return;
    lastCommitAt.current = now;
    shown.current = next;
    setText(next);
  }, []);
  const pump = useCallback((now: number) => {
    frame.current = null;
    if (document.hidden || reducedMotion()) presenter.current!.snap(latest.current, now);
    else presenter.current!.advance(now);
    commit(now);
    if (presenter.current!.pending) frame.current = requestAnimationFrame(pump);
  }, [commit]);

  useLayoutEffect(() => {
    presenter.current!.update(source, streaming, performance.now(), document.hidden || reducedMotion());
    commit();
    if (presenter.current!.pending && frame.current === null) frame.current = requestAnimationFrame(pump);
  }, [source, streaming, commit, pump]);

  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const settle = () => {
      if (!document.hidden && !media.matches) return;
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      presenter.current!.snap(latest.current, performance.now());
      commit();
    };
    document.addEventListener('visibilitychange', settle);
    media.addEventListener('change', settle);
    return () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      document.removeEventListener('visibilitychange', settle);
      media.removeEventListener('change', settle);
    };
  }, [commit]);
  return { text, pending: text !== source };
}
