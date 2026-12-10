import type {
  AiAvatarId,
  ReasoningEffort,
  AttachmentRecord,
  AiRunSnapshot,
  WorkspaceEvent,
  ToolOperationRecord,
  Block,
  ChatMessage,
  ChatThread,
  OutputStyle,
  Page,
  PageRevision,
  PersonalAgent,
  RecentItem,
  RulePreset,
  ThemePreference,
  WorkspaceProject,
} from '../../src/types/workspace';
import { DEFAULT_AI_AVATAR } from '../../src/lib/aiAvatar';
import { BUILT_IN_OUTPUT_STYLES, BUILT_IN_RULE_PRESETS } from '../../src/lib/workspaceRules';

import { BUILT_IN_AGENTS } from '../ai/agentProfiles';

export interface ModelSetup {
  contextWindow?: number;
  maxOutput?: number;
  reasoning?: Exclude<ReasoningEffort, 'auto'>;
  tools?: boolean;
  vision?: boolean;
}

export interface ProviderSetup extends ModelSetup {
  apiKey?: string;
  endpoint?: string;
  models?: string[];
  modelSettings?: Record<string, ModelSetup>;
}

export interface WorkspaceDatabase {
  theme: ThemePreference;
  globalRules?: string;
  defaultModelRef: string;
  fastModelRef?: string;
  aiAvatar?: AiAvatarId;
  pages: Page[];
  blocks: Block[];
  revisions: PageRevision[];
  threads: ChatThread[];
  messages: ChatMessage[];
  agents: PersonalAgent[];
  projects?: WorkspaceProject[];
  rulePresets?: RulePreset[];
  outputStyles?: OutputStyle[];
  attachments: AttachmentRecord[];
  recent: RecentItem[];
  appliedOps: Record<string, { pageId: string; revision: number; createdAt: string; fingerprint?: string }>;
  aiRuns?: AiRunSnapshot[];
  toolOperations?: Record<string, ToolOperationRecord>;
  workspaceEvents?: WorkspaceEvent[];
  eventCursor?: number;
  providerVault?: Record<string, string>;
  pendingBlobDeletes?: string[];
  aiTelemetry?: import('../ai/telemetry').AiTelemetryState;
  webSearchConfig?: {
    provider: import('../../src/types/workspace').WebSearchProviderId;
    defaultMode: import('../../src/types/workspace').WebSearchMode;
    dailySearchBudget: number;
    monthlyBudgetUsd: number;
  };
  webSearchUsage?: {
    date: string;
    month: string;
    searchesToday: number;
    fetchesToday: number;
    totalSearches: number;
    totalFetches: number;
    estimatedCostTodayUsd: number;
    estimatedCostMonthUsd: number;
  };
}

export const WELCOME_PAGE_ID = 'page-welcome';

/** Friendly first-run checklist for brand-new workspaces only (never added to existing data). */
function createWelcomeContent(now: string): { page: Page; blocks: Block[]; revision: PageRevision; recent: RecentItem } {
  const page: Page = {
    id: WELCOME_PAGE_ID,
    parentId: null,
    title: '开始使用',
    icon: '👋',
    coverKey: null,
    orderKey: 1000,
    favorite: false,
    revision: 1,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  const rows: Array<Pick<Block, 'type' | 'content'>> = [
    { type: 'paragraph', content: '欢迎！这一页带你 1 分钟上手，做完一项就勾上它。' },
    { type: 'todo', content: '点左上角的头像打开设置，先在“AI 服务”里连接一个 AI 服务' },
    { type: 'todo', content: '点右下角的 ✎ 新建一个页面' },
    { type: 'todo', content: '在空行输入 `/`，插入标题、列表、待办' },
    { type: 'todo', content: '在空行按一下空格，让 AI 帮你写' },
    { type: 'todo', content: '选中一段文字，点“AI 改写”' },
    { type: 'todo', content: '点底部的“万事问 AI”，让它搜索、总结、整理你的笔记' },
    { type: 'paragraph', content: '更多技巧在“设置 › 使用技巧”。用不到这一页了，可以长按它删除。' },
  ];
  const blocks: Block[] = rows.map((row, index) => ({
    id: `blk-welcome-${index + 1}`,
    pageId: WELCOME_PAGE_ID,
    parentBlockId: null,
    orderKey: (index + 1) * 1000,
    type: row.type,
    content: row.content,
    props: row.type === 'todo' ? { checked: false } : {},
    updatedAt: now,
  }));
  const revision: PageRevision = {
    id: 'rev-welcome-1',
    pageId: WELCOME_PAGE_ID,
    baseRevision: 0,
    newRevision: 1,
    title: page.title,
    blocksSnapshot: blocks.map((block) => ({ ...block, props: { ...block.props } })),
    actor: 'system',
    summary: '创建页面',
    createdAt: now,
  };
  const recent: RecentItem = { kind: 'page', targetId: WELCOME_PAGE_ID, title: page.title, icon: page.icon, lastOpenedAt: now };
  return { page, blocks, revision, recent };
}

/**
 * Node's test runner marks its worker processes with NODE_TEST_CONTEXT. Fixture stores built from the
 * seed expect an empty workspace, so the welcome page is opt-in there (tests pass `{ welcome: true }`).
 */
function isNodeTestRun(): boolean {
  return typeof process !== 'undefined' && Boolean(process.env?.NODE_TEST_CONTEXT);
}

export function createSeedDatabase(options: { welcome?: boolean } = {}): WorkspaceDatabase {
  const withWelcome = options.welcome ?? !isNodeTestRun();
  const welcome = withWelcome ? createWelcomeContent(new Date().toISOString()) : null;
  return {
    theme: 'system',
    globalRules: '',
    defaultModelRef: '',
    fastModelRef: '',
    aiAvatar: DEFAULT_AI_AVATAR,
    pages: welcome ? [welcome.page] : [],
    blocks: welcome ? welcome.blocks : [],
    revisions: welcome ? [welcome.revision] : [],
    threads: [],
    messages: [],
    agents: BUILT_IN_AGENTS.map((agent) => ({ ...agent })),
    projects: [],
    rulePresets: BUILT_IN_RULE_PRESETS.map((preset) => ({ ...preset, structureOutline: preset.structureOutline ? [...preset.structureOutline] : undefined })),
    outputStyles: BUILT_IN_OUTPUT_STYLES.map((style) => ({ ...style })),
    attachments: [],
    recent: welcome ? [welcome.recent] : [],
    appliedOps: {},
    aiRuns: [],
    toolOperations: {},
    workspaceEvents: [],
    eventCursor: 0,
  };
}
