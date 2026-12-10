import type { AiAvatarId } from '../lib/aiAvatar';

export type { AiAvatarId };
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
  previewWidth?: number;
  isToggleable?: boolean;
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
  trashRootId?: string;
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
  | { type: 'update'; blockId: string; content?: string; blockType?: BlockType; parentBlockId?: string | null; props?: Partial<BlockProps>; replaceProps?: boolean }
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

export interface ToolChoiceOption {
  label: string;
  description?: string;
  reply: string;
}

export interface ToolChoicePrompt {
  question: string;
  options: ToolChoiceOption[];
}

export type WebSearchMode = 'auto' | 'force' | 'deep_research' | 'off';
export type WebSearchProviderId = 'exa' | 'tavily' | 'brave' | 'jina' | 'cf_browser';

export interface WebSourceCitation {
  id: string;
  title: string;
  url: string;
  domain: string;
  snippet?: string;
  publishedDate?: string;
  updatedDate?: string;
  accessedAt: string;
  provider?: string;
  readFull?: boolean;
  /** The answer links to this source. */
  cited?: boolean;
}

export interface WebSearchProviderInfo {
  id: WebSearchProviderId;
  name: string;
  description: string;
  status: 'supported' | 'planned';
  configured: boolean;
  keySource?: 'vault' | 'env' | 'none';
  envVarHint: string;
}

export interface WebSearchUsageSummary {
  date: string;
  searchesToday: number;
  fetchesToday: number;
  totalSearches: number;
  totalFetches: number;
  estimatedCostTodayUsd: number;
  estimatedCostMonthUsd: number;
  month: string;
  dailySearchBudget: number;
  monthlyBudgetUsd: number;
}

export interface WebSearchSettingsSummary {
  provider: WebSearchProviderId;
  configured: boolean;
  keySource: 'vault' | 'env' | 'none';
  defaultMode: WebSearchMode;
  dailySearchBudget: number;
  monthlyBudgetUsd: number;
  providers: WebSearchProviderInfo[];
  usage: WebSearchUsageSummary;
}

export interface ToolReceipt {
  uiCardId?: string;
  uiState?: { items: { id: string; text: string; date?: string }[]; pageIds: string[]; parentId: string };
  opId: string;
  toolName: string;
  status: 'success' | 'error' | 'pending_confirmation' | 'cancelled';
  pageId?: string;
  pageTitle?: string;
  pageIcon?: string | null;
  revision?: number;
  previousRevision?: number;
  summary: string;
  /** Factual changes computed from the saved before/after state. */
  changes?: string[];
  error?: string;
  pendingArgs?: Record<string, unknown>;
  clientAction?: ClientAction;
  workspaceChanged?: boolean;
  reversible?: boolean;
  choices?: ToolChoicePrompt;
  /** ISO time a pending_confirmation card was proposed; cards expire after ~30 min or once a newer run exists. */
  proposedAt?: string;
  /** Block IDs created by this write (create_page / patch_blocks insert), so follow-ups can reference them. */
  createdBlockIds?: string[];
  /** Verified external web sources retrieved by web_search / web_fetch. */
  citations?: WebSourceCitation[];
  /** Structured execution summary for multi-step workspace_batch operations. */
  batchSummary?: {
    completed: number;
    total: number;
    failedStep?: number;
    rolledBack?: boolean;
    undoOpIds?: string[];
  };
}

export interface MessageAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  url: string;
  extractedText?: string;
  parseStatus?: AttachmentRecord['parseStatus'];
  parseError?: string;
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
  citations?: WebSourceCitation[];
  /** The question needed the web but no search service is configured (shown as a quiet hint under the reply). */
  webSearchNotice?: 'not_configured';
  usage?: AiUsage;
  contextInfo?: AiContextInfo;
  attachments?: MessageAttachment[];
  compactedMessages?: ChatMessage[];
  /** Set on an assistant reply that was replaced by "重新生成"; hidden in the UI and excluded from model history. */
  supersededBy?: string;
  /** Immutable context envelope sent alongside this user message so prior turns stay byte-identical for KV-cache hits. */
  contextFrame?: {
    text: string;
    pageRevisions?: Record<string, number>;
    outlineHash?: string;
    attachmentIds?: string[];
    sentAt?: string;
    /** First full frame required by subsequent deltas. */
    baseMessageId?: string;
  };
  createdAt: string;
}

