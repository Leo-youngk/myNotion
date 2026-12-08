import React, { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { PageIcon } from '../components/PageIcon';
import { filterSuggestionItems, insertOrUpdateBlockForSlashMenu } from '@blocknote/core/extensions';
import { zh } from '@blocknote/core/locales';
import {
  FormattingToolbar,
  FormattingToolbarController,
  getDefaultReactSlashMenuItems,
  getFormattingToolbarItems,
  SuggestionMenuController,
  useComponentsContext,
  useCreateBlockNote,
  type DefaultReactSuggestionItem,
} from '@blocknote/react';
import { BlockNoteView } from '@blocknote/mantine';
import '@blocknote/mantine/style.css';
import { FilePlus, MessageSquareQuote, Sparkles } from 'lucide-react';
import type { Block } from '../types/workspace';
import { api } from '../lib/api';
import { AiInlinePanel, type AiSession, type AiTarget } from './AiInlinePanel';
import { MobileEditorToolbar } from './MobileEditorToolbar';
import { blockNoteToBlocks, blocksToBlockNote, createDocumentSnapshot, extraProps, type ExtraProps } from './convert';
import { reconcileEditor, withOrder } from './editorReconcile';
import { applyToolbarScrollInsets } from './editorScroll';
import { consumeBlockNavigation, getRegisteredPages, INSERT_MARKDOWN_EVENT, OPEN_BLOCK_EVENT } from './pagesRegistry';
import { editableBlock, mergePageContent, sameEditingBlocks, type EditingBlock } from '../lib/pageMerge';
import { notionSchema, type NotionBlock, type NotionEditor as Editor } from './schema';

export type EditorBlocks = ReturnType<typeof blockNoteToBlocks>;
export type EditorSelectionBookmark = ReturnType<Editor['prosemirrorView']['state']['selection']['getBookmark']>;

export interface OutlineHeading {
  id: string;
  level: number;
  text: string;
}

export interface NotionEditorHandle {
  /**
   * Take over the page content published by PageSync (a merge with the server, an AI edit, another device).
   * Edits typed since the last emit are kept: the incoming blocks are merged with the live document against the
   * content the editor last exchanged with PageSync, then applied as minimal block transactions that keep the caret,
   * and the merged result is emitted. Deferred while an IME composition is running.
   * Returns the blocks the editor shows afterwards, or null when deferred.
   */
  applyRemote: (blocks: Block[]) => EditorBlocks | null;
  /** Emit pending debounced changes immediately. */
  flush: () => void;
  isComposing: () => boolean;
  openAi: (autoPrompt?: string) => void;
  focus: () => void;
  undo: () => void;
  redo: () => void;
  scrollToBlock: (blockId: string) => void;
  getHeadings: () => OutlineHeading[];
  getBlocks: () => EditorBlocks;
  getSelectionBookmark: () => EditorSelectionBookmark;
  restoreSelectionBookmark: (bookmark: EditorSelectionBookmark) => void;
}

interface NotionEditorProps {
  pageId: string;
  /** Read lazily so typing the page title doesn't re-render the editor. */
  getPageTitle: () => string;
  initialBlocks: Block[];
  editable?: boolean;
  portalContainer?: HTMLElement | null;
  /** `basis` is the content the editor had last exchanged with PageSync, which `blocks` was derived from. */
  onBlocksChange: (blocks: EditorBlocks, basis: EditorBlocks) => void;
  onCreateSubpage: () => void;
  onNotify: (msg: string) => void;
  onFocusChange?: (focused: boolean) => void;
  onCompositionSettled?: () => void;
}

function useIsDark(): boolean {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  useEffect(() => {
    const obs = new MutationObserver(() => setDark(document.documentElement.classList.contains('dark')));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  }, []);
  return dark;
}

function useIsMobile(): boolean {
  const [mobile, setMobile] = useState(() => window.matchMedia('(max-width: 640px), (pointer: coarse)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 640px), (pointer: coarse)');
    const onChange = () => setMobile(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return mobile;
}

const HIGHLIGHT_NAME = 'mynotion-ai-selection';

function setSelectionHighlight(range: Range | null) {
  const registry = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
  const HighlightCtor = (window as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  if (!registry || !HighlightCtor) return;
  if (range) registry.set(HIGHLIGHT_NAME, new HighlightCtor(range));
  else registry.delete(HIGHLIGHT_NAME);
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

const HiddenToolbar = () => null;

// ---- Slash menu grouping ----
// BlockNote's zh locale spreads basic blocks over 基本块 / 基础 / 基础区块; show them as one 基础 group.
const BASIC_GROUP = zh.slash_menu.paragraph.group;
const HEADING_GROUP = zh.slash_menu.heading.group;
const BASIC_GROUP_ALIASES = new Set<string>([BASIC_GROUP, zh.slash_menu.quote.group, zh.slash_menu.divider.group, '基本块', '基础区块']);
// Toggle headings live with the normal headings; H4–H6 are dropped because pages only store H1–H3.
const HEADING_SLASH_KEYS = new Set(['toggle_heading', 'toggle_heading_2', 'toggle_heading_3']);
const UNSUPPORTED_SLASH_KEYS = new Set(['heading_4', 'heading_5', 'heading_6', 'page_break', 'video', 'audio']);

function groupContiguously<T extends { group?: string }>(items: T[]): T[] {
  const order: string[] = [];
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const group = item.group || '';
    if (!buckets.has(group)) {
      buckets.set(group, []);
      order.push(group);
    }
    buckets.get(group)!.push(item);
  }
  return order.flatMap((group) => buckets.get(group)!);
}

const AiToolbarButton: React.FC<{ onClick: () => void }> = ({ onClick }) => {
  const Components = useComponentsContext();
  if (!Components) return null;
  return (
    <Components.FormattingToolbar.Button
      className="notion-ai-toolbar-button"
      mainTooltip="让 AI 编辑（Ctrl/⌘ + J）"
      icon={<Sparkles size={15} />}
      label="AI"
      onClick={onClick}
    >
      <span className="inline-flex items-center gap-1 font-medium">
        <Sparkles size={15} />
        <span>AI</span>
      </span>
    </Components.FormattingToolbar.Button>
  );
};

const NotionEditorInner = forwardRef<NotionEditorHandle, NotionEditorProps>(
  (
    {
      pageId,
      getPageTitle,
      initialBlocks,
      editable = true,
      portalContainer = null,
      onBlocksChange,
      onCreateSubpage,
      onNotify,
      onFocusChange,
      onCompositionSettled,
    },
    ref
  ) => {
    const isDark = useIsDark();
    const isMobile = useIsMobile();
    const wrapperRef = useRef<HTMLDivElement | null>(null);
    /** What the editor showed when it last exchanged content with PageSync, in the editor's own form. Merge base for remote content. */
    const syncedBlocksRef = useRef<EditorBlocks>([]);
    /** The content PageSync holds as far as the editor knows (last sent or received, exactly as it was). Reported as `basis` when emitting. */
    const pageSyncBlocksRef = useRef<EditorBlocks>([]);
    /** Props the editor cannot represent, by block id, so that they are written back untouched. */
    const extrasRef = useRef(new Map<string, ExtraProps>());
    const rememberExtras = useCallback((blocks: ReadonlyArray<Pick<Block, 'id' | 'type' | 'props'>>) => {
      for (const block of blocks) {
        const next = extraProps(block);
        const previous = extrasRef.current.get(block.id);
        if (!next) extrasRef.current.delete(block.id);
        else if (!previous || previous.type !== next.type || JSON.stringify(previous.props) !== JSON.stringify(next.props)) extrasRef.current.set(block.id, next);
      }
    }, []);
    const firstBlocksRef = useRef(initialBlocks);
    const changeTimerRef = useRef<number | null>(null);
    const compositionEndRafRef = useRef<number | null>(null);
    const composingRef = useRef(false);
    const lastCompositionEndRef = useRef(-Infinity);
    const onBlocksChangeRef = useRef(onBlocksChange);
    onBlocksChangeRef.current = onBlocksChange;
    const onFocusChangeRef = useRef(onFocusChange);
    onFocusChangeRef.current = onFocusChange;
    const editableRef = useRef(editable);
    editableRef.current = editable;
    const [aiSession, setAiSession] = useState<AiSession | null>(null);
    const [isFocused, setIsFocused] = useState(false);
    const [toolbarHeight, setToolbarHeight] = useState(0);
    const sessionCounter = useRef(0);
    const focusOnCloseRef = useRef(true);

    const initialContent = useMemo(() => {
      rememberExtras(initialBlocks);
      return blocksToBlockNote(initialBlocks);
    }, [initialBlocks, rememberExtras]);
    const editor = useCreateBlockNote(
      {
        schema: notionSchema,
        initialContent,
        dictionary: {
          ...zh,
          placeholders: {
            ...zh.placeholders,
            default: '输入 “/” 唤起命令，空行按空格让 AI 写作',
            emptyDocument: '开始书写，或按空格让 AI 写作…',
          },
        },
        tabBehavior: 'prefer-indent',
        uploadFile: async (file: File) => {
          const base64Data = await readFileAsDataUrl(file);
          const uploaded = await api.uploadAttachment({
            fileName: file.name,
            mimeType: file.type || 'application/octet-stream',
            base64Data,
          });
          return uploaded.url;
        },
      },
      []
    ) as Editor;

    const readDocument = useMemo(() => createDocumentSnapshot((id) => extrasRef.current.get(id)), [editor]);
    // Baseline fingerprint so the initial render doesn't trigger a save.
    useEffect(() => {
      const initial = readDocument(editor.document as NotionBlock[]);
      syncedBlocksRef.current = initial.blocks;
      pageSyncBlocksRef.current = firstBlocksRef.current.map(editableBlock);
    }, [editor, readDocument]);

    // Close inline AI and reset focus state if the page becomes read-only (e.g. moved to trash).
    useEffect(() => {
      if (!editable) {
        setAiSession(null);
        setSelectionHighlight(null);
        setIsFocused(false);
      }
    }, [editable]);

    // ProseMirror ignores CSS scroll-padding: tell it how much of the scroller the mobile toolbar covers.
    useEffect(() => {
      if (editor.prosemirrorView) applyToolbarScrollInsets(editor.prosemirrorView, toolbarHeight);
    }, [editor, toolbarHeight]);

    // Keep parent edit mode active while inline AI sheet is open so mobile reading dock stays hidden.
    const effectiveActive = editable && (isFocused || Boolean(aiSession));
    useEffect(() => {
      onFocusChangeRef.current?.(effectiveActive);
    }, [effectiveActive]);

    const pendingRemote = useRef<Block[] | null>(null);
    const applyingRemote = useRef(false);
    const emitChange = useCallback(
      (force = false) => {
        if (changeTimerRef.current) {
          window.clearTimeout(changeTimerRef.current);
          changeTimerRef.current = null;
        }
        if (!force && editor.prosemirrorView.composing) return;
        const { blocks } = readDocument(editor.document as NotionBlock[]);
        if (sameEditingBlocks(blocks, syncedBlocksRef.current)) return;
        const basis = pageSyncBlocksRef.current;
        syncedBlocksRef.current = blocks;
        pageSyncBlocksRef.current = blocks;
        onBlocksChangeRef.current(blocks, basis);
      },
      [editor, readDocument]
    );

    const handleChange = useCallback(() => {
      if (!editableRef.current || applyingRemote.current || editor.prosemirrorView.composing || changeTimerRef.current) return;
      changeTimerRef.current = window.setTimeout(() => emitChange(), 85);
    }, [editor, emitChange]);

    useEffect(
      () => () => {
        if (compositionEndRafRef.current !== null) {
          cancelAnimationFrame(compositionEndRafRef.current);
          compositionEndRafRef.current = null;
        }
        // Always flush un-emitted edits on unmount so navigating away never drops the last keystrokes.
        if (editableRef.current) emitChange(true);
        setSelectionHighlight(null);
      },
      [emitChange]
    );

    // ---- AI session management ----

    const topLevelIndexOf = useCallback(
      (blockId: string): number => {
        let current = editor.getBlock(blockId);
        let parent = current ? editor.getParentBlock(current) : undefined;
        while (parent) {
          current = parent;
          parent = editor.getParentBlock(parent);
        }
        return current ? editor.document.findIndex((b) => b.id === current!.id) : -1;
      },
      [editor]
    );

    const contextAround = useCallback(
      (firstId: string, lastId: string, includeCurrent: boolean) => {
        const doc = editor.document;
        const start = topLevelIndexOf(firstId);
        const end = topLevelIndexOf(lastId);
        const beforeBlocks = doc.slice(Math.max(0, start - 40), includeCurrent ? end + 1 : start);
        const afterBlocks = doc.slice(end + 1, end + 12);
        return {
          before: beforeBlocks.length ? editor.blocksToMarkdownLossy(beforeBlocks) : '',
          after: afterBlocks.length ? editor.blocksToMarkdownLossy(afterBlocks) : '',
        };
      },
      [editor, topLevelIndexOf]
    );

    const anchorTop = useCallback((rect: DOMRect | null | undefined): number => {
      const wrapper = wrapperRef.current;
      if (!wrapper) return 0;
      const wr = wrapper.getBoundingClientRect();
      return rect ? rect.bottom - wr.top + 8 : 0;
    }, []);

    const blockRect = useCallback(
      (blockId: string): DOMRect | null => {
        const el = editor.domElement?.querySelector(`[data-node-type="blockContainer"][data-id="${CSS.escape(blockId)}"]`) as
          | HTMLElement
          | null;
        const content = el?.querySelector('.bn-block-content') as HTMLElement | null;
        return (content || el)?.getBoundingClientRect() ?? null;
      },
      [editor]
    );

    const extractBlockText = useCallback((blk: NotionBlock): string => {
      if (!Array.isArray(blk.content)) return '';
      return blk.content
        .map((part) => {
          if (typeof part === 'string') return part;
          if ('text' in part && typeof part.text === 'string') return part.text;
          if ('props' in part && part.props && 'title' in part.props) return String(part.props.title || '');
          return '';
        })
        .join('')
        .trim();
    }, []);

    const openAi = useCallback(
      (forceWrite = false, restoreFocus = true, autoPrompt?: string) => {
        if (!editableRef.current) return;
        focusOnCloseRef.current = restoreFocus;
        const view = editor.prosemirrorView;
        if (!view) return;
        const sel = view.state.selection;
        const cursorBlock = editor.getTextCursorPosition().block;
        let session: AiSession;
        const id = ++sessionCounter.current;

        let editTarget: AiTarget | null = null;
        let editBlocks: NotionBlock[] = [];
        let editRange: Range | null = null;

        if (!sel.empty && !forceWrite) {
          const selection = editor.getSelection();
          editBlocks = (selection?.blocks || [cursorBlock]) as NotionBlock[];
          const domSel = window.getSelection();
          editRange = domSel && domSel.rangeCount > 0 ? domSel.getRangeAt(0).cloneRange() : null;
          const inlineText = view.state.doc.textBetween(sel.from, sel.to, '\n');
          const isNodeSelection = 'node' in sel && Boolean((sel as { node?: unknown }).node);
          if (editBlocks.length <= 1 && !isNodeSelection && inlineText.trim().length > 0) {
            editTarget = {
              kind: 'inline',
              blockId: editBlocks[0].id,
              from: sel.from,
              to: sel.to,
              text: inlineText,
            };
          } else {
            const blocksMd = editor.blocksToMarkdownLossy(editBlocks);
            if (blocksMd.trim().length > 0) {
              editTarget = {
                kind: 'blocks',
                blockIds: editBlocks.map((b) => b.id),
                text: blocksMd,
              };
            }
          }
        }

        if (editTarget) {
          const first = editBlocks[0].id;
          const last = editBlocks[editBlocks.length - 1].id;
          const ctx = contextAround(first, last, false);
          const snippet = editTarget.text.replace(/\s+/g, ' ').trim().slice(0, 42);
          session = {
            id,
            mode: 'edit',
            target: editTarget,
            top: anchorTop(editor.getSelectionBoundingBox() || blockRect(last)),
            blockSnippet: snippet || undefined,
            autoPrompt,
            ...ctx,
          };
          setSelectionHighlight(editRange);
        } else {
          const isEmpty =
            Array.isArray(cursorBlock.content) &&
            cursorBlock.content.length === 0 &&
            (cursorBlock.type === 'paragraph' || cursorBlock.type === 'heading');
          const ctx = contextAround(cursorBlock.id, cursorBlock.id, !isEmpty);
          const snippet = extractBlockText(cursorBlock as NotionBlock).replace(/\s+/g, ' ').slice(0, 42);
          session = {
            id,
            mode: 'write',
            target: { kind: 'cursor', blockId: cursorBlock.id, replaceEmpty: isEmpty },
            top: anchorTop(blockRect(cursorBlock.id)),
            blockSnippet: snippet || undefined,
            autoPrompt,
            ...ctx,
          };
          setSelectionHighlight(null);
        }
        setAiSession(session);
      },
      [editor, contextAround, anchorTop, blockRect, extractBlockText]
    );

    const closeAi = useCallback(() => {
      setAiSession(null);
      setSelectionHighlight(null);
      // Only return focus when AI was opened while typing; on iPhone this would otherwise pop the keyboard.
      if (focusOnCloseRef.current && editableRef.current) requestAnimationFrame(() => editor.focus());
      else (document.activeElement as HTMLElement | null)?.blur();
    }, [editor]);

    const scrollToBlock = useCallback((blockId: string) => {
      const target = Array.from(editor.domElement?.querySelectorAll<HTMLElement>('[data-node-type="blockContainer"]') || []).find((node) => node.dataset.id === blockId);
      target?.scrollIntoView({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
    }, [editor]);

    useEffect(() => {
      const navigate = () => {
        const target = consumeBlockNavigation(pageId);
        if (target) requestAnimationFrame(() => scrollToBlock(target));
      };
      navigate();
      window.addEventListener(OPEN_BLOCK_EVENT, navigate);
      return () => window.removeEventListener(OPEN_BLOCK_EVENT, navigate);
    }, [pageId, scrollToBlock]);

    const applyRemote = useCallback((incoming: Block[]): EditorBlocks | null => {
      if (editor.prosemirrorView.composing) {
        // Typing into the composition must not be disturbed. The latest incoming content wins; the merge base does not
        // move while composing (nothing is emitted), so it is still right when the composition ends.
        pendingRemote.current = incoming;
        return null;
      }
      pendingRemote.current = null;
      const remote = incoming.map(editableBlock);
      rememberExtras(remote);
      // The editor shows blocks in its own normalized form (for example lower-case code languages). Compare like with like.
      const incomingBlocks = createDocumentSnapshot((id) => extrasRef.current.get(id))(blocksToBlockNote(withOrder(remote)) as NotionBlock[]).blocks;
      const live = readDocument(editor.document as NotionBlock[]).blocks;
      const hasLocalEdits = !sameEditingBlocks(live, syncedBlocksRef.current);
      if (sameEditingBlocks(live, incomingBlocks)) {
        syncedBlocksRef.current = live;
        pageSyncBlocksRef.current = remote;
        return live;
      }
      let target: EditorBlocks = incomingBlocks;
      if (hasLocalEdits) {
        // Keystrokes not emitted yet: merge them with the incoming content instead of replacing them.
        const merged = mergePageContent({ title: '', blocks: syncedBlocksRef.current }, { title: '', blocks: live }, { title: '', blocks: incomingBlocks });
        if (!merged) {
          // The same block changed on both sides. Keep what is on screen and let PageSync, which knows the server
          // state, decide: the unchanged `basis` tells it that its content moved on, so it keeps the page in its
          // conflict state instead of overwriting either side.
          emitChange(true);
          return readDocument(editor.document as NotionBlock[]).blocks;
        }
        target = merged.blocks;
      }
      if (changeTimerRef.current) {
        window.clearTimeout(changeTimerRef.current);
        changeTimerRef.current = null;
      }
      applyingRemote.current = true;
      try {
        reconcileEditor(editor, readDocument, target);
      } finally {
        applyingRemote.current = false;
      }
      const applied = readDocument(editor.document as NotionBlock[]).blocks;
      pageSyncBlocksRef.current = remote;
      syncedBlocksRef.current = hasLocalEdits ? incomingBlocks : applied;
      // Local edits are not in what PageSync holds: send the merged document now.
      if (hasLocalEdits) emitChange(true);
      return applied;
    }, [editor, readDocument, rememberExtras, emitChange]);

    useImperativeHandle(
      ref,
      () => ({
        applyRemote,
        isComposing: () => editor.prosemirrorView.composing,
        flush: () => {
          if (editableRef.current && !editor.prosemirrorView.composing) emitChange();
        },
        openAi: (autoPrompt?: string) => {
          if (!editableRef.current) return;
          const wasFocused = editor.isFocused();
          if (!wasFocused) {
            // Reading mode: put the cursor at the end of the document so AI writes there.
            const last = editor.document[editor.document.length - 1];
            if (last) editor.setTextCursorPosition(last, 'end');
          }
          openAi(false, wasFocused, autoPrompt);
        },
        focus: () => {
          if (editableRef.current) editor.focus();
        },
        undo: () => {
          if (!editableRef.current) return;
          try {
            editor.undo();
          } catch {
            // ignore
          }
        },
        redo: () => {
          if (!editableRef.current) return;
          try {
            editor.redo();
          } catch {
            // ignore
          }
        },
        scrollToBlock,
        getHeadings: (): OutlineHeading[] => {
          const out: OutlineHeading[] = [];
          const walk = (list: NotionBlock[]) => {
            for (const b of list) {
              if (b.type === 'heading') {
                const text = extractBlockText(b);
                if (text) {
                  out.push({
                    id: b.id,
                    level: Number((b.props as { level?: number }).level || 1),
                    text,
                  });
                }
              }
              if (Array.isArray(b.children) && b.children.length > 0) {
                walk(b.children as NotionBlock[]);
              }
            }
          };
          walk(editor.document as NotionBlock[]);
          return out;
        },
        getBlocks: () => readDocument(editor.document as NotionBlock[]).blocks,
        getSelectionBookmark: () => editor.prosemirrorView.state.selection.getBookmark(),
        restoreSelectionBookmark: (bookmark) => {
          const view = editor.prosemirrorView;
          try { view.dispatch(view.state.tr.setSelection(bookmark.resolve(view.state.doc))); }
          catch { /* Content may have changed while this page was outside the navigation window. */ }
        },
      }),
      [editor, emitChange, applyRemote, scrollToBlock, openAi, extractBlockText]
    );

    // "Insert into page" from the AI chat: drop parsed markdown after the cursor block (or at the end).
    useEffect(() => {
      const onInsert = (e: Event) => {
        if (!editableRef.current) return;
        const detail = (e as CustomEvent<{ pageId: string; markdown: string; handled: boolean }>).detail;
        if (!detail || detail.pageId !== pageId || detail.handled) return;
        const blocks = editor.tryParseMarkdownToBlocks(detail.markdown);
        if (blocks.length === 0) return;
        let refBlock = editor.document[editor.document.length - 1];
        try {
          if (editor.isFocused()) refBlock = editor.getTextCursorPosition().block;
        } catch {
          // no cursor yet
        }
        const isEmptyPara = refBlock && refBlock.type === 'paragraph' && Array.isArray(refBlock.content) && refBlock.content.length === 0;
        if (isEmptyPara) editor.replaceBlocks([refBlock], blocks);
        else editor.insertBlocks(blocks, refBlock, 'after');
        detail.handled = true;
      };
      window.addEventListener(INSERT_MARKDOWN_EVENT, onInsert);
      return () => window.removeEventListener(INSERT_MARKDOWN_EVENT, onInsert);
    }, [editor, pageId]);

    // Space on an empty line or Ctrl/⌘+J opens AI, like Notion.
    const onKeyDownCapture = (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!editable || aiSession) return;
      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        e.stopPropagation();
        openAi();
        return;
      }
      if (e.key === ' ' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (!editor.isFocused()) return;
        // Chinese pinyin confirms candidates with Space. WebKit can deliver that keydown right after
        // compositionend (isComposing already false), so ignore spaces while/just after composing.
        if (composingRef.current || editor.prosemirrorView?.composing) return;
        if (performance.now() - lastCompositionEndRef.current < 400) return;
        const target = e.target;
        if (!(target instanceof Element) || !target.closest('.ProseMirror')) return;
        const view = editor.prosemirrorView;
        if (!view || !view.state.selection.empty) return;
        const block = editor.getTextCursorPosition().block;
        if (block.type === 'paragraph' && Array.isArray(block.content) && block.content.length === 0) {
          e.preventDefault();
          e.stopPropagation();
          openAi(true);
        }
      }
    };

    // ---- Menus ----

    const getSlashItems = useCallback(
      async (query: string): Promise<DefaultReactSuggestionItem[]> => {
        // Keyboard shortcut badges ("⌘-Alt-1") are noise on iPhone / iPad touch screens.
        const hideBadges = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches === true;
        const defaults = getDefaultReactSlashMenuItems(editor)
          .filter((item) => !UNSUPPORTED_SLASH_KEYS.has(String((item as { key?: string }).key)))
          .map((item) => {
            const key = String((item as { key?: string }).key);
            const group = HEADING_SLASH_KEYS.has(key)
              ? HEADING_GROUP
              : item.group && BASIC_GROUP_ALIASES.has(item.group)
                ? BASIC_GROUP
                : item.group;
            return { ...item, group, badge: hideBadges ? undefined : item.badge };
          });
        const custom: DefaultReactSuggestionItem[] = [
          {
            title: '让 AI 写作',
            subtext: '续写、总结、头脑风暴、起草…',
            aliases: ['ai', 'ask', 'xiezuo', 'xz', '写作', '人工智能'],
            group: 'AI',
            icon: <Sparkles size={18} />,
            onItemClick: () => setTimeout(() => openAi(true), 0),
          },
          {
            title: '提示块',
            subtext: '带图标的醒目提示',
            aliases: ['callout', 'tishi', 'ts', '提示', '标注'],
            group: BASIC_GROUP,
            icon: <MessageSquareQuote size={18} />,
            onItemClick: () => {
              insertOrUpdateBlockForSlashMenu(editor, { type: 'callout' } as never);
            },
          },
          {
            title: '子页面',
            subtext: '在当前页面中新建嵌套页面',
            aliases: ['page', 'subpage', 'yemian', 'ym', '页面'],
            group: BASIC_GROUP,
            icon: <FilePlus size={18} />,
            onItemClick: () => onCreateSubpage(),
          },
        ];
        const [aiItem, ...basicCustom] = custom;
        // One header per group: keep items of the same group contiguous (custom basics go at the end of 基础).
        return filterSuggestionItems(groupContiguously([aiItem, ...defaults, ...basicCustom]), query);
      },
      [editor, openAi, onCreateSubpage]
    );

    const getMentionItems = useCallback(
      async (query: string): Promise<DefaultReactSuggestionItem[]> => {
        const q = query.trim().toLowerCase();
        return getRegisteredPages()
          .filter((p) => p.id !== pageId && (!q || (p.title || '无标题').toLowerCase().includes(q)))
          .slice(0, 12)
          .map((p) => ({
            title: p.title || '无标题',
            group: '链接到页面',
            icon: <PageIcon icon={p.icon} size={16} />,
            onItemClick: () => {
              editor.insertInlineContent([
                { type: 'pageMention', props: { pageId: p.id, title: p.title || '无标题' } },
                ' ',
              ] as never);
            },
          }));
      },
      [editor, pageId]
    );

    const formattingToolbar = useMemo(
      () =>
        function NotionFormattingToolbar() {
          return (
            <FormattingToolbar>
              <AiToolbarButton key="ai" onClick={() => openAi()} />
              {getFormattingToolbarItems()}
            </FormattingToolbar>
          );
        },
      [openAi]
    );

    return (
      <div
        ref={wrapperRef}
        onCompositionStartCapture={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
          lastCompositionEndRef.current = performance.now();
          if (compositionEndRafRef.current !== null) cancelAnimationFrame(compositionEndRafRef.current);
          compositionEndRafRef.current = requestAnimationFrame(() => {
            compositionEndRafRef.current = null;
            // Another composition may already have started (continuous pinyin input). applyRemote then defers again.
            if (pendingRemote.current) applyRemote(pendingRemote.current);
            emitChange();
            onCompositionSettled?.();
          });
        }}
        className="notion-editor relative"
        onKeyDownCapture={onKeyDownCapture}
        onFocusCapture={() => {
          if (editable) setIsFocused(true);
        }}
        onBlurCapture={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setIsFocused(false);
          }
        }}
      >
        <BlockNoteView
          editor={editor}
          editable={editable}
          theme={isDark ? 'dark' : 'light'}
          onChange={handleChange}
          formattingToolbar={false}
          slashMenu={false}
          // Notion iOS shows no drag handle beside blocks; on touch, blocks move with the toolbar's up/down buttons.
          sideMenu={editable && !isMobile}
          tableHandles={editable && !isMobile}
          data-mynotion-editor=""
        >
          <FormattingToolbarController formattingToolbar={!editable || aiSession || isMobile ? HiddenToolbar : formattingToolbar} />
          <SuggestionMenuController triggerCharacter="/" getItems={getSlashItems} />
          <SuggestionMenuController triggerCharacter="@" getItems={getMentionItems} />
        </BlockNoteView>

        {editable && isMobile && isFocused && !aiSession && (
          <MobileEditorToolbar
            editor={editor}
            portalContainer={portalContainer}
            onOpenAi={(autoPrompt) => openAi(false, true, autoPrompt)}
            onCreateSubpage={onCreateSubpage}
            onHeightChange={setToolbarHeight}
            onDismissKeyboard={() => {
              (document.activeElement as HTMLElement | null)?.blur();
              setIsFocused(false);
            }}
          />
        )}

        {editable && aiSession && (
          <AiInlinePanel
            key={aiSession.id}
            session={aiSession}
            editor={editor}
            pageTitle={getPageTitle()}
            sessionKey={pageId}
            isMobile={isMobile}
            portalContainer={portalContainer}
            onClose={closeAi}
            onApplied={onNotify}
          />
        )}
      </div>
    );
  }
);
NotionEditorInner.displayName = 'NotionEditor';

/** Memoized: the page re-renders on every title keystroke and autosave; BlockNote doesn't need to. */
export const NotionEditor = memo(NotionEditorInner);
