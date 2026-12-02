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

import { BUILT_IN_AGENTS } from '../ai/agentProfiles';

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
    agents: BUILT_IN_AGENTS.map((agent) => ({ ...agent })),
    attachments: [],
    recent: [],
    appliedOps: {},
    aiRuns: [],
    toolOperations: {},
    workspaceEvents: [],
    eventCursor: 0,
  };
}
