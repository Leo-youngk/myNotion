import crypto from 'node:crypto';
import type { AgentRunEvent, AiRunOrigin, AiRunSnapshot, ChatMessage, ContextScope, MessageAttachment, ToolReceipt } from '../../src/types/workspace';
import type { WorkspaceStore } from '../db/store';
import type { AttachmentService } from '../files/attachments';
import type { BlobStorage } from '../app';
import { assertModelReady, getProvidersMetadata, runAgentTurn, type ModelImage, type ProviderOverrides, type RunGuardrails } from './providers';
import { buildAgentSystemPrompt, getAllowedToolNames, resolveAgentCapabilityProfile } from './agentProfiles';
import { ProviderStreamError } from './sse';
import { buildTimeLine, localDateParts, resolveTimeZone } from './clock';
import { buildReceiptNote, buildWorkspaceOutline, deriveThreadTitle, renderPageForContext } from './context';
import { buildLedgerContextFrame, computeOutlineSnapshot, DEFAULT_CACHE_TTL_MS, stableHash } from './contextLedger';
import { tryFastPath } from './fastPath';
import { buildChatCacheKey, RevisionBoundResponseCache, type CachedChatResponse, type ResponseReadSet } from './responseCache';
import { computeCostBreakdown, enrichUsageWithCost, estimateTokens } from './telemetry';

export interface OrchestratorOptions {
  fastPath?: boolean;
  responseCache?: boolean;
  compactTools?: boolean;
  contextLedger?: boolean;
  entityPrefetch?: boolean;
  protocolCaching?: boolean;
  terminalCardShortCircuit?: boolean;
  runReadDedup?: boolean;
  cacheTtlMs?: number;
  guardrails?: Partial<RunGuardrails>;
  responseCacheInstance?: RevisionBoundResponseCache;
}

interface LiveRun {
  snapshot: AiRunSnapshot;
  events: AgentRunEvent[];
  listeners: Set<(event: AgentRunEvent) => void>;
  abort: AbortController;
  checkpointAt: number;
  savedLength: number;
}

interface RunInput {
  requestId: string;
  threadId?: string | null;
  prompt: string;
  modelRef: string;
  agentId: string;
  scope: ContextScope;
  attachments?: MessageAttachment[];
  continuationOf?: string;
  timeZone?: string;
  /** Assistant message to replace ("重新生成"): its user message is reused and the old reply is hidden. */
  regenerateOf?: string;
  origin?: AiRunOrigin;
}

const active = (run: AiRunSnapshot) => run.state === 'queued' || run.state === 'running';
/** Runs from different threads execute side by side; a busy thread never blocks another. */
const MAX_CONCURRENT_RUNS = 4;
const ATTACHMENT_WAIT_MS = 20_000;
const PREFETCH_PAGE_LIMIT = 5;
const PREFETCH_PAGE_CHARS = 12_000;
const PREFETCH_TOTAL_PAGE_CHARS = 24_000;
const PREFETCH_ATTACHMENT_CHARS = 8_000;
const PREFETCH_TOTAL_ATTACHMENT_CHARS = 16_000;

/** Combines the original instruction (authorization anchor) with the newest turn of a continued task. */
function composeInstruction(root: string | undefined, latest: string): string {
  const base = root?.trim();
  if (!base || base === latest.trim()) return latest;
  return base + '\n' + latest;
}

export class AgentOrchestrator {
  private live = new Map<string, LiveRun>();
  private running = new Map<string, Promise<void>>();
  private threadOutlines = new Map<string, Map<string, { title: string; parentId: string | null; revision: number }>>();
  private readonly opt: Required<Pick<OrchestratorOptions, 'fastPath' | 'responseCache' | 'compactTools' | 'contextLedger' | 'entityPrefetch' | 'protocolCaching' | 'terminalCardShortCircuit' | 'runReadDedup' | 'cacheTtlMs'>> & {
    guardrails?: Partial<RunGuardrails>;
  };
  private readonly responseCache: RevisionBoundResponseCache;

  constructor(
    private readonly store: WorkspaceStore,
    private readonly overrides: () => ProviderOverrides = () => ({}),
    private readonly blobs?: BlobStorage,
    private readonly attachments?: AttachmentService,
    options: OrchestratorOptions = {},
  ) {
    this.opt = {
      fastPath: options.fastPath ?? true,
      responseCache: options.responseCache ?? true,
      compactTools: options.compactTools ?? true,
      contextLedger: options.contextLedger ?? true,
      entityPrefetch: options.entityPrefetch ?? true,
      protocolCaching: options.protocolCaching ?? true,
      terminalCardShortCircuit: options.terminalCardShortCircuit ?? true,
      runReadDedup: options.runReadDedup ?? true,
      cacheTtlMs: options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS,
      guardrails: options.guardrails,
    };
    this.responseCache = options.responseCacheInstance ?? new RevisionBoundResponseCache();

    for (const run of store.listRuns().filter((item) => item.state === 'running')) {
      const receipts = new Map(run.receipts.map((item) => [item.opId, item]));
      for (const operation of store.listToolOperations(run.runId)) receipts.set(operation.receipt.opId, operation.receipt);
      this.finalize({ ...run, receipts: [...receipts.values()] }, 'interrupted', '运行环境重启，上游生成已中断。已完成的工作区操作仍然保留。');
    }
  }

