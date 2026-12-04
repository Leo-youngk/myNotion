import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronLeft, ChevronRight } from 'lucide-react';
import type { ModelOption, ProviderMetadata, ReasoningEffort } from '../types/workspace';
import { EFFORT_DESCRIPTIONS, EFFORT_LABELS, reasoningProfile } from '../lib/modelReasoning';
import { modelDisplayLabel, providerDisplayName } from '../lib/providerDisplay';
import { ModelIcon } from './ModelIcon';
import { ModelPickerList } from './ModelPickerList';

const RECENTS_KEY = 'mynotion:recent-models';
function readRecents(): string[] {
  try { const value = JSON.parse(localStorage.getItem(RECENTS_KEY) || '[]'); return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string').slice(0, 8) : []; } catch { return []; }
}
export function rememberModel(id: string) {
  try { localStorage.setItem(RECENTS_KEY, JSON.stringify([id, ...readRecents().filter((item) => item !== id)].slice(0, 8))); } catch { /* Optional local preference. */ }
}

/** A composer-anchored menu stays above the software keyboard and never moves the transcript. */
export function ModelMenu({ anchor, providers, value, effort, onModel, onEffort, onClose, onOpenSettings }: {
  anchor: HTMLButtonElement | null; providers: readonly ProviderMetadata[]; value: string; effort: ReasoningEffort;
  onModel: (id: string) => void; onEffort: (effort: ReasoningEffort) => void; onClose: () => void; onOpenSettings?: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const close = useRef(onClose); close.current = onClose;
  const [view, setView] = useState<'quick' | 'effort' | 'all'>('quick');
  const [position, setPosition] = useState({ right: 12, bottom: 100, maxHeight: 420 });
  const models = useMemo(() => providers.filter((p) => p.configured).flatMap((p) => p.models), [providers]);
  const selected = models.find((model) => model.id === value);
  const levels = selected?.reasoning?.levels ?? (selected ? reasoningProfile(selected.modelName, selected.protocol).levels : []);
  const quickModels = useMemo(() => {
    const ids = [value, ...readRecents(), ...models.map((model) => model.id)];
    return [...new Set(ids)].map((id) => models.find((model) => model.id === id)).filter((model): model is ModelOption => !!model).slice(0, 5);
  }, [models, value]);
  useLayoutEffect(() => {
    const focusWas = document.activeElement instanceof HTMLElement ? document.activeElement : anchor;
    const place = () => {
      const rect = anchor?.getBoundingClientRect();
      const top = window.visualViewport?.offsetTop ?? 0;
      const anchorTop = rect?.top ?? (top + (window.visualViewport?.height ?? window.innerHeight) - 80);
      setPosition({ right: Math.max(12, window.innerWidth - (rect?.right ?? window.innerWidth - 12)), bottom: Math.max(12, window.innerHeight - anchorTop + 10), maxHeight: Math.max(120, Math.min(560, anchorTop - top - 24)) });
    };
    place();
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !menu.current?.contains(event.target) && !anchor?.contains(event.target)) close.current(); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close.current(); } };
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape, true);
    window.addEventListener('resize', place);
    window.visualViewport?.addEventListener('resize', place);
    window.visualViewport?.addEventListener('scroll', place);
    // Leave an active composer focused so opening the menu does not dismiss its keyboard.
    if (focusWas?.tagName !== 'TEXTAREA' && focusWas?.tagName !== 'INPUT') menu.current?.focus({ preventScroll: true });
    return () => {
      const restore = menu.current?.contains(document.activeElement);
      window.removeEventListener('pointerdown', outside); window.removeEventListener('keydown', escape, true); window.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('resize', place); window.visualViewport?.removeEventListener('scroll', place);
      if (restore && focusWas?.isConnected) focusWas.focus({ preventScroll: true });
    };
  }, [anchor]);
  return createPortal(
    <div ref={menu} role="dialog" aria-label="模型与思考强度" tabIndex={-1} data-model-menu
      onMouseDown={(event) => { if (event.target instanceof Element && !event.target.closest('input, textarea, select')) event.preventDefault(); }}
      style={{ ...position, width: 'min(360px, calc(100vw - 24px))' }}
      className="notion-model-menu fixed z-[120] flex flex-col rounded-[24px] border border-black/[0.10] dark:border-white/[0.12] bg-white/95 dark:bg-[#252524]/95 backdrop-blur-xl shadow-[0_10px_45px_rgba(0,0,0,0.14)] outline-none overflow-hidden">
      {view !== 'quick' && <button type="button" onClick={() => setView('quick')} className="notion-press shrink-0 min-h-12 px-4 flex items-center gap-2 text-[14px] font-medium border-b border-black/[0.06] dark:border-white/[0.08]">
        <ChevronLeft size={16} />{view === 'effort' ? '思考强度' : '所有模型'}
      </button>}
      <div className="notion-scroll min-h-0 overflow-y-auto overscroll-contain p-2" data-sheet-scroll>
        {view === 'quick' && <>
          <div role="radiogroup" aria-label="常用模型">
            {quickModels.map((model) => <button type="button" role="radio" aria-checked={model.id === value} key={model.id} onClick={() => { rememberModel(model.id); onModel(model.id); }}
              className="notion-press w-full min-h-[52px] px-2.5 py-2 flex items-center gap-3 rounded-xl text-left hover:bg-black/[0.04] dark:hover:bg-white/[0.06]">
              <Check aria-hidden="true" size={16} className={`shrink-0 ${model.id === value ? '' : 'opacity-0'}`} />
              <ModelIcon model={model} size={23} />
              <div className="min-w-0 flex-1"><div className="text-[15px] font-medium truncate">{modelDisplayLabel(model)}</div>
                <div className="text-[11.5px] text-[#8E8D89] truncate">{providerDisplayName(providers.find((p) => p.id === model.providerId)!)}</div></div>
            </button>)}
          </div>
          {levels.length > 0 && <button type="button" onClick={() => setView('effort')} className="notion-press w-full mt-2 border-t border-black/[0.07] dark:border-white/[0.09] px-4 py-3.5 flex items-center gap-3 text-left">
            <div className="min-w-0 flex-1"><div className="text-[15px] font-medium">{EFFORT_LABELS[effort]}</div><div className="text-[12px] text-[#8E8D89] mt-0.5">思考强度</div></div><ChevronRight size={17} className="text-[#8E8D89]" />
          </button>}
          {!!models.length && <button type="button" onClick={() => setView('all')} className="notion-press w-full border-t border-black/[0.07] dark:border-white/[0.09] px-4 py-3.5 flex items-center justify-between text-[15px] font-medium">所有模型<ChevronRight size={17} className="text-[#8E8D89]" /></button>}
          {!models.length && <div className="p-4 text-center text-[14px] space-y-3"><p>先连接一个 AI 服务</p>{onOpenSettings && <button type="button" className="text-[#2383E2]" onClick={onOpenSettings}>去设置</button>}</div>}
        </>}
        {view === 'effort' && <div role="radiogroup" aria-label="思考强度">{(['auto', ...levels] as ReasoningEffort[]).map((level) => <button type="button" key={level} role="radio" aria-checked={effort === level} onClick={() => { onEffort(level); setView('quick'); }} aria-label={EFFORT_LABELS[level]}
          className="notion-press w-full min-h-[58px] px-3 py-2.5 rounded-xl flex items-center gap-3 text-left hover:bg-black/[0.04] dark:hover:bg-white/[0.06]">
          <Check size={16} aria-hidden="true" className={`shrink-0 ${effort === level ? '' : 'opacity-0'}`} /><div><div className="text-[15px] font-medium">{EFFORT_LABELS[level]}</div><div className="text-[12px] text-[#8E8D89] mt-0.5">{EFFORT_DESCRIPTIONS[level]}</div></div>
        </button>)}</div>}
        {view === 'all' && <ModelPickerList providers={providers} value={value} onChange={(id) => { rememberModel(id); onModel(id); }} />}
      </div>
    </div>, document.getElementById('overlay-root') || document.body,
  );
}