export type RuleWritePolicy = 'chat_only' | 'create_new' | 'append_target' | 'ask_first';
export type StyleWriteMode = 'inherit' | 'read_only' | 'create_only' | 'auto_write';

export interface WorkspaceProject {
  id: string;
  name: string;
  icon: string;
  description: string;
  instructions: string;
  knowledgePageIds: string[];
  defaultParentPageId?: string | null;
  defaultStyleId?: string | null;
  defaultAgentId?: string | null;
  defaultModelRef?: string | null;
  defaultWebSearchMode?: WebSearchMode | null;
  pinned?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RulePreset {
  id: string;
  name: string;
  icon: string;
  description: string;
  /** Short matching cue used for progressive-disclosure discovery (Level 1). */
  triggerHint?: string;
  promptInstruction: string;
  structureOutline?: string[];
  titleTemplate?: string;
  targetParentPageId?: string | null;
  targetPageId?: string | null;
  writePolicy: RuleWritePolicy;
  showInQuickActions?: boolean;
  projectId?: string | null;
  isBuiltIn?: boolean;
  updatedAt: string;
}

export interface OutputStyle {
  id: string;
  name: string;
  description: string;
  instructions: string;
  writeMode: StyleWriteMode;
  isBuiltIn?: boolean;
}

export interface ChatThread {
  id: string;
  title: string;
  modelRef: string;
  reasoningEffort?: ReasoningEffort;
  agentId: string;
  scope: ContextScope;
  pinned: boolean;
  draft: string;
  state: 'idle' | 'streaming' | 'error' | 'interrupted';
  linkedPageId: string | null;
  projectId?: string | null;
  styleId?: string | null;
  activePresetId?: string | null;
  webSearchMode?: WebSearchMode | null;
  createdAt: string;
  updatedAt: string;
  /** Model-independent checkpoint; original messages remain untouched. */
  contextCheckpoint?: ConversationCheckpoint;
}

export interface ConversationCheckpoint {
  version: 1;
  throughMessageId: string;
  sourceFingerprint: string;
  sourceCount: number;
  summary: string;
  modelRef: string;
  generatedAt: string;
}

export interface AiContextInfo {
  estimatedInputTokens: number;
  inputLimit: number;
  runTokenLimit: number;
  summarizedMessages: number;
  modelChanged: boolean;
  summaryUsage?: AiUsage;
  summaryCreated?: boolean;
}

export interface ChatThreadWithMessages extends ChatThread {
  messages: ChatMessage[];
  /** Latest AI run snapshot embedded by GET /api/threads/:id to avoid a second serial /run round-trip. */
  latestRun?: AiRunSnapshot | null;
}

export type AgentCapabilityProfile = 'workspace_admin' | 'dialogue_notes';

export interface PersonalAgent {
  id: string;
  name: string;
  icon: string;
  description: string;
  instructions: string;
  defaultScope: 'workspace' | 'page';
  capabilityProfile?: AgentCapabilityProfile;
  /** Enables YouTube video search & transcript extraction in chat (e.g. for "深度解读"). */
  enableYoutube?: boolean;
  isDefault?: boolean;
  createdAt: string;
}

export interface YoutubeVideoSummary {
  videoId: string;
  title: string;
  channel: string;
  duration: string;
  durationSeconds?: number;
  publishedText: string;
  viewCountText: string;
  thumbnailUrl: string;
  url: string;
}

export interface YoutubeTranscriptLanguage {
  code: string;
  name: string;
  isAutoGenerated: boolean;
}

export interface YoutubeTranscriptImportResult {
  source?: 'youtube_captions' | 'apify_captions' | 'gemini_transcription';
  warning?: string;
  video: YoutubeVideoSummary;
  attachment: MessageAttachment;
  language: YoutubeTranscriptLanguage;
  availableLanguages: YoutubeTranscriptLanguage[];
  totalChars: number;
  segmentCount: number;
  elapsedMs: number;
  cached?: boolean;
}

export type ProviderProtocol = 'gemini' | 'openai' | 'openai_compatible' | 'anthropic';
export type ReasoningEffort = 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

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
  reasoning?: { levels: Exclude<ReasoningEffort, 'auto'>[]; defaultEffort?: Exclude<ReasoningEffort, 'auto'> };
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
  parseStatus?: 'uploaded' | 'parsing' | 'ready' | 'failed' | 'vision';
  parseError?: string;
  createdAt: string;
}

