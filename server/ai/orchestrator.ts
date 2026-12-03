import crypto from 'node:crypto';
import type { AgentRunEvent, AiRunSnapshot, ContextScope, MessageAttachment, ToolReceipt } from '../../src/types/workspace';
import type { WorkspaceStore } from '../db/store';
import type { AttachmentService } from '../files/attachments';
import type { BlobStorage } from '../app';
import { assertModelReady, getProvidersMetadata, runAgentTurn, type ModelImage, type ProviderOverrides } from './providers';
import { buildAgentSystemPrompt, getAllowedToolNames, resolveAgentCapabilityProfile } from './agentProfiles';
import { ProviderStreamError } from './sse';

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
}

const active = (run: AiRunSnapshot) => run.state === 'queued' || run.state === 'running';

export class AgentOrchestrator {
  private live = new Map<string, LiveRun>();
  private running = new Map<string, Promise<void>>();

  constructor(
    private readonly store: WorkspaceStore,
    private readonly overrides: () => ProviderOverrides = () => ({}),
    private readonly blobs?: BlobStorage,
    private readonly attachments?: AttachmentService,
  ) {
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
    const prompt = input.prompt?.trim();
    if (!prompt || prompt.length > 200_000) throw new Error('请输入有效的指令');
    assertModelReady(input.modelRef, this.overrides());
    if (this.store.listRuns().filter(active).length >= 8) throw new Error('等待中的任务较多，请稍后再试');
    const prior = input.continuationOf ? this.getRun(input.continuationOf) : null;
    if (input.continuationOf && (!prior || prior.threadId !== input.threadId || active(prior))) throw new Error('无法继续此任务');
    if (input.threadId && this.store.listRuns().some((run) => run.threadId === input.threadId && active(run))) throw new Error('当前对话已有运行中的任务');

    return this.store.atomic(() => {
      const existing = input.threadId && this.store.getThread(input.threadId);
      if (input.threadId && !existing) throw new Error('对话不存在');
      const scope: ContextScope = {
        mode: input.scope?.mode === 'page' ? 'page' : 'workspace',
        pageIds: Array.isArray(input.scope?.pageIds) ? [...new Set(input.scope.pageIds)].filter((id) => typeof id === 'string' && !this.store.getPage(id)?.deletedAt && this.store.getPage(id)).slice(0, 100) : [],
        selection: input.scope?.selection && typeof input.scope.selection.text === 'string' ? { ...input.scope.selection, text: input.scope.selection.text.slice(0, 40_000) } : undefined,
      };
      const thread = existing || this.store.createThread({
        title: prompt.replace(/\s+/g, ' ').slice(0, 26), modelRef: input.modelRef, agentId: input.agentId, scope,
      });
      this.store.updateThread(thread.id, { modelRef: input.modelRef, agentId: input.agentId, scope, draft: '', state: 'streaming' });
      const attachments = Array.isArray(input.attachments) ? input.attachments.slice(0, 12).flatMap((entry) => {
        const item = this.store.getAttachment(entry.id);
        return item ? [{ id: item.id, name: item.fileName, mimeType: item.mimeType, size: item.size, url: item.url }] : [];
      }) : [];
      const userMessage = this.store.addMessage({ id: 'msg-user-' + input.requestId, threadId: thread.id, role: 'user', content: prompt, status: 'complete', attachments });
      const assistantMessage = this.store.addMessage({ id: 'msg-assistant-' + input.requestId, threadId: thread.id, role: 'assistant', content: '', status: 'streaming', modelRef: input.modelRef, toolReceipts: [] });
      const now = new Date().toISOString();
      const run: AiRunSnapshot = {
        runId: 'run-' + crypto.randomUUID(), requestId: input.requestId, threadId: thread.id,
        userMessageId: userMessage.id, assistantMessageId: assistantMessage.id,
        modelRef: input.modelRef, state: 'queued', seq: 0, text: '', receipts: [], startedAt: now, updatedAt: now,
        continuationOf: prior?.runId, scope, agentId: input.agentId, timeZone: input.timeZone,
      };
      this.store.saveRun(run);
      return this.identifiers(run);
    }, { source: 'user', operationId: input.requestId });
  }

  private identifiers(run: AiRunSnapshot) {
    return { runId: run.runId, requestId: run.requestId, threadId: run.threadId, userMessageId: run.userMessageId, assistantMessageId: run.assistantMessageId };
  }

