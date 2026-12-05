import React, { Component, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Check, ExternalLink, X } from 'lucide-react';
import { parseUiSpec, validUiDate, type UiPlanItem, type UiSpec } from '../lib/generatedUi';
import { UiMessageContext, UiStreamingContext } from '../lib/generatedUiContext';
import { offlineStore } from '../lib/offlineStore';
import { registerUpdatePreparation } from '../lib/pwaUpdates';
import { api } from '../lib/api';

type Draft = { items: UiPlanItem[]; pageIds: string[]; parentId: string };
class CardBoundary extends Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p className="text-[13px] text-[#8E8C87]">此内容暂时无法显示，请让 AI 用文字重述。</p> : this.props.children; }
}
export default function GeneratedUi({ raw }: { raw: string }) {
  const fragmentStreaming = useContext(UiStreamingContext);
  const host = useContext(UiMessageContext);
  const streaming = fragmentStreaming || !!host?.streaming;
  const parsed = useMemo(() => parseUiSpec(raw), [raw]);
  const good = useRef<UiSpec | null>(null);
  if (parsed) good.current = parsed;
  const spec = parsed ?? good.current;
  if (!spec) return streaming ? <div className="notion-ui-placeholder" role="status" aria-label="正在生成交互内容"><span /><span /><span /></div> : <p className="text-[13px] text-[#8E8C87]">这段交互内容未生成完整，请让 AI 用文字重述。</p>;
  return <CardBoundary key={spec.id + spec.type}><UiCard key={spec.id + spec.type} spec={spec} streaming={streaming || !parsed} /></CardBoundary>;
}
function UiCard({ spec, streaming }: { spec: UiSpec; streaming: boolean }) {
  const host = useContext(UiMessageContext);
  const actionReceipt = host?.receipts.find(r => r.uiCardId === spec.id);
  const actionRef = useRef(actionReceipt); actionRef.current = actionReceipt;
  const key = 'ui-draft:' + (host?.messageId ?? 'preview') + ':' + spec.id;
  const [draft, setDraft] = useState<Draft>(() => actionReceipt?.uiState ?? ({ items: spec.type === 'plan' ? spec.items.map(i => ({ ...i })) : [], pageIds: spec.type === 'pages' ? [...spec.pageIds] : [], parentId: '' }));
  const dirty = useRef(false); const latest = useRef(draft); const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [busy, setBusy] = useState(false); const busyRef = useRef(false); const [error, setError] = useState('');
  const saved = host?.receipts.find(r => r.uiCardId === spec.id && r.status === 'success');
  const undone = host?.receipts.some(r => r.uiCardId === spec.id && r.status === 'cancelled');
  const disabled = streaming || !!saved || !!undone || busy;
  const flush = async () => { clearTimeout(timer.current); if (dirty.current && host) await offlineStore.write(key, latest.current); };
  const flushRef = useRef(flush); flushRef.current = flush;
  useEffect(() => {
    let cancelled = false;
    if (host) void offlineStore.read<Draft>(key).then(value => {
      if (cancelled || dirty.current || actionRef.current || !value || !Array.isArray(value.items) || !Array.isArray(value.pageIds)) return;
      const next = { items: spec.type === 'plan' ? value.items.filter(i => i && typeof i.text === 'string' && spec.items.some(t => t.id === i.id)).map(i => ({ id: i.id, text: i.text.slice(0, 500), date: validUiDate(i.date) ? i.date : undefined })) : [], pageIds: spec.type === 'pages' ? value.pageIds.filter(id => spec.pageIds.includes(id)) : [], parentId: typeof value.parentId === 'string' ? value.parentId : '' };
      latest.current = next; setDraft(next);
    }).catch(() => {});
    return () => { cancelled = true; void flushRef.current().catch(() => {}); };
  }, [key]);
  useEffect(() => { if (actionReceipt?.uiState) { dirty.current = false; latest.current = actionReceipt.uiState; setDraft(actionReceipt.uiState); clearTimeout(timer.current); } }, [actionReceipt?.opId]);
  useEffect(() => registerUpdatePreparation(() => flushRef.current()), [key]);
  const update = (next: Draft) => { dirty.current = true; latest.current = next; setDraft(next); clearTimeout(timer.current); timer.current = setTimeout(() => void flushRef.current().catch(() => {}), 250); };
  const apply = async (undo = false) => {
    if (!host || streaming || busyRef.current || (!undo && (saved || undone))) return;
    busyRef.current = true; setBusy(true); setError('');
    try {
      const { receipt } = await api.applyUiAction({ messageId: host.messageId, cardId: spec.id, undo, ...(spec.type === 'plan' ? { items: draft.items } : spec.type === 'pages' ? { pageIds: draft.pageIds, parentId: draft.parentId, revisions: Object.fromEntries(host.pages.filter(p => draft.pageIds.includes(p.id)).map(p => [p.id, p.revision])) } : {}) });
      dirty.current = false; clearTimeout(timer.current); void offlineStore.remove(key).catch(() => {}); host.onReceipt(receipt);
    } catch (e) { setError(e instanceof Error ? e.message : '保存失败，请重试'); }
    finally { busyRef.current = false; setBusy(false); }
  };
  const field = 'notion-ui-field w-full rounded-lg border border-black/10 dark:border-white/15 bg-transparent px-2 py-1.5 text-[14px] outline-none focus:border-[#2383E2] disabled:opacity-70';
  return <section className="notion-generated-ui my-3 rounded-[14px] border border-black/[0.09] dark:border-white/[0.12] bg-white dark:bg-[#20201F] p-3.5" aria-label={spec.title}>
    <div className="flex items-center justify-between gap-2 mb-3"><h3 className="text-[14px] font-semibold min-w-0 break-words">{spec.title}</h3>{saved && <span className="shrink-0 text-[12px] text-[#2E7D52] dark:text-[#66C28F] inline-flex items-center gap-1"><Check size={13} />已保存</span>}</div>
    {spec.type === 'plan' && <div className="space-y-2.5">{draft.items.map((item, index) => <div key={item.id} className="notion-plan-row">
      <input aria-label={`任务 ${index + 1}`} maxLength={500} value={item.text} disabled={disabled} className={field} onChange={e => update({ ...draft, items: draft.items.map(i => i.id === item.id ? { ...i, text: e.target.value } : i) })} />
      <input type="date" aria-label={`任务 ${index + 1} 日期`} value={item.date ?? ''} disabled={disabled} className={field + ' min-w-0'} onChange={e => update({ ...draft, items: draft.items.map(i => i.id === item.id ? { ...i, date: e.target.value || undefined } : i) })} />
      <button type="button" disabled={disabled} aria-label={`移除任务 ${index + 1}`} className="notion-press text-[#9B9A97] disabled:opacity-30" onClick={() => update({ ...draft, items: draft.items.filter(i => i.id !== item.id) })}><X size={14} /></button>
    </div>)}</div>}
    {spec.type === 'pages' && <div>
      <div className="space-y-1">{spec.pageIds.map(id => { const page = host?.pages.find(p => p.id === id && !p.deletedAt); return <div key={id} className="min-h-10 flex items-center gap-2">
        <input type="checkbox" aria-label={`选择 ${page?.title || '页面不可用'}`} checked={draft.pageIds.includes(id)} disabled={disabled || !page} className="w-4 h-4 shrink-0 accent-[#2383E2]" onChange={e => update({ ...draft, pageIds: e.target.checked ? [...draft.pageIds, id] : draft.pageIds.filter(p => p !== id) })} />
        <button type="button" disabled={!page} onClick={() => host?.onOpenPage(id)} className="text-[14px] min-w-0 text-left flex-1 truncate disabled:opacity-40">{page?.title || '页面不可用'}</button><ExternalLink size={13} aria-hidden className="shrink-0 text-[#9B9A97]" />
      </div>; })}</div>
      {host && <label className="mt-3 block text-[12px] text-[#8E8C87]">移动到<select aria-label="目标页面" value={draft.parentId} disabled={disabled} className={field + ' mt-1'} onChange={e => update({ ...draft, parentId: e.target.value })}><option value="">工作区根目录</option>{host.pages.filter(p => !p.deletedAt && !draft.pageIds.includes(p.id)).map(p => <option key={p.id} value={p.id}>{p.title || '无标题'}</option>)}</select></label>}
    </div>}
    {spec.type === 'comparison' && <div className="notion-comparison-grid">{spec.columns.map((column, i) => <details open key={i} className="min-w-0 rounded-xl border border-black/[0.06] dark:border-white/10 px-3 py-2.5"><summary className="list-none cursor-pointer flex items-center justify-between gap-2 text-[14px] font-medium">{column.title}<ChevronDown size={14} className="shrink-0 text-[#9B9A97]" /></summary><ul className="mt-2 space-y-2 text-[13.5px] leading-relaxed text-[#787774] dark:text-[#ABA9A4]">{column.points.map((point, j) => <li key={j} className="break-words">{point}</li>)}</ul></details>)}</div>}
    {host && <div className="mt-3 flex flex-wrap items-center gap-2">
      {undone ? <span className="text-[12px] text-[#8E8C87]">已撤销</span> : saved ? saved.pageId ? <button type="button" className="text-[13px] text-[#2383E2] min-h-9" onClick={() => host.onOpenPage(saved.pageId!)}>查看笔记</button> : <span className="text-[12px] text-[#8E8C87]">已完成整理</span> : <button type="button" onClick={() => void apply()} disabled={disabled || (spec.type === 'pages' && !draft.pageIds.length) || (spec.type === 'plan' && (!draft.items.length || draft.items.some(i => !i.text.trim())))} className="notion-press min-h-9 rounded-lg px-3 text-[13px] font-medium bg-[#2383E2] text-white disabled:opacity-40">{busy ? '保存中…' : spec.type === 'pages' ? '移动所选页面' : '保存为笔记'}</button>}
      {saved?.reversible && <button type="button" disabled={busy || streaming} onClick={() => void apply(true)} className="notion-press min-h-9 px-2 text-[13px] text-[#8E8C87]">撤销</button>}
      {spec.type === 'plan' && !saved && !undone && <span className="text-[11.5px] text-[#9B9A97]">未保存的修改仅保留在本机</span>}
    </div>}
    {error && <p role="alert" className="mt-2 text-[12px] text-amber-700 dark:text-amber-300">{error}</p>}
  </section>;
}