export interface BootstrapPayload {
  /** Changes only when a backup replaces the cloud workspace. */
  workspaceEpoch?: string;
  user: {
    initial: string;
    name: string;
  };
  theme: ThemePreference;
  globalRules?: string;
  pages: Page[];
  trashedPages: Page[];
  threads: ChatThread[];
  recent: RecentItem[];
  agents: PersonalAgent[];
  projects?: WorkspaceProject[];
  rulePresets?: RulePreset[];
  outputStyles?: OutputStyle[];
  providers: ProviderMetadata[];
  webSearch?: WebSearchSettingsSummary;
  defaultModelRef: string;
  fastModelRef?: string;
  aiAvatar?: AiAvatarId;
  eventCursor?: number;
}

export interface AgentRunEvent {
  seq: number;
  /**
   * 'thinking' is a transient heartbeat (≈1.5 s while the model streams reasoning) carrying `elapsedMs`.
   * It is not replayed on reconnect; clients that don't know it simply ignore it.
   */
  type: 'start' | 'delta' | 'tool_start' | 'tool_result' | 'confirmation_required' | 'usage' | 'finish' | 'error' | 'snapshot' | 'status' | 'thinking' | 'progress';
  runId: string;
  threadId: string;
  timestamp: string;
  delta?: string;
  toolName?: string;
  receipt?: ToolReceipt;
  messageId?: string;
  threadTitle?: string;
  error?: string;
  usage?: AiUsage;
  run?: AiRunSnapshot;
  state?: AiRunSnapshot['state'];
  /** For 'thinking' heartbeats: ms since the current model round started. */
  elapsedMs?: number;
  progress?: AiRunProgress;
  /** For 'tool_start': what the tool works on once known (a search query, a site), for the live status line. */
  detail?: string;
  /** For 'tool_start': the opId the call's receipt will carry. Absent on the early "name seen in the stream" announcement. */
  toolCallId?: string;
}

export interface AiRunProgress {
  phase: 'queued' | 'preparing' | 'attachments' | 'context' | 'compacting' | 'connecting' | 'waiting' | 'thinking' | 'searching' | 'reading' | 'tools' | 'saving' | 'responding' | 'finishing';
  since: string;
  /** Model turn, starting at one. This is not a completion percentage. */
  round?: number;
}

/** Where a run's prompt came from. A choice-card reply never authorizes destructive tools by itself. */
export type AiRunOrigin = 'composer' | 'choice' | 'continue' | 'regenerate';

export interface ImportPreviewItem {
  tempId: string;
  title: string;
  icon: string | null;
  blockCount: number;
  parentTempId: string | null;
  blocks: Omit<Block, 'pageId' | 'orderKey' | 'updatedAt'>[];
  warnings: string[];
}

export interface AiUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  uncachedInputTokens?: number;
  modelCalls?: number;
  toolCalls?: number;
  callsAvoided?: number;
  fastPath?: boolean;
  responseCacheHit?: boolean;
  cacheHitRate?: number;
  costUsd?: number;
  usageSource?: 'provider' | 'estimated' | 'local';
}

export interface AiTelemetryModelBucket {
  modelRef: string;
  requests: number;
  modelCalls: number;
  inputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheHitRate: number;
  costUsd: number;
}

export interface AiTelemetryRecord {
  id: string;
  timestamp: string;
  kind: 'chat' | 'inline' | 'compact' | 'test';
  modelRef: string;
  inputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  modelCalls: number;
  toolCalls: number;
  callsAvoided: number;
  fastPath: boolean;
  responseCacheHit: boolean;
  costUsd: number;
  estimatedBaselineCostUsd: number;
  usageSource: 'provider' | 'estimated' | 'local';
  label?: string;
}