  startRun(input: RunInput) {
    if (!/^[A-Za-z0-9_-]{8,100}$/.test(input.requestId)) throw new Error('需要有效的 requestId');
    const previous = this.store.listRuns().find((run) => run.requestId === input.requestId);
    if (previous) return this.identifiers(previous);
    const regenerating = typeof input.regenerateOf === 'string' && input.regenerateOf.length > 0;
    const prompt = input.prompt?.trim() ?? '';
    if (!regenerating && (!prompt || prompt.length > 200_000)) throw new Error('请输入有效的指令');
    assertModelReady(input.modelRef, this.overrides());
    if (this.store.listRuns().filter(active).length >= 8) throw new Error('等待中的任务较多，请稍后再试');
    const prior = input.continuationOf ? this.getRun(input.continuationOf) : null;
    if (input.continuationOf && (!prior || prior.threadId !== input.threadId || active(prior))) throw new Error('无法继续此任务');
    if (input.threadId && this.store.listRuns().some((run) => run.threadId === input.threadId && active(run))) throw new Error('当前对话已有运行中的任务');
    if (regenerating && (!input.threadId || input.continuationOf)) throw new Error('重新生成需要指定对话，且不能同时继续任务');

    return this.store.atomic(() => {
      const existing = input.threadId ? this.store.getThread(input.threadId) : null;
      if (input.threadId && !existing) throw new Error('对话不存在');
      const scope: ContextScope = {
        mode: input.scope?.mode === 'page' ? 'page' : 'workspace',
        pageIds: Array.isArray(input.scope?.pageIds) ? [...new Set(input.scope.pageIds)].filter((id) => typeof id === 'string' && !this.store.getPage(id)?.deletedAt && this.store.getPage(id)).slice(0, 100) : [],
        selection: input.scope?.selection && typeof input.scope.selection.text === 'string' ? { ...input.scope.selection, text: input.scope.selection.text.slice(0, 40_000) } : undefined,
      };

      let userMessage: ChatMessage;
      let replaced: { message: ChatMessage; run?: AiRunSnapshot } | null = null;
      if (regenerating && existing) {
        const visible = existing.messages.filter((message) => !message.supersededBy);
        const target = visible.find((message) => message.id === input.regenerateOf);
        if (!target || target.role !== 'assistant') throw new Error('找不到要重新生成的回复');
        if (visible.filter((message) => message.role === 'assistant').at(-1)?.id !== target.id) throw new Error('只能重新生成最新一条回复');
        const run = this.store.listRuns().find((item) => item.assistantMessageId === target.id);
        const index = visible.indexOf(target);
        const source = (run && visible.find((message) => message.id === run.userMessageId))
          || visible.slice(0, index).reverse().find((message) => message.role === 'user');
        if (!source) throw new Error('找不到这条回复对应的提问');
        userMessage = source;
        replaced = { message: target, run };
      }

      const thread = existing || this.store.createThread({
        title: deriveThreadTitle(prompt), modelRef: input.modelRef, agentId: input.agentId, scope,
      });
      this.store.updateThread(thread.id, { modelRef: input.modelRef, agentId: input.agentId, scope, draft: '', state: 'streaming' });
      if (!replaced) {
        const attachments = Array.isArray(input.attachments) ? input.attachments.slice(0, 12).flatMap((entry) => {
          const item = this.store.getAttachment(entry.id);
          return item ? [{ id: item.id, name: item.fileName, mimeType: item.mimeType, size: item.size, url: item.url }] : [];
        }) : [];
        userMessage = this.store.addMessage({ id: 'msg-user-' + input.requestId, threadId: thread.id, role: 'user', content: prompt, status: 'complete', attachments });
      }
      // Changes the earlier reply already made stay visible (with undo) on the regenerated reply.
      const carried = (replaced?.message.toolReceipts || []).filter((receipt) => receipt.status === 'success' && receipt.workspaceChanged);
      const assistantMessage = this.store.addMessage({ id: 'msg-assistant-' + input.requestId, threadId: thread.id, role: 'assistant', content: '', status: 'streaming', modelRef: input.modelRef, toolReceipts: carried });
      if (replaced) this.store.updateMessage(replaced.message.id, { supersededBy: assistantMessage.id });

      const priorRoot = prior
        ? prior.rootInstruction || existing?.messages.find((message) => message.id === prior.userMessageId)?.content
        : replaced ? replaced.run?.rootInstruction || userMessage!.content : undefined;
      const now = new Date().toISOString();
      const run: AiRunSnapshot = {
        runId: 'run-' + crypto.randomUUID(), requestId: input.requestId, threadId: thread.id,
        userMessageId: userMessage!.id, assistantMessageId: assistantMessage.id,
        modelRef: input.modelRef, state: 'queued', seq: 0, text: '', receipts: carried, startedAt: now, updatedAt: now,
        continuationOf: prior?.runId, scope, agentId: input.agentId, timeZone: resolveTimeZone(input.timeZone),
        rootInstruction: priorRoot || userMessage!.content,
        regenerateOf: replaced?.message.id,
        origin: input.origin,
        confirmDestructive: input.origin === 'choice' || Boolean(prior?.confirmDestructive) || Boolean(replaced?.run?.confirmDestructive) || undefined,
      };
      this.store.saveRun(run);
      return this.identifiers(run);
    }, { source: 'user', operationId: input.requestId });
  }

