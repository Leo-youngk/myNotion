import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowUp,
  Bold,
  CheckSquare,
  Code,
  Heading1,
  Heading2,
  Heading3,
  IndentDecrease,
  IndentIncrease,
  Italic,
  Keyboard,
  List,
  ListOrdered,
  MessageSquareQuote,
  Minus,
  Plus,
  Quote,
  Sparkles,
  Strikethrough,
  Table2,
  Type,
  Underline,
  Wand2,
} from 'lucide-react';
import { NotionAiAvatar } from '../components/NotionIcons';
import type { NotionEditor } from './schema';

interface MobileEditorToolbarProps {
  editor: NotionEditor;
  portalContainer?: HTMLElement | null;
  onOpenAi: (initialPrompt?: string) => void;
  onCreateSubpage: () => void;
  onDismissKeyboard: () => void;
  /** Height of the bar while it is mounted (0 when it goes away), so the editor can keep the caret above it. */
  onHeightChange?: (height: number) => void;
}

type TrayMode = 'none' | 'insert' | 'style';

/**
 * Native Notion iOS 2-row Mobile Editing Keyboard Accessory Bar (Video 01:19-01:25, 01:39-01:40).
 * Sits cleanly above the visible viewport edge without stealing focus from the editor.
 */
export const MobileEditorToolbar: React.FC<MobileEditorToolbarProps> = ({
  editor,
  portalContainer,
  onOpenAi,
  onCreateSubpage,
  onDismissKeyboard,
  onHeightChange,
}) => {
  const [tray, setTray] = useState<TrayMode>('none');
  const barRef = useRef<HTMLDivElement | null>(null);
  const heightReporter = useRef(onHeightChange);
  heightReporter.current = onHeightChange;

  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const report = () => heightReporter.current?.(bar.getBoundingClientRect().height);
    report();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(report);
    observer?.observe(bar);
    return () => {
      observer?.disconnect();
      heightReporter.current?.(0);
    };
  }, []);
  const [hasSelection, setHasSelection] = useState(false);

  useEffect(() => {
    const read = () => {
      try {
        const sel = editor.prosemirrorView?.state.selection;
        setHasSelection(Boolean(sel && !sel.empty && editor.prosemirrorView.state.doc.textBetween(sel.from, sel.to, ' ').trim()));
      } catch {
        setHasSelection(false);
      }
    };
    read();
    return editor.onSelectionChange(read);
  }, [editor]);

  const keepFocus = (e: React.SyntheticEvent) => {
    e.preventDefault();
  };

  const applyBlockType = (type: string, props?: Record<string, unknown>) => {
    try {
      const cur = editor.getTextCursorPosition().block;
      editor.updateBlock(cur, { type, props } as never);
    } catch {
      // ignore if cursor unavailable
    }
    setTray('none');
  };

  const insertBlockBelow = (type: string, props?: Record<string, unknown>) => {
    try {
      const cur = editor.getTextCursorPosition().block;
      const isEmptyPara =
        cur.type === 'paragraph' && Array.isArray(cur.content) && cur.content.length === 0;
      if (isEmptyPara && type !== 'table') {
        editor.updateBlock(cur, { type, props } as never);
        if (type === 'divider') {
          const trailing = editor.insertBlocks([{ type: 'paragraph' } as never], cur, 'after');
          if (trailing[0]) editor.setTextCursorPosition(trailing[0], 'start');
        }
      } else {
        const blockSpec =
          type === 'table'
            ? {
                type: 'table',
                content: {
                  type: 'tableContent',
                  rows: [
                    { cells: ['列 1', '列 2'] },
                    { cells: ['', ''] },
                  ],
                },
              }
            : { type, props };
        const toInsert = type === 'divider' ? [blockSpec as never, { type: 'paragraph' } as never] : [blockSpec as never];
        const inserted = editor.insertBlocks(toInsert, cur, 'after');
        const focusTarget = type === 'divider' ? inserted[1] || inserted[0] : inserted[0];
        if (focusTarget) editor.setTextCursorPosition(focusTarget, 'start');
      }
      editor.focus();
    } catch {
      // ignore
    }
    setTray('none');
  };

  const toggleStyle = (style: 'bold' | 'italic' | 'underline' | 'strike' | 'code') => {
    try {
      editor.toggleStyles({ [style]: true } as never);
    } catch {
      // ignore
    }
  };

  const rootTarget = portalContainer || (typeof document !== 'undefined' ? document.getElementById('root') || document.body : null);
  const bar = (
    <div
      ref={barRef}
      data-mobile-editor-toolbar=""
      data-glass-skip=""
      className="absolute inset-x-0 bottom-0 z-[150] bg-[#F7F7F5]/96 dark:bg-[#232321]/96 backdrop-blur-md border-t border-black/[0.08] dark:border-white/[0.09] shadow-[0_-4px_20px_rgba(0,0,0,0.06)]"
      style={{ paddingBottom: 'max(0px, calc(var(--safe-bottom) - 18px))' }}
      onMouseDown={keepFocus}
    >
      {/* Optional compact sub-tray for '+' (Insert) or 'Aa' (Turn into) */}
      {tray !== 'none' && (
        <div className="px-2.5 py-2 border-b border-black/[0.06] dark:border-white/[0.07] flex items-center gap-1.5 overflow-x-auto no-scrollbar">
          {tray === 'style' ? (
            <>
              {[
                { label: '正文', icon: <Type className="w-3.5 h-3.5" />, run: () => applyBlockType('paragraph') },
                { label: '标题 1', icon: <Heading1 className="w-3.5 h-3.5" />, run: () => applyBlockType('heading', { level: 1 }) },
                { label: '标题 2', icon: <Heading2 className="w-3.5 h-3.5" />, run: () => applyBlockType('heading', { level: 2 }) },
                { label: '标题 3', icon: <Heading3 className="w-3.5 h-3.5" />, run: () => applyBlockType('heading', { level: 3 }) },
                { label: '待办', icon: <CheckSquare className="w-3.5 h-3.5" />, run: () => applyBlockType('checkListItem') },
                { label: '无序列表', icon: <List className="w-3.5 h-3.5" />, run: () => applyBlockType('bulletListItem') },
                { label: '有序列表', icon: <ListOrdered className="w-3.5 h-3.5" />, run: () => applyBlockType('numberedListItem') },
                { label: '引用', icon: <Quote className="w-3.5 h-3.5" />, run: () => applyBlockType('quote') },
                { label: '提示块', icon: <MessageSquareQuote className="w-3.5 h-3.5" />, run: () => applyBlockType('callout') },
              ].map((it) => (
                <button
                  key={it.label}
                  type="button"
                  onMouseDown={keepFocus}
                  onClick={it.run}
                  className="shrink-0 h-8 px-2.5 rounded-lg bg-white dark:bg-[#2E2E2C] border border-black/[0.07] dark:border-white/[0.08] flex items-center gap-1.5 text-[13px] text-[#191919] dark:text-[#EBEBEB] active:scale-95 transition-transform"
                >
                  {it.icon}
                  <span>{it.label}</span>
                </button>
              ))}
            </>
          ) : (
            <>
              {[
                { label: '待办事项', icon: <CheckSquare className="w-3.5 h-3.5" />, run: () => insertBlockBelow('checkListItem') },
                { label: '标题 1', icon: <Heading1 className="w-3.5 h-3.5" />, run: () => insertBlockBelow('heading', { level: 1 }) },
                { label: '标题 2', icon: <Heading2 className="w-3.5 h-3.5" />, run: () => insertBlockBelow('heading', { level: 2 }) },
                { label: '项目列表', icon: <List className="w-3.5 h-3.5" />, run: () => insertBlockBelow('bulletListItem') },
                { label: '引用', icon: <Quote className="w-3.5 h-3.5" />, run: () => insertBlockBelow('quote') },
                { label: '提示块', icon: <MessageSquareQuote className="w-3.5 h-3.5" />, run: () => insertBlockBelow('callout') },
                { label: '表格', icon: <Table2 className="w-3.5 h-3.5" />, run: () => insertBlockBelow('table') },
                { label: '分割线', icon: <Minus className="w-3.5 h-3.5" />, run: () => insertBlockBelow('divider') },
                {
                  label: '子页面',
                  icon: <Plus className="w-3.5 h-3.5" />,
                  run: () => {
                    setTray('none');
                    onCreateSubpage();
                  },
                },
              ].map((it) => (
                <button
                  key={it.label}
                  type="button"
                  onMouseDown={keepFocus}
                  onClick={it.run}
                  className="shrink-0 h-8 px-2.5 rounded-lg bg-white dark:bg-[#2E2E2C] border border-black/[0.07] dark:border-white/[0.08] flex items-center gap-1.5 text-[13px] text-[#191919] dark:text-[#EBEBEB] active:scale-95 transition-transform"
                >
                  {it.icon}
                  <span>{it.label}</span>
                </button>
              ))}
            </>
          )}
        </div>
      )}

      {/* Row 1: Format & block action strip (Video 01:19-01:25) */}
      <div className="flex items-center h-[42px] px-1.5">
        <div className="flex-1 flex items-center gap-0.5 overflow-x-auto no-scrollbar pr-1">
          <button
            type="button"
            onMouseDown={keepFocus}
            onClick={() => setTray((t) => (t === 'insert' ? 'none' : 'insert'))}
            aria-label="插入块"
            className={`shrink-0 w-9 h-9 rounded-lg flex items-center justify-center transition-colors ${
              tray === 'insert'
                ? 'bg-black/[0.09] dark:bg-white/[0.14] text-[#191919] dark:text-[#EBEBEB]'
                : 'text-[#37352F] dark:text-[#E3E3E0]'
            }`}
          >
            <Plus className="w-[19px] h-[19px]" strokeWidth={2} />
          </button>

          <button
            type="button"
            onMouseDown={keepFocus}
            onClick={() => onOpenAi()}
            aria-label="AI 助手"
            className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center active:scale-95 transition-transform"
          >
            <NotionAiAvatar size={22} />
          </button>

          <button
            type="button"
            onMouseDown={keepFocus}
            onClick={() => setTray((t) => (t === 'style' ? 'none' : 'style'))}
            aria-label="切换段落样式"
            className={`shrink-0 h-9 px-2 rounded-lg flex items-center justify-center text-[15px] font-semibold transition-colors ${
              tray === 'style'
                ? 'bg-black/[0.09] dark:bg-white/[0.14] text-[#191919] dark:text-[#EBEBEB]'
                : 'text-[#37352F] dark:text-[#E3E3E0]'
            }`}
          >
            Aa
          </button>

          <div className="w-[1px] h-4 bg-black/[0.09] dark:bg-white/[0.12] mx-1 shrink-0" />

          <button
            type="button"
            onMouseDown={keepFocus}
            onClick={() => toggleStyle('bold')}
            aria-label="加粗"
            className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-[#37352F] dark:text-[#E3E3E0] active:bg-black/[0.08] dark:active:bg-white/[0.12]"
          >
            <Bold className="w-[17px] h-[17px]" strokeWidth={2.2} />
          </button>

          <button
            type="button"
            onMouseDown={keepFocus}
            onClick={() => toggleStyle('italic')}
            aria-label="斜体"
            className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-[#37352F] dark:text-[#E3E3E0] active:bg-black/[0.08] dark:active:bg-white/[0.12]"
          >
            <Italic className="w-[17px] h-[17px]" />
          </button>

          <button
            type="button"
            onMouseDown={keepFocus}
            onClick={() => toggleStyle('underline')}
            aria-label="下划线"
            className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-[#37352F] dark:text-[#E3E3E0] active:bg-black/[0.08] dark:active:bg-white/[0.12]"
          >
            <Underline className="w-[17px] h-[17px]" />
          </button>

          <button
            type="button"
            onMouseDown={keepFocus}
            onClick={() => toggleStyle('strike')}
            aria-label="删除线"
            className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-[#37352F] dark:text-[#E3E3E0] active:bg-black/[0.08] dark:active:bg-white/[0.12]"
          >
            <Strikethrough className="w-[17px] h-[17px]" />
          </button>

          <button
            type="button"
            onMouseDown={keepFocus}
            onClick={() => toggleStyle('code')}
            aria-label="行内代码"
            className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-[#37352F] dark:text-[#E3E3E0] active:bg-black/[0.08] dark:active:bg-white/[0.12]"
          >
            <Code className="w-[17px] h-[17px]" />
          </button>

          <div className="w-[1px] h-4 bg-black/[0.09] dark:bg-white/[0.12] mx-1 shrink-0" />

          <button
            type="button"
            onMouseDown={keepFocus}
            onClick={() => {
              try {
                editor.nestBlock();
              } catch {
                // ignore
              }
            }}
            aria-label="增加缩进"
            className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-[#37352F] dark:text-[#E3E3E0] active:bg-black/[0.08] dark:active:bg-white/[0.12]"
          >
            <IndentIncrease className="w-[17px] h-[17px]" />
          </button>

          <button
            type="button"
            onMouseDown={keepFocus}
            onClick={() => {
              try {
                editor.unnestBlock();
              } catch {
                // ignore
              }
            }}
            aria-label="减少缩进"
            className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-[#37352F] dark:text-[#E3E3E0] active:bg-black/[0.08] dark:active:bg-white/[0.12]"
          >
            <IndentDecrease className="w-[17px] h-[17px]" />
          </button>

          <button
            type="button"
            onMouseDown={keepFocus}
            onClick={() => {
              try {
                editor.moveBlocksUp();
              } catch {
                // ignore
              }
            }}
            aria-label="上移块"
            className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-[#37352F] dark:text-[#E3E3E0] active:bg-black/[0.08] dark:active:bg-white/[0.12]"
          >
            <ArrowUp className="w-[17px] h-[17px]" />
          </button>

          <button
            type="button"
            onMouseDown={keepFocus}
            onClick={() => {
              try {
                editor.moveBlocksDown();
              } catch {
                // ignore
              }
            }}
            aria-label="下移块"
            className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-[#37352F] dark:text-[#E3E3E0] active:bg-black/[0.08] dark:active:bg-white/[0.12]"
          >
            <ArrowDown className="w-[17px] h-[17px]" />
          </button>
        </div>

        <div className="w-[1px] h-5 bg-black/[0.08] dark:bg-white/[0.10] mx-1 shrink-0" />

        <button
          type="button"
          onMouseDown={keepFocus}
          onClick={onDismissKeyboard}
          aria-label="收起键盘"
          className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-[#787774] dark:text-[#9B9A97] active:bg-black/[0.08] dark:active:bg-white/[0.12]"
        >
          <Keyboard className="w-[18px] h-[18px]" />
        </button>
      </div>

      {/* Row 2: AI quick actions. With text selected, "AI 改写" leads so iPhone users can find selection AI. */}
      <div className="flex items-center gap-2 px-3 h-[38px] border-t border-black/[0.055] dark:border-white/[0.06] bg-white/80 dark:bg-[#1E1E1C]/80">
        {hasSelection && (
          <button
            type="button"
            onMouseDown={keepFocus}
            onClick={() => onOpenAi()}
            className="notion-press h-7 px-2.5 rounded-lg inline-flex items-center gap-1.5 text-[13.5px] font-medium bg-[#2383E2]/10 dark:bg-[#4C9EEB]/16 text-[#2383E2] dark:text-[#6AAEF0]"
          >
            <Sparkles className="w-3.5 h-3.5" />
            <span>AI 改写</span>
          </button>
        )}
        <button
          type="button"
          onMouseDown={keepFocus}
          onClick={() => onOpenAi('整理并润色当前内容，使其结构更清晰、表达更精炼，保留原意')}
          className="notion-press h-7 px-2.5 rounded-lg inline-flex items-center gap-1.5 text-[13.5px] text-[#37352F] dark:text-[#E3E3E0] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
        >
          <Wand2 className="w-3.5 h-3.5 text-[#787774] dark:text-[#9B9A97]" />
          <span>润色</span>
        </button>
        {!hasSelection && (
          <button
            type="button"
            onMouseDown={keepFocus}
            onClick={() => onOpenAi()}
            className="notion-press h-7 px-2.5 rounded-lg inline-flex items-center gap-1.5 text-[13.5px] text-[#37352F] dark:text-[#E3E3E0] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
          >
            <Sparkles className="w-3.5 h-3.5 text-[#787774] dark:text-[#9B9A97]" />
            <span>AI 写作</span>
          </button>
        )}
      </div>
    </div>
  );
  return rootTarget ? createPortal(bar, rootTarget) : bar;
};