export interface AiTelemetrySummary {
  since: string;
  totals: {
    requests: number;
    modelCalls: number;
    callsAvoided: number;
    fastPathHits: number;
    responseCacheHits: number;
    toolCalls: number;
    inputTokens: number;
    cachedTokens: number;
    cacheWriteTokens: number;
    uncachedInputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cacheHitRate: number;
    zeroCallRate: number;
    costUsd: number;
    estimatedBaselineCostUsd: number;
    savingsUsd: number;
    costReductionFactor: number;
    projectedDailyAt1MUsd: number;
    projectedBaselineDailyAt1MUsd: number;
  };
  byModel: AiTelemetryModelBucket[];
  byKind: Record<'chat' | 'inline' | 'compact' | 'test', { requests: number; modelCalls: number; costUsd: number }>;
  recent: AiTelemetryRecord[];
}

export type ClientAction =
  | { type: 'open_page'; pageId: string; blockId?: string }
  | { type: 'open_thread'; threadId: string }
  | { type: 'open_project'; projectId: string }
  | { type: 'search'; query: string }
  | { type: 'open_settings' | 'open_trash' | 'open_projects' | 'open_notes' | 'open_chats' | 'export_workspace' }
  | { type: 'export_page'; pageId: string };

export type WorkspaceChange =
  | { seq: number; type: 'page.created' | 'page.updated' | 'page.moved' | 'page.trashed' | 'page.restored'; entityId: string; revision: number; page: Page }
  | { seq: number; type: 'page.deleted' | 'thread.deleted' | 'agent.deleted' | 'project.deleted' | 'preset.deleted' | 'style.deleted' | 'attachment.updated'; entityId: string }
  | { seq: number; type: 'thread.updated'; entityId: string; thread: ChatThread }
  | { seq: number; type: 'agent.updated'; entityId: string; agent: PersonalAgent }
  | { seq: number; type: 'project.updated'; entityId: string; project: WorkspaceProject }
  | { seq: number; type: 'preset.updated'; entityId: string; preset: RulePreset }
  | { seq: number; type: 'style.updated'; entityId: string; style: OutputStyle }
  | { seq: number; type: 'settings.updated'; entityId: string; settings: Pick<BootstrapPayload, 'theme' | 'defaultModelRef' | 'fastModelRef' | 'aiAvatar' | 'globalRules' | 'projects' | 'rulePresets' | 'outputStyles'> }
  | { seq: number; type: 'recent.updated'; entityId: string; recent: RecentItem[] }
  | { seq: number; type: 'block.created' | 'block.updated' | 'block.deleted'; entityId: string; pageId: string; revision: number };

export type WorkspaceEvent = WorkspaceChange & { source: 'user' | 'ai' | 'system'; operationId?: string };

export interface AiRunSnapshot {
  runId: string;
  requestId: string;
  threadId: string;
  userMessageId: string;
  assistantMessageId: string;
  modelRef: string;
  reasoningEffort?: ReasoningEffort;
  state: 'queued' | 'running' | 'completed' | 'cancelled' | 'interrupted' | 'error';
  seq: number;
  text: string;
  receipts: ToolReceipt[];
  usage?: AiUsage;
  contextInfo?: AiContextInfo;
  error?: string;
  startedAt: string;
  updatedAt: string;
  continuationOf?: string;
  timeZone?: string;
  scope?: ContextScope;
  agentId?: string;
  projectId?: string | null;
  styleId?: string | null;
  presetId?: string | null;
  /** Legacy: runs before web search became automatic stored a mode. Ignored. */
  webSearchMode?: WebSearchMode;
  citations?: WebSourceCitation[];
  webSearchNotice?: 'not_configured';
  /** The user's original instruction, carried through every "继续" so its authorization survives continuations. */
  rootInstruction?: string;
  /** Assistant message this run replaces ("重新生成"). */
  regenerateOf?: string;
  origin?: AiRunOrigin;
  /** Destructive tools always need a confirmation card in this run (e.g. it was started by a choice-card reply). */
  confirmDestructive?: boolean;
  progress?: AiRunProgress;
}

export interface ToolOperationRecord {
  taskId: string;
  toolCallId: string;
  fingerprint: string;
  /** Arguments without revision fields: identifies the same intended change made against a newer revision. */
  effect?: string;
  /** Set when the operation was undone; it can't be undone again and no longer counts as "already applied". */
  undoneAt?: string;
  receipt: ToolReceipt;
  modelOutput: Record<string, unknown>;
  executedAt: string;
  reversible: boolean;
}
