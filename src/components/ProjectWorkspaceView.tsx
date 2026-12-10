import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Calendar,
  Check,
  ChevronLeft,
  FilePlus2,
  Files,
  Globe,
  GraduationCap,
  Home,
  Info,
  Loader2,
  MessageCircle,
  MoreHorizontal,
  PenLine,
  Pin,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ChatThread,
  OutputStyle,
  Page,
  PersonalAgent,
  RulePreset,
  WebSearchMode,
  WorkspaceProject,
} from '../types/workspace';
import { api } from '../lib/api';
import { NOTION_SPRINGS } from '../lib/motion';
import { PageIcon } from './PageIcon';
import { ActionSheet } from './ActionSheet';
import { ViewportSheet } from './ViewportSheet';
import {
  ClaudeFilterIcon,
  ClaudeInstructionsIcon,
  ClaudeMenuIcon,
  ClaudeTabProjectsIcon,
} from './ClaudeIcons';
import { formatClaudeRelativeDate } from './ClaudeListsView';

const WEB_MODE_OPTIONS: Array<{ id: WebSearchMode; label: string; hint: string }> = [
  { id: 'auto', label: '自动', hint: '需要时自动搜索' },
  { id: 'force', label: '强制', hint: '每轮优先联网' },
  { id: 'deep_research', label: '深度研究', hint: '多轮检索交叉核验' },
  { id: 'off', label: '关闭', hint: '仅用个人知识库' },
];

export interface ProjectStarterTemplate {
  id: string;
  name: string;
  description: string;
  instructions: string;
  defaultStyleId?: string | null;
}

export const PROJECT_STARTERS: ProjectStarterTemplate[] = [
  {
    id: 'starter-youtube',
    name: 'YouTube 解读',
    description: '抓取 YouTube 视频字幕并深度解读',
    instructions:
      '1. 收到 YouTube 链接或视频字幕后，先用 3 句话概括核心结论。\n' +
      '2. 按主题分节提炼关键论点、精彩原话和对应时间点，不要流水账。\n' +
      '3. 若我要求保存，直接新建一篇排版清晰的笔记，不要修改已有旧稿。',
    defaultStyleId: 'style-create-only',
  },
  {
    id: 'starter-notes',
    name: '会议与日常整理',
    description: '把零散口述和记录整理成结构化笔记',
    instructions:
      '1. 输出固定包含「核心结论」「关键细节」「待办事项」三部分。\n' +
      '2. 语言简洁直接，去掉寒暄和重复废话。\n' +
      '3. 整理完成后可直接新建或更新笔记，并告知具体改动。',
    defaultStyleId: null,
  },
  {
    id: 'starter-reading',
    name: '读书与长文精读',
    description: '拆解核心逻辑与个人启发，保护原稿不乱改',
    instructions:
      '1. 提炼作者的核心命题、关键论据和反常识观点。\n' +
      '2. 用通俗中文解释复杂概念，并提出 2 个值得我进一步思考的问题。\n' +
      '3. 默认只新建阅读笔记，绝不改写我的已有页面。',
    defaultStyleId: 'style-create-only',
  },
];

type ProjectNotePermission = 'normal' | 'create_only' | 'read_only';

function styleIdToPermission(styleId?: string | null): ProjectNotePermission {
  if (styleId === 'style-read-only') return 'read_only';
  if (styleId === 'style-create-only') return 'create_only';
  return 'normal';
}

function permissionToStyleId(permission: ProjectNotePermission): string | null {
  if (permission === 'read_only') return 'style-read-only';
  if (permission === 'create_only') return 'style-create-only';
  return null;
}

const PERMISSION_OPTIONS: Array<{
  id: ProjectNotePermission;
  label: string;
  hint: string;
}> = [
  { id: 'normal', label: '正常读写', hint: '可新建、修改和整理笔记' },
  { id: 'create_only', label: '只新建', hint: '只新建笔记，绝不改旧稿' },
  { id: 'read_only', label: '仅对话', hint: '只探讨交流，不改任何笔记' },
];

interface ClaudeProjectsListViewProps {
  projects: WorkspaceProject[];
  threads: ChatThread[];
  showSidebarToggle?: boolean;
  onOpenSidebar?: () => void;
  onSelectProject: (projectId: string) => void;
  onCreateProject: (starter?: ProjectStarterTemplate) => void;
  onSaveProject?: (project: {
    id?: string;
    name: string;
    icon?: string;
    description?: string;
    instructions?: string;
    knowledgePageIds?: string[];
    defaultParentPageId?: string | null;
    defaultStyleId?: string | null;
    defaultAgentId?: string | null;
    defaultWebSearchMode?: WebSearchMode | null;
    pinned?: boolean;
  }) => Promise<void>;
  onDeleteProject?: (projectId: string) => Promise<void>;
  onOpenSearch: () => void;
}