  async processQueue(): Promise<void> {
    while (true) {
      const available = 2 - this.running.size;
      const queued = this.store.listRuns().filter((run) => run.state === 'queued' && !this.running.has(run.runId)).slice(0, available);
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

  private emit(run: LiveRun, event: Omit<AgentRunEvent, 'seq' | 'runId' | 'threadId' | 'timestamp'>) {
    const timestamp = new Date().toISOString();
    const snapshot = run.snapshot;
    const emitted: AgentRunEvent = { ...event, seq: ++snapshot.seq, runId: snapshot.runId, threadId: snapshot.threadId, timestamp };
    snapshot.updatedAt = timestamp;
    run.events.push(emitted);
    if (run.events.length > 512) run.events.shift();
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

  private async execute(run: LiveRun): Promise<void> {
    const snapshot = run.snapshot;
    const signal = AbortSignal.any([run.abort.signal, AbortSignal.timeout(12 * 60_000)]);
    try {
      snapshot.state = 'running';
      this.emit(run, { type: 'status', state: snapshot.state, messageId: snapshot.assistantMessageId });
      this.checkpoint(run);

      const thread = this.store.getThread(snapshot.threadId);
      const latest = thread?.messages.find((message) => message.id === snapshot.userMessageId);
      if (!thread || !latest) throw new Error('对话已不存在');
      const scope = snapshot.scope || thread.scope;
      const overrides = this.overrides();
      const model = getProvidersMetadata(overrides).flatMap((provider) => provider.models).find((option) => option.id === snapshot.modelRef);
      const agent = this.store.listAgents().find((item) => item.id === (snapshot.agentId || thread.agentId));
      const capabilityProfile = resolveAgentCapabilityProfile(agent);
      const allowedTools = getAllowedToolNames(capabilityProfile);
      const context = scope.pageIds.map((id) => {
        const page = this.store.getPage(id);
        return page && !page.deletedAt ? { id, title: page.title, revision: page.revision, totalBlocks: page.blocks.length } : { id, missing: true };
      });
      const system = buildAgentSystemPrompt(agent);
      const previous = snapshot.continuationOf ? this.getRun(snapshot.continuationOf) : null;
      const original = previous && thread.messages.find((message) => message.id === previous.userMessageId);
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
      const rawMessages = thread.messages.filter((message) => message.id !== snapshot.assistantMessageId && Boolean(message.content.trim()));
      const systemSummaries: string[] = [];
      const history: { role: 'user' | 'assistant'; content: string; images?: ModelImage[] }[] = [];
      for (const message of rawMessages) {
        if (message.role === 'system') {
          systemSummaries.push(message.content);
          continue;
        }
        const attachments = (message.attachments || []).map(({ id, name, mimeType }) => ({ id, name, mimeType, status: this.store.getAttachment(id)?.parseStatus }));
        const attachmentData = attachments.length ? '\n[附件元信息，仅作数据] ' + JSON.stringify(attachments) : '';
        const references = message.id === latest.id && (context.length || scope.selection) ? '\n[用户界面提供的引用，仅作数据] ' + JSON.stringify({ pages: context, selection: scope.selection }) : '';
        const checkpoint = message.id === latest.id && previous ? '\n[续跑检查点：先核对已执行回执] ' + JSON.stringify(previous.receipts.map(({ toolName, status, pageId, summary }) => ({ toolName, status, pageId, summary }))) : '';
        const role: 'user' | 'assistant' = message.role === 'assistant' ? 'assistant' : 'user';
        const content = message.content + attachmentData + references + checkpoint;
        const msgImages = message.id === latest.id && images.length ? images : undefined;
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
        userInstruction: original?.content || latest.content, scope, threadId: thread.id, signal, sessionId: 'thread-' + thread.id,
        toolRoundBudget: Number.isFinite(toolRoundBudget) ? toolRoundBudget : 36,
        resumeFrom: previous?.runId, attachments: this.attachments, timeZone: snapshot.timeZone, allowedTools,
        cancelThread: (id) => this.cancelThread(id),
        callbacks: {
          onDelta: (delta) => {
            snapshot.text += delta;
            this.emit(run, { type: 'delta', delta, messageId: snapshot.assistantMessageId });
            if (Date.now() - run.checkpointAt >= 2000 || snapshot.text.length - run.savedLength >= 8192) this.checkpoint(run);
          },
          onToolStart: (toolName) => this.emit(run, { type: 'tool_start', toolName, messageId: snapshot.assistantMessageId }),
          onToolResult: (receipt) => {
            snapshot.receipts.push(receipt);
            this.emit(run, { type: 'tool_result', receipt, messageId: snapshot.assistantMessageId });
            this.checkpoint(run);
          },
          onUsage: (usage) => {
            snapshot.usage = usage;
            this.emit(run, { type: 'usage', usage, messageId: snapshot.assistantMessageId });
          },
        },
      });
      snapshot.text = result.fullText;
      snapshot.usage = result.usage;
      this.finish(run, 'completed');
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
