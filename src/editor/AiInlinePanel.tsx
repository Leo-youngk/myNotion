import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { TextSelection } from '@tiptap/pm/state';
import { motion } from 'motion/react';
import {
  ArrowDownToLine,
  ArrowUp,
  Check,
  CornerDownLeft,
  FileText,
  Pilcrow,
  Plus,
  RefreshCw,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { streamInlineAi } from '../lib/aiStream';
import { NOTION_SPRINGS } from '../lib/motion';
import { NotionAiAvatar } from '../components/NotionIcons';
import { EDIT_ACTIONS, WRITE_ACTIONS, type AiAction } from './aiActions';
import { markdownToInline } from './convert';

// The markdown renderer (and its parser stack) loads only when an inline result is first shown.
const Markdown = lazy(() => import('../components/Markdown').then((module) => ({ default: module.Markdown })));
import type { NotionEditor } from './schema';

export type AiTarget =
  | { kind: 'inline'; blockId: string; from: number; to: number; text: string }
  | { kind: 'blocks'; blockIds: string[]; text: string }
  | { kind: 'cursor'; blockId: string; replaceEmpty: boolean };

export interface AiSession {
  id: number;
  mode: 'edit' | 'write';
  target: AiTarget;
  /** Vertical offset (px) inside the editor wrapper where the panel should appear on desktop. */
  top: number;
  before: string;
  after: string;
  /** Short snippet of the focused block/selection shown as a removable context chip (Video 01:26-01:35) */
  blockSnippet?: string;
  /** Optional immediate prompt (e.g. from "文字整理" button) */
  autoPrompt?: string;
}

interface AiInlinePanelProps {
  session: AiSession;
  editor: NotionEditor;
  pageTitle: string;
  sessionKey: string;
  isMobile: boolean;
  portalContainer?: HTMLElement | null;
  onClose: () => void;
  onApplied: (message: string) => void;
}

type Phase = 'prompt' | 'streaming' | 'result' | 'error';

interface MenuItem {
  key: string;
  label: string;
  icon: React.ReactNode;
  hint?: string;
  run: () => void;
  danger?: boolean;
}

function targetStillMatches(editor: NotionEditor, target: AiTarget): boolean {
  if (target.kind === 'cursor') return Boolean(editor.getBlock(target.blockId));
  if (target.kind === 'blocks') {
    const blocks = target.blockIds.map((id) => editor.getBlock(id));
    return blocks.every(Boolean) && editor.blocksToMarkdownLossy(blocks.filter((block) => block !== undefined)) === target.text;
  }
  const { doc } = editor.prosemirrorView.state;
  if (target.to > doc.content.size || !editor.getBlock(target.blockId)) return false;
  const from = doc.resolve(target.from);
  const ancestors = Array.from({ length: from.depth + 1 }, (_, depth) => from.node(depth).attrs.id).filter(Boolean);
  return (!ancestors.length || ancestors.includes(target.blockId)) && doc.textBetween(target.from, target.to, '\n') === target.text;
}

function applyResult(editor: NotionEditor, target: AiTarget, text: string, mode: 'replace' | 'below'): boolean {
  const md = text.trim();
  if (!md || !targetStillMatches(editor, target)) return false;
  if (target.kind === 'inline' && mode === 'replace') {
    editor.transact((transaction) => {
      transaction.setSelection(TextSelection.create(transaction.doc, target.from, target.to));
      editor.insertInlineContent(markdownToInline(md.replace(/\s*\n+\s*/g, ' ')) as never);
    });
    return true;
  }
  const blocks = editor.tryParseMarkdownToBlocks(md);
  if (blocks.length === 0) return false;
  editor.transact(() => {
    if (target.kind === 'inline') {
      editor.insertBlocks(blocks, target.blockId, 'after');
    } else if (target.kind === 'blocks') {
      if (mode === 'replace') editor.replaceBlocks(target.blockIds, blocks);
      else editor.insertBlocks(blocks, target.blockIds[target.blockIds.length - 1], 'after');
    } else if (target.replaceEmpty) {
      editor.replaceBlocks([target.blockId], blocks);
    } else {
      editor.insertBlocks(blocks, target.blockId, 'after');
    }
  });
  return true;
}

function deleteSelected(editor: NotionEditor, target: AiTarget): boolean {
  if (target.kind === 'cursor' || !targetStillMatches(editor, target)) return false;
  editor.transact((transaction) => {
    if (target.kind === 'inline') transaction.deleteRange(target.from, target.to);
    else editor.removeBlocks(target.blockIds);
  });
  return true;
}

/**
 * Native Notion Inline AI Composer Card (Video 01:26-01:38).
 * Floats cleanly above the mobile keyboard with removable page + paragraph context chips
 * while keeping the page above scrollable.
 */
export const AiInlinePanel: React.FC<AiInlinePanelProps> = ({
  session,
  editor,
  pageTitle,
  sessionKey,
  isMobile,
  portalContainer,
  onClose,
  onApplied,
}) => {
  const [phase, setPhase] = useState<Phase>('prompt');
  const [input, setInput] = useState('');
  const [result, setResult] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [prefer, setPrefer] = useState<'replace' | 'below'>('replace');
  const [includePageChip, setIncludePageChip] = useState(true);
  const [includeBlockChip, setIncludeBlockChip] = useState(Boolean(session.blockSnippet));
  const [showPresetsOnMobile, setShowPresetsOnMobile] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<(() => void) | null>(null);
  const instructionRef = useRef('');
  const historyRef = useRef<{ role: 'user' | 'assistant'; content: string }[]>([]);
  const pendingTextRef = useRef('');
  const rafRef = useRef<number | null>(null);
  const startedAtRef = useRef(0);
  const autoRanRef = useRef(false);

  const isEdit = session.mode === 'edit';
  const inlineOnly = session.target.kind === 'inline';
  const selectionText = session.target.kind === 'cursor' ? '' : session.target.text;

  const cancelPendingRaf = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  };

  const run = useCallback(
    (instruction: string, history: { role: 'user' | 'assistant'; content: string }[]) => {
      abortRef.current?.();
      cancelPendingRaf();
      instructionRef.current = instruction;
      historyRef.current = history;
      setPhase('streaming');
      setError(null);
      setResult('');
      setActiveIndex(0);
      pendingTextRef.current = '';
      startedAtRef.current = performance.now();
      const effectiveSelection = isEdit
        ? selectionText
        : includeBlockChip
          ? session.blockSnippet || undefined
          : undefined;
      abortRef.current = streamInlineAi(
        {
          mode: session.mode,
          instruction,
          selection: effectiveSelection || undefined,
          inlineOnly,
          pageTitle: includePageChip ? pageTitle : '',
          before: includePageChip ? session.before : '',
          after: includePageChip ? session.after : '',
          history,
          sessionId: `inline-${sessionKey}`,
        },
        {
          onDelta: (_d, full) => {
            pendingTextRef.current = full;
            if (rafRef.current === null) {
              rafRef.current = requestAnimationFrame(() => {
                rafRef.current = null;
                setResult(pendingTextRef.current);
              });
            }
          },
          onDone: (finalText) => {
            cancelPendingRaf();
            setElapsedMs(performance.now() - startedAtRef.current);
            setResult(finalText);
            const direct = /^(?:请)?(?:帮我)?直接(?:把|将)?/.test(instruction.trim());
            if (direct && finalText.trim() && applyResult(editor, session.target, finalText, /插入|追加|下方/.test(instruction) ? 'below' : 'replace')) {
              onApplied('已应用到页面');
              onClose();
              return;
            }
            setPhase(finalText.trim() ? 'result' : 'error');
            if (!finalText.trim()) setError('AI 没有返回内容，请换个说法重试');
            abortRef.current = null;
            requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
          },
          onError: (msg) => {
            cancelPendingRaf();
            if (pendingTextRef.current) setResult(pendingTextRef.current);
            setError(msg);
            setPhase('error');
            abortRef.current = null;
          },
        }
      );
    },
    [session, isEdit, selectionText, inlineOnly, pageTitle, sessionKey, includePageChip, includeBlockChip, editor, onApplied, onClose]
  );

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
    if (!isMobile) {
      requestAnimationFrame(() => panelRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    }
    if (session.autoPrompt && !autoRanRef.current) {
      autoRanRef.current = true;
      run(session.autoPrompt, []);
    }
    return () => {
      abortRef.current?.();
      cancelPendingRaf();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const startAction = (action: AiAction) => {
    setShowPresetsOnMobile(false);
    if (action.needsInput) {
      setInput(action.label);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      });
      return;
    }
    setPrefer(action.insertBelow ? 'below' : 'replace');
    setInput('');
    run(action.prompt, []);
  };

  const submitInput = () => {
    if (phase === 'streaming') return;
    const text = input.trim();
    if (!text) return;
    if (isEdit && /^(?:请)?(?:帮我)?(?:直接)?(?:删除|删掉|移除)[这该当所选]/.test(text)) {
      if (deleteSelected(editor, session.target)) {
        onApplied('已删除所选内容');
        onClose();
      } else {
        setError('选区已变化，请重新选择要删除的内容。');
        setPhase('error');
      }
      return;
    }
    setShowPresetsOnMobile(false);
    if (phase === 'result' && result) {
      setInput('');
      run(instructionRef.current, [...historyRef.current, { role: 'assistant', content: result }, { role: 'user', content: text }]);
      return;
    }
    const prefill = WRITE_ACTIONS.find((a) => a.needsInput && text.startsWith(a.label));
    const instruction = prefill ? `${prefill.prompt}${text.slice(prefill.label.length).trim()}` : text;
    setPrefer('replace');
    setInput('');
    run(instruction, []);
  };

  const stop = () => {
    abortRef.current?.();
    abortRef.current = null;
    cancelPendingRaf();
    setResult(pendingTextRef.current);
    setPhase(pendingTextRef.current.trim() ? 'result' : 'prompt');
  };

  const accept = (mode: 'replace' | 'below') => {
    const ok = applyResult(editor, session.target, result, mode);
    if (ok) {
      onApplied(mode === 'replace' && isEdit ? '已替换选区' : '已插入 AI 内容');
      onClose();
    } else {
      setError('选区已变化，请重新选择后应用。');
      setPhase('error');
    }
  };

  const retry = () => run(instructionRef.current, [...historyRef.current, { role: 'assistant', content: result }]);

  const suggestions = useMemo(() => {
    const base = isEdit ? EDIT_ACTIONS : WRITE_ACTIONS;
    const q = input.trim().toLowerCase();
    if (!q) return base;
    return base.filter((a) => a.label.toLowerCase().includes(q) || a.group.includes(q));
  }, [isEdit, input]);

  const menu: MenuItem[] = useMemo(() => {
    if (phase === 'result') {
      const items: MenuItem[] = [];
      const primaryBelow = !isEdit || prefer === 'below';
      if (isEdit) {
        const replaceItem: MenuItem = { key: 'replace', label: '替换选区', icon: <Check className="w-4 h-4" />, hint: '↵', run: () => accept('replace') };
        const belowItem: MenuItem = { key: 'below', label: '插入到下方', icon: <ArrowDownToLine className="w-4 h-4" />, run: () => accept('below') };
        items.push(...(primaryBelow ? [{ ...belowItem, hint: '↵' }, { ...replaceItem, hint: undefined }] : [replaceItem, belowItem]));
      } else {
        items.push({ key: 'insert', label: '完成并插入', icon: <Check className="w-4 h-4" />, hint: '↵', run: () => accept('replace') });
      }
      items.push({ key: 'retry', label: '重试', icon: <RefreshCw className="w-4 h-4" />, run: retry });
      items.push({ key: 'discard', label: '丢弃', icon: <Trash2 className="w-4 h-4" />, run: onClose, danger: true });
      return items;
    }
    if (phase === 'prompt') {
      return suggestions.map((a) => ({
        key: a.id,
        label: a.label,
        icon: <span className="w-4 text-center">{a.icon}</span>,
        run: () => startAction(a),
      }));
    }
    return [];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, suggestions, isEdit, prefer, result]);

  useEffect(() => {
    setActiveIndex(0);
  }, [phase, input]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // IME-safe Enter check (including Safari keyCode === 229 fallback)
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (phase === 'streaming') stop();
      else onClose();
      return;
    }
    if (phase === 'streaming') return;
    if (e.key === 'ArrowDown' && menu.length > 0) {
      e.preventDefault();
      setActiveIndex((i) => (i + 1) % menu.length);
      return;
    }
    if (e.key === 'ArrowUp' && menu.length > 0) {
      e.preventDefault();
      setActiveIndex((i) => (i - 1 + menu.length) % menu.length);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (input.trim() && !(phase === 'prompt' && input.trim() && suggestions.length > 0 && activeIndex > 0)) {
        submitInput();
      } else if (menu[activeIndex]) {
        menu[activeIndex].run();
      }
    }
  };

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (phase !== 'prompt' && phase !== 'error') return;
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [phase, onClose]);

  const groups = useMemo(() => {
    if (phase !== 'prompt') return null;
    const out: { group: string; items: { item: MenuItem; index: number }[] }[] = [];
    menu.forEach((item, index) => {
      const g = suggestions[index]?.group || '';
      let bucket = out.find((x) => x.group === g);
      if (!bucket) {
        bucket = { group: g, items: [] };
        out.push(bucket);
      }
      bucket.items.push({ item, index });
    });
    return out;
  }, [phase, menu, suggestions]);

  const placeholder =
    phase === 'streaming'
      ? '正在思考并生成…'
      : phase === 'result'
        ? '告诉 AI 接下来怎么改…'
        : '万事问 AI';

  const renderItem = (item: MenuItem, index: number) => (
    <button
      key={item.key}
      type="button"
      onMouseDown={(e) => e.preventDefault()}
      onMouseEnter={() => setActiveIndex(index)}
      onClick={item.run}
      className={`w-full h-9 px-2.5 rounded-lg flex items-center gap-2.5 text-left text-[14px] transition-colors ${
        index === activeIndex ? 'bg-black/[0.05] dark:bg-white/[0.08]' : ''
      } ${item.danger ? 'text-[#EB5757]' : 'text-[#191919] dark:text-[#EBEBEB]'}`}
    >
      <span className={`shrink-0 flex items-center justify-center ${item.danger ? '' : 'text-[#787774] dark:text-[#9B9A97]'}`}>
        {item.icon}
      </span>
      <span className="flex-1 truncate">{item.label}</span>
      {item.hint && index === activeIndex && (
        <CornerDownLeft className="w-3.5 h-3.5 text-[#9B9A97]" aria-hidden="true" />
      )}
    </button>
  );

  const showMenu = menu.length > 0 && (!isMobile || phase === 'result' || showPresetsOnMobile || Boolean(input.trim()));
  const rootTarget = isMobile
    ? portalContainer || (typeof document !== 'undefined' ? document.getElementById('root') || document.body : null)
    : null;

  const panel = (
    <motion.div
      ref={panelRef}
      data-glass-skip=""
      data-mobile-sheet={isMobile ? '' : undefined}
      initial={{ opacity: 0, y: 12, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={NOTION_SPRINGS.actionSheet}
      className={`notion-ai-panel ${
        isMobile
          ? 'absolute inset-x-0 bottom-0 z-[170] px-2.5 pt-2.5 rounded-t-[22px] bg-white/97 dark:bg-[#232321]/97 backdrop-blur-2xl border-t border-black/[0.08] dark:border-white/[0.09] shadow-[0_-8px_36px_rgba(0,0,0,0.14)] max-h-[64%] flex flex-col'
          : 'absolute left-0 right-0 z-40'
      }`}
      style={
        isMobile
          ? { paddingBottom: 'var(--dock-bottom)' }
          : { top: session.top }
      }
      onMouseDown={(e) => e.stopPropagation()}
    >
      {/* Mobile header: plain "AI" label (not a control) + close button */}
      {isMobile && (
        <div className="flex items-center justify-between px-1 pb-2">
          <div className="inline-flex items-center gap-1.5 h-8 px-1 text-[14px] font-medium text-[#191919] dark:text-[#EBEBEB] select-none">
            <NotionAiAvatar size={19} mood={phase === 'streaming' ? 'writing' : 'idle'} />
            <span>AI</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭 AI 浮层"
            className="w-8 h-8 rounded-full bg-[#F4F4F3] dark:bg-[#2E2E2C] flex items-center justify-center text-[#787774] dark:text-[#ABA9A4]"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Streaming / result / partial-error preview */}
      {(phase === 'streaming' || phase === 'result' || (phase === 'error' && Boolean(result.trim()))) && (
        <div className="notion-ai-preview mb-2 rounded-2xl border border-black/[0.08] dark:border-white/[0.09] bg-white dark:bg-[#262624] shadow-[0_6px_24px_rgba(15,15,15,0.08)] px-3.5 py-2.5 max-h-[calc(var(--viewport-height)*0.34)] overflow-y-auto">
          {result ? (
            inlineOnly ? (
              <p className="text-[15.5px] leading-[1.6] whitespace-pre-wrap">{result}</p>
            ) : (
              <Suspense fallback={<div className="text-[15px] whitespace-pre-wrap">{result}</div>}>
                <Markdown text={result} className="text-[15px]" />
              </Suspense>
            )
          ) : (
            <span className="notion-shimmer-text text-[14px]">正在思考…</span>
          )}
          {phase === 'streaming' && result && <span className="notion-stream-caret" aria-hidden="true" />}
        </div>
      )}

      {/* Composer Card with Context Chips (Video 01:26-01:38) */}
      <div className="rounded-[18px] border border-black/[0.09] dark:border-white/[0.10] bg-white dark:bg-[#262624] shadow-[0_4px_20px_rgba(15,15,15,0.08)] overflow-hidden">
        {/* Removable Context Chips: Page + Current Paragraph */}
        {(includePageChip || (includeBlockChip && session.blockSnippet)) && (
          <div className="flex items-center gap-1.5 px-3 pt-2.5 pb-0.5 overflow-x-auto no-scrollbar">
            {includePageChip && (
              <span className="shrink-0 inline-flex items-center gap-1 max-w-[156px] h-7 px-2 rounded-lg bg-[#F4F4F3] dark:bg-[#323230] text-[12.5px] text-[#37352F] dark:text-[#E3E3E0]">
                <FileText className="w-3 h-3 shrink-0 text-[#8F8E8A]" />
                <span className="truncate">{pageTitle || '无标题'}</span>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setIncludePageChip(false)}
                  aria-label="移除页面上下文"
                  className="text-[#8F8E8A] hover:text-inherit ml-0.5"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            )}
            {includeBlockChip && session.blockSnippet && (
              <span className="shrink-0 inline-flex items-center gap-1 max-w-[170px] h-7 px-2 rounded-lg bg-[#F4F4F3] dark:bg-[#323230] text-[12.5px] text-[#37352F] dark:text-[#E3E3E0]">
                <Pilcrow className="w-3 h-3 shrink-0 text-[#8F8E8A]" />
                <span className="truncate">{session.blockSnippet}</span>
                {!isEdit && (
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setIncludeBlockChip(false)}
                    aria-label="移除段落上下文"
                    className="text-[#8F8E8A] hover:text-inherit ml-0.5"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </span>
            )}
          </div>
        )}

        {/* Input Row — keep input mounted during streaming so Escape & iOS keyboard stay alive */}
        <div className="flex items-center gap-2 px-3 py-2.5">
          {!isMobile && (
            <NotionAiAvatar size={22} mood={phase === 'streaming' ? 'writing' : 'idle'} className="shrink-0" />
          )}
          <div className="relative flex-1 min-w-0 flex items-center">
            {phase === 'streaming' && (
              <span className="pointer-events-none absolute inset-0 flex items-center notion-shimmer-text text-[15px] font-medium">
                正在思考并生成…
              </span>
            )}
            <input
              ref={inputRef}
              value={phase === 'streaming' ? '' : input}
              readOnly={phase === 'streaming'}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={phase === 'streaming' ? '' : placeholder}
              aria-label="AI 指令"
              className={`w-full min-w-0 bg-transparent text-[16px] text-[#191919] dark:text-[#EBEBEB] placeholder:text-[#9B9A97] focus:outline-none ${
                phase === 'streaming' ? 'opacity-0 caret-transparent' : ''
              }`}
            />
          </div>
        </div>

        {/* Bottom Controls Row: [ + 指令 ] … [ send / stop ] */}
        <div className="flex items-center justify-between px-2.5 pb-2 pt-0.5">
          <div className="flex items-center gap-1">
            {isMobile && phase === 'prompt' && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setShowPresetsOnMobile((v) => !v)}
                aria-label="快捷写作指令"
                className={`h-7 px-2 rounded-full inline-flex items-center gap-1 text-[12.5px] transition-colors ${
                  showPresetsOnMobile
                    ? 'bg-black/[0.08] dark:bg-white/[0.12] text-[#191919] dark:text-[#EBEBEB]'
                    : 'text-[#787774] dark:text-[#9B9A97] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]'
                }`}
              >
                <Plus className="w-4 h-4" />
                <span>指令</span>
              </button>
            )}
            {phase === 'result' && elapsedMs > 0 && (
              <span className="px-1.5 text-[12px] text-[#9B9A97] tabular-nums">
                耗时 {(elapsedMs / 1000).toFixed(1)}s
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            {phase === 'streaming' ? (
              <button
                type="button"
                onClick={stop}
                aria-label="停止生成"
                className="shrink-0 w-7 h-7 rounded-full bg-[#191919] dark:bg-[#EBEBEB] text-white dark:text-[#191919] flex items-center justify-center"
              >
                <Square className="w-3 h-3 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={submitInput}
                disabled={!input.trim()}
                aria-label="发送 AI 指令"
                className="shrink-0 w-7 h-7 rounded-full bg-[#2383E2] text-white disabled:bg-black/[0.09] dark:disabled:bg-white/[0.10] disabled:text-[#9B9A97] flex items-center justify-center transition-colors"
              >
                <ArrowUp className="w-4 h-4" strokeWidth={2.4} />
              </button>
            )}
          </div>
        </div>

        {error && phase === 'error' && (
          <div className="mx-3 mb-2.5 px-3 py-2 rounded-lg bg-[#EB5757]/10 text-[#EB5757] text-[13px] flex items-center justify-between gap-2">
            <span className="min-w-0 break-words">{error}</span>
            <div className="shrink-0 flex items-center gap-2">
              {result.trim() && (
                <button
                  type="button"
                  onClick={() => accept(isEdit ? prefer : 'replace')}
                  className="font-medium text-[#191919] dark:text-[#EBEBEB] hover:underline"
                >
                  插入已生成
                </button>
              )}
              <button
                type="button"
                onClick={() => run(instructionRef.current || input || '继续写作', historyRef.current)}
                className="font-medium hover:underline"
              >
                重试
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Action Menu / Presets */}
      {showMenu && (
        <div className="mt-1.5 w-full sm:w-[300px] rounded-2xl border border-black/[0.08] dark:border-white/[0.09] bg-white dark:bg-[#252524] shadow-[0_8px_30px_rgba(15,15,15,0.12)] p-1 max-h-[220px] overflow-y-auto">
          {groups
            ? groups.map((g) => (
                <div key={g.group || 'default'} className="pb-1">
                  {g.group && <div className="px-2.5 pt-1.5 pb-1 text-[12px] font-medium text-[#9B9A97]">{g.group}</div>}
                  {g.items.map(({ item, index }) => renderItem(item, index))}
                </div>
              ))
            : menu.map((item, index) => renderItem(item, index))}
        </div>
      )}
    </motion.div>
  );

  return rootTarget ? createPortal(panel, rootTarget) : panel;
};