/** Exact replica of Screenshot 4 (`项目` tab = Your Custom Work Assistants) */
export function ClaudeProjectsListView({
  projects,
  threads,
  showSidebarToggle,
  onOpenSidebar,
  onSelectProject,
  onCreateProject,
  onSaveProject,
  onDeleteProject,
  onOpenSearch,
}: ClaudeProjectsListViewProps) {
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [menuProject, setMenuProject] = useState<WorkspaceProject | null>(null);
  const [editingProject, setEditingProject] = useState<WorkspaceProject | null>(null);

  const visibleProjects = useMemo(
    () => (pinnedOnly ? projects.filter((p) => p.pinned) : projects),
    [projects, pinnedOnly],
  );

  const threadCountByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of threads) {
      if (t.projectId) map.set(t.projectId, (map.get(t.projectId) || 0) + 1);
    }
    return map;
  }, [threads]);

  return (
    <div className="relative flex-1 flex flex-col min-h-0 bg-[var(--surface-canvas)] text-[var(--text-primary)]">
      {/* Top Floating Controls */}
      <header
        className="shrink-0 px-4 sm:px-6 pb-2 flex items-center justify-between gap-2"
        style={{ paddingTop: 'calc(var(--safe-top) + var(--top-clearance, 10px))' }}
      >
        <div>
          {showSidebarToggle && onOpenSidebar && (
            <button
              type="button"
              onClick={onOpenSidebar}
              aria-label="打开菜单"
              className="claude-circle-btn"
            >
              <ClaudeMenuIcon />
            </button>
          )}
        </div>

        <div className="claude-pill-capsule">
          <button
            type="button"
            onClick={onOpenSearch}
            aria-label="搜索项目"
            className="w-9 h-9 rounded-full flex items-center justify-center hover:bg-[var(--surface-hover)] transition-colors"
          >
            <Search className="w-[17px] h-[17px]" strokeWidth={1.85} />
          </button>
          <button
            type="button"
            onClick={() => setPinnedOnly((v) => !v)}
            aria-label={pinnedOnly ? '显示全部项目' : '仅看置顶项目'}
            className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors ${
              pinnedOnly
                ? 'bg-[var(--surface-tile)] text-[var(--accent-brand)]'
                : 'hover:bg-[var(--surface-hover)]'
            }`}
          >
            <ClaudeFilterIcon />
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto px-5 sm:px-8 pt-2 pb-24 flex flex-col">
        <div className="max-w-[680px] w-full mx-auto flex-1 flex flex-col">
          <div className="flex items-center justify-between mb-3">
            <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
              项目
            </h1>
            {pinnedOnly && (
              <button
                type="button"
                onClick={() => setPinnedOnly(false)}
                className="text-[12.5px] text-[var(--text-tertiary)] hover:text-[var(--text-primary)] inline-flex items-center gap-1"
              >
                <span>仅置顶</span>
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          {projects.length === 0 ? (
            /* Exact Screenshot 4 Empty State + Subtle 1-Tap Starter Assistants */
            <div className="flex-1 flex flex-col items-center justify-center text-center pb-10">
              <div className="flex items-center justify-center gap-3 mb-7" aria-hidden="true">
                <div className="w-[52px] h-[52px] rounded-[16px] bg-[var(--surface-tile)]/70 flex items-center justify-center text-[var(--text-tertiary)]/55">
                  <Calendar className="w-6 h-6" strokeWidth={1.6} />
                </div>
                <div className="w-[52px] h-[52px] rounded-[16px] bg-[var(--surface-tile)] flex items-center justify-center text-[var(--text-tertiary)]">
                  <Home className="w-6 h-6" strokeWidth={1.65} />
                </div>
                <div className="w-[56px] h-[56px] rounded-[17px] bg-[#1A6BE8] text-white shadow-[0_6px_18px_rgba(26,107,232,0.28)] flex items-center justify-center">
                  <ClaudeTabProjectsIcon active className="w-6 h-6" />
                </div>
                <div className="w-[52px] h-[52px] rounded-[16px] bg-[var(--surface-tile)] flex items-center justify-center text-[var(--text-tertiary)]">
                  <PenLine className="w-6 h-6" strokeWidth={1.65} />
                </div>
                <div className="w-[52px] h-[52px] rounded-[16px] bg-[var(--surface-tile)]/70 flex items-center justify-center text-[var(--text-tertiary)]/55">
                  <GraduationCap className="w-6 h-6" strokeWidth={1.6} />
                </div>
              </div>

              <h2 className="text-[18px] font-semibold text-[var(--text-primary)] mb-2">
                创建您的第一个项目
              </h2>
              <p className="text-[14.5px] leading-[1.55] text-[var(--text-secondary)] max-w-[300px] mb-6">
                把不同场景做成专属项目——固定指令和参考笔记，进项目就能直接用。
              </p>
              <button
                type="button"
                onClick={() => onCreateProject()}
                className="h-11 px-7 rounded-full bg-[var(--ink-cta)] text-[var(--ink-cta-text)] text-[15px] font-medium active:scale-[0.97] transition-transform"
              >
                创建项目
              </button>

              {/* Optional 1-tap starter assistants */}
              <div className="mt-7 flex flex-wrap items-center justify-center gap-2 max-w-[360px]">
                {PROJECT_STARTERS.map((starter) => (
                  <button
                    key={starter.id}
                    type="button"
                    onClick={() => onCreateProject(starter)}
                    className="h-8 px-3.5 rounded-full bg-[var(--surface-tile)] hover:bg-[var(--surface-pressed)] text-[13px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors"
                  >
                    + {starter.name}
                  </button>
                ))}
              </div>
            </div>
          ) : visibleProjects.length === 0 ? (
            <p className="py-16 text-center text-[14.5px] text-[var(--text-tertiary)]">
              还没有置顶项目
            </p>
          ) : (
            <div className="space-y-0.5">
              {visibleProjects.map((project) => {
                const count = threadCountByProject.get(project.id) || 0;
                return (
                  <div
                    key={project.id}
                    className="group flex items-center gap-1 py-2.5 px-2 -mx-2 rounded-xl hover:bg-[var(--surface-hover)] active:bg-[var(--surface-pressed)] transition-colors"
                  >
                    <button
                      type="button"
                      onClick={() => onSelectProject(project.id)}
                      className="flex-1 min-w-0 py-1 flex items-center justify-between gap-4 text-left"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="text-[15.5px] font-medium text-[var(--text-primary)] truncate">
                            {project.name}
                          </span>
                          {project.pinned && (
                            <Pin className="w-3.5 h-3.5 text-[var(--accent-brand)] shrink-0" />
                          )}
                        </div>
                        {project.description && (
                          <p className="text-[13.5px] text-[var(--text-tertiary)] truncate mt-0.5">
                            {project.description}
                          </p>
                        )}
                      </div>
                      <span className="text-[13px] text-[var(--text-tertiary)] shrink-0 tabular-nums">
                        {count > 0 ? `${count} 个对话` : formatClaudeRelativeDate(project.updatedAt)}
                      </span>
                    </button>
                    {(onSaveProject || onDeleteProject) && (
                      <button
                        type="button"
                        onClick={() => setMenuProject(project)}
                        aria-label={`管理项目「${project.name}」`}
                        className="shrink-0 w-8 h-8 rounded-full flex items-center justify-center text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--surface-pressed)] sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
                      >
                        <MoreHorizontal className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Solid Black `+` FAB when projects exist */}
      {projects.length > 0 && (
        <button
          type="button"
          onClick={() => onCreateProject()}
          aria-label="创建项目"
          className="claude-fab absolute right-5 bottom-5 z-20"
        >
          <Plus className="w-[24px] h-[24px]" strokeWidth={2.1} />
        </button>
      )}

      <ActionSheet
        open={Boolean(menuProject)}
        title={menuProject?.name || '项目'}
        onClose={() => setMenuProject(null)}
      >
        {menuProject && (
          <div className="space-y-0.5 px-1 pb-1">
            {onSaveProject && (
              <button
                type="button"
                onClick={() => {
                  const target = menuProject;
                  setMenuProject(null);
                  void onSaveProject({ id: target.id, name: target.name, pinned: !target.pinned });
                }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
              >
                <Pin className="w-[17px] h-[17px] text-[var(--text-secondary)]" />
                <span>{menuProject.pinned ? '取消置顶' : '置顶项目'}</span>
              </button>
            )}
            {onSaveProject && (
              <button
                type="button"
                onClick={() => {
                  const target = menuProject;
                  setMenuProject(null);
                  setEditingProject(target);
                }}
                className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] hover:bg-[var(--surface-hover)]"
              >
                <PenLine className="w-[17px] h-[17px] text-[var(--text-secondary)]" />
                <span>编辑项目信息</span>
              </button>
            )}
            {onDeleteProject && (
              <>
                <div className="my-1 border-t border-[var(--border-hairline)]" />
                <button
                  type="button"
                  onClick={() => {
                    const id = menuProject.id;
                    setMenuProject(null);
                    void onDeleteProject(id);
                  }}
                  className="w-full min-h-[44px] px-3 rounded-xl flex items-center gap-3 text-[15px] text-red-500 hover:bg-red-500/8"
                >
                  <Trash2 className="w-[17px] h-[17px]" />
                  <span>删除项目</span>
                </button>
              </>
            )}
          </div>
        )}
      </ActionSheet>

      <AnimatePresence>
        {editingProject && onSaveProject && (
          <ProjectEditorModal
            initial={editingProject}
            onClose={() => setEditingProject(null)}
            onSave={async (payload) => {
              await onSaveProject(payload);
              setEditingProject(null);
            }}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

interface ProjectWorkspaceViewProps {
  project: WorkspaceProject;
  pages: Page[];
  threads: ChatThread[];
  agents?: PersonalAgent[];
  styles?: OutputStyle[];
  presets?: RulePreset[];
  showSidebarToggle?: boolean;
  onOpenSidebar?: () => void;
  onBack?: () => void;
  onStartChat: (projectId: string, presetId?: string | null) => void;
  onSelectThread: (thread: ChatThread) => void;
  onOpenPage: (pageId: string) => void;
  onCreateKnowledgePage: (project: WorkspaceProject) => Promise<void>;
  onSetKnowledgePage: (projectId: string, pageId: string, selected: boolean) => Promise<void>;
  onSaveProject: (project: {
    id?: string;
    name: string;
    icon?: string;
    description?: string;
    instructions?: string;
    knowledgePageIds?: string[];
    defaultParentPageId?: string | null;
    defaultStyleId?: string | null;
    defaultAgentId?: string | null;
    defaultWebSearchMode?: WebSearchMode | null;
    pinned?: boolean;
  }) => Promise<void>;
  onDeleteProject: (projectId: string) => Promise<void>;
  onNotify?: (msg: string) => void;
}

/** Exact replica of Screenshot 5 (`YouTube 解读` Project Detail view) */
export function ProjectWorkspaceView({
  project,
  pages,
  threads,
  onBack,
  onStartChat,
  onSelectThread,
  onOpenPage,
  onCreateKnowledgePage,
  onSetKnowledgePage,
  onSaveProject,
  onDeleteProject,
  onNotify,
}: ProjectWorkspaceViewProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [editingMeta, setEditingMeta] = useState(false);
  const [showInstructionsSheet, setShowInstructionsSheet] = useState(false);
  const [showFilesSheet, setShowFilesSheet] = useState(false);

  const [instructionsDraft, setInstructionsDraft] = useState(project.instructions);
  const [defaultParentDraft, setDefaultParentDraft] = useState(project.defaultParentPageId || '');
  const [permissionDraft, setPermissionDraft] = useState<ProjectNotePermission>(() =>
    styleIdToPermission(project.defaultStyleId),
  );
  const [webModeDraft, setWebModeDraft] = useState<WebSearchMode>(() => project.defaultWebSearchMode || 'auto');
  const [savingInstructions, setSavingInstructions] = useState(false);
  const [draftingInstructions, setDraftingInstructions] = useState(false);
  const [pageFilter, setPageFilter] = useState('');
  const deferredPageFilter = useDeferredValue(pageFilter);
  const pendingKnowledge = useRef(new Map<string, boolean>());
  const [knowledgeChanges, setKnowledgeChanges] = useState(() => new Map<string, boolean>());
  const instructionsInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setInstructionsDraft(project.instructions);
    setDefaultParentDraft(project.defaultParentPageId || '');
    setPermissionDraft(styleIdToPermission(project.defaultStyleId));
    setWebModeDraft(project.defaultWebSearchMode || 'auto');
    setMenuOpen(false);
  }, [project.id, project.instructions, project.defaultParentPageId, project.defaultStyleId, project.defaultWebSearchMode]);

  const activePages = useMemo(() => pages.filter((p) => !p.deletedAt), [pages]);
  const pageById = useMemo(() => new Map(activePages.map((p) => [p.id, p])), [activePages]);
  const projectThreads = useMemo(
    () => threads.filter((t) => t.projectId === project.id),
    [threads, project.id],
  );
  const selectedKnowledge = useMemo(() => {
    const ids = new Set(project.knowledgePageIds);
    for (const [id, selected] of knowledgeChanges) {
      if (selected) ids.add(id);
      else ids.delete(id);
    }
    return ids;
  }, [project.knowledgePageIds, knowledgeChanges]);
  const knowledgePages = useMemo(
    () => [...selectedKnowledge].map((id) => pageById.get(id)).filter((p): p is Page => Boolean(p)),
    [selectedKnowledge, pageById],
  );

  const filteredCandidates = useMemo(() => {
    const q = deferredPageFilter.trim().toLowerCase();
    return q ? activePages.filter((p) => (p.title || '无标题').toLowerCase().includes(q)) : activePages;
  }, [activePages, deferredPageFilter]);

  const toggleKnowledgePage = async (pageId: string) => {
    if (pendingKnowledge.current.has(pageId)) return;
    const selected = !selectedKnowledge.has(pageId);
    pendingKnowledge.current.set(pageId, selected);
    setKnowledgeChanges(new Map(pendingKnowledge.current));
    try {
      await onSetKnowledgePage(project.id, pageId, selected);
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : '更新参考笔记失败');
    } finally {
      pendingKnowledge.current.delete(pageId);
      setKnowledgeChanges(new Map(pendingKnowledge.current));
    }
  };

  const handleAiDraftInstructions = async () => {
    if (draftingInstructions) return;
    setDraftingInstructions(true);
    try {
      const res = await api.draftProjectInstructions({
        name: project.name,
        description: project.description,
        currentInstructions: instructionsDraft,
      });
      if (res.instructions) {
        setInstructionsDraft(res.instructions);
        onNotify?.('已根据项目目标生成指令，可按需微调');
      }
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : '生成指令失败');
    } finally {
      setDraftingInstructions(false);
    }
  };

  const handleSaveInstructionsSheet = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingInstructions(true);
    try {
      await onSaveProject({
        id: project.id,
        name: project.name,
        instructions: instructionsDraft.trim(),
        defaultParentPageId: defaultParentDraft || null,
        defaultStyleId: permissionToStyleId(permissionDraft),
        defaultWebSearchMode: webModeDraft,
      });
      setShowInstructionsSheet(false);
    } finally {
      setSavingInstructions(false);
    }
  };

  const currentPermissionMeta = PERMISSION_OPTIONS.find((o) => o.id === permissionDraft)!;

  return (
    <div className="relative flex-1 flex flex-col min-h-0 bg-[var(--surface-canvas)] text-[var(--text-primary)]">
      {/* Top Bar: Floating `<` Back (Left), Centered Title, Floating `[📌 ···]` Capsule (Right) */}
      <header
        className="shrink-0 px-4 sm:px-6 pb-3 flex items-center justify-between gap-3"
        style={{ paddingTop: 'calc(var(--safe-top) + var(--top-clearance, 10px))' }}
      >
        <button
          type="button"
          onClick={onBack}
          aria-label="返回项目列表"
          className="claude-circle-btn shrink-0"
        >
          <ChevronLeft className="w-[20px] h-[20px]" strokeWidth={1.9} />
        </button>

        <h1 className="text-[17px] font-semibold tracking-[-0.015em] text-[var(--text-primary)] truncate text-center flex-1 min-w-0">
          {project.name}
        </h1>

        <div className="relative shrink-0">
          <div className="claude-pill-capsule">
            <button
              type="button"
              onClick={() =>
                void onSaveProject({
                  id: project.id,
                  name: project.name,
                  pinned: !project.pinned,
                })
              }
              aria-label={project.pinned ? '取消置顶' : '置顶项目'}
              className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors ${
                project.pinned
                  ? 'text-[var(--accent-brand)]'
                  : 'hover:bg-[var(--surface-hover)]'
              }`}
            >
              <Pin className="w-[17px] h-[17px]" strokeWidth={1.85} />
            </button>
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              aria-label="项目选项"
              className="w-9 h-9 rounded-full flex items-center justify-center hover:bg-[var(--surface-hover)] transition-colors"
            >
              <MoreHorizontal className="w-[18px] h-[18px]" />
            </button>
          </div>

          <AnimatePresence>
            {menuOpen && (
              <>
                <div data-layout-fixed="click-away layer for the project menu" className="fixed inset-0 z-20" onClick={() => setMenuOpen(false)} />
                <motion.div
                  initial={{ opacity: 0, scale: 0.94, y: -4 }}
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.95, y: -4 }}
                  transition={NOTION_SPRINGS.actionSheet}
                  className="origin-top-right absolute right-0 mt-2 z-30 w-44 rounded-2xl bg-[var(--surface-composer)] border border-[var(--border-subtle)] shadow-xl py-1.5"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      setEditingMeta(true);
                    }}
                    className="w-full px-3.5 py-2.5 text-left text-[14px] text-[var(--text-primary)] hover:bg-[var(--surface-hover)] active:bg-[var(--surface-pressed)] transition-colors"
                  >
                    编辑项目信息
                  </button>
                  <div className="my-1 border-t border-[var(--border-hairline)]" />
                  <button
                    type="button"
                    onClick={() => {
                      setMenuOpen(false);
                      void onDeleteProject(project.id);
                    }}
                    className="w-full px-3.5 py-2.5 text-left text-[14px] text-red-500 hover:bg-red-500/8 flex items-center gap-2 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                    <span>删除项目</span>
                  </button>
                </motion.div>
              </>
            )}
          </AnimatePresence>
        </div>
      </header>

      {/* Main Scrollable Project Body */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-6 pb-24 flex flex-col">
        <div className="max-w-[680px] w-full mx-auto flex-1 flex flex-col">
          {/* Soft Rounded Description Pill (Matches `(i) 抓取 YouTube 视频字幕并解读`) */}
          <button
            type="button"
            onClick={() => setEditingMeta(true)}
            className="w-full rounded-full bg-[var(--surface-tile)] hover:bg-[var(--surface-pressed)] px-4 py-3 flex items-center gap-2.5 text-left transition-colors mb-3.5"
          >
            <Info className="w-[18px] h-[18px] text-[var(--text-secondary)] shrink-0" strokeWidth={1.7} />
            <span className="text-[14.5px] text-[var(--text-secondary)] truncate">
              {project.description || '添加项目描述或目标…'}
            </span>
          </button>

          {/* 2 Large Soft Rounded Tiles: `指令` & `文件` (Exact Screenshot 5) */}
          <div className="grid grid-cols-2 gap-3 mb-6">
            <button
              type="button"
              onClick={() => setShowInstructionsSheet(true)}
              className="rounded-[22px] bg-[var(--surface-tile)] hover:bg-[var(--surface-pressed)] active:scale-[0.985] py-7 px-4 flex flex-col items-center justify-center gap-2 transition-all"
            >
              <ClaudeInstructionsIcon className="w-[22px] h-[22px] text-[var(--text-primary)]" />
              <span className="text-[15px] font-medium text-[var(--text-primary)]">指令</span>
              {project.instructions.trim() && (
                <span className="text-[12px] text-[var(--text-tertiary)]">已配置</span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setShowFilesSheet(true)}
              className="rounded-[22px] bg-[var(--surface-tile)] hover:bg-[var(--surface-pressed)] active:scale-[0.985] py-7 px-4 flex flex-col items-center justify-center gap-2 transition-all"
            >
              <Files className="w-[21px] h-[21px] text-[var(--text-primary)]" strokeWidth={1.7} />
              <span className="text-[15px] font-medium text-[var(--text-primary)]">文件</span>
              {knowledgePages.length > 0 && (
                <span className="text-[12px] text-[var(--text-tertiary)]">
                  {knowledgePages.length} 篇笔记
                </span>
              )}
            </button>
          </div>

          {/* Threads List or Exact Screenshot 5 Empty State */}
          {projectThreads.length === 0 ? (
            <div className="flex-1 flex flex-col items-center justify-center text-center py-12">
              <div className="w-12 h-12 rounded-full bg-[var(--surface-tile)] flex items-center justify-center text-[var(--text-secondary)] mb-4">
                <MessageCircle className="w-5 h-5" strokeWidth={1.7} />
              </div>
              <p className="text-[16.5px] font-semibold text-[var(--text-primary)] mb-1.5">
                向 Claude 提出任何问题
              </p>
              <p className="text-[14px] text-[var(--text-tertiary)]">
                此项目中的对话将显示在这里。
              </p>
            </div>
          ) : (
            <div className="space-y-0.5">
              {projectThreads.map((thread) => (
                <button
                  key={thread.id}
                  type="button"
                  onClick={() => onSelectThread(thread)}
                  className="w-full py-3.5 px-2 -mx-2 rounded-xl flex items-center justify-between gap-4 text-left hover:bg-[var(--surface-hover)] active:bg-[var(--surface-pressed)] transition-colors"
                >
                  <span className="text-[15.5px] text-[var(--text-primary)] truncate">
                    {thread.title || '新对话'}
                  </span>
                  <span className="text-[13px] text-[var(--text-tertiary)] shrink-0 tabular-nums">
                    {formatClaudeRelativeDate(thread.updatedAt)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Floating Solid Black `+` FAB to Start New Chat in Project */}
      <button
        type="button"
        onClick={() => onStartChat(project.id)}
        aria-label="在项目中开始新对话"
        className="claude-fab absolute right-5 bottom-5 z-20"
      >
        <Plus className="w-[24px] h-[24px]" strokeWidth={2.1} />
      </button>

      {/* Native iOS Sheet: Project `指令` Editor (Keyboard-aware ViewportSheet) */}
      <AnimatePresence>
        {showInstructionsSheet && (
          <ViewportSheet
            ariaLabel="项目指令"
            maxWidthClass="sm:max-w-[500px]"
            onClose={() => setShowInstructionsSheet(false)}
            onSubmit={handleSaveInstructionsSheet}
            initialFocusRef={instructionsInputRef}
            bodyClassName="px-5 pt-2 pb-6 space-y-5"
            header={(startDrag) => (
              <div
                onPointerDown={startDrag}
                className="px-5 pt-2 sm:pt-4 pb-3 flex items-center justify-between touch-none"
              >
                <button
                  type="button"
                  onClick={() => setShowInstructionsSheet(false)}
                  aria-label="关闭"
                  className="claude-circle-btn !w-10 !h-10"
                >
                  <X className="w-[18px] h-[18px]" strokeWidth={1.9} />
                </button>
                <h2 className="text-[16.5px] font-semibold text-[var(--text-primary)]">指令</h2>
                <button
                  type="submit"
                  disabled={savingInstructions}
                  aria-label="保存指令"
                  className="w-10 h-10 rounded-full bg-[var(--ink-cta)] text-[var(--ink-cta-text)] disabled:opacity-40 flex items-center justify-center active:scale-95 transition-transform"
                >
                  <Check className="w-[18px] h-[18px]" strokeWidth={2.2} />
                </button>
              </div>
            )}
          >
            <div className="space-y-4">
              <div>
                <div className="flex items-center justify-between gap-2 mb-2">
                  <label className="text-[14px] text-[var(--text-secondary)]">
                    固定工作规则
                  </label>
                  <button
                    type="button"
                    disabled={draftingInstructions}
                    onClick={() => void handleAiDraftInstructions()}
                    className="h-7 px-3 rounded-full bg-[var(--surface-tile)] hover:bg-[var(--surface-pressed)] active:scale-95 text-[12.5px] font-medium text-[var(--accent-brand)] inline-flex items-center gap-1.5 disabled:opacity-50 transition-[background-color,transform] duration-150"
                  >
                    {draftingInstructions ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5" />
                    )}
                    <span>{draftingInstructions ? '生成中…' : 'AI 帮我写'}</span>
                  </button>
                </div>
                <textarea
                  ref={instructionsInputRef}
                  rows={5}
                  value={instructionsDraft}
                  onChange={(e) => setInstructionsDraft(e.target.value)}
                  placeholder="写下你希望 AI 在这个项目里始终遵守的习惯，或者直接点右上角「AI 帮我写」…"
                  className="w-full rounded-[20px] bg-[var(--surface-tile)] p-4 text-[16px] sm:text-[15px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none resize-y"
                />
              </div>

              {/* Simple 3-way Note Permission Control with Spring Sliding Pill */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <label className="text-[13.5px] text-[var(--text-secondary)]">笔记权限</label>
                  <span className="text-[12.5px] text-[var(--text-tertiary)]">
                    {currentPermissionMeta.hint}
                  </span>
                </div>
                <div className="grid grid-cols-3 gap-1 p-1 rounded-full bg-[var(--surface-tile)]">
                  {PERMISSION_OPTIONS.map((opt) => {
                    const active = permissionDraft === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setPermissionDraft(opt.id)}
                        className={`relative h-9 rounded-full text-[13.5px] font-medium transition-colors ${
                          active
                            ? 'text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {active && (
                          <motion.span
                            layoutId="project-permission-pill"
                            transition={NOTION_SPRINGS.capsule}
                            className="absolute inset-0 rounded-full bg-[var(--surface-composer)] shadow-[0_1px_4px_rgba(0,0,0,0.08)]"
                            aria-hidden="true"
                          />
                        )}
                        <span className="relative z-10">{opt.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Project Default Web Search Mode */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <label className="text-[13.5px] text-[var(--text-secondary)] inline-flex items-center gap-1.5">
                    <Globe className="w-3.5 h-3.5" />
                    <span>默认联网模式</span>
                  </label>
                  <span className="text-[12.5px] text-[var(--text-tertiary)]">
                    {WEB_MODE_OPTIONS.find((o) => o.id === webModeDraft)?.hint}
                  </span>
                </div>
                <div className="grid grid-cols-4 gap-1 p-1 rounded-full bg-[var(--surface-tile)]">
                  {WEB_MODE_OPTIONS.map((opt) => {
                    const active = webModeDraft === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setWebModeDraft(opt.id)}
                        className={`h-8 rounded-full text-[12.5px] font-medium transition-colors ${
                          active
                            ? 'bg-[var(--surface-composer)] text-[var(--text-primary)] shadow-[0_1px_4px_rgba(0,0,0,0.08)]'
                            : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Optional Default Folder */}
              <div>
                <label className="block text-[13.5px] text-[var(--text-secondary)] mb-1.5">
                  新建笔记默认保存到
                </label>
                <select
                  value={defaultParentDraft}
                  onChange={(e) => setDefaultParentDraft(e.target.value)}
                  className="w-full h-11 px-4 rounded-full bg-[var(--surface-tile)] text-[16px] sm:text-[14.5px] text-[var(--text-primary)] focus:outline-none"
                >
                  <option value="">工作区根目录</option>
                  {activePages.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.title || '无标题'}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </ViewportSheet>
        )}
      </AnimatePresence>

      {/* Native iOS Sheet: Project `文件` (Knowledge Notes, Keyboard-aware ViewportSheet) */}
      <AnimatePresence>
        {showFilesSheet && (
          <ViewportSheet
            ariaLabel="项目文件"
            maxWidthClass="sm:max-w-[480px]"
            onClose={() => setShowFilesSheet(false)}
            bodyClassName="px-4 pb-6 space-y-0.5"
            header={(startDrag) => (
              <>
                <div
                  onPointerDown={startDrag}
                  className="px-5 pt-2 sm:pt-4 pb-3 flex items-center justify-between touch-none"
                >
                  <button
                    type="button"
                    onClick={() => setShowFilesSheet(false)}
                    aria-label="关闭"
                    className="claude-circle-btn !w-10 !h-10"
                  >
                    <X className="w-[18px] h-[18px]" strokeWidth={1.9} />
                  </button>
                  <h2 className="text-[16.5px] font-semibold text-[var(--text-primary)]">项目文件</h2>
                  <button
                    type="button"
                    onClick={() => {
                      setShowFilesSheet(false);
                      void onCreateKnowledgePage(project);
                    }}
                    aria-label="新建参考笔记"
                    title="新建参考笔记"
                    className="claude-circle-btn !w-10 !h-10"
                  >
                    <FilePlus2 className="w-[17px] h-[17px]" strokeWidth={1.85} />
                  </button>
                </div>

                <div className="px-5 pb-3">
                  <div className="relative">
                    <Search className="w-4 h-4 text-[var(--text-tertiary)] absolute left-3.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={pageFilter}
                      onChange={(e) => setPageFilter(e.target.value)}
                      placeholder="搜索并挂载工作区笔记…"
                      className="w-full h-10 pl-10 pr-4 rounded-full bg-[var(--surface-tile)] text-[16px] sm:text-[14.5px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none"
                    />
                  </div>
                </div>
              </>
            )}
          >
            {knowledgePages.length > 0 && !pageFilter.trim() && (
              <div className="mb-3">
                <div className="px-2 py-1 text-[12px] font-medium text-[var(--text-tertiary)]">
                  已挂载（点击打开，最多 30 篇）
                </div>
                {knowledgePages.map((page) => (
                  <div
                    key={page.id}
                    className="flex items-center gap-2 px-2 py-2.5 rounded-xl hover:bg-[var(--surface-hover)] transition-colors"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setShowFilesSheet(false);
                        onOpenPage(page.id);
                      }}
                      className="flex-1 min-w-0 flex items-center gap-2.5 text-left"
                    >
                      <PageIcon icon={page.icon} className="w-4 h-4 shrink-0" />
                      <span className="text-[15px] text-[var(--text-primary)] truncate">
                        {page.title || '无标题'}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void toggleKnowledgePage(page.id)}
                      aria-label={`移除 ${page.title}`}
                      disabled={knowledgeChanges.has(page.id)}
                      className="w-11 h-11 -my-2 -mr-2 rounded-full flex items-center justify-center text-[var(--text-tertiary)] hover:text-red-500 disabled:opacity-40 transition-colors"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="px-2 py-1 text-[12px] font-medium text-[var(--text-tertiary)]">
              全部工作区笔记
            </div>
            {filteredCandidates.map((page) => {
              // Optimistic: a tap shows its result at once; the row is locked until the server confirms (release behaviour).
              const selected = selectedKnowledge.has(page.id);
              return (
                <button
                  key={page.id}
                  type="button"
                  onClick={() => void toggleKnowledgePage(page.id)}
                  aria-pressed={selected}
                  disabled={knowledgeChanges.has(page.id)}
                  className="w-full min-h-11 px-2 py-2.5 rounded-xl flex items-center justify-between gap-2 text-left hover:bg-[var(--surface-hover)] active:bg-[var(--surface-pressed)] disabled:opacity-60 transition-colors"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <PageIcon icon={page.icon} className="w-4 h-4 shrink-0" />
                    <span className="text-[15px] text-[var(--text-primary)] truncate">
                      {page.title || '无标题'}
                    </span>
                  </div>
                  {selected && <Check className="w-4 h-4 text-[var(--accent-brand)] shrink-0" />}
                </button>
              );
            })}
          </ViewportSheet>
        )}
      </AnimatePresence>

      {/* Edit Project Sheet */}
      <AnimatePresence>
        {editingMeta && (
          <ProjectEditorModal
            initial={project}
            onClose={() => setEditingMeta(false)}
            onSave={async (payload) => {
              await onSaveProject(payload);
              setEditingMeta(false);
            }}
          />
        )}
      </AnimatePresence>
    </div>
  );
}

/** Exact replica of Screenshot 6: `✕  创建项目  ✓` Native iOS Sheet (Keyboard-aware ViewportSheet) */
export function ProjectEditorModal({
  initial,
  starter,
  onClose,
  onSave,
}: {
  initial?: WorkspaceProject | null;
  starter?: ProjectStarterTemplate | null;
  pages?: Page[];
  agents?: PersonalAgent[];
  styles?: OutputStyle[];
  onClose: () => void;
  onSave: (project: {
    id?: string;
    name: string;
    icon?: string;
    description?: string;
    instructions?: string;
    knowledgePageIds?: string[];
    defaultParentPageId?: string | null;
    defaultStyleId?: string | null;
    defaultAgentId?: string | null;
    defaultWebSearchMode?: WebSearchMode | null;
    pinned?: boolean;
  }) => Promise<void>;
}) {
  const [name, setName] = useState(initial?.name || starter?.name || '');
  const [description, setDescription] = useState(initial?.description || starter?.description || '');
  const [instructions, setInstructions] = useState(initial?.instructions || starter?.instructions || '');
  const [defaultStyleId, setDefaultStyleId] = useState<string | null>(
    initial?.defaultStyleId ?? starter?.defaultStyleId ?? null,
  );
  const [saving, setSaving] = useState(false);
  const nameInputRef = useRef<HTMLInputElement>(null);

  const canSubmit = Boolean(name.trim()) && !saving;

  const applyStarter = (tpl: ProjectStarterTemplate) => {
    setName(tpl.name);
    setDescription(tpl.description);
    setInstructions(tpl.instructions);
    setDefaultStyleId(tpl.defaultStyleId ?? null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    try {
      await onSave({
        id: initial?.id,
        name: name.trim(),
        description: description.trim() || undefined,
        instructions: instructions.trim(),
        knowledgePageIds: initial?.knowledgePageIds || [],
        defaultParentPageId: initial?.defaultParentPageId || null,
        defaultStyleId,
        defaultAgentId: initial?.defaultAgentId || null,
        defaultWebSearchMode: initial?.defaultWebSearchMode ?? 'auto',
        pinned: initial?.pinned,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <ViewportSheet
      ariaLabel={initial ? '编辑项目' : '创建项目'}
      maxWidthClass="sm:max-w-[460px]"
      onClose={onClose}
      onSubmit={handleSubmit}
      initialFocusRef={nameInputRef}
      bodyClassName="px-5 pt-2 pb-6 space-y-5"
      header={(startDrag) => (
        <div
          onPointerDown={startDrag}
          className="px-5 pt-2 sm:pt-4 pb-3 flex items-center justify-between touch-none"
        >
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="claude-circle-btn !w-10 !h-10"
          >
            <X className="w-[18px] h-[18px]" strokeWidth={1.9} />
          </button>

          <h2 className="text-[16.5px] font-semibold text-[var(--text-primary)]">
            {initial ? '编辑项目' : '创建项目'}
          </h2>

          <button
            type="submit"
            disabled={!canSubmit}
            aria-label="确认保存"
            className={`w-10 h-10 rounded-full flex items-center justify-center transition-all ${
              canSubmit
                ? 'bg-[var(--ink-cta)] text-[var(--ink-cta-text)] active:scale-95'
                : 'bg-[#9A9993]/60 text-white/90 cursor-not-allowed'
            }`}
          >
            <Check className="w-[18px] h-[18px]" strokeWidth={2.2} />
          </button>
        </div>
      )}
    >
      {/* Clean 2 Pill Inputs Matching Screenshot 6 — 16px on mobile to prevent iOS Safari zoom */}
      <div className="space-y-4">
        <div>
          <label htmlFor="project-name-input" className="block text-[14.5px] text-[var(--text-secondary)] mb-2">
            您在做什么项目?
          </label>
          <input
            id="project-name-input"
            ref={nameInputRef}
            type="text"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="例如：YouTube 解读、会议纪要"
            className="w-full h-12 px-4 rounded-full bg-[var(--surface-tile)] text-[16px] sm:text-[15.5px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none focus:ring-2 focus:ring-[var(--border-strong)]"
          />
        </div>

        <div>
          <label htmlFor="project-desc-input" className="block text-[14.5px] text-[var(--text-secondary)] mb-2">
            您想实现什么目标?
          </label>
          <input
            id="project-desc-input"
            type="text"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="描述这个专属助理要帮你做什么"
            className="w-full h-12 px-4 rounded-full bg-[var(--surface-tile)] text-[16px] sm:text-[15.5px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none focus:ring-2 focus:ring-[var(--border-strong)]"
          />
        </div>

        {!initial && (
          <div className="pt-1">
            <div className="text-[12.5px] text-[var(--text-tertiary)] mb-2">快速套用场景</div>
            <div className="flex flex-wrap gap-2">
              {PROJECT_STARTERS.map((tpl) => {
                const selected = name.trim() === tpl.name;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => applyStarter(tpl)}
                    className={`h-8 px-3.5 rounded-full text-[13px] active:scale-95 transition-[background-color,color,transform] duration-150 ${
                      selected
                        ? 'bg-[var(--ink-cta)] text-[var(--ink-cta-text)]'
                        : 'bg-[var(--surface-tile)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {tpl.name}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </ViewportSheet>
  );
}
