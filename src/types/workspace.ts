export type ThemePreference = 'system' | 'dark' | 'light';

export type BlockType =
  | 'paragraph'
  | 'heading_1'
  | 'heading_2'
  | 'heading_3'
  | 'bullet_list'
  | 'numbered_list'
  | 'todo'
  | 'toggle'
  | 'quote'
  | 'callout'
  | 'table'
  | 'code'
  | 'image'
  | 'attachment'
  | 'subpage'
  | 'divider';

export interface BlockProps {
  checked?: boolean;
  collapsed?: boolean;
  details?: string; // Content inside toggle block
  icon?: string; // Callout icon
  language?: string; // Code block language
  rows?: string[][]; // Table data
  url?: string; // Image or attachment URL
  attachmentId?: string;
  fileName?: string;
  fileSize?: number;
  mimeType?: string;
  caption?: string;
  targetPageId?: string; // For subpage or page link block
  align?: 'left' | 'center' | 'right';
  textColor?: string;
  backgroundColor?: string;
  /** Lossless editor inline content; only valid while richSrc === content. */
  rich?: unknown;
  richSrc?: string;
}

export interface Block {
  id: string;
  pageId: string;
  parentBlockId: string | null;
  orderKey: number;
  type: BlockType;
  content: string; // Supports clean inline markdown (**bold**, *italic*, `code`, ~~strike~~, [[pageId|Title]])
  props: BlockProps;
  updatedAt: string;
}

export interface Page {
  id: string;
  parentId: string | null;
  title: string;
  icon: string | null;
  coverKey: string | null;
  orderKey: number;
  favorite: boolean;
  revision: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PageWithBlocks extends Page {
  blocks: Block[];
  children: Page[];
  backlinks: { pageId: string; title: string; icon: string | null }[];
}

export interface PageRevision {
  id: string;
  pageId: string;
  baseRevision: number;
  newRevision: number;
  title: string;
  blocksSnapshot: Block[];
  actor: 'user' | 'ai' | 'system';
  summary: string;
  createdAt: string;
}

export type BlockInput = Omit<Block, 'id' | 'pageId' | 'orderKey' | 'updatedAt'> & { id?: string };

export type BlockOperation =
  | { type: 'insert'; afterBlockId?: string | null; block: BlockInput }
  | { type: 'update'; blockId: string; content?: string; blockType?: BlockType; props?: Partial<BlockProps> }
  | { type: 'delete'; blockId: string }
  | { type: 'reorder'; blockIds: string[] }
  | { type: 'replace_all'; blocks: BlockInput[] };

export interface ContextScope {
  mode: 'workspace' | 'page';
  pageIds: string[];
  selection?: {
    pageId: string;
    blockId: string;
    text: string;
  };
}

export interface ToolReceipt {
  opId: string;
  toolName: string;
  status: 'success' | 'error' | 'pending_confirmation' | 'cancelled';
  pageId?: string;
  pageTitle?: string;
  pageIcon?: string | null;
  revision?: number;
  previousRevision?: number;
  summary: string;
  error?: string;
  pendingArgs?: Record<string, unknown>;
}

export interface MessageAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  url: string;
  extractedText?: string;
}

export interface ChatMessage {
  id: string;
  threadId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  status: 'complete' | 'streaming' | 'interrupted' | 'error';
  error?: string;
  modelRef?: string;
  toolReceipts?: ToolReceipt[];
  attachments?: MessageAttachment[];
  compactedMessages?: ChatMessage[];
  createdAt: string;
}

export interface ChatThread {
  id: string;
  title: string;
  modelRef: string;
  agentId: string;
  scope: ContextScope;
  pinned: boolean;
  draft: string;
  state: 'idle' | 'streaming' | 'error' | 'interrupted';
  linkedPageId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatThreadWithMessages extends ChatThread {
  messages: ChatMessage[];
}

export interface PersonalAgent {
  id: string;
  name: string;
  icon: string;
  description: string;
  instructions: string;
  defaultScope: 'workspace' | 'page';
  isDefault?: boolean;
  createdAt: string;
}

export type ProviderProtocol = 'gemini' | 'openai' | 'openai_compatible' | 'anthropic';

export interface ModelCapabilities {
  streaming: boolean;
  tools: boolean;
  structuredOutput: boolean;
  vision: boolean;
  contextWindow: number;
}

export interface ModelOption {
  id: string; // e.g. "gemini:gemini-4-hydrogen"
  providerId: string;
  protocol: ProviderProtocol;
  modelName: string;
  label: string;
  capabilities: ModelCapabilities;
}

export interface ProviderMetadata {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  configured: boolean;
  baseUrlDisplay: string;
  models: ModelOption[];
  envVarHint: string;
}

export interface RecentItem {
  kind: 'page' | 'thread';
  targetId: string;
  title: string;
  icon: string | null;
  lastOpenedAt: string;
}

export interface SearchResultItem {
  kind: 'page' | 'thread';
  id: string;
  title: string;
  icon: string | null;
  matchedInTitle: boolean;
  snippet?: string;
  blockId?: string;
  updatedAt: string;
}

export interface AttachmentRecord {
  id: string;
  fileName: string;
  mimeType: string;
  size: number;
  hash: string;
  storagePath: string;
  url: string;
  extractedText?: string;
  createdAt: string;
}

export interface BootstrapPayload {
  user: {
    initial: string;
    name: string;
  };
  theme: ThemePreference;
  pages: Page[];
  trashedPages: Page[];
  threads: ChatThread[];
  recent: RecentItem[];
  agents: PersonalAgent[];
  providers: ProviderMetadata[];
  defaultModelRef: string;
  fastModelRef?: string;
}

export interface AgentRunEvent {
  seq: number;
  type: 'start' | 'delta' | 'tool_start' | 'tool_result' | 'confirmation_required' | 'usage' | 'finish' | 'error';
  runId: string;
  threadId: string;
  timestamp: string;
  delta?: string;
  toolName?: string;
  receipt?: ToolReceipt;
  messageId?: string;
  threadTitle?: string;
  error?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
}

export interface ImportPreviewItem {
  tempId: string;
  title: string;
  icon: string | null;
  blockCount: number;
  parentTempId: string | null;
  blocks: Omit<Block, 'pageId' | 'orderKey' | 'updatedAt'>[];
  warnings: string[];
}