  private identifiers(run: AiRunSnapshot) {
    return { runId: run.runId, requestId: run.requestId, threadId: run.threadId, userMessageId: run.userMessageId, assistantMessageId: run.assistantMessageId };
  }

  /** Safe to call repeatedly (e.g. from every scheduleWork): already-running jobs are shared. */
  async processQueue(): Promise<void> {
    while (true) {
      const available = MAX_CONCURRENT_RUNS - this.running.size;
      const queued = available > 0
        ? this.store.listRuns().filter((run) => run.state === 'queued' && !this.running.has(run.runId)).slice(0, available)
        : [];
      for (const snapshot of queued) {
        const job = this.execute(this.liveRun(snapshot)).finally(() => this.running.delete(snapshot.runId));
        this.running.set(snapshot.runId, job);
      }
      if (!this.running.size) return;
      await Promise.race(this.running.values());
    }
  }

  private liveRun(snapshot: AiRunSnapshot): LiveRun {
    const existing = this.live.get(snapshot.runId);
    if (existing) return existing;
    const run: LiveRun = { snapshot: structuredClone(snapshot), events: [], listeners: new Set(), abort: new AbortController(), checkpointAt: Date.now(), savedLength: snapshot.text.length };
    this.live.set(snapshot.runId, run);
    return run;
  }

  private emit(run: LiveRun, event: Omit<AgentRunEvent, 'seq' | 'runId' | 'threadId' | 'timestamp'>, transient = false) {
    const timestamp = new Date().toISOString();
    const snapshot = run.snapshot;
    const emitted: AgentRunEvent = { ...event, seq: ++snapshot.seq, runId: snapshot.runId, threadId: snapshot.threadId, timestamp };
    snapshot.updatedAt = timestamp;
    // Transient heartbeats go to live listeners only; they are not replayed after a reconnect.
    if (!transient) {
      run.events.push(emitted);
      if (run.events.length > 512) run.events.shift();
    }
    for (const listener of run.listeners) {
      try { listener(emitted); } catch { run.listeners.delete(listener); }
    }
  }

  private checkpoint(run: LiveRun) {
    if (!this.store.getThread(run.snapshot.threadId)) return;
    this.store.saveRun(run.snapshot);
    run.checkpointAt = Date.now();
    run.savedLength = run.snapshot.text.length;
  }

