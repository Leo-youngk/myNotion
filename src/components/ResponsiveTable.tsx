import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Copy } from 'lucide-react';
import { tableRowsToTsv } from '../lib/markdownEnhance';
const PAGE_SIZE = 10;
type NodeProps = { children?: React.ReactNode; node?: { tagName?: string } };
const tagged = (node: React.ReactNode, tag: string): node is React.ReactElement<NodeProps> => React.isValidElement<NodeProps>(node) && (node.type === tag || node.props.node?.tagName === tag);
const plain = (node: React.ReactNode): string => typeof node === 'string' || typeof node === 'number' ? String(node) : Array.isArray(node) ? node.map(plain).join('') : React.isValidElement<NodeProps>(node) ? plain(node.props.children) : '';
export function ResponsiveTable({ children }: { children: React.ReactNode }) {
  const [page, setPage] = useState(0); const [copied, setCopied] = useState(false);
  const scroll = useRef<HTMLDivElement>(null); const table = useRef<HTMLTableElement>(null); const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [edges, setEdges] = useState({ left: false, right: false });
  const parts = useMemo(() => React.Children.toArray(children), [children]);
  const body = parts.find(n => tagged(n, 'tbody')) as React.ReactElement<NodeProps> | undefined;
  const rows = useMemo(() => body ? React.Children.toArray(body.props.children).filter(n => tagged(n, 'tr')) : [], [body]);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE)); const current = Math.min(page, pages - 1);
  const visible = parts.map(n => n === body && body ? React.cloneElement(body, {}, rows.slice(current * PAGE_SIZE, (current + 1) * PAGE_SIZE)) : n);
  useEffect(() => {
    const el = scroll.current; if (!el) return;
    let frame: number | null = null;
    const measure = () => { frame = null; const next = { left: el.scrollLeft > 1, right: el.scrollWidth - el.clientWidth - el.scrollLeft > 1 }; setEdges(prev => prev.left === next.left && prev.right === next.right ? prev : next); };
    const schedule = () => { if (frame === null) frame = requestAnimationFrame(measure); };
    measure(); const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null; observer?.observe(el); if (table.current) observer?.observe(table.current);
    el.addEventListener('scroll', schedule, { passive: true });
    return () => { el.removeEventListener('scroll', schedule); observer?.disconnect(); if (frame !== null) cancelAnimationFrame(frame); clearTimeout(timer.current); };
  }, []);
  const shift = (direction: number) => { const el = scroll.current; if (!el) return; const positions = Array.from(el.querySelectorAll('thead th')).map(th => th.getBoundingClientRect().left - el.getBoundingClientRect().left + el.scrollLeft); const target = direction > 0 ? positions.find(x => x > el.scrollLeft + 2) ?? el.scrollWidth : positions.filter(x => x < el.scrollLeft - 2).at(-1) ?? 0; el.scrollTo({ left: Math.max(0, target), behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' }); };
  const copy = async () => {
    const allRows = parts.flatMap(n => tagged(n, 'thead') || tagged(n, 'tbody') ? React.Children.toArray(n.props.children) : []).filter(n => tagged(n, 'tr')) as React.ReactElement<NodeProps>[];
    const cells = allRows.map(row => React.Children.toArray(row.props.children).filter(n => tagged(n, 'td') || tagged(n, 'th')).map(plain));
    try { await navigator.clipboard.writeText(tableRowsToTsv(cells)); setCopied(true); clearTimeout(timer.current); timer.current = setTimeout(() => setCopied(false), 1800); } catch { /* Clipboard permissions may be unavailable. */ }
  };
  const btn = 'notion-press w-7 h-7 rounded-md inline-flex items-center justify-center disabled:opacity-25 hover:bg-black/[0.04] dark:hover:bg-white/[0.06]';
  return <div className="notion-table-card notion-responsive-table my-3 rounded-[11px] border border-black/[0.08] dark:border-white/[0.09] bg-white dark:bg-[#1E1E1D] overflow-hidden">
    <div className="flex items-center justify-between gap-2 px-2.5 py-1 border-b border-black/[0.055] dark:border-white/[0.065] text-[12px] text-[#787774] dark:text-[#9B9A97]">
      <span>数据表格</span><div className="flex items-center gap-0.5"><button type="button" className={btn} disabled={!edges.left} aria-label="表格向左一列" onClick={() => shift(-1)}><ChevronLeft size={14} /></button><button type="button" className={btn} disabled={!edges.right} aria-label="表格向右一列" onClick={() => shift(1)}><ChevronRight size={14} /></button><button type="button" className="notion-press h-7 px-2 inline-flex items-center gap-1 rounded-md" onClick={() => void copy()} aria-label="复制完整表格">{copied ? <Check size={13} /> : <Copy size={13} />}{copied ? '已复制' : '复制'}</button></div>
    </div>
    <div className={`notion-table-scroll ${edges.left ? 'notion-table-more-left' : ''} ${edges.right ? 'notion-table-more-right' : ''}`} ref={scroll} tabIndex={0} aria-label="表格内容，可左右滚动"><table ref={table} className="notion-md-table w-full border-collapse text-[14px] leading-[1.55] tabular-nums">{visible}</table></div>
    <div className="min-h-8 px-2.5 flex items-center justify-between gap-2 border-t border-black/[0.055] dark:border-white/[0.065] text-[11.5px] text-[#9B9A97]"><span>{rows.length} 行</span><div className="flex items-center gap-1"><button type="button" className={btn} disabled={current === 0} aria-label="表格上一页" onClick={() => setPage(current - 1)}><ChevronLeft size={13} /></button><span className="tabular-nums">{current + 1} / {pages}</span><button type="button" className={btn} disabled={current >= pages - 1} aria-label="表格下一页" onClick={() => setPage(current + 1)}><ChevronRight size={13} /></button></div></div>
  </div>;
}
