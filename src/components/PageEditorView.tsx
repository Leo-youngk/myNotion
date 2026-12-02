import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowDown,
  ArrowUp,
  AtSign,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code,
  Copy,
  Download,
  FilePlus,
  FileText,
  FolderInput,
  Heading1,
  Heading2,
  Heading3,
  History,
  Image as ImageIcon,
  List,
  ListOrdered,
  MessageSquareQuote,
  Minus,
  MoreHorizontal,
  Paperclip,
  Plus,
  Redo2,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Star,
  Table,
  Trash2,
  Type,
  Undo2,
} from 'lucide-react';
import type {
  Block,
  BlockType,
  Page,
  PageRevision,
  PageWithBlocks,
} from '../types/workspace';
import { api, ApiConflictError } from '../lib/api';
import { offlineStore } from '../lib/offlineStore';
import { blocksToMarkdown, getPageAncestors, wouldCreateCycle } from '../lib/workspaceLogic';
import { NOTION_SPRINGS } from '../lib/motion';
import { NotionAiAvatar, NotionPageIcon } from './NotionIcons';
import { ActionSheet } from './ActionSheet';

const COVER_PRESETS: { key: string; label: string; style: string }[] = [
  { key: 'cover-graphite', label: '石墨暗影', style: 'from-[#2A2A28] via-[#3B3B38] to-[#242422]' },
  { key: 'cover-moss', label: '深林苔藓', style: 'from-[#1F2E27] via-[#2D4238] to-[#1D2823]' },
  { key: 'cover-slate', label: '海雾石板', style: 'from-[#222B36] via-[#313F50] to-[#1E252E]' },
  { key: 'cover-sand', label: '暖砂纸纹', style: 'from-[#3B332A] via-[#4F4438] to-[#2B251F]' },
  { key: 'cover-dusk', label: '暮色陶土', style: 'from-[#36272B] via-[#4A343B] to-[#271E21]' },
];

const EMOJI_CHOICES = [
  '📄', '📝', '📖', '📚', '🌿', '🧘', '📐', '🌱', '🎙️', '📓',
  '🗂️', '🪶', '💡', '✦', '🧭', '📌', '⚡', '🎯', '🔖', '🛠️',
];

const BLOCK_PICKER_ITEMS: { type: BlockType; label: string; desc: string; icon: React.ReactNode }[] = [
  { type: 'paragraph', label: '文本', desc: '普通正文段落', icon: <Type className="w-4 h-4" /> },
  { type: 'heading_1', label: '一级标题', desc: '大号章节标题', icon: <Heading1 className="w-4 h-4" /> },
  { type: 'heading_2', label: '二级标题', desc: '中号小节标题', icon: <Heading2 className="w-4 h-4" /> },
  { type: 'heading_3', label: '三级标题', desc: '小号子标题', icon: <Heading3 className="w-4 h-4" /> },
  { type: 'bullet_list', label: '无序列表', desc: '项目符号条目', icon: <List className="w-4 h-4" /> },
  { type: 'numbered_list', label: '有序列表', desc: '自动编号列表', icon: <ListOrdered className="w-4 h-4" /> },
  { type: 'todo', label: '待办清单', desc: '可勾选任务项', icon: <CheckSquare className="w-4 h-4" /> },
  { type: 'toggle', label: '折叠列表', desc: '可展开/收起隐藏内容', icon: <ChevronRight className="w-4 h-4" /> },
  { type: 'quote', label: '引用', desc: '摘录与核心金句', icon: <MessageSquareQuote className="w-4 h-4" /> },
  { type: 'callout', label: '提示块', desc: '醒目背景与图标提示', icon: <Sparkles className="w-4 h-4" /> },
  { type: 'table', label: '普通表格', desc: '可编辑多行多列表格', icon: <Table className="w-4 h-4" /> },
  { type: 'code', label: '代码块', desc: '等宽代码片段', icon: <Code className="w-4 h-4" /> },
  { type: 'divider', label: '分割线', desc: '轻量水平分隔', icon: <Minus className="w-4 h-4" /> },
];

interface PageEditorViewProps {
  pageId: string;
  allPages: Page[];
  defaultModelRef: string;
  isOnline: boolean;
  onBack: () => void;
  onOpenPage: (pageId: string) => void;
  onOpenPageAi: (page: PageWithBlocks, selection?: { blockId: string; text: string }) => void;
  onCreateSubpage: (parentId: string) => void;
  onPageMutated: (page: PageWithBlocks) => void;
  onTrashPage: (pageId: string) => void;
  onNotify: (msg: string) => void;
  onEditModeChange?: (isEditing: boolean) => void;
  trackRecent?: boolean;
}

function autoResizeTextarea(el: HTMLTextAreaElement | null, scroller?: HTMLElement | null) {
  if (!el) return;
  const prevHeight = el.style.height;
  const scrollContainer = scroller ?? (el.closest('.notion-scroll') as HTMLElement | null);
  const prevScrollTop = scrollContainer ? scrollContainer.scrollTop : 0;

  el.style.height = 'auto';
  const nextHeight = `${Math.max(24, el.scrollHeight)}px`;
  if (nextHeight !== prevHeight) {
    el.style.height = nextHeight;
  } else {
    el.style.height = prevHeight;
  }

  if (scrollContainer && scrollContainer.scrollTop !== prevScrollTop) {
    scrollContainer.scrollTop = prevScrollTop;
  }
}