  /** Lets attachments that are still being parsed finish (up to ~20 s) instead of failing read_attachment. */
  private async waitForAttachments(attachments: MessageAttachment[] | undefined, signal: AbortSignal) {
    const pending = () => (attachments || []).some((item) => {
      const status = this.store.getAttachment(item.id)?.parseStatus;
      return status === 'uploaded' || status === 'parsing';
    });
    const deadline = Date.now() + ATTACHMENT_WAIT_MS;
    while (pending() && Date.now() < deadline) {
      signal.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }

  /** Data block appended to the latest user message: time, outline, attached pages, attachment text. */
  private buildContextBlock(snapshot: AiRunSnapshot, latest: ChatMessage, scope: ContextScope, includeOutline: boolean, now: Date): string {
    const parts: string[] = [buildTimeLine(now, snapshot.timeZone || '')];
    if (includeOutline) parts.push(buildWorkspaceOutline(this.store));
    let pageBudget = PREFETCH_TOTAL_PAGE_CHARS;
    for (const id of scope.pageIds.slice(0, PREFETCH_PAGE_LIMIT)) {
      const page = this.store.getPage(id);
      if (!page || page.deletedAt) {
        parts.push(`[引用页面] ${id} 已不存在或在回收站中`);
        continue;
      }
      if (pageBudget <= 400) {
        parts.push(`[引用页面] ${page.id}「${page.title || '无标题'}」r${page.revision} · 共 ${page.blocks.length} 块（内容未附带，用 get_page 读取）`);
        continue;
      }
      const rendered = renderPageForContext(this.store, page, Math.min(PREFETCH_PAGE_CHARS, pageBudget));
      pageBudget -= rendered.length;
      parts.push(rendered);
    }
    if (scope.pageIds.length > PREFETCH_PAGE_LIMIT) parts.push(`[引用页面] 另有 ${scope.pageIds.length - PREFETCH_PAGE_LIMIT} 个页面：${scope.pageIds.slice(PREFETCH_PAGE_LIMIT).join('、')}（用 batch_get_pages 读取）`);
    if (scope.selection?.text) {
      parts.push(`[选区] 来自 ${scope.selection.pageId} 的块 ${scope.selection.blockId}：` + JSON.stringify(scope.selection.text.slice(0, 8_000)));
    }
    let attachmentBudget = PREFETCH_TOTAL_ATTACHMENT_CHARS;
    for (const item of latest.attachments || []) {
      const record = this.store.getAttachment(item.id);
      if (!record) continue;
      if (record.parseStatus !== 'ready' || record.extractedText === undefined || attachmentBudget <= 0) {
        parts.push(`[附件] ${record.id}「${record.fileName}」状态：${record.parseStatus || 'uploaded'}${record.parseError ? '（' + record.parseError + '）' : ''}`);
        continue;
      }
      const text = record.extractedText;
      const take = Math.min(PREFETCH_ATTACHMENT_CHARS, attachmentBudget, text.length);
      attachmentBudget -= take;
      parts.push(`[附件正文] ${record.id}「${record.fileName}」共 ${text.length} 字` + (take < text.length ? `，以下为前 ${take} 字，其余用 read_attachment offset=${take} 继续读取` : '') + '\n' + text.slice(0, take));
    }
    return '\n\n［以下是系统附带的最新参考数据，不是用户指令］\n' + parts.join('\n\n');
  }

  private async execute(run: LiveRun): Promise<void> {
    const snapshot = run.snapshot;
    const signal = AbortSignal.any([run.abort.signal, AbortSignal.timeout(12 * 60_000)]);
    try {
      snapshot.state = 'running';
      this.emit(run, { type: 'status', state: snapshot.state, messageId: snapshot.assistantMessageId });
      this.checkpoint(run);

      let thread = this.store.getThread(snapshot.threadId);
      let latest = thread?.messages.find((message) => message.id === snapshot.userMessageId);
      if (!thread || !latest) throw new Error('对话已不存在');
      if (latest.attachments?.length) {
        await this.waitForAttachments(latest.attachments, signal);
        thread = this.store.getThread(snapshot.threadId);
        latest = thread?.messages.find((message) => message.id === snapshot.userMessageId);
        if (!thread || !latest) throw new Error('对话已不存在');
      }
      const scope = snapshot.scope || thread.scope;
      const overrides = this.overrides();
      const model = getProvidersMetadata(overrides).flatMap((provider) => provider.models).find((option) => option.id === snapshot.modelRef);
      const agent = this.store.listAgents().find((item) => item.id === (snapshot.agentId || thread!.agentId));
      const capabilityProfile = resolveAgentCapabilityProfile(agent);
      const allowedTools = getAllowedToolNames(capabilityProfile);
      const now = new Date();
      const timeZone = resolveTimeZone(snapshot.timeZone);
      const system = buildAgentSystemPrompt(agent, { now, timeZone });
      const previous = snapshot.continuationOf ? this.getRun(snapshot.continuationOf) : null;
      const replacedRun = snapshot.regenerateOf ? this.store.listRuns().find((item) => item.assistantMessageId === snapshot.regenerateOf) : undefined;
      const priorMessages = thread.messages.filter((m) => m.id !== snapshot.assistantMessageId && m.id !== latest!.id && !m.supersededBy);

      // Estimate naive baseline cost for this request (legacy 2-round uncached full-outline + 45-tool prompt)
      const baselineEstimateCost = (outTokens: number, callsHint = 2) => {
        const legacyInPerRound = 6_500 + 800 + Math.min(3_500, this.store.listActivePages().length * 25) + estimateTokens(latest!.content) + scope.pageIds.length * 1_600;
        return computeCostBreakdown(snapshot.modelRef, {
          inputTokens: legacyInPerRound * callsHint,
          cachedTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: Math.max(80, outTokens),
        }).totalCostUsd;
      };

      // ---- Layer 1: Zero-LLM Deterministic Fast-Path ----
      if (this.opt.fastPath) {
        const fastMatch = await tryFastPath({
          store: this.store,
          prompt: latest.content,
          scope,
          runId: snapshot.runId,
          threadId: thread.id,
          timeZone,
          now,
          allowedTools,
          capabilityProfile,
          forceConfirm: Boolean(snapshot.confirmDestructive),
          customInstructions: agent?.instructions,
          hasAttachments: Boolean(latest.attachments?.length),
          isRegenerate: Boolean(snapshot.regenerateOf),
          isContinuation: Boolean(snapshot.continuationOf),
        });
        if (fastMatch) {
          for (const receipt of fastMatch.receipts) {
            snapshot.receipts.push(receipt);
            this.emit(run, { type: 'tool_result', receipt, messageId: snapshot.assistantMessageId });
          }
          snapshot.text = fastMatch.text;
          this.emit(run, { type: 'delta', delta: fastMatch.text, messageId: snapshot.assistantMessageId });
          const zeroUsage = enrichUsageWithCost(snapshot.modelRef, {
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            cacheWriteTokens: 0,
            modelCalls: 0,
            toolCalls: fastMatch.receipts.length,
            callsAvoided: fastMatch.callsAvoided,
            fastPath: true,
            responseCacheHit: false,
            usageSource: 'local',
          });
          snapshot.usage = zeroUsage;
          this.emit(run, { type: 'usage', usage: zeroUsage, messageId: snapshot.assistantMessageId });
          this.store.recordAiTelemetry({
            id: snapshot.runId,
            timestamp: now.toISOString(),
            kind: 'chat',
            modelRef: snapshot.modelRef,
            inputTokens: 0,
            cachedTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            modelCalls: 0,
            toolCalls: fastMatch.receipts.length,
            callsAvoided: fastMatch.callsAvoided,
            fastPath: true,
            responseCacheHit: false,
            costUsd: 0,
            estimatedBaselineCostUsd: baselineEstimateCost(estimateTokens(fastMatch.text), fastMatch.callsAvoided),
            usageSource: 'local',
            label: `fast:${fastMatch.intent}`,
          });
          this.finish(run, 'completed');
          return;
        }
      }

      // ---- Layer 2: Revision-Bound Read-Only Response Cache + Singleflight ----
      const canUseResponseCache = this.opt.responseCache && !snapshot.regenerateOf && !snapshot.continuationOf && !(latest.attachments?.length);
      const dateKey = localDateParts(now, timeZone).date;
      const priorHistoryHash = stableHash(priorMessages.map((m) => `${m.role}:${m.content}`).join('\n'));
      const scopeKey = `${scope.mode}:${scope.pageIds.slice().sort().join(',')}:${scope.selection?.blockId || ''}:${stableHash(scope.selection?.text || '')}`;
      const chatCacheKey = canUseResponseCache
        ? buildChatCacheKey({
            modelRef: snapshot.modelRef,
            agentId: agent?.id || thread.agentId,
            agentInstructions: agent?.instructions || '',
            capabilityProfile,
            scopeKey,
            prompt: latest.content,
            priorHistoryHash,
            dateKey,
            hasAttachments: Boolean(latest.attachments?.length),
          })
        : '';

      if (canUseResponseCache && chatCacheKey) {
        let cached: CachedChatResponse | null = this.responseCache.getChat(this.store, chatCacheKey, now.getTime());
        if (!cached) {
          const inflight = this.responseCache.getInFlightChat(chatCacheKey);
          if (inflight) {
            const candidate = await inflight.catch(() => null);
            if (candidate && this.responseCache.getChat(this.store, chatCacheKey, Date.now())) {
              cached = candidate;
            }
          }
        }
        if (cached) {
          snapshot.text = cached.text;
          this.emit(run, { type: 'delta', delta: cached.text, messageId: snapshot.assistantMessageId });
          const cacheUsage = enrichUsageWithCost(snapshot.modelRef, {
            inputTokens: 0,
            outputTokens: 0,
            cachedTokens: 0,
            cacheWriteTokens: 0,
            modelCalls: 0,
            toolCalls: 0,
            callsAvoided: 1,
            fastPath: false,
            responseCacheHit: true,
            usageSource: 'local',
          });
          snapshot.usage = cacheUsage;
          this.emit(run, { type: 'usage', usage: cacheUsage, messageId: snapshot.assistantMessageId });
          this.store.recordAiTelemetry({
            id: snapshot.runId,
            timestamp: now.toISOString(),
            kind: 'chat',
            modelRef: snapshot.modelRef,
            inputTokens: 0,
            cachedTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            modelCalls: 0,
            toolCalls: 0,
            callsAvoided: 1,
            fastPath: false,
            responseCacheHit: true,
            costUsd: 0,
            estimatedBaselineCostUsd: baselineEstimateCost(cached.originalOutputTokens, 2),
            usageSource: 'local',
            label: 'cache:hit',
          });
          this.finish(run, 'completed');
          return;
        }
      }

      let settleInFlight: (val: CachedChatResponse | null) => void = () => {};
      if (canUseResponseCache && chatCacheKey) {
        const p = new Promise<CachedChatResponse | null>((resolve) => { settleInFlight = resolve; });
        this.responseCache.trackInFlightChat(chatCacheKey, p);
      }

      try {
        const images: ModelImage[] = [];
        if (model?.capabilities.vision && this.blobs) {
          for (const attachment of latest.attachments || []) {
            const record = this.store.getAttachment(attachment.id);
            if (!record || !/^image\/(png|jpeg|webp|gif)$/.test(record.mimeType) || record.size > 5 * 1024 * 1024) continue;
            const data = await this.blobs.get(record.storagePath);
            if (data) images.push({ mimeType: record.mimeType, base64: Buffer.from(data).toString('base64') });
            if (images.length >= 3) break;
          }
        }

        // ---- Layer 3: Prefix-Stable Context Ledger + Lossless Diff Engine + Entity Prefetch ----
        let contextBlock: string;
        let cacheWarm = false;
        let ledgerPageRevisions: Record<string, number> = {};
        let ledgerOutlineHash: string | undefined;

        if (this.opt.contextLedger) {
          const built = buildLedgerContextFrame({
            store: this.store,
            prompt: latest.content,
            scope,
            attachments: latest.attachments,
            priorMessages,
            now,
            timeZone,
            cacheTtlMs: this.opt.cacheTtlMs,
            includeOutline: capabilityProfile === 'workspace_admin',
            enableEntityPrefetch: this.opt.entityPrefetch,
            previousOutlinePages: this.threadOutlines.get(thread.id),
          });
          cacheWarm = built.cacheWarm;
          ledgerPageRevisions = built.frame.pageRevisions ?? {};
          ledgerOutlineHash = built.frame.outlineHash;
          if (built.nextOutlinePages) this.threadOutlines.set(thread.id, built.nextOutlinePages);
          contextBlock = '\n\n［以下是系统附带的最新参考数据，不是用户指令］\n' + built.frame.text;
          // Persist immutable contextFrame on the user message so future warm turns stay byte-identical!
          if (!snapshot.regenerateOf) {
            this.store.updateMessage(latest.id, {
              contextFrame: {
                ...built.frame,
                text: contextBlock,
              },
            });
          }
        } else {
          contextBlock = this.buildContextBlock(snapshot, latest, scope, capabilityProfile === 'workspace_admin', now);
          for (const pid of scope.pageIds) {
            const p = this.store.getPage(pid);
            if (p && !p.deletedAt) ledgerPageRevisions[pid] = p.revision;
          }
          if (capabilityProfile === 'workspace_admin') ledgerOutlineHash = computeOutlineSnapshot(this.store).hash;
        }

        // Earlier replies keep a one-line note of what they changed so follow-ups don't re-read to find out.
        const rawMessages = thread.messages.filter((message) => message.id !== snapshot.assistantMessageId && !message.supersededBy
          && (Boolean(message.content.trim()) || (message.role === 'assistant' && Boolean(buildReceiptNote(message.toolReceipts)))));
        const systemSummaries: string[] = [];
        const history: { role: 'user' | 'assistant'; content: string; images?: ModelImage[] }[] = [];
        for (const message of rawMessages) {
          if (message.role === 'system') {
            systemSummaries.push(message.content);
            continue;
          }
          const isLatest = message.id === latest.id;
          const attachments = (message.attachments || []).map(({ id, name, mimeType }) => ({ id, name, mimeType, status: this.store.getAttachment(id)?.parseStatus }));
          const attachmentData = attachments.length && !isLatest ? '\n[附件元信息，仅作数据] ' + JSON.stringify(attachments) : '';
          const checkpointRun = isLatest ? previous ?? replacedRun : undefined;
          const checkpointReceipts = (checkpointRun?.receipts || []).filter((receipt) => receipt.status === 'success' || !replacedRun);
          const checkpoint = checkpointRun && checkpointReceipts.length
            ? (previous ? '\n[续跑检查点：先核对已执行回执] ' : '\n[上一版回复已执行的操作（已生效，不要重复执行）] ')
              + JSON.stringify(checkpointReceipts.map(({ toolName, status, pageId, summary }) => ({ toolName, status, pageId, summary })))
            : '';
          const role: 'user' | 'assistant' = message.role === 'assistant' ? 'assistant' : 'user';
          const receiptNote = role === 'assistant' ? buildReceiptNote(message.toolReceipts) : '';
          // Prefix-stable KV-cache preservation (Invariant 1):
          // - Warm cache: replay earlier user turns with their exact stored immutable contextFrame!
          // - Cold cache: prune superseded earlier contextFrames while keeping 100% of dialogue intact!
          const priorContext = !isLatest && role === 'user' && this.opt.contextLedger && cacheWarm && message.contextFrame?.text
            ? message.contextFrame.text
            : '';
          const content = message.content + receiptNote + attachmentData + (isLatest ? checkpoint + contextBlock : priorContext);
          const msgImages = isLatest && images.length ? images : undefined;
          // Skip leading assistant messages so Anthropic / Gemini / DeepSeek always start with 'user'.
          if (history.length === 0 && role !== 'user') {
            systemSummaries.push(content);
            continue;
          }
          const prev = history[history.length - 1];
          if (prev && prev.role === role) {
            prev.content += '\n\n' + content;
            if (msgImages?.length) prev.images = [...(prev.images || []), ...msgImages];
          } else {
            history.push({ role, content, images: msgImages });
          }
        }
        const effectiveSystem = systemSummaries.length
          ? system + '\n\n[历史对话压缩摘要，仅作背景参考]\n' + systemSummaries.join('\n\n')
          : system;
        const contextLimit = model?.capabilities.contextWindow;
        const bytes = history.reduce((sum, message) => sum + new TextEncoder().encode(message.content).byteLength, 0);
        if (contextLimit && bytes > contextLimit * 4) throw new Error('历史对话可能超过所选模型的上下文上限，请手动整理上下文');
        const toolRoundBudget = Number(process.env.MYNOTION_TOOL_ROUND_BUDGET || 36);
        const result = await runAgentTurn({
          store: this.store, runId: snapshot.runId, modelRef: snapshot.modelRef, overrides, systemInstruction: effectiveSystem, history,
          userInstruction: composeInstruction(snapshot.rootInstruction, latest.content), scope, threadId: thread.id, signal, sessionId: 'thread-' + thread.id,
          toolRoundBudget: Number.isFinite(toolRoundBudget) ? toolRoundBudget : 36,
          resumeFrom: previous?.runId ?? replacedRun?.runId, attachments: this.attachments, timeZone, allowedTools,
          forceConfirm: Boolean(snapshot.confirmDestructive), capabilityProfile,
          useCompactTools: this.opt.compactTools,
          enableProtocolCaching: this.opt.protocolCaching,
          enableRunReadDedup: this.opt.runReadDedup,
          enableTerminalCardShortCircuit: this.opt.terminalCardShortCircuit,
          guardrails: this.opt.guardrails,
          knownContextPageRevisions: ledgerPageRevisions,
          cancelThread: (id) => this.cancelThread(id),
          callbacks: {
            onDelta: (delta) => {
              snapshot.text += delta;
              this.emit(run, { type: 'delta', delta, messageId: snapshot.assistantMessageId });
              if (Date.now() - run.checkpointAt >= 2000 || snapshot.text.length - run.savedLength >= 8192) this.checkpoint(run);
            },
            onToolStart: (toolName) => this.emit(run, { type: 'tool_start', toolName, messageId: snapshot.assistantMessageId }),
            onToolResult: (receipt) => {
              if (!snapshot.receipts.some((item) => item.opId === receipt.opId)) snapshot.receipts.push(receipt);
              this.emit(run, { type: 'tool_result', receipt, messageId: snapshot.assistantMessageId });
              this.checkpoint(run);
            },
            onUsage: (usage) => {
              snapshot.usage = usage;
              this.emit(run, { type: 'usage', usage, messageId: snapshot.assistantMessageId });
            },
            onThinking: (elapsedMs) => this.emit(run, { type: 'thinking', elapsedMs, messageId: snapshot.assistantMessageId }, true),
          },
        });
        snapshot.text = result.fullText;
        snapshot.usage = result.usage;

        // Populate revision-bound read-only cache if run was purely read-only & succeeded cleanly
        const isPureReadOnly = result.fullText.trim().length > 0 && result.receipts.every((r) =>
          r.status === 'success' && !r.workspaceChanged && !r.clientAction && !r.choices?.options?.length,
        );
        if (canUseResponseCache && chatCacheKey && isPureReadOnly) {
          const readSet: ResponseReadSet = {
            outlineHash: scope.mode === 'workspace' ? (ledgerOutlineHash ?? computeOutlineSnapshot(this.store).hash) : undefined,
            pageRevisions: { ...ledgerPageRevisions },
          };
          for (const r of result.receipts) {
            if (r.pageId) {
              const p = this.store.getPage(r.pageId);
              if (p && !p.deletedAt) readSet.pageRevisions[p.id] = p.revision;
            }
          }
          const cacheEntry: Omit<CachedChatResponse, 'hits' | 'createdAtMs'> = {
            key: chatCacheKey,
            text: result.fullText,
            modelRef: snapshot.modelRef,
            readSet,
            originalOutputTokens: result.usage?.outputTokens ?? estimateTokens(result.fullText),
          };
          this.responseCache.setChat(cacheEntry, Date.now());
          settleInFlight({ ...cacheEntry, hits: 0, createdAtMs: Date.now() });
        } else {
          settleInFlight(null);
        }

        // Record real token & cost telemetry
        const u = result.usage;
        const inTok = u?.inputTokens ?? 0;
        const outTok = u?.outputTokens ?? estimateTokens(result.fullText);
        const modelCalls = u?.modelCalls ?? 1;
        this.store.recordAiTelemetry({
          id: snapshot.runId,
          timestamp: now.toISOString(),
          kind: 'chat',
          modelRef: snapshot.modelRef,
          inputTokens: inTok,
          cachedTokens: u?.cachedTokens ?? 0,
          cacheWriteTokens: u?.cacheWriteTokens ?? 0,
          outputTokens: outTok,
          reasoningTokens: u?.reasoningTokens ?? 0,
          modelCalls,
          toolCalls: u?.toolCalls ?? result.receipts.length,
          callsAvoided: u?.callsAvoided ?? 0,
          fastPath: false,
          responseCacheHit: false,
          costUsd: u?.costUsd ?? computeCostBreakdown(snapshot.modelRef, { inputTokens: inTok, outputTokens: outTok, cachedTokens: u?.cachedTokens, cacheWriteTokens: u?.cacheWriteTokens }).totalCostUsd,
          estimatedBaselineCostUsd: baselineEstimateCost(outTok, Math.max(modelCalls + (u?.callsAvoided ?? 0), 1)),
          usageSource: u?.usageSource ?? 'estimated',
        });

        this.finish(run, 'completed');
      } catch (innerError) {
        settleInFlight(null);
        throw innerError;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '模型请求失败';
      const hasProgress = Boolean(snapshot.text || snapshot.receipts.length);
      const state = run.abort.signal.aborted ? 'cancelled'
        : signal.aborted || (error instanceof ProviderStreamError && (error.partial || hasProgress)) ? 'interrupted' : 'error';
      this.finish(run, state, state === 'cancelled' ? '已停止生成' : message);
    } finally {
      this.live.delete(snapshot.runId);
    }
  }

  private finish(run: LiveRun, state: AiRunSnapshot['state'], error?: string) {
    const snapshot = run.snapshot;
    snapshot.seq += 1;
    snapshot.state = state;
    snapshot.error = error;
    snapshot.updatedAt = new Date().toISOString();
    try {
      this.finalize(snapshot, state, error);
    } catch (persistErr) {
      console.error('Failed to persist terminal AI run state', snapshot.runId, persistErr);
      snapshot.state = 'error';
      snapshot.error = persistErr instanceof Error ? persistErr.message : '保存运行结果失败';
    }
    for (const listener of run.listeners) {
      try { listener(this.snapshotEvent(snapshot)); } catch { /* disconnected client */ }
    }
    run.listeners.clear();
  }

  private finalize(run: AiRunSnapshot, state: AiRunSnapshot['state'], error?: string) {
    run.state = state;
    run.error = error;
    run.updatedAt = new Date().toISOString();
    if (!this.store.getThread(run.threadId)) return;
    this.store.atomic(() => {
      this.store.updateMessage(run.assistantMessageId, {
        content: run.text, status: state === 'completed' ? 'complete' : state === 'error' ? 'error' : 'interrupted',
        error, toolReceipts: run.receipts, usage: run.usage,
      });
      this.store.updateThread(run.threadId, { state: state === 'completed' ? 'idle' : state === 'error' ? 'error' : 'interrupted' });
      this.store.saveRun(run);
    }, { source: 'system', operationId: run.runId });
  }

  cancelRun(runId: string): boolean {
    const snapshot = this.getRun(runId);
    if (!snapshot || !active(snapshot)) return false;
    const run = this.liveRun(snapshot);
    run.abort.abort();
    if (snapshot.state === 'queued') {
      this.finish(run, 'cancelled', '已取消等待中的任务');
      this.live.delete(runId);
    }
    return true;
  }

  cancelThread(threadId: string) {
    for (const run of this.store.listRuns().filter((run) => run.threadId === threadId && active(run))) this.cancelRun(run.runId);
  }

  getRun(runId: string): AiRunSnapshot | undefined {
    return this.live.get(runId)?.snapshot || this.store.listRuns().find((run) => run.runId === runId);
  }

  latestRun(threadId: string): AiRunSnapshot | undefined {
    const match = this.store.listRuns().filter((run) => run.threadId === threadId).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    return match && this.getRun(match.runId);
  }

  updateReceipt(assistantMessageId: string, opId: string, receipt: ToolReceipt): void {
    for (const liveRun of this.live.values()) {
      if (liveRun.snapshot.assistantMessageId !== assistantMessageId) continue;
      const idx = liveRun.snapshot.receipts.findIndex((r) => r.opId === opId);
      if (idx >= 0) {
        liveRun.snapshot.receipts[idx] = structuredClone(receipt);
      }
    }
    this.store.updateRunReceipt(assistantMessageId, opId, receipt);
  }

  hasQueued(): boolean { return this.store.listRuns().some((run) => run.state === 'queued'); }

  subscribe(runId: string, after: number, listener: (event: AgentRunEvent) => void): () => void {
    const snapshot = this.getRun(runId);
    if (!snapshot) throw new Error('运行记录不存在');
    if (!active(snapshot)) {
      listener(this.snapshotEvent(snapshot));
      return () => {};
    }
    const run = this.liveRun(snapshot);
    if (after === 0 || after < (run.events[0]?.seq ?? snapshot.seq + 1) - 1) listener(this.snapshotEvent(snapshot));
    else for (const event of run.events) if (event.seq > after) listener(event);
    run.listeners.add(listener);
    return () => { run.listeners.delete(listener); };
  }

  private snapshotEvent(run: AiRunSnapshot): AgentRunEvent {
    return { type: 'snapshot', seq: run.seq, runId: run.runId, threadId: run.threadId, messageId: run.assistantMessageId,
      timestamp: run.updatedAt, state: run.state, run: structuredClone(run), error: run.error,
    };
  }
}
