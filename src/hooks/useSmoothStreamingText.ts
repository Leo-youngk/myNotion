import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { StreamTextPresenter } from '../lib/streamPresentation';

export function useSmoothStreamingText(source: string, streaming: boolean) {
  const presenter = useRef<StreamTextPresenter | null>(null);
  if (!presenter.current) presenter.current = new StreamTextPresenter(source);
  const latest = useRef(source);
  latest.current = source;
  const frame = useRef<number | null>(null);
  const [text, setText] = useState(source);
  const shown = useRef(source);
  const commit = useCallback(() => {
    const next = presenter.current!.text;
    if (shown.current !== next) { shown.current = next; setText(next); }
  }, []);
  const pump = useCallback((now: number) => {
    frame.current = null;
    if (document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches) presenter.current!.snap(latest.current, now);
    else presenter.current!.advance(now);
    commit();
    if (presenter.current!.pending) frame.current = requestAnimationFrame(pump);
  }, [commit]);

  useLayoutEffect(() => {
    presenter.current!.update(source, streaming, performance.now(), document.hidden || window.matchMedia('(prefers-reduced-motion: reduce)').matches);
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
