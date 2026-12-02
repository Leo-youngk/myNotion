import type {
  AttachmentRecord,
  AiRunSnapshot,
  WorkspaceEvent,
  ToolOperationRecord,
  Block,
  ChatMessage,
  ChatThread,
  Page,
  PageRevision,
  PersonalAgent,
  RecentItem,
  ThemePreference,
} from '../../src/types/workspace';

export interface ModelSetup {
  contextWindow?: number;
  maxOutput?: number;
  reasoning?: 'low' | 'medium' | 'high';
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
  defaultModelRef: string;
  fastModelRef?: string;
  pages: Page[];
  blocks: Block[];
  revisions: PageRevision[];
  threads: ChatThread[];
  messages: ChatMessage[];
  agents: PersonalAgent[];
  attachments: AttachmentRecord[];
  recent: RecentItem[];
  appliedOps: Record<string, { pageId: string; revision: number; createdAt: string; fingerprint?: string }>;
  aiRuns?: AiRunSnapshot[];
  toolOperations?: Record<string, ToolOperationRecord>;
  workspaceEvents?: WorkspaceEvent[];
  eventCursor?: number;
  providerVault?: Record<string, string>;
  pendingBlobDeletes?: string[];
}

export function createSeedDatabase(): WorkspaceDatabase {
  return {
    theme: 'system',
    defaultModelRef: '',
    fastModelRef: '',
    pages: [],
    blocks: [],
    revisions: [],
    threads: [],
    messages: [],
    agents: [
      { id: 'agent-personal', name: 'Notion AI', icon: 'notion-ai', description: '个人知识工作区助手', instructions: '按用户指令整理、查找和编辑工作区。', defaultScope: 'workspace', isDefault: true, createdAt: '2026-12-02T00:00:00Z' },
      { id: 'agent-writing', name: '写作助手', icon: '✍️', description: '起草与润色', instructions: '保留原文意图和结构，按用户要求写作与编辑。', defaultScope: 'page', createdAt: '2026-12-02T00:00:00Z' },
      { id: 'agent-research', name: '研究助手', icon: '🔎', description: '检索与整理资料', instructions: '检索和引用工作区资料，明确区分资料与判断。', defaultScope: 'workspace', createdAt: '2026-12-02T00:00:00Z' },
    ],
    attachments: [],
    recent: [],
    appliedOps: {},
    aiRuns: [],
    toolOperations: {},
    workspaceEvents: [],
    eventCursor: 0,
  };
}
