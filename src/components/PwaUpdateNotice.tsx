import { useSyncExternalStore } from 'react';
import { LoaderCircle, RefreshCw } from 'lucide-react';
import type { PwaUpdateController } from '../lib/pwaUpdates';

export function PwaUpdateNotice({ controller }: { controller: PwaUpdateController }) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  if (!state.available) return null;
  return (
    <div data-layout-fixed="update notice layer above the app" className="fixed inset-0 z-[20000]" style={{ pointerEvents: state.busy ? 'auto' : 'none' }}>
      {state.busy && <div className="absolute inset-0 bg-white/30 dark:bg-black/30" aria-hidden="true" />}
      <div role="status" aria-live="polite" className="pointer-events-auto absolute left-1/2 -translate-x-1/2 flex max-w-[calc(100%-32px)] items-center gap-3 rounded-2xl border border-black/10 bg-white px-4 py-3 text-[13px] text-[#262624] shadow-lg dark:border-white/10 dark:bg-[#252523] dark:text-[#E3E3E0]" style={{ top: 'calc(var(--safe-top, 0px) + 12px)' }}>
        <span className="min-w-0">{state.error || (state.busy ? '正在更新…' : '发现新版本')}</span>
        <button type="button" disabled={state.busy} onClick={() => void controller.apply()} className="shrink-0 flex items-center gap-1.5 rounded-xl bg-[#191919] px-3 py-2 text-white disabled:opacity-60 dark:bg-[#EBEBEB] dark:text-[#191919]">
          {state.busy ? <LoaderCircle className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          {state.busy ? '更新中' : state.error ? '重试' : '更新'}
        </button>
      </div>
    </div>
  );
}