export const PageEditorView: React.FC<PageEditorViewProps> = ({
  pageId,
  allPages,
  defaultModelRef,
  isOnline,
  onBack,
  onOpenPage,
  onOpenPageAi,
  onCreateSubpage,
  onPageMutated,
  onTrashPage,
  onNotify,
  onEditModeChange,
  trackRecent = true,
}) => {
  const [page, setPage] = useState<PageWithBlocks | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [blocks, setBlocks] = useState<Block[]>([]);
  const [focusedBlockId, setFocusedBlockId] = useState<string | null>(null);
  const [isEditing, setIsEditing] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'offline' | 'conflict' | 'error'>('idle');
  const [conflictPage, setConflictPage] = useState<PageWithBlocks | null>(null);

  // Local undo / redo stacks
  const [undoStack, setUndoStack] = useState<{ title: string; blocks: Block[] }[]>([]);
  const [redoStack, setRedoStack] = useState<{ title: string; blocks: Block[] }[]>([]);

  // Sheets & Pickers
  const [showInsertSheet, setShowInsertSheet] = useState(false);
  const [showFormatSheet, setShowFormatSheet] = useState(false);
  const [showMentionSheet, setShowMentionSheet] = useState(false);
  const [showPageActions, setShowPageActions] = useState(false);
  const [showRevisions, setShowRevisions] = useState(false);
  const [revisions, setRevisions] = useState<PageRevision[]>([]);
  const [showIconPicker, setShowIconPicker] = useState(false);
  const [showCoverPicker, setShowCoverPicker] = useState(false);
  const [showMovePicker, setShowMovePicker] = useState(false);

  // Selection AI state (PDF p.6)
  const [selectionInfo, setSelectionInfo] = useState<{
    blockId: string;
    start: number;
    end: number;
    text: string;
  } | null>(null);
  const [showInlineAiSheet, setShowInlineAiSheet] = useState(false);
  const [inlineInstruction, setInlineInstruction] = useState('保留原意，重新排版');
  const [inlinePreview, setInlinePreview] = useState('');
  const [inlineLoading, setInlineLoading] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);

  const isComposingRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const latestRevisionRef = useRef<number>(1);
  const inFlightSaveRef = useRef(false);
  const pendingSaveRef = useRef<{
    pageId: string;
    title: string;
    blocks: Block[];
    summary: string;
  } | null>(null);
  const mainScrollRef = useRef<HTMLElement | null>(null);
  const blockInputRefs = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const ancestors = useMemo(() => getPageAncestors(allPages, pageId), [allPages, pageId]);
  const parentLabel = ancestors.length > 0 ? ancestors[ancestors.length - 1].title : '主页';

  useEffect(() => {
    onEditModeChange?.(isEditing);
    return () => onEditModeChange?.(false);
  }, [isEditing, onEditModeChange]);

  // Load page from IndexedDB cache first (fast ≤500ms), then refresh from server
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setConflictPage(null);
    setSaveState('idle');
    setUndoStack([]);
    setRedoStack([]);
    setSelectionInfo(null);
    setIsEditing(false);

    const loadPage = async () => {
      const cached = await offlineStore.getPage(pageId);
      if (!cancelled && cached) {
        setPage(cached);
        setTitle(cached.title);
        setBlocks(cached.blocks);
        latestRevisionRef.current = cached.revision;
        setLoading(false);
      }

      try {
        const fresh = await api.getPage(pageId);
        if (cancelled) return;
        setPage(fresh);
        setTitle(fresh.title);
        setBlocks(fresh.blocks);
        latestRevisionRef.current = fresh.revision;
        setLoading(false);
        await offlineStore.setPage(fresh);
        if (trackRecent) {
          api.touchRecent('page', pageId).catch(() => {});
        }
      } catch (err) {
        if (cancelled) return;
        if (!cached) {
          setLoadError(err instanceof Error ? err.message : '加载页面失败');
          setLoading(false);
        }
      }
    };

    void loadPage();
    return () => {
      cancelled = true;
      if (saveTimerRef.current) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      // Flush any unsaved debounced edits cleanly instead of dropping them on navigation
      if (pendingSaveRef.current) {
        void flushSaveQueue();
      }
    };
  }, [pageId, trackRecent]);

  // Resize block textareas synchronously before paint ONLY when page loads or block count changes
  // (individual keystrokes resize only the active textarea without triggering N-block reflow!)
  useLayoutEffect(() => {
    const scroller = mainScrollRef.current;
    for (const el of Object.values(blockInputRefs.current)) {
      autoResizeTextarea(el, scroller);
    }
  }, [pageId, blocks.length, loading]);

  const flushSaveQueue = useCallback(async () => {
    if (inFlightSaveRef.current) return;
    const job = pendingSaveRef.current;
    if (!job) return;
    pendingSaveRef.current = null;
    inFlightSaveRef.current = true;

    const opId = `uop-${job.pageId}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const operations = [
      {
        type: 'replace_all' as const,
        blocks: job.blocks.map((b) => ({
          id: b.id,
          parentBlockId: b.parentBlockId,
          type: b.type,
          content: b.content,
          props: b.props,
        })),
      },
    ];

    try {
      if (!navigator.onLine) {
        setSaveState('offline');
        await offlineStore.enqueueOp({
          id: opId,
          pageId: job.pageId,
          baseRevision: latestRevisionRef.current,
          title: job.title,
          operations,
          opId,
          createdAt: new Date().toISOString(),
        });
        return;
      }

      setSaveState('saving');
      const res = await api.applyPageOps(job.pageId, {
        baseRevision: latestRevisionRef.current,
        title: job.title,
        operations,
        opId,
        summary: job.summary,
      });
      latestRevisionRef.current = res.page.revision;
      setPage(res.page);
      onPageMutated(res.page);
      await offlineStore.setPage(res.page);
      setSaveState('idle');
    } catch (err) {
      if (err instanceof ApiConflictError) {
        setConflictPage(err.currentPage);
        setSaveState('conflict');
      } else {
        setSaveState('offline');
        await offlineStore.enqueueOp({
          id: opId,
          pageId: job.pageId,
          baseRevision: latestRevisionRef.current,
          title: job.title,
          operations,
          opId,
          createdAt: new Date().toISOString(),
        });
      }
    } finally {
      inFlightSaveRef.current = false;
      // If newer edits arrived while this save was in flight, immediately flush them with the fresh revision!
      if (pendingSaveRef.current) {
        void flushSaveQueue();
      }
    }
  }, [onPageMutated]);

  const schedulePersist = useCallback(
    (nextTitle: string, nextBlocks: Block[], summary = '编辑页面内容') => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);

      // Immediately persist local draft to IndexedDB
      if (page) {
        const draftPage: PageWithBlocks = {
          ...page,
          title: nextTitle,
          blocks: nextBlocks,
          updatedAt: new Date().toISOString(),
        };
        void offlineStore.setPage(draftPage);
      }

      pendingSaveRef.current = {
        pageId,
        title: nextTitle,
        blocks: nextBlocks,
        summary,
      };

      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        void flushSaveQueue();
      }, 420);
    },
    [page, pageId, flushSaveQueue]
  );

  const pushUndoSnapshot = useCallback(() => {
    setUndoStack((prev) => [...prev.slice(-29), { title, blocks: blocks.map((b) => ({ ...b, props: { ...b.props } })) }]);
    setRedoStack([]);
  }, [title, blocks]);

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const last = undoStack[undoStack.length - 1];
    setRedoStack((prev) => [...prev, { title, blocks }]);
    setUndoStack((prev) => prev.slice(0, -1));
    setTitle(last.title);
    setBlocks(last.blocks);
    schedulePersist(last.title, last.blocks, '撤销修改');
  };

  const handleRedo = () => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setUndoStack((prev) => [...prev, { title, blocks }]);
    setRedoStack((prev) => prev.slice(0, -1));
    setTitle(next.title);
    setBlocks(next.blocks);
    schedulePersist(next.title, next.blocks, '重做修改');
  };

  const handleTitleChange = (val: string) => {
    pushUndoSnapshot();
    setTitle(val);
    schedulePersist(val, blocks, '修改标题');
  };

  const updateBlock = (blockId: string, updater: (b: Block) => Block, recordUndo = false) => {
    if (recordUndo) pushUndoSnapshot();
    setBlocks((prev) => {
      const next = prev.map((b) => (b.id === blockId ? updater(b) : b));
      schedulePersist(title, next);
      return next;
    });
  };

  const insertBlock = (type: BlockType, afterId?: string | null, extraProps: Block['props'] = {}, content = '') => {
    pushUndoSnapshot();
    const newId = `blk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const defaultProps: Block['props'] = {
      ...(type === 'todo' ? { checked: false } : {}),
      ...(type === 'toggle' ? { collapsed: false, details: '' } : {}),
      ...(type === 'callout' ? { icon: '💡' } : {}),
      ...(type === 'code' ? { language: 'typescript' } : {}),
      ...(type === 'table'
        ? {
            rows: [
              ['列 1', '列 2', '列 3'],
              ['', '', ''],
            ],
          }
        : {}),
      ...extraProps,
    };

    const newBlock: Block = {
      id: newId,
      pageId,
      parentBlockId: null,
      orderKey: 0,
      type,
      content,
      props: defaultProps,
      updatedAt: new Date().toISOString(),
    };

    setBlocks((prev) => {
      const list = prev.slice();
      const idx = afterId ? list.findIndex((b) => b.id === afterId) : list.length - 1;
      list.splice(idx + 1, 0, newBlock);
      const normalized = list.map((b, i) => ({ ...b, orderKey: (i + 1) * 1000 }));
      schedulePersist(title, normalized, `插入${type}块`);
      return normalized;
    });

    setFocusedBlockId(newId);
    setIsEditing(true);
    setShowInsertSheet(false);
    setTimeout(() => {
      blockInputRefs.current[newId]?.focus();
    }, 40);
  };

  const deleteBlock = (blockId: string) => {
    pushUndoSnapshot();
    setBlocks((prev) => {
      const idx = prev.findIndex((b) => b.id === blockId);
      let next = prev.filter((b) => b.id !== blockId);
      if (next.length === 0) {
        next = [
          {
            id: `blk-${Date.now().toString(36)}`,
            pageId,
            parentBlockId: null,
            orderKey: 1000,
            type: 'paragraph',
            content: '',
            props: {},
            updatedAt: new Date().toISOString(),
          },
        ];
      }
      schedulePersist(title, next, '删除内容块');
      const focusTarget = next[Math.max(0, idx - 1)]?.id;
      if (focusTarget) {
        setFocusedBlockId(focusTarget);
        setTimeout(() => blockInputRefs.current[focusTarget]?.focus(), 30);
      }
      return next;
    });
  };

  const moveBlock = (blockId: string, dir: -1 | 1) => {
    const idx = blocks.findIndex((b) => b.id === blockId);
    const targetIdx = idx + dir;
    if (idx < 0 || targetIdx < 0 || targetIdx >= blocks.length) return;
    pushUndoSnapshot();
    const next = blocks.slice();
    const [moved] = next.splice(idx, 1);
    next.splice(targetIdx, 0, moved);
    const normalized = next.map((b, i) => ({ ...b, orderKey: (i + 1) * 1000 }));
    setBlocks(normalized);
    schedulePersist(title, normalized, '调整块顺序');
  };

  const wrapSelectionFormat = (wrapper: string) => {
    if (!focusedBlockId) return;
    const el = blockInputRefs.current[focusedBlockId];
    const blk = blocks.find((b) => b.id === focusedBlockId);
    if (!blk) return;
    const start = el?.selectionStart ?? blk.content.length;
    const end = el?.selectionEnd ?? blk.content.length;
    const selected = blk.content.slice(start, end) || '文本';
    const nextContent = `${blk.content.slice(0, start)}${wrapper}${selected}${wrapper}${blk.content.slice(end)}`;
    updateBlock(focusedBlockId, (b) => ({ ...b, content: nextContent }), true);
    setShowFormatSheet(false);
  };

  const insertPageMention = (targetPage: Page) => {
    const token = `[[${targetPage.id}|${targetPage.title}]]`;
    if (focusedBlockId) {
      updateBlock(
        focusedBlockId,
        (b) => ({ ...b, content: b.content ? `${b.content} ${token}` : token }),
        true
      );
    } else {
      insertBlock('paragraph', null, {}, token);
    }
    setShowMentionSheet(false);
  };

  const handleFileUpload = async (file: File, kind: 'image' | 'attachment') => {
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const base64Data = String(reader.result || '');
        const uploaded = await api.uploadAttachment({
          fileName: file.name,
          mimeType: file.type || 'application/octet-stream',
          base64Data,
        });
        insertBlock(kind, focusedBlockId, {
          attachmentId: uploaded.id,
          url: uploaded.url,
          fileName: uploaded.fileName,
          fileSize: uploaded.size,
          mimeType: uploaded.mimeType,
          caption: kind === 'image' ? uploaded.fileName : undefined,
        });
        onNotify(kind === 'image' ? '图片已插入' : '附件已上传');
      } catch (err) {
        onNotify(err instanceof Error ? err.message : '上传失败');
      }
    };
    reader.readAsDataURL(file);
  };

  // Selection tracking inside block textareas
  const handleTextareaSelect = (blockId: string, el: HTMLTextAreaElement) => {
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    if (end > start) {
      const text = el.value.slice(start, end);
      if (text.trim().length > 0) {
        setSelectionInfo({ blockId, start, end, text });
        return;
      }
    }
    if (selectionInfo?.blockId === blockId) {
      setSelectionInfo(null);
    }
  };

  // Trigger Selection AI preview
  const openInlineAi = () => {
    const targetBlk = focusedBlockId ? blocks.find((b) => b.id === focusedBlockId) : blocks[0];
    if (!selectionInfo && targetBlk && targetBlk.content.trim()) {
      setSelectionInfo({
        blockId: targetBlk.id,
        start: 0,
        end: targetBlk.content.length,
        text: targetBlk.content,
      });
    } else if (!selectionInfo && page) {
      onOpenPageAi(page);
      return;
    }
    setInlinePreview('');
    setInlineError(null);
    setShowInlineAiSheet(true);
  };

  const runInlinePreview = async () => {
    if (!selectionInfo || !inlineInstruction.trim()) return;
    setInlineLoading(true);
    setInlineError(null);
    try {
      const res = await api.inlineAiEdit({
        modelRef: defaultModelRef,
        selectedText: selectionInfo.text,
        instruction: inlineInstruction.trim(),
        pageTitle: title || '无标题',
      });
      setInlinePreview(res.previewText);
    } catch (err) {
      setInlineError(err instanceof Error ? err.message : 'AI 预览生成失败');
    } finally {
      setInlineLoading(false);
    }
  };

  const applyInlineResult = (mode: 'replace' | 'insert_below') => {
    if (!selectionInfo || !inlinePreview.trim()) return;
    if (mode === 'replace') {
      updateBlock(
        selectionInfo.blockId,
        (b) => ({
          ...b,
          content:
            b.content.slice(0, selectionInfo.start) +
            inlinePreview.trim() +
            b.content.slice(selectionInfo.end),
        }),
        true
      );
      onNotify('已替换选区内容');
    } else {
      insertBlock('paragraph', selectionInfo.blockId, {}, inlinePreview.trim());
      onNotify('已插入到当前块下方');
    }
    setShowInlineAiSheet(false);
    setSelectionInfo(null);
    setInlinePreview('');
  };

  const handleMetaUpdate = async (patch: Parameters<typeof api.updatePageMeta>[1]) => {
    try {
      const updated = await api.updatePageMeta(pageId, patch);
      latestRevisionRef.current = updated.revision;
      setPage(updated);
      onPageMutated(updated);
      await offlineStore.setPage(updated);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '更新失败');
    }
  };

  const openRevisionsSheet = async () => {
    setShowPageActions(false);
    setShowRevisions(true);
    try {
      const res = await api.getPageRevisions(pageId);
      setRevisions(res.revisions);
    } catch {
      setRevisions([]);
    }
  };

  const restoreRevision = async (revNum: number) => {
    try {
      const restored = await api.restorePageRevision(pageId, revNum);
      latestRevisionRef.current = restored.revision;
      setPage(restored);
      setTitle(restored.title);
      setBlocks(restored.blocks);
      onPageMutated(restored);
      await offlineStore.setPage(restored);
      setShowRevisions(false);
      onNotify(`已恢复至版本 r${revNum}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : '恢复版本失败');
    }
  };

  const exportPageMarkdown = () => {
    const md = blocksToMarkdown(title || '无标题', blocks);
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${(title || 'page').replace(/[\\/:*?"<>|]/g, '_')}.md`;
    a.click();
    URL.revokeObjectURL(url);
    setShowPageActions(false);
    onNotify('已导出 Markdown');
  };

  const resolveConflictKeepBoth = async () => {
    if (!conflictPage) return;
    // Save local draft as a sibling copy, then load latest server page
    try {
      const copy = await api.createPage({
        parentId: conflictPage.parentId,
        title: `${title || '无标题'} (冲突副本)`,
        icon: conflictPage.icon,
      });
      await api.applyPageOps(copy.id, {
        title: `${title || '无标题'} (冲突副本)`,
        operations: [
          {
            type: 'replace_all',
            blocks: blocks.map((b) => ({
              parentBlockId: null,
              type: b.type,
              content: b.content,
              props: b.props,
            })),
          },
        ],
      });
      setPage(conflictPage);
      setTitle(conflictPage.title);
      setBlocks(conflictPage.blocks);
      latestRevisionRef.current = conflictPage.revision;
      setConflictPage(null);
      setSaveState('idle');
      onNotify('已保留你的内容为独立副本，并加载最新版本');
    } catch {
      onNotify('创建副本失败');
    }
  };

  const renderInlineMentions = (text: string) => {
    const regex = /\[\[([a-zA-Z0-9_-]+)\|([^\]]+)\]\]/g;
    if (!regex.test(text)) return null;
    regex.lastIndex = 0;
    const links: { id: string; label: string }[] = [];
    let m: RegExpExecArray | null;
    while ((m = regex.exec(text)) !== null) {
      links.push({ id: m[1], label: m[2] });
    }
    if (links.length === 0) return null;
    return (
      <div className="flex flex-wrap gap-2 mt-1">
        {links.map((lk, idx) => (
          <button
            key={`${lk.id}-${idx}`}
            type="button"
            onClick={() => onOpenPage(lk.id)}
            className="inline-flex items-center gap-1 text-[13px] text-[#2383E2] hover:underline"
          >
            <FileText className="w-3.5 h-3.5" />
            <span>{lk.label}</span>
          </button>
        ))}
      </div>
    );
  };

  const activeCover = COVER_PRESETS.find((c) => c.key === page?.coverKey);
  let numberedIndex = 0;

  if (loading && !page) {
    return (
      <div className="flex-1 flex flex-col bg-[#FFFFFF] dark:bg-[#202020]">
        <div className="h-14 px-4 flex items-center gap-2 border-b border-black/[0.06] dark:border-white/[0.06]">
          <button type="button" onClick={onBack} aria-label="返回" className="w-10 h-10 flex items-center justify-center rounded-full">
            <ChevronLeft className="w-5 h-5" />
          </button>
          <span className="text-[15px] text-[#777773] dark:text-[#ABA9A4]">加载页面中…</span>
        </div>
      </div>
    );
  }

  if (loadError && !page) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-6 text-center bg-[#FFFFFF] dark:bg-[#202020]">
        <p className="text-[15px] text-[#777773] dark:text-[#ABA9A4] mb-4">{loadError}</p>
        <button
          type="button"
          onClick={onBack}
          className="h-10 px-5 rounded-xl bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919] text-[14.5px]"
        >
          返回主页
        </button>
      </div>
    );
  }

  return (
    <div className="relative flex-1 flex flex-col h-full min-h-0 bg-[#FFFFFF] dark:bg-[#202020]">
      {/* Hidden file inputs for image & attachment blocks */}
      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleFileUpload(f, 'image');
          e.target.value = '';
        }}
      />
      <input
        ref={fileInputRef}
        type="file"
        accept=".pdf,.txt,.md,.json,image/*"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void handleFileUpload(f, 'attachment');
          e.target.value = '';
        }}
      />

      {/* Top Navigation Bar (PDF p.6: Back, Breadcrumb/Parent, ···, 完成 when editing) */}
      <header
        className="shrink-0 z-20 px-3 sm:px-5 pb-2 flex items-center justify-between gap-2 bg-[#FFFFFF]/92 dark:bg-[#202020]/92 backdrop-blur-md border-b border-black/[0.05] dark:border-white/[0.05]"
        style={{ paddingTop: 'calc(var(--safe-top) + 8px)' }}
      >
        <div className="flex items-center gap-1 min-w-0">
          <button
            type="button"
            onClick={onBack}
            aria-label={`返回${parentLabel}`}
            className="notion-press h-10 px-2 rounded-xl flex items-center gap-0.5 text-[#777773] dark:text-[#ABA9A4] hover:bg-black/[0.04] dark:hover:bg-white/[0.06] min-w-0"
          >
            <ChevronLeft className="w-[21px] h-[21px] shrink-0" />
            <span className="text-[15px] truncate max-w-[160px] sm:max-w-[260px]">
              {parentLabel}
            </span>
          </button>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {saveState === 'saving' && (
            <span className="text-[12px] text-[#777773] dark:text-[#8E8C87] px-1.5">保存中</span>
          )}
          {(!isOnline || saveState === 'offline') && (
            <span className="text-[12px] text-amber-500 px-1.5">离线草稿</span>
          )}

          <button
            type="button"
            onClick={() => setShowPageActions(true)}
            aria-label="页面更多操作"
            className="w-10 h-10 rounded-full flex items-center justify-center text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
          >
            <MoreHorizontal className="w-[20px] h-[20px]" />
          </button>

          {isEditing && (
            <button
              type="button"
              onClick={() => {
                setIsEditing(false);
                setFocusedBlockId(null);
                setSelectionInfo(null);
                (document.activeElement as HTMLElement | null)?.blur();
              }}
              className="h-9 px-3 rounded-lg text-[15px] font-medium text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
            >
              完成
            </button>
          )}
        </div>
      </header>

      {/* Conflict Alert Banner (Never silently overwrites per PDF p.13) */}
      {saveState === 'conflict' && conflictPage && (
        <div className="shrink-0 px-4 py-2.5 bg-amber-500/15 border-b border-amber-500/30 flex flex-wrap items-center justify-between gap-2 text-[13.5px]">
          <span className="text-amber-700 dark:text-amber-300">
            检测到版本冲突（服务端已更新至 r{conflictPage.revision}），已暂存你的本地修改。
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={resolveConflictKeepBoth}
              className="h-8 px-3 rounded-lg bg-amber-600 text-white text-[12.5px] font-medium"
            >
              保留两份内容
            </button>
            <button
              type="button"
              onClick={() => {
                setPage(conflictPage);
                setTitle(conflictPage.title);
                setBlocks(conflictPage.blocks);
                latestRevisionRef.current = conflictPage.revision;
                setConflictPage(null);
                setSaveState('idle');
              }}
              className="h-8 px-3 rounded-lg bg-black/10 dark:bg-white/10 text-[12.5px]"
            >
              载入最新
            </button>
          </div>
        </div>
      )}

      {/* Main Single-Column Document Scroll Container */}
      <main ref={mainScrollRef} className="notion-scroll flex-1">
        {/* Optional Cover Banner */}
        {activeCover && (
          <div
            className={`relative h-28 sm:h-36 w-full bg-gradient-to-r ${activeCover.style}`}
          >
            <button
              type="button"
              onClick={() => setShowCoverPicker(true)}
              className="absolute right-4 bottom-3 h-8 px-2.5 rounded-lg bg-black/35 text-white/90 text-[12px] backdrop-blur-sm hover:bg-black/50"
            >
              更换封面
            </button>
          </div>
        )}

        <div className="max-w-[720px] mx-auto px-5 sm:px-8 pt-6 pb-36">
          {/* Subtle "添加图标 / 添加封面" affordance bar (PDF p.6) */}
          <div className="flex items-center gap-3 mb-2 text-[13px] text-[#777773] dark:text-[#7D7C78]">
            {!page?.icon && (
              <button
                type="button"
                onClick={() => setShowIconPicker(true)}
                className="py-1 hover:text-[#272725] dark:hover:text-[#EBEBEB] transition-colors"
              >
                添加图标
              </button>
            )}
            {!page?.coverKey && (
              <button
                type="button"
                onClick={() => setShowCoverPicker(true)}
                className="py-1 hover:text-[#272725] dark:hover:text-[#EBEBEB] transition-colors"
              >
                添加封面
              </button>
            )}
          </div>

          {/* Page Icon */}
          {page?.icon && (
            <button
              type="button"
              onClick={() => setShowIconPicker(true)}
              aria-label="更换页面图标"
              className="mb-2 text-[40px] leading-none hover:opacity-80 transition-opacity"
            >
              {page.icon}
            </button>
          )}

          {/* Editable Document Title (30-34px bold per PDF p.7) */}
          <textarea
            value={title}
            onChange={(e) => {
              handleTitleChange(e.target.value);
              autoResizeTextarea(e.target);
            }}
            onFocus={() => setIsEditing(true)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !isComposingRef.current) {
                e.preventDefault();
                const firstId = blocks[0]?.id;
                if (firstId) {
                  setFocusedBlockId(firstId);
                  blockInputRefs.current[firstId]?.focus();
                } else {
                  insertBlock('paragraph', null);
                }
              }
            }}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            rows={1}
            placeholder="无标题"
            aria-label="页面标题"
            className="w-full bg-transparent resize-none overflow-hidden text-[30px] sm:text-[34px] font-bold leading-[1.2] tracking-[-0.02em] text-[#272725] dark:text-[#EBEBEB] placeholder:text-[#ABA9A4]/50 focus:outline-none mb-4"
          />

          {/* Inline Selection Floating Bar (PDF p.6: ✳ AI | 复制 | Aa | ···) */}
          {selectionInfo && (
            <div className="sticky top-2 z-20 mb-3 flex justify-center">
              <div className="inline-flex items-center gap-0.5 p-1 rounded-xl bg-[#FFFFFF] dark:bg-[#2C2C2A] border border-black/[0.10] dark:border-white/[0.12] shadow-lg">
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={openInlineAi}
                  className="h-9 px-3 rounded-lg flex items-center gap-1.5 text-[14px] font-medium text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
                >
                  <Sparkles className="w-4 h-4" />
                  <span>AI</span>
                </button>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    navigator.clipboard?.writeText(selectionInfo.text).catch(() => {});
                    onNotify('已复制选区');
                  }}
                  className="h-9 px-3 rounded-lg text-[14px] text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
                >
                  复制
                </button>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setShowFormatSheet(true)}
                  className="h-9 px-3 rounded-lg text-[14px] font-medium text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
                >
                  Aa
                </button>
              </div>
            </div>
          )}

          {/* Structured Blocks List */}
          <div className="space-y-1.5" data-testid="editor-blocks">
            {blocks.map((block) => {
              if (block.type === 'numbered_list') {
                numberedIndex += 1;
              } else {
                numberedIndex = 0;
              }
              const currentNum = numberedIndex;
              const isFocused = focusedBlockId === block.id;

              const commonTextareaProps = {
                ref: (el: HTMLTextAreaElement | null) => {
                  if (el) {
                    if (blockInputRefs.current[block.id] !== el) {
                      blockInputRefs.current[block.id] = el;
                      autoResizeTextarea(el, mainScrollRef.current);
                    }
                  } else {
                    delete blockInputRefs.current[block.id];
                  }
                },
                value: block.content,
                rows: 1,
                onFocus: () => {
                  setFocusedBlockId(block.id);
                  setIsEditing(true);
                },
                onSelect: (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
                  handleTextareaSelect(block.id, e.currentTarget);
                },
                onCompositionStart: () => {
                  isComposingRef.current = true;
                },
                onCompositionEnd: () => {
                  isComposingRef.current = false;
                },
                onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => {
                  autoResizeTextarea(e.target, mainScrollRef.current);
                  updateBlock(block.id, (b) => ({ ...b, content: e.target.value }));
                },
                onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
                  if (isComposingRef.current) return;
                  if (e.key === 'Enter' && !e.shiftKey && block.type !== 'code') {
                    e.preventDefault();
                    const nextType: BlockType =
                      block.type === 'bullet_list' || block.type === 'numbered_list' || block.type === 'todo'
                        ? block.type
                        : 'paragraph';
                    insertBlock(nextType, block.id);
                  } else if (e.key === 'Backspace' && block.content === '' && blocks.length > 1) {
                    e.preventDefault();
                    if (block.type !== 'paragraph') {
                      updateBlock(block.id, (b) => ({ ...b, type: 'paragraph' }), true);
                    } else {
                      deleteBlock(block.id);
                    }
                  }
                },
              };

              if (block.type === 'divider') {
                return (
                  <div
                    key={block.id}
                    onClick={() => {
                      setFocusedBlockId(block.id);
                      setIsEditing(true);
                    }}
                    className={`py-3 cursor-pointer rounded ${isFocused ? 'bg-black/[0.04] dark:bg-white/[0.05]' : ''}`}
                  >
                    <hr className="border-black/[0.10] dark:border-white/[0.12]" />
                  </div>
                );
              }

              if (block.type === 'subpage') {
                return (
                  <button
                    key={block.id}
                    type="button"
                    onClick={() => {
                      if (block.props.targetPageId) onOpenPage(block.props.targetPageId);
                    }}
                    className="notion-press w-full min-h-[44px] px-2.5 py-2 rounded-lg flex items-center gap-2.5 text-left hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
                  >
                    <NotionPageIcon className="w-[18px] h-[18px] text-[#777773] dark:text-[#8E8C87] shrink-0" />
                    <span className="text-[16.5px] text-[#272725] dark:text-[#EBEBEB] underline decoration-black/20 dark:decoration-white/20 underline-offset-4 truncate">
                      {block.content || '无标题子页面'}
                    </span>
                  </button>
                );
              }

              if (block.type === 'table') {
                const rows = block.props.rows || [
                  ['列 1', '列 2'],
                  ['', ''],
                ];
                const updateCell = (rIdx: number, cIdx: number, val: string) => {
                  const nextRows = rows.map((r, i) => (i === rIdx ? r.map((c, j) => (j === cIdx ? val : c)) : r));
                  updateBlock(block.id, (b) => ({ ...b, props: { ...b.props, rows: nextRows } }));
                };
                const addRow = () => {
                  const cols = rows[0]?.length || 2;
                  const nextRows = [...rows, Array(cols).fill('')];
                  updateBlock(block.id, (b) => ({ ...b, props: { ...b.props, rows: nextRows } }), true);
                };
                const addCol = () => {
                  const nextRows = rows.map((r, i) => [...r, i === 0 ? `列 ${r.length + 1}` : '']);
                  updateBlock(block.id, (b) => ({ ...b, props: { ...b.props, rows: nextRows } }), true);
                };

                return (
                  <div key={block.id} className="my-3 overflow-x-auto">
                    <table className="w-full border-collapse text-[14.5px] tabular-nums">
                      <tbody>
                        {rows.map((row, rIdx) => (
                          <tr key={rIdx} className={rIdx === 0 ? 'bg-black/[0.035] dark:bg-white/[0.05]' : ''}>
                            {row.map((cell, cIdx) => (
                              <td
                                key={cIdx}
                                className="border border-black/[0.10] dark:border-white/[0.12] p-0 min-w-[96px]"
                              >
                                <input
                                  type="text"
                                  value={cell}
                                  onFocus={() => {
                                    setFocusedBlockId(block.id);
                                    setIsEditing(true);
                                  }}
                                  onChange={(e) => updateCell(rIdx, cIdx, e.target.value)}
                                  className={`w-full px-2.5 py-2 bg-transparent text-[14.5px] focus:outline-none focus:bg-[#2383E2]/10 ${
                                    rIdx === 0 ? 'font-semibold' : ''
                                  }`}
                                />
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <div className="flex items-center gap-2 mt-1.5">
                      <button
                        type="button"
                        onClick={addRow}
                        className="h-8 px-2.5 rounded-lg text-[12.5px] text-[#777773] dark:text-[#ABA9A4] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                      >
                        + 添加行
                      </button>
                      <button
                        type="button"
                        onClick={addCol}
                        className="h-8 px-2.5 rounded-lg text-[12.5px] text-[#777773] dark:text-[#ABA9A4] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
                      >
                        + 添加列
                      </button>
                    </div>
                  </div>
                );
              }

              if (block.type === 'image') {
                return (
                  <figure key={block.id} className="my-3">
                    {block.props.url ? (
                      <img
                        src={block.props.url}
                        alt={block.props.caption || '页面图片'}
                        referrerPolicy="no-referrer"
                        className="w-full max-h-[420px] object-contain rounded-xl border border-black/[0.08] dark:border-white/[0.08] bg-black/[0.03] dark:bg-white/[0.03]"
                      />
                    ) : (
                      <div className="h-32 rounded-xl border border-black/[0.08] dark:border-white/[0.08] flex items-center justify-center text-[#777773]">
                        图片资源不可用
                      </div>
                    )}
                    <input
                      type="text"
                      value={block.props.caption || ''}
                      onChange={(e) =>
                        updateBlock(block.id, (b) => ({ ...b, props: { ...b.props, caption: e.target.value } }))
                      }
                      placeholder="添加图片说明…"
                      className="w-full mt-1.5 text-[13px] text-[#777773] dark:text-[#8E8C87] bg-transparent focus:outline-none"
                    />
                  </figure>
                );
              }

              if (block.type === 'attachment') {
                const sizeKb = block.props.fileSize ? `${Math.max(1, Math.round(block.props.fileSize / 1024))} KB` : '';
                return (
                  <div
                    key={block.id}
                    className="my-2 px-3.5 py-3 rounded-xl bg-[#F4F4F3] dark:bg-[#2B2B29] border border-black/[0.07] dark:border-white/[0.08] flex items-center justify-between gap-3"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <Paperclip className="w-4 h-4 shrink-0 text-[#777773] dark:text-[#ABA9A4]" />
                      <div className="min-w-0">
                        <div className="text-[14.5px] font-medium truncate">
                          {block.props.fileName || '附件'}
                        </div>
                        {sizeKb && (
                          <div className="text-[12px] text-[#777773] dark:text-[#8E8C87] tabular-nums">
                            {sizeKb}
                          </div>
                        )}
                      </div>
                    </div>
                    {block.props.url && (
                      <a
                        href={block.props.url}
                        download={block.props.fileName}
                        className="shrink-0 h-9 px-3 rounded-lg flex items-center gap-1.5 text-[13px] bg-black/[0.06] dark:bg-white/[0.08]"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>下载</span>
                      </a>
                    )}
                  </div>
                );
              }

              if (block.type === 'todo') {
                return (
                  <div key={block.id} className="flex items-start gap-2.5 py-0.5">
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={Boolean(block.props.checked)}
                      aria-label={`勾选待办：${block.content || '空项'}`}
                      onClick={() =>
                        updateBlock(
                          block.id,
                          (b) => ({ ...b, props: { ...b.props, checked: !b.props.checked } }),
                          true
                        )
                      }
                      className={`mt-1 shrink-0 w-[19px] h-[19px] rounded-[5px] border flex items-center justify-center transition-colors ${
                        block.props.checked
                          ? 'bg-[#2383E2] border-[#2383E2] text-white'
                          : 'border-black/30 dark:border-white/30 bg-transparent'
                      }`}
                    >
                      {block.props.checked && <Check className="w-3.5 h-3.5" strokeWidth={2.5} />}
                    </button>
                    <textarea
                      {...commonTextareaProps}
                      placeholder="待办事项"
                      className={`flex-1 bg-transparent resize-none overflow-hidden text-[16.5px] leading-[1.55] focus:outline-none ${
                        block.props.checked
                          ? 'line-through text-[#777773] dark:text-[#7D7C78]'
                          : 'text-[#272725] dark:text-[#EBEBEB]'
                      }`}
                    />
                  </div>
                );
              }

              if (block.type === 'toggle') {
                const collapsed = Boolean(block.props.collapsed);
                return (
                  <div key={block.id} className="py-1">
                    <div className="flex items-start gap-1.5">
                      <button
                        type="button"
                        aria-expanded={!collapsed}
                        aria-label={collapsed ? '展开折叠块' : '收起折叠块'}
                        onClick={() =>
                          updateBlock(block.id, (b) => ({
                            ...b,
                            props: { ...b.props, collapsed: !b.props.collapsed },
                          }))
                        }
                        className="mt-0.5 shrink-0 w-7 h-7 rounded-md flex items-center justify-center text-[#777773] dark:text-[#ABA9A4] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
                      >
                        {collapsed ? <ChevronRight className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                      </button>
                      <textarea
                        {...commonTextareaProps}
                        placeholder="折叠标题"
                        className="flex-1 bg-transparent resize-none overflow-hidden text-[16.5px] font-medium leading-[1.5] text-[#272725] dark:text-[#EBEBEB] focus:outline-none"
                      />
                    </div>
                    {!collapsed && (
                      <div className="pl-8 pt-1">
                        <textarea
                          value={block.props.details || ''}
                          onFocus={() => {
                            setFocusedBlockId(block.id);
                            setIsEditing(true);
                          }}
                          onChange={(e) => {
                            autoResizeTextarea(e.target);
                            updateBlock(block.id, (b) => ({
                              ...b,
                              props: { ...b.props, details: e.target.value },
                            }));
                          }}
                          rows={2}
                          placeholder="在折叠块内输入补充说明…"
                          className="w-full bg-transparent resize-none text-[15.5px] leading-[1.55] text-[#555552] dark:text-[#C5C4BF] focus:outline-none"
                        />
                      </div>
                    )}
                  </div>
                );
              }

              if (block.type === 'callout') {
                return (
                  <div
                    key={block.id}
                    className="my-2 px-3.5 py-3 rounded-xl bg-[#F4F4F3] dark:bg-[#2B2B29] border border-black/[0.06] dark:border-white/[0.07] flex items-start gap-2.5"
                  >
                    <span className="shrink-0 text-[18px] leading-[1.45] select-none">
                      {block.props.icon || '💡'}
                    </span>
                    <textarea
                      {...commonTextareaProps}
                      placeholder="输入提示内容…"
                      className="flex-1 bg-transparent resize-none overflow-hidden text-[15.5px] leading-[1.55] text-[#272725] dark:text-[#EBEBEB] focus:outline-none"
                    />
                  </div>
                );
              }

              if (block.type === 'quote') {
                return (
                  <div
                    key={block.id}
                    className="my-2 px-4 py-2.5 rounded-lg bg-black/[0.025] dark:bg-white/[0.035] border border-black/[0.06] dark:border-white/[0.06]"
                  >
                    <textarea
                      {...commonTextareaProps}
                      placeholder="引用文本…"
                      className="w-full bg-transparent resize-none overflow-hidden text-[16px] leading-[1.55] text-[#454542] dark:text-[#D1D0CB] focus:outline-none"
                    />
                  </div>
                );
              }

              if (block.type === 'code') {
                return (
                  <div
                    key={block.id}
                    className="my-2.5 rounded-xl bg-[#F4F4F3] dark:bg-[#191919] border border-black/[0.07] dark:border-white/[0.08] overflow-hidden"
                  >
                    <div className="px-3.5 py-1.5 border-b border-black/[0.06] dark:border-white/[0.06] flex items-center justify-between">
                      <input
                        type="text"
                        value={block.props.language || 'text'}
                        onChange={(e) =>
                          updateBlock(block.id, (b) => ({ ...b, props: { ...b.props, language: e.target.value } }))
                        }
                        aria-label="代码语言"
                        className="bg-transparent text-[12px] font-mono text-[#777773] dark:text-[#8E8C87] focus:outline-none w-28"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard?.writeText(block.content).catch(() => {});
                          onNotify('已复制代码');
                        }}
                        className="text-[12px] text-[#777773] dark:text-[#8E8C87] hover:text-[#272725] dark:hover:text-[#EBEBEB]"
                      >
                        复制
                      </button>
                    </div>
                    <textarea
                      {...commonTextareaProps}
                      placeholder="// 输入代码…"
                      className="w-full p-3.5 bg-transparent resize-none overflow-hidden font-mono text-[14px] leading-[1.55] text-[#272725] dark:text-[#E2E2DE] focus:outline-none"
                    />
                  </div>
                );
              }

              if (block.type === 'bullet_list' || block.type === 'numbered_list') {
                return (
                  <div key={block.id} className="flex items-start gap-2.5 py-0.5">
                    <span className="shrink-0 w-5 text-right select-none text-[16px] leading-[1.55] text-[#777773] dark:text-[#ABA9A4] tabular-nums">
                      {block.type === 'bullet_list' ? '•' : `${currentNum}.`}
                    </span>
                    <div className="flex-1 min-w-0">
                      <textarea
                        {...commonTextareaProps}
                        placeholder="列表项"
                        className="w-full bg-transparent resize-none overflow-hidden text-[16.5px] leading-[1.55] text-[#272725] dark:text-[#EBEBEB] focus:outline-none"
                      />
                      {renderInlineMentions(block.content)}
                    </div>
                  </div>
                );
              }

              const typographyClass =
                block.type === 'heading_1'
                  ? 'text-[25px] font-bold leading-[1.3] mt-4 mb-1 tracking-[-0.015em]'
                  : block.type === 'heading_2'
                  ? 'text-[20.5px] font-semibold leading-[1.35] mt-3.5 mb-0.5 tracking-[-0.01em]'
                  : block.type === 'heading_3'
                  ? 'text-[18px] font-semibold leading-[1.4] mt-2.5'
                  : 'text-[16.5px] leading-[1.58]';

              return (
                <div key={block.id} className="py-0.5">
                  <textarea
                    {...commonTextareaProps}
                    placeholder={block.type === 'paragraph' ? '输入内容，或点底部 + 插入块…' : '标题'}
                    className={`w-full bg-transparent resize-none overflow-hidden text-[#272725] dark:text-[#EBEBEB] placeholder:text-[#ABA9A4]/45 focus:outline-none ${typographyClass}`}
                  />
                  {renderInlineMentions(block.content)}
                </div>
              );
            })}

            {/* Tap empty canvas area below blocks to append & focus */}
            <button
              type="button"
              onClick={() => insertBlock('paragraph', blocks[blocks.length - 1]?.id ?? null)}
              aria-label="在末尾添加新段落"
              className="w-full h-16 text-left text-[15px] text-transparent hover:text-[#777773]/60 transition-colors"
            >
              点击此处继续输入…
            </button>
          </div>

          {/* Backlinks Footer (only shown when referenced by other pages) */}
          {page && page.backlinks && page.backlinks.length > 0 && (
            <div className="mt-8 pt-4 border-t border-black/[0.07] dark:border-white/[0.08]">
              <div className="text-[12.5px] font-medium text-[#777773] dark:text-[#8E8C87] mb-2">
                反向链接 ({page.backlinks.length})
              </div>
              <div className="space-y-1">
                {page.backlinks.map((bl) => (
                  <button
                    key={bl.pageId}
                    type="button"
                    onClick={() => onOpenPage(bl.pageId)}
                    className="w-full min-h-[40px] px-2.5 py-1.5 rounded-lg flex items-center gap-2 text-left text-[14.5px] text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.04] dark:hover:bg-white/[0.05]"
                  >
                    <span>{bl.icon || '📄'}</span>
                    <span className="truncate">{bl.title}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </main>

      {/* Bottom Bar: Mobile Edit Toolbar when editing (PDF p.6), OR Floating Page AI dock when reading */}
      <AnimatePresence mode="wait" initial={false}>
      {isEditing ? (
        <motion.div
          key="edit-toolbar"
          initial={{ y: 24, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: 24, opacity: 0 }}
          transition={NOTION_SPRINGS.actionSheet}
          className="shrink-0 z-30 border-t border-black/[0.08] dark:border-white/[0.09] bg-[#F8F8F7] dark:bg-[#262624] px-2 py-1.5 flex items-center gap-1 overflow-x-auto will-change-transform"
          style={{ paddingBottom: 'calc(var(--safe-bottom) + 6px)' }}
          role="toolbar"
          aria-label="编辑工具栏"
        >
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={openInlineAi}
            aria-label="AI 编辑"
            className="shrink-0 h-10 px-3 rounded-xl flex items-center gap-1.5 text-[14px] font-medium text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
          >
            <Sparkles className="w-[17px] h-[17px]" />
            <span>AI</span>
          </button>

          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setShowInsertSheet(true)}
            aria-label="插入内容块"
            className="shrink-0 w-10 h-10 rounded-xl flex items-center justify-center text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
          >
            <Plus className="w-[20px] h-[20px]" />
          </button>

          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setShowMentionSheet(true)}
            aria-label="引用其他页面"
            className="shrink-0 w-10 h-10 rounded-xl flex items-center justify-center text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
          >
            <AtSign className="w-[18px] h-[18px]" />
          </button>

          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setShowFormatSheet(true)}
            aria-label="格式与块类型"
            className="shrink-0 h-10 px-2.5 rounded-xl flex items-center justify-center text-[15px] font-semibold text-[#272725] dark:text-[#EBEBEB] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
          >
            Aa
          </button>

          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            aria-label="撤销"
            className="shrink-0 w-10 h-10 rounded-xl flex items-center justify-center text-[#272725] dark:text-[#EBEBEB] disabled:opacity-35 hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
          >
            <Undo2 className="w-[18px] h-[18px]" />
          </button>

          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleRedo}
            disabled={redoStack.length === 0}
            aria-label="重做"
            className="shrink-0 w-10 h-10 rounded-xl flex items-center justify-center text-[#272725] dark:text-[#EBEBEB] disabled:opacity-35 hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
          >
            <Redo2 className="w-[18px] h-[18px]" />
          </button>

          <div className="w-px h-5 bg-black/[0.08] dark:bg-white/[0.10] mx-0.5 shrink-0" />

          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => focusedBlockId && moveBlock(focusedBlockId, -1)}
            aria-label="上移当前块"
            className="shrink-0 w-9 h-10 rounded-xl flex items-center justify-center text-[#777773] dark:text-[#ABA9A4] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
          >
            <ArrowUp className="w-[17px] h-[17px]" />
          </button>

          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => focusedBlockId && moveBlock(focusedBlockId, 1)}
            aria-label="下移当前块"
            className="shrink-0 w-9 h-10 rounded-xl flex items-center justify-center text-[#777773] dark:text-[#ABA9A4] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
          >
            <ArrowDown className="w-[17px] h-[17px]" />
          </button>

          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => focusedBlockId && deleteBlock(focusedBlockId)}
            aria-label="删除当前块"
            className="shrink-0 w-9 h-10 rounded-xl flex items-center justify-center text-red-500 hover:bg-red-500/10"
          >
            <Trash2 className="w-[17px] h-[17px]" />
          </button>
        </motion.div>
      ) : (
        /* Reading mode floating Page AI + Insert dock */
        <motion.div
          key="reading-dock"
          initial={{ y: 18, opacity: 0, scale: 0.97 }}
          animate={{ y: 0, opacity: 1, scale: 1 }}
          exit={{ y: 18, opacity: 0, scale: 0.97 }}
          transition={NOTION_SPRINGS.dock}
          className="pointer-events-none absolute inset-x-0 bottom-0 z-20 px-5 sm:px-8 flex items-center justify-center gap-2.5 will-change-transform"
          style={{ paddingBottom: 'calc(var(--safe-bottom) + 12px)' }}
        >
          <button
            type="button"
            onClick={() => setShowInsertSheet(true)}
            aria-label="插入内容块"
            className="pointer-events-auto notion-glass notion-press w-12 h-12 rounded-full flex items-center justify-center text-[#272725] dark:text-[#EBEBEB]"
          >
            <Plus className="w-5 h-5" />
          </button>
          <button
            type="button"
            onClick={() => page && onOpenPageAi({ ...page, title, blocks })}
            aria-label="向当前页提问 AI"
            className="pointer-events-auto notion-glass notion-press flex-1 max-w-[320px] h-12 rounded-full px-3 flex items-center gap-2.5 text-left"
          >
            <NotionAiAvatar size={28} className="shrink-0" />
            <span className="text-[15.5px] text-[#777773] dark:text-[#ABA9A4] truncate">
              针对此页问 AI
            </span>
          </button>
          <button
            type="button"
            onClick={() => onCreateSubpage(pageId)}
            aria-label="新建子页面"
            title="新建子页面"
            className="pointer-events-auto notion-glass notion-press w-12 h-12 rounded-full flex items-center justify-center text-[#272725] dark:text-[#EBEBEB]"
          >
            <FilePlus className="w-[19px] h-[19px]" />
          </button>
        </motion.div>
      )}
      </AnimatePresence>

      {/* + Insert Block Sheet */}
      <ActionSheet open={showInsertSheet} title="插入内容块" onClose={() => setShowInsertSheet(false)}>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1 px-1 pb-2">
          {BLOCK_PICKER_ITEMS.map((item) => (
            <button
              key={item.type}
              type="button"
              onClick={() => insertBlock(item.type, focusedBlockId)}
              className="min-h-[48px] px-3 py-2 rounded-xl flex items-center gap-3 text-left hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
            >
              <span className="w-8 h-8 rounded-lg bg-[#F4F4F3] dark:bg-[#333331] flex items-center justify-center text-[#272725] dark:text-[#EBEBEB] shrink-0">
                {item.icon}
              </span>
              <div className="min-w-0">
                <div className="text-[14.5px] font-medium text-[#272725] dark:text-[#EBEBEB]">{item.label}</div>
                <div className="text-[12px] text-[#777773] dark:text-[#8E8C87] truncate">{item.desc}</div>
              </div>
            </button>
          ))}

          <button
            type="button"
            onClick={() => {
              setShowInsertSheet(false);
              imageInputRef.current?.click();
            }}
            className="min-h-[48px] px-3 py-2 rounded-xl flex items-center gap-3 text-left hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
          >
            <span className="w-8 h-8 rounded-lg bg-[#F4F4F3] dark:bg-[#333331] flex items-center justify-center shrink-0">
              <ImageIcon className="w-4 h-4" />
            </span>
            <div>
              <div className="text-[14.5px] font-medium">图片</div>
              <div className="text-[12px] text-[#777773] dark:text-[#8E8C87]">上传 PNG / JPG / WebP</div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              setShowInsertSheet(false);
              fileInputRef.current?.click();
            }}
            className="min-h-[48px] px-3 py-2 rounded-xl flex items-center gap-3 text-left hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
          >
            <span className="w-8 h-8 rounded-lg bg-[#F4F4F3] dark:bg-[#333331] flex items-center justify-center shrink-0">
              <Paperclip className="w-4 h-4" />
            </span>
            <div>
              <div className="text-[14.5px] font-medium">文件附件</div>
              <div className="text-[12px] text-[#777773] dark:text-[#8E8C87]">上传 PDF / Markdown / 文本</div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => {
              setShowInsertSheet(false);
              onCreateSubpage(pageId);
            }}
            className="min-h-[48px] px-3 py-2 rounded-xl flex items-center gap-3 text-left hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
          >
            <span className="w-8 h-8 rounded-lg bg-[#F4F4F3] dark:bg-[#333331] flex items-center justify-center shrink-0">
              <FilePlus className="w-4 h-4" />
            </span>
            <div>
              <div className="text-[14.5px] font-medium">子页面</div>
              <div className="text-[12px] text-[#777773] dark:text-[#8E8C87]">在当前页下新建嵌套页面</div>
            </div>
          </button>
        </div>
      </ActionSheet>

      {/* Format & Turn-Into Sheet (Aa) */}
      <ActionSheet open={showFormatSheet} title="文字格式与块转换" onClose={() => setShowFormatSheet(false)}>
        <div className="p-2 space-y-4">
          <div>
            <div className="text-[12.5px] text-[#777773] dark:text-[#8E8C87] mb-2 px-1">行内强调</div>
            <div className="grid grid-cols-4 gap-2">
              <button
                type="button"
                onClick={() => wrapSelectionFormat('**')}
                className="h-11 rounded-xl bg-[#F4F4F3] dark:bg-[#333331] font-bold text-[15px]"
              >
                B
              </button>
              <button
                type="button"
                onClick={() => wrapSelectionFormat('*')}
                className="h-11 rounded-xl bg-[#F4F4F3] dark:bg-[#333331] italic text-[15px]"
              >
                I
              </button>
              <button
                type="button"
                onClick={() => wrapSelectionFormat('~~')}
                className="h-11 rounded-xl bg-[#F4F4F3] dark:bg-[#333331] line-through text-[15px]"
              >
                S
              </button>
              <button
                type="button"
                onClick={() => wrapSelectionFormat('`')}
                className="h-11 rounded-xl bg-[#F4F4F3] dark:bg-[#333331] font-mono text-[14px]"
              >
                {'<>'}
              </button>
            </div>
          </div>

          {focusedBlockId && (
            <div>
              <div className="text-[12.5px] text-[#777773] dark:text-[#8E8C87] mb-2 px-1">转换当前块为</div>
              <div className="grid grid-cols-2 gap-1.5">
                {BLOCK_PICKER_ITEMS.filter((i) => i.type !== 'table' && i.type !== 'divider').map((item) => (
                  <button
                    key={item.type}
                    type="button"
                    onClick={() => {
                      updateBlock(focusedBlockId, (b) => ({ ...b, type: item.type }), true);
                      setShowFormatSheet(false);
                    }}
                    className="h-11 px-3 rounded-xl flex items-center gap-2.5 text-[14.5px] bg-[#F4F4F3] dark:bg-[#333331] hover:bg-[#E8E8E6] dark:hover:bg-[#3D3D3A]"
                  >
                    {item.icon}
                    <span>{item.label}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </ActionSheet>

      {/* @ Page Mention Picker */}
      <ActionSheet open={showMentionSheet} title="引用工作区页面" onClose={() => setShowMentionSheet(false)}>
        <div className="space-y-0.5 px-1 pb-2">
          {allPages
            .filter((p) => p.id !== pageId)
            .map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => insertPageMention(p)}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-2.5 text-left text-[15px] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
              >
                <span>{p.icon || '📄'}</span>
                <span className="truncate">{p.title || '无标题'}</span>
              </button>
            ))}
        </div>
      </ActionSheet>

      {/* Selection AI Diff & Preview Sheet (PDF p.6: 使用 AI 编辑) */}
      <ActionSheet
        open={showInlineAiSheet}
        title="使用 AI 编辑"
        subtitle="仅作用于当前选区，不改动页面其余内容块"
        onClose={() => setShowInlineAiSheet(false)}
      >
        <div className="p-2 space-y-3">
          {selectionInfo && (
            <div className="p-3 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] text-[13.5px] text-[#777773] dark:text-[#ABA9A4] max-h-24 overflow-y-auto">
              {selectionInfo.text}
            </div>
          )}

          <div className="flex flex-wrap gap-1.5">
            {['保留原意，重新排版', '精简为更凝练的一句话', '提炼核心要点', '润色语言表达'].map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setInlineInstruction(preset)}
                className={`h-8 px-2.5 rounded-lg text-[12.5px] transition-colors ${
                  inlineInstruction === preset
                    ? 'bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919]'
                    : 'bg-[#F4F4F3] dark:bg-[#333331] text-[#272725] dark:text-[#EBEBEB]'
                }`}
              >
                {preset}
              </button>
            ))}
          </div>

          <div className="flex gap-2">
            <input
              type="text"
              value={inlineInstruction}
              onChange={(e) => setInlineInstruction(e.target.value)}
              placeholder="输入 AI 编辑要求…"
              className="flex-1 h-11 px-3.5 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10] focus:outline-none focus:border-[#2383E2]"
            />
            <button
              type="button"
              onClick={runInlinePreview}
              disabled={inlineLoading || !inlineInstruction.trim()}
              className="h-11 px-4 rounded-xl text-[14.5px] font-medium bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919] disabled:opacity-40 whitespace-nowrap"
            >
              {inlineLoading ? '生成中…' : '生成预览'}
            </button>
          </div>

          {inlineError && (
            <div className="p-3 rounded-xl bg-red-500/10 text-red-500 text-[13.5px]">{inlineError}</div>
          )}

          {inlineLoading && (
            <div className="p-3.5 rounded-2xl bg-[#F7F7F5] dark:bg-[#232321] border border-black/[0.06] dark:border-white/[0.07] flex items-center gap-2.5">
              <div className="relative shrink-0 flex items-center justify-center">
                <NotionAiAvatar size={24} mood="thinking" />
                <span className="pointer-events-none absolute -inset-1 rounded-full border border-black/[0.08] dark:border-white/[0.12] animate-ping opacity-25" />
              </div>
              <span className="notion-shimmer-text text-[14px] font-medium">
                正在结合上下文改写选区…
              </span>
            </div>
          )}

          {inlinePreview && !inlineLoading && (
            <div className="space-y-3 pt-1">
              <div className="text-[12.5px] text-[#777773] dark:text-[#8E8C87]">预览结果</div>
              <div className="p-3.5 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] border border-black/[0.08] dark:border-white/[0.10] text-[15px] leading-[1.55] whitespace-pre-wrap">
                {inlinePreview}
              </div>

              <button
                type="button"
                onClick={() => applyInlineResult('replace')}
                className="w-full h-11 rounded-xl font-medium text-[15px] bg-[#272725] dark:bg-[#EBEBEB] text-white dark:text-[#191919]"
              >
                替换选区
              </button>

              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => applyInlineResult('insert_below')}
                  className="h-10 rounded-xl text-[13.5px] bg-[#F4F4F3] dark:bg-[#333331]"
                >
                  插入下方
                </button>
                <button
                  type="button"
                  onClick={runInlinePreview}
                  className="h-10 rounded-xl text-[13.5px] bg-[#F4F4F3] dark:bg-[#333331] flex items-center justify-center gap-1"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>重新生成</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowInlineAiSheet(false)}
                  className="h-10 rounded-xl text-[13.5px] text-[#777773] dark:text-[#ABA9A4]"
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </div>
      </ActionSheet>

      {/* Page Actions Sheet (···) */}
      <ActionSheet open={showPageActions} title={title || '页面操作'} onClose={() => setShowPageActions(false)}>
        <div className="space-y-0.5 px-1 pb-1">
          <button
            type="button"
            onClick={() => {
              if (page) void handleMetaUpdate({ favorite: !page.favorite });
              setShowPageActions(false);
            }}
            className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
          >
            <Star className={`w-[18px] h-[18px] ${page?.favorite ? 'fill-amber-400 text-amber-400' : 'text-[#777773]'}`} />
            <span>{page?.favorite ? '取消收藏' : '收藏页面'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setShowPageActions(false);
              setShowIconPicker(true);
            }}
            className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
          >
            <Sparkles className="w-[18px] h-[18px] text-[#777773]" />
            <span>设置图标</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setShowPageActions(false);
              setShowCoverPicker(true);
            }}
            className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
          >
            <ImageIcon className="w-[18px] h-[18px] text-[#777773]" />
            <span>设置封面</span>
          </button>

          <button
            type="button"
            onClick={openRevisionsSheet}
            className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
          >
            <History className="w-[18px] h-[18px] text-[#777773]" />
            <span>版本历史与恢复</span>
            {page && <span className="ml-auto text-[12.5px] text-[#777773] tabular-nums">r{page.revision}</span>}
          </button>

          <button
            type="button"
            onClick={() => {
              setShowPageActions(false);
              setShowMovePicker(true);
            }}
            className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
          >
            <FolderInput className="w-[18px] h-[18px] text-[#777773]" />
            <span>移动到…</span>
          </button>

          <button
            type="button"
            onClick={exportPageMarkdown}
            className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
          >
            <Download className="w-[18px] h-[18px] text-[#777773]" />
            <span>导出 Markdown</span>
          </button>

          <button
            type="button"
            onClick={() => {
              navigator.clipboard?.writeText(`${window.location.origin}/page/${pageId}`).catch(() => {});
              setShowPageActions(false);
              onNotify('已复制页面链接');
            }}
            className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"
          >
            <Copy className="w-[18px] h-[18px] text-[#777773]" />
            <span>复制页面链接</span>
          </button>

          <div className="my-1.5 border-t border-black/[0.06] dark:border-white/[0.07]" />

          <button
            type="button"
            onClick={() => {
              setShowPageActions(false);
              onTrashPage(pageId);
            }}
            className="w-full min-h-[46px] px-3 rounded-xl flex items-center gap-3 text-[15.5px] text-red-500 hover:bg-red-500/10"
          >
            <Trash2 className="w-[18px] h-[18px]" />
            <span>移入回收站</span>
          </button>
        </div>
      </ActionSheet>

      {/* Version History Sheet */}
      <ActionSheet open={showRevisions} title="版本历史" subtitle="选择任意历史快照一键回滚" onClose={() => setShowRevisions(false)}>
        <div className="space-y-1.5 p-1">
          {revisions.length === 0 ? (
            <p className="p-4 text-[14px] text-[#777773]">暂无历史版本记录。</p>
          ) : (
            revisions.map((rev) => (
              <div
                key={rev.id}
                className="p-3 rounded-xl bg-[#F4F4F3] dark:bg-[#1E1E1C] flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="text-[14.5px] font-medium truncate">
                    r{rev.newRevision} · {rev.summary}
                  </div>
                  <div className="text-[12px] text-[#777773] dark:text-[#8E8C87] mt-0.5 tabular-nums">
                    {rev.actor === 'ai' ? 'AI Agent' : '手动编辑'} · {new Date(rev.createdAt).toLocaleString('zh-CN')} · {rev.blocksSnapshot.length} 个块
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => restoreRevision(rev.newRevision)}
                  className="shrink-0 h-9 px-3 rounded-lg flex items-center gap-1 text-[13px] bg-black/[0.07] dark:bg-white/[0.10] hover:bg-black/[0.12] dark:hover:bg-white/[0.16]"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>恢复</span>
                </button>
              </div>
            ))
          )}
        </div>
      </ActionSheet>

      {/* Icon Picker */}
      <ActionSheet open={showIconPicker} title="选择页面图标" onClose={() => setShowIconPicker(false)}>
        <div className="p-2">
          <div className="grid grid-cols-5 gap-2">
            {EMOJI_CHOICES.map((em) => (
              <button
                key={em}
                type="button"
                onClick={() => {
                  void handleMetaUpdate({ icon: em });
                  setShowIconPicker(false);
                }}
                className="h-12 rounded-xl text-[24px] flex items-center justify-center hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
              >
                {em}
              </button>
            ))}
          </div>
          {page?.icon && (
            <button
              type="button"
              onClick={() => {
                void handleMetaUpdate({ icon: null });
                setShowIconPicker(false);
              }}
              className="mt-3 w-full h-10 rounded-xl text-[14px] text-red-500 hover:bg-red-500/10"
            >
              移除图标
            </button>
          )}
        </div>
      </ActionSheet>

      {/* Cover Picker */}
      <ActionSheet open={showCoverPicker} title="选择封面样式" onClose={() => setShowCoverPicker(false)}>
        <div className="p-2 space-y-2">
          {COVER_PRESETS.map((c) => (
            <button
              key={c.key}
              type="button"
              onClick={() => {
                void handleMetaUpdate({ coverKey: c.key });
                setShowCoverPicker(false);
              }}
              className={`w-full h-14 rounded-xl bg-gradient-to-r ${c.style} px-4 flex items-center justify-between text-white text-[14px] font-medium`}
            >
              <span>{c.label}</span>
              {page?.coverKey === c.key && <Check className="w-4 h-4" />}
            </button>
          ))}
          {page?.coverKey && (
            <button
              type="button"
              onClick={() => {
                void handleMetaUpdate({ coverKey: null });
                setShowCoverPicker(false);
              }}
              className="w-full h-10 rounded-xl text-[14px] text-red-500 hover:bg-red-500/10"
            >
              移除封面
            </button>
          )}
        </div>
      </ActionSheet>

      {/* Move Page Picker */}
      <ActionSheet open={showMovePicker} title="移动页面到" onClose={() => setShowMovePicker(false)}>
        <div className="space-y-0.5 px-1 pb-2">
          <button
            type="button"
            onClick={() => {
              void handleMetaUpdate({ parentId: null });
              setShowMovePicker(false);
              onNotify('已移动到私人根目录');
            }}
            className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-2.5 text-[15px] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
          >
            <span>📁</span>
            <span>私人根目录</span>
          </button>
          {allPages
            .filter((p) => p.id !== pageId && !wouldCreateCycle(allPages, pageId, p.id))
            .map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => {
                  void handleMetaUpdate({ parentId: p.id });
                  setShowMovePicker(false);
                  onNotify(`已移动到「${p.title}」下`);
                }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-2.5 text-[15px] hover:bg-black/[0.05] dark:hover:bg-white/[0.07]"
              >
                <span>{p.icon || '📄'}</span>
                <span className="truncate">{p.title}</span>
              </button>
            ))}
        </div>
      </ActionSheet>
    </div>
  );
};
