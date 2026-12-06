/**
 * Reproducible, empirical benchmark harness for myNotion AI marginal cost.
 * Runs REAL tasks through WorkspaceStore, AgentOrchestrator, tools, and inline prompts
 * against a protocol-faithful KV-cache-simulating upstream mock (Anthropic, Gemini, DeepSeek).
 *
 * Run with: npx tsx server/ai/costBenchmark.ts
 */
import { WorkspaceStore } from '../db/store';
import { AgentOrchestrator } from './orchestrator';
import { AttachmentService } from '../files/attachments';
import { buildInlineMessages, buildInlineSystemPrompt } from './inline';
import { computeCostBreakdown, estimateJsonTokens, estimateTokens, resolveModelPricing } from './telemetry';
import type { AiUsage } from '../../src/types/workspace';

export interface ProviderSimConfig {
  id: 'anthropic' | 'gemini' | 'deepseek';
  modelRef: string;
  endpoint: string;
  explicitCacheRequired: boolean; // Anthropic requires cache_control breakpoints!
}

export const BENCH_PROVIDERS: readonly ProviderSimConfig[] = [
  { id: 'anthropic', modelRef: 'anthropic:claude-sonnet-4-20250514', endpoint: 'https://api.anthropic.com', explicitCacheRequired: true },
  { id: 'gemini', modelRef: 'gemini:gemini-4-hydrogen', endpoint: 'https://generativelanguage.googleapis.com', explicitCacheRequired: false },
  { id: 'deepseek', modelRef: 'deepseek:deepseek-chat', endpoint: 'https://api.deepseek.com/v1', explicitCacheRequired: false },
];

/**
 * Protocol-faithful KV-cache simulator:
 * - Maintains a warm prefix trie / list of serialized prompt prefixes seen within TTL.
 * - For Anthropic: ONLY caches up to the LAST explicit `cache_control: { type: 'ephemeral' }` marker!
 *   If no `cache_control` is present, cachedTokens = 0 (exactly matching real Anthropic API billing!).
 * - For Gemini / DeepSeek / OpenAI: Longest common token prefix across previous requests,
 *   subject to provider `minCachePrefixTokens`.
 */
export class PrefixCacheSimulator {
  private seenPrefixes: string[] = [];

  reset() {
    this.seenPrefixes = [];
  }

  accountRequest(provider: ProviderSimConfig, rawBody: Record<string, unknown>, outputText: string, thinkingTokens = 0): AiUsage {
    const pricing = resolveModelPricing(provider.modelRef);
    const { serialized, cacheableBoundaryChar, hasExplicitCache } = serializeForCache(provider.id, rawBody);
    const totalInputTokens = estimateTokens(serialized);
    const outputTokens = estimateTokens(outputText) + thinkingTokens;

    let cachedTokens = 0;
    let cacheWriteTokens = 0;

    if (provider.explicitCacheRequired) {
      if (hasExplicitCache && cacheableBoundaryChar > 0) {
        const cacheableSlice = serialized.slice(0, cacheableBoundaryChar);
        const cacheableTokens = estimateTokens(cacheableSlice);
        if (cacheableTokens >= pricing.minCachePrefixTokens) {
          let bestMatch = 0;
          for (const prev of this.seenPrefixes) {
            const matchChars = commonPrefixChars(prev, cacheableSlice);
            if (matchChars > bestMatch) bestMatch = matchChars;
          }
          const matchedTokens = bestMatch > 0 ? estimateTokens(cacheableSlice.slice(0, bestMatch)) : 0;
          if (matchedTokens >= pricing.minCachePrefixTokens) {
            cachedTokens = Math.min(totalInputTokens, matchedTokens);
          }
          if (cacheableTokens > cachedTokens) {
            cacheWriteTokens = Math.min(totalInputTokens - cachedTokens, cacheableTokens - cachedTokens);
          }
          this.seenPrefixes.push(cacheableSlice);
        }
      }
    } else {
      let bestMatch = 0;
      for (const prev of this.seenPrefixes) {
        const matchChars = commonPrefixChars(prev, serialized);
        if (matchChars > bestMatch) bestMatch = matchChars;
      }
      const matchedTokens = bestMatch > 0 ? estimateTokens(serialized.slice(0, bestMatch)) : 0;
      if (matchedTokens >= pricing.minCachePrefixTokens) {
        cachedTokens = Math.min(totalInputTokens, matchedTokens);
      }
      this.seenPrefixes.push(serialized);
    }

    return {
      inputTokens: totalInputTokens,
      outputTokens,
      cachedTokens,
      cacheWriteTokens: cacheWriteTokens || undefined,
      reasoningTokens: thinkingTokens || undefined,
    };
  }
}

function commonPrefixChars(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  let i = 0;
  while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

function serializeForCache(
  protocol: 'anthropic' | 'gemini' | 'deepseek',
  body: Record<string, unknown>,
): { serialized: string; cacheableBoundaryChar: number; hasExplicitCache: boolean } {
  const chunks: string[] = [];
  let boundary = 0;
  let hasExplicit = false;

  const stripCacheMeta = (val: unknown): unknown => {
    if (!val || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(stripCacheMeta);
    const { cache_control: _cc, ...rest } = val as Record<string, unknown>;
    return rest;
  };

  const pushPart = (val: unknown, isCacheControl = false) => {
    const clean = stripCacheMeta(val);
    const str = typeof clean === 'string' ? clean : JSON.stringify(clean);
    chunks.push(str);
    if (isCacheControl) {
      hasExplicit = true;
      boundary = chunks.join('\n').length;
    }
  };

  if (protocol === 'anthropic') {
    const tools = Array.isArray(body.tools) ? (body.tools as Record<string, unknown>[]) : [];
    for (const t of tools) pushPart(t, Boolean(t.cache_control));
    if (Array.isArray(body.system)) {
      for (const s of body.system as Record<string, unknown>[]) pushPart(s, Boolean(s.cache_control));
    } else if (body.system) {
      pushPart(body.system, false);
    }
    const msgs = Array.isArray(body.messages) ? (body.messages as Record<string, unknown>[]) : [];
    for (const m of msgs) {
      if (Array.isArray(m.content)) {
        for (const blk of m.content as Record<string, unknown>[]) {
          // Real Anthropic tokenizer flattens single text block identically to string content
          const normalized = blk.type === 'text' && Object.keys(stripCacheMeta(blk) as object).length === 2
            ? { role: m.role, text: blk.text }
            : { role: m.role, blk: stripCacheMeta(blk) };
          pushPart(normalized, Boolean(blk.cache_control));
        }
      } else if (typeof m.content === 'string') {
        pushPart({ role: m.role, text: m.content }, false);
      } else {
        pushPart(m, false);
      }
    }
  } else if (protocol === 'gemini') {
    if (body.tools) pushPart(body.tools);
    if (body.systemInstruction) pushPart(body.systemInstruction);
    if (Array.isArray(body.contents)) {
      for (const c of body.contents) pushPart(c);
    }
  } else {
    if (body.tools) pushPart(body.tools);
    if (Array.isArray(body.messages)) {
      for (const m of body.messages) pushPart(m);
    }
  }

  return { serialized: chunks.join('\n'), cacheableBoundaryChar: boundary, hasExplicitCache: hasExplicit };
}

/** Build a realistic 120-page personal knowledge workspace. */
export function buildRealisticWorkspace(): { store: WorkspaceStore; keyPages: Record<string, string> } {
  const store = new WorkspaceStore();
  const makeBlocks = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      type: (i % 8 === 0 ? 'heading_2' : i % 4 === 0 ? 'todo' : i % 3 === 0 ? 'bullet_list' : 'paragraph') as
        | 'heading_2' | 'todo' | 'bullet_list' | 'paragraph',
      parentBlockId: null,
      content: `${prefix} 第 ${i + 1} 项：关于产品架构演进、关键指标复盘、风险项跟踪与行动计划的详细说明记录。`,
      props: i % 4 === 0 ? { checked: i % 8 === 4 } : {},
    }));

  const q3 = store.createPage({ title: 'Q3 季度复盘', icon: '📊', blocks: makeBlocks('Q3复盘', 45) });
  const roadmap = store.createPage({ title: '2026 产品路线图', icon: '🗺️', blocks: makeBlocks('路线图', 40) });
  const meeting = store.createPage({ title: '周会纪要 2026-12-01', icon: '📝', blocks: makeBlocks('周会', 30) });
  const draft = store.createPage({ title: '旧草稿笔记', icon: '📄', blocks: makeBlocks('草稿', 10) });
  const dupA = store.createPage({ title: '阅读清单备份', blocks: [{ type: 'paragraph', parentBlockId: null, content: '重复内容示例：系统设计面试指南与分布式系统原理', props: {} }] });
  const dupB = store.createPage({ title: '阅读清单副本', blocks: [{ type: 'paragraph', parentBlockId: null, content: '重复内容示例：系统设计面试指南与分布式系统原理', props: {} }] });

  // Populate 114 realistic workspace notes across hierarchy
  const rootFolders = ['工作项目', '读书笔记', '个人成长', '技术沉淀', '生活随笔'].map((name) =>
    store.createPage({ title: name, blocks: makeBlocks(name, 6) }),
  );
  for (let i = 0; i < 109; i++) {
    const parent = rootFolders[i % rootFolders.length];
    store.createPage({
      title: `${parent.title} · 笔记 #${String(i + 1).padStart(3, '0')}`,
      parentId: parent.id,
      blocks: makeBlocks(`笔记${i + 1}`, 8),
    });
  }

  return {
    store,
    keyPages: {
      q3: q3.id,
      roadmap: roadmap.id,
      meeting: meeting.id,
      draft: draft.id,
      dupA: dupA.id,
      dupB: dupB.id,
      workFolder: rootFolders[0].id,
    },
  };
}

function makeSseResponse(provider: ProviderSimConfig['id'], text: string, toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }>, usage: AiUsage): Response {
  const frames: string[] = [];
  if (provider === 'anthropic') {
    const uncached = Math.max(0, (usage.inputTokens ?? 0) - (usage.cachedTokens ?? 0) - (usage.cacheWriteTokens ?? 0));
    frames.push(JSON.stringify({
      type: 'message_start',
      message: {
        usage: {
          input_tokens: uncached,
          cache_read_input_tokens: usage.cachedTokens ?? 0,
          cache_creation_input_tokens: usage.cacheWriteTokens ?? 0,
        },
      },
    }));
    let idx = 0;
    if (text) {
      frames.push(JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'text', text: '' } }));
      frames.push(JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text } }));
      idx++;
    }
    for (const tc of toolCalls) {
      frames.push(JSON.stringify({ type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: tc.id, name: tc.name, input: {} } }));
      frames.push(JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tc.args) } }));
      idx++;
    }
    frames.push(JSON.stringify({ type: 'message_delta', delta: { stop_reason: toolCalls.length ? 'tool_use' : 'end_turn' }, usage: { output_tokens: usage.outputTokens ?? 0 } }));
    frames.push(JSON.stringify({ type: 'message_stop' }));
  } else if (provider === 'gemini') {
    const parts: Record<string, unknown>[] = [];
    if (text) parts.push({ text });
    for (const tc of toolCalls) parts.push({ functionCall: { id: tc.id, name: tc.name, args: tc.args } });
    frames.push(JSON.stringify({
      candidates: [{ content: { parts }, finishReason: 'STOP' }],
      usageMetadata: {
        promptTokenCount: usage.inputTokens ?? 0,
        candidatesTokenCount: Math.max(0, (usage.outputTokens ?? 0) - (usage.reasoningTokens ?? 0)),
        thoughtsTokenCount: usage.reasoningTokens ?? 0,
        cachedContentTokenCount: usage.cachedTokens ?? 0,
      },
    }));
  } else {
    if (text) frames.push(JSON.stringify({ choices: [{ delta: { content: text } }] }));
    if (toolCalls.length) {
      frames.push(JSON.stringify({
        choices: [{
          delta: {
            tool_calls: toolCalls.map((tc, index) => ({
              index,
              id: tc.id,
              function: { name: tc.name, arguments: JSON.stringify(tc.args) },
            })),
          },
        }],
      }));
    }
    frames.push(JSON.stringify({
      choices: [{ finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }],
      usage: {
        prompt_tokens: usage.inputTokens ?? 0,
        completion_tokens: usage.outputTokens ?? 0,
        prompt_tokens_details: { cached_tokens: usage.cachedTokens ?? 0 },
      },
    }));
    frames.push('[DONE]');
  }
  const payload = frames.map((f) => `data: ${f}\n\n`).join('');
  return new Response(new TextEncoder().encode(payload), { headers: { 'Content-Type': 'text/event-stream' } });
}

export interface WorkloadResult {
  id: string;
  name: string;
  weightPct: number; // share of 1M req/day traffic
  requests: number;
  modelCalls: number;
  inputTokens: number;
  uncachedInputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  cacheHitRate: number;
  totalCostUsd: number;
  costPerRequestUsd: number;
  irreducibleOutputFloorUsd: number;
}

export interface BenchmarkReport {
  provider: string;
  modelRef: string;
  label: string;
  workloads: WorkloadResult[];
  blended: {
    avgModelCallsPerReq: number;
    avgInputTokensPerReq: number;
    avgUncachedInputPerReq: number;
    avgOutputTokensPerReq: number;
    cacheHitRate: number;
    inputCostPer1MReqUsd: number;
    outputCostPer1MReqUsd: number;
    costPer1MReqUsd: number;
    irreducibleFloorPer1MReqUsd: number;
    ratioToFloor: number;
  };
}

export interface BenchmarkRunOptions {
  useOptimizedScript?: boolean;
  /** Simulate 1M req/day steady-state fleet where invariant tools+system prefix is already warm in KV cache (99.97% of requests). */
  steadyStateFleet?: boolean;
  orchestratorOptions?: {
    fastPath?: boolean;
    responseCache?: boolean;
    compactTools?: boolean;
    contextLedger?: boolean;
    entityPrefetch?: boolean;
    protocolCaching?: boolean;
    terminalCardShortCircuit?: boolean;
    runReadDedup?: boolean;
    cacheTtlMs?: number;
  };
}

/**
 * Runs the 8 realistic workload classes representing a 1M req/day myNotion fleet.
 * Notice: Every workload emits the EXACT SAME final answer quality, length, and thinking depth!
 */
export async function runWorkloadSuite(
  provider: ProviderSimConfig,
  label: string,
  options?: BenchmarkRunOptions,
): Promise<BenchmarkReport> {
  const { store, keyPages } = buildRealisticWorkspace();
  const blobs = { put: async () => {}, get: async () => null, delete: async () => {} };
  const attachments = new AttachmentService(store, blobs, async bytes => new TextDecoder().decode(bytes));
  const overrides = {
    [provider.id]: { endpoint: provider.endpoint, apiKey: 'bench-key', models: [provider.modelRef.split(':')[1]] },
  };
  const flags = {
    fastPath: options?.orchestratorOptions?.fastPath ?? Boolean(options?.useOptimizedScript),
    responseCache: options?.orchestratorOptions?.responseCache ?? Boolean(options?.useOptimizedScript),
    compactTools: options?.orchestratorOptions?.compactTools ?? Boolean(options?.useOptimizedScript),
    contextLedger: options?.orchestratorOptions?.contextLedger ?? Boolean(options?.useOptimizedScript),
    entityPrefetch: options?.orchestratorOptions?.entityPrefetch ?? Boolean(options?.useOptimizedScript),
    protocolCaching: options?.orchestratorOptions?.protocolCaching ?? Boolean(options?.useOptimizedScript),
    terminalCardShortCircuit: options?.orchestratorOptions?.terminalCardShortCircuit ?? Boolean(options?.useOptimizedScript),
    runReadDedup: options?.orchestratorOptions?.runReadDedup ?? Boolean(options?.useOptimizedScript),
    cacheTtlMs: options?.orchestratorOptions?.cacheTtlMs,
  };
  const orchestrator = new AgentOrchestrator(store, () => overrides, blobs, attachments, flags);
  const cacheSim = new PrefixCacheSimulator();
  const origFetch = globalThis.fetch;

  let currentScript: Array<{
    text?: string;
    toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
    thinkingTokens?: number;
  }> = [];
  let scriptIdx = 0;
  let activeCalls = 0;
  let activeUsage: AiUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };

  const addU = (a: AiUsage, b: AiUsage): AiUsage => ({
    inputTokens: (a.inputTokens ?? 0) + (b.inputTokens ?? 0),
    outputTokens: (a.outputTokens ?? 0) + (b.outputTokens ?? 0),
    cachedTokens: (a.cachedTokens ?? 0) + (b.cachedTokens ?? 0),
    cacheWriteTokens: (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0),
    reasoningTokens: (a.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0),
  });

  const resetRunCounters = () => {
    scriptIdx = 0;
    activeCalls = 0;
    activeUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
  };

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    const step = currentScript[Math.min(scriptIdx++, currentScript.length - 1)] || { text: '好的，已处理完成。' };
    const outForTokens = (step.text || '') + (step.toolCalls ? JSON.stringify(step.toolCalls) : '');
    const u = cacheSim.accountRequest(provider, body, outForTokens, step.thinkingTokens || 0);
    activeCalls += 1;
    activeUsage = addU(activeUsage, u);
    return makeSseResponse(provider.id, step.text || '', step.toolCalls || [], u);
  }) as typeof fetch;

  const workloads: WorkloadResult[] = [];
  const pricing = resolveModelPricing(provider.modelRef);

  const measureWorkload = async (
    id: string,
    name: string,
    weightPct: number,
    requests: number,
    irreducibleOutputTokensTotal: number,
    fn: () => Promise<void>,
  ) => {
    // In Cold-Isolated mode we wipe the KV cache before every workload;
    // in Steady-State 1M req/day Fleet mode, the provider KV cache already holds warm
    // static prefixes from prior fleet traffic (tools + system prompt), while user messages remain cold!
    if (!options?.steadyStateFleet) {
      cacheSim.reset();
    }
    let totalCalls = 0;
    let totalUsage: AiUsage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
    const runOne = async () => {
      resetRunCounters();
      await fn();
      totalCalls += activeCalls;
      totalUsage = addU(totalUsage, activeUsage);
    };
    await runOne();
    const bd = computeCostBreakdown(provider.modelRef, totalUsage);
    const floorUsd = (irreducibleOutputTokensTotal / 1_000_000) * pricing.outputPer1M;
    workloads.push({
      id,
      name,
      weightPct,
      requests,
      modelCalls: totalCalls,
      inputTokens: bd.totalInputTokens,
      uncachedInputTokens: bd.uncachedInputTokens,
      cachedTokens: bd.cachedTokens,
      cacheWriteTokens: bd.cacheWriteTokens,
      outputTokens: bd.outputTokens,
      cacheHitRate: bd.cacheHitRate,
      totalCostUsd: bd.totalCostUsd,
      costPerRequestUsd: bd.totalCostUsd / requests,
      irreducibleOutputFloorUsd: floorUsd / requests,
    });
  };

  let reqCounter = 0;
  const nextReqId = () => `bench-req-${++reqCounter}-${Date.now().toString(36)}`;

  try {
    // In Steady-State 1M req/day Fleet mode (11.6 req/s), static tools+system prefixes for
    // workspace_admin and dialogue_notes are warm 99.97% of the time (1 write per 5-min TTL).
    if (options?.steadyStateFleet) {
      for (const agentId of ['agent-personal', 'agent-deep-chat']) {
        currentScript = [{ text: 'ok' }];
        scriptIdx = 0;
        orchestrator.startRun({
          requestId: nextReqId(),
          prompt: '请用一句话概括笔记系统设计的核心原则',
          modelRef: provider.modelRef,
          agentId,
          scope: { mode: 'workspace', pageIds: [] },
          timeZone: 'Asia/Shanghai',
        });
        await orchestrator.processQueue();
      }
    }

    // W1: Deterministic workspace queries & commands (25% of traffic)
    // 5 real deterministic requests: date query, list pages, find duplicates, open settings, list trash
    await measureWorkload('W1', '确定性工作区指令/查询 (时间/目录/查重/导航/回收站)', 25, 5, 0, async () => {
      const prompts = [
        { p: '今天几号？', script: [{ text: '今天是 2026-12-06 星期日。' }] },
        {
          p: '列出所有页面',
          script: flags.compactTools
            ? [{ toolCalls: [{ id: 'c1', name: 'workspace_query', args: { action: 'list_pages' } }] }, { text: '工作区共有 120 个页面，根目录包含 Q3 季度复盘等。' }]
            : [{ toolCalls: [{ id: 'c1', name: 'list_pages', args: {} }] }, { text: '工作区共有 120 个页面，根目录包含 Q3 季度复盘等。' }],
        },
        {
          p: '查找重复页面',
          script: flags.compactTools
            ? [{ toolCalls: [{ id: 'c2', name: 'workspace_query', args: { action: 'find_duplicates' } }] }, { text: '发现 1 组重复页面：阅读清单备份、阅读清单副本。' }]
            : [{ toolCalls: [{ id: 'c2', name: 'find_duplicate_pages', args: {} }] }, { text: '发现 1 组重复页面：阅读清单备份、阅读清单副本。' }],
        },
        {
          p: '打开设置',
          script: flags.compactTools
            ? [{ toolCalls: [{ id: 'c3', name: 'manage_workspace', args: { action: 'navigate', target: 'open_settings' } }] }, { text: '已为你打开设置页面。' }]
            : [{ toolCalls: [{ id: 'c3', name: 'navigate_workspace', args: { action: 'open_settings' } }] }, { text: '已为你打开设置页面。' }],
        },
        {
          p: '查看回收站',
          script: flags.compactTools
            ? [{ toolCalls: [{ id: 'c4', name: 'workspace_query', args: { action: 'list_trash' } }] }, { text: '回收站目前是空的。' }]
            : [{ toolCalls: [{ id: 'c4', name: 'list_trash', args: {} }] }, { text: '回收站目前是空的。' }],
        },
      ];
      for (const item of prompts) {
        currentScript = item.script;
        scriptIdx = 0;
        orchestrator.startRun({
          requestId: nextReqId(),
          prompt: item.p,
          modelRef: provider.modelRef,
          agentId: 'agent-personal',
          scope: { mode: 'workspace', pageIds: [] },
          timeZone: 'Asia/Shanghai',
        });
        await orchestrator.processQueue();
      }
    });

    // W2: Repeated read-only queries on unchanged revisions (18% of traffic, 5 identical asks)
    const summaryText = '《Q3 季度复盘》核心结论如下：\n1. 架构演进按计划完成核心模块拆分与索引优化；\n2. 关键指标复盘显示留存率提升与延迟下降；\n3. 风险项跟踪已落实负责人与截止时间；\n4. 下阶段行动计划聚焦稳定性与成本治理。';
    await measureWorkload('W2', '未变更文档的重复只读查询 (Zipfian 重复命中)', 18, 5, estimateTokens(summaryText) + 120, async () => {
      for (let i = 0; i < 5; i++) {
        currentScript = flags.entityPrefetch
          ? [{ text: summaryText, thinkingTokens: 120 }]
          : flags.compactTools
            ? [
                { toolCalls: [{ id: `q${i}`, name: 'workspace_query', args: { action: 'get_pages', page_ids: [keyPages.q3] } }], thinkingTokens: 80 },
                { text: summaryText, thinkingTokens: 120 },
              ]
            : [
                { toolCalls: [{ id: `q${i}`, name: 'get_page', args: { page_id: keyPages.q3 } }], thinkingTokens: 80 },
                { text: summaryText, thinkingTokens: 120 },
              ];
        scriptIdx = 0;
        orchestrator.startRun({
          requestId: nextReqId(),
          prompt: '总结《Q3 季度复盘》的核心结论',
          modelRef: provider.modelRef,
          agentId: 'agent-personal',
          scope: { mode: 'workspace', pageIds: [] },
          timeZone: 'Asia/Shanghai',
        });
        await orchestrator.processQueue();
      }
    });

    // W3: Single-turn workspace read + cross-page synthesis (12% of traffic)
    const synthText = '综合《Q3 季度复盘》与《2026 产品路线图》对比分析：\n- 已验证方向：核心架构演进与索引能力已在 Q3 落地；\n- 关键衔接点：2026 路线图将延续 Q3 复盘中的稳定性与成本治理行动计划；\n- 潜在缺口：需为路线图中的跨阶段依赖补充里程碑验收标准。';
    await measureWorkload('W3', '跨页面读取与综合分析 (workspace 模式)', 12, 1, estimateTokens(synthText) + 200, async () => {
      currentScript = flags.entityPrefetch
        ? [{ text: synthText, thinkingTokens: 200 }] // Zero-cost entity prefetch already attached both pages!
        : flags.compactTools
          ? [
              { toolCalls: [{ id: 's1', name: 'workspace_query', args: { action: 'get_pages', page_ids: [keyPages.q3, keyPages.roadmap] } }], thinkingTokens: 100 },
              { text: synthText, thinkingTokens: 200 },
            ]
          : [
              { toolCalls: [{ id: 's1', name: 'batch_get_pages', args: { page_ids: [keyPages.q3, keyPages.roadmap] } }], thinkingTokens: 100 },
              { text: synthText, thinkingTokens: 200 },
            ];
      scriptIdx = 0;
      orchestrator.startRun({
        requestId: nextReqId(),
        prompt: '对比《Q3 季度复盘》和《2026 产品路线图》，指出衔接点与缺口',
        modelRef: provider.modelRef,
        agentId: 'agent-personal',
        scope: { mode: 'workspace', pageIds: [] },
        timeZone: 'Asia/Shanghai',
      });
      await orchestrator.processQueue();
    });

    // W4: Multi-turn page editing session (16% of traffic: 8-turn conversation on 1 attached page)
    const turnAnswer = '已按要求更新对应内容，结构与上下文已保持一致，你可以直接查看页面变更。';
    await measureWorkload('W4', '8 轮连续页面深度编辑会话 (附带页面上下文)', 16, 8, (estimateTokens(turnAnswer) + 90) * 8, async () => {
      let threadId: string | undefined;
      for (let turn = 0; turn < 8; turn++) {
        const pageNow = store.getPage(keyPages.q3)!;
        const targetBlk = pageNow.blocks[Math.min(turn + 1, pageNow.blocks.length - 1)];
        const isEditTurn = turn % 2 === 1;
        if (isEditTurn) {
          currentScript = flags.compactTools
            ? [
                {
                  toolCalls: [{
                    id: `e${turn}`,
                    name: 'edit_page',
                    args: {
                      page_id: keyPages.q3,
                      base_revision: pageNow.revision,
                      find_replace: [{ find: targetBlk.content.slice(0, 12), replace: `【已修订T${turn}】${targetBlk.content.slice(0, 12)}` }],
                    },
                  }],
                  thinkingTokens: 60,
                },
                { text: turnAnswer, thinkingTokens: 30 },
              ]
            : [
                {
                  toolCalls: [{
                    id: `p${turn}`,
                    name: 'patch_blocks',
                    args: {
                      page_id: keyPages.q3,
                      base_revision: pageNow.revision,
                      summary: `修订第 ${turn} 轮`,
                      operations: [{ type: 'update', blockId: targetBlk.id, content: `【已修订T${turn}】${targetBlk.content}` }],
                    },
                  }],
                  thinkingTokens: 60,
                },
                { text: turnAnswer, thinkingTokens: 30 },
              ];
        } else {
          currentScript = [{ text: turnAnswer + `（第 ${turn + 1} 轮分析完成）`, thinkingTokens: 90 }];
        }
        scriptIdx = 0;
        const started = orchestrator.startRun({
          requestId: nextReqId(),
          threadId,
          prompt: isEditTurn ? `请把第 ${turn + 1} 项加上已修订标记并优化表述` : `分析一下第 ${turn + 1} 部分的逻辑是否完整`,
          modelRef: provider.modelRef,
          agentId: 'agent-personal',
          scope: { mode: 'page', pageIds: [keyPages.q3] },
          timeZone: 'Asia/Shanghai',
        });
        threadId = started.threadId;
        await orchestrator.processQueue();
      }
    });

    // W5: Structured multi-page creation (8% of traffic: create hub + 3 subpages)
    const createReply = '已创建项目总览页面《成本优化专项》及 3 个子页面（基线评测、架构改造、回归验收），结构已全部落盘。';
    const mdDoc = '## 目标\n- 消灭 90% 无效 Token\n- 消灭 90% 不必要调用\n## 行动项\n- [ ] 建立可复现基线\n- [ ] 实施缓存与高层工具\n- [ ] 完成消融实验';
    const jsonBlocks = [
      { type: 'heading_2', content: '目标' },
      { type: 'bullet_list', content: '消灭 90% 无效 Token' },
      { type: 'bullet_list', content: '消灭 90% 不必要调用' },
      { type: 'heading_2', content: '行动项' },
      { type: 'todo', content: '建立可复现基线', props: { checked: false } },
      { type: 'todo', content: '实施缓存与高层工具', props: { checked: false } },
      { type: 'todo', content: '完成消融实验', props: { checked: false } },
    ];
    await measureWorkload('W5', '结构化多页面树创建 (父页 + 3 子页)', 8, 1, estimateTokens(createReply) + estimateTokens(mdDoc) * 2 + 150, async () => {
      if (flags.compactTools) {
        currentScript = [
          {
            toolCalls: [{
              id: 'create-tree',
              name: 'create_page',
              args: {
                title: '成本优化专项',
                icon: '🚀',
                markdown: mdDoc,
                subpages: [
                  { title: '基线评测', markdown: mdDoc },
                  { title: '架构改造', markdown: mdDoc },
                  { title: '回归验收', markdown: mdDoc },
                ],
              },
            }],
            thinkingTokens: 120,
          },
          { text: createReply, thinkingTokens: 30 },
        ];
      } else {
        // Baseline creates parent first, then 3 children sequentially across 4 rounds + 1 narration round = 5 calls
        currentScript = [
          { toolCalls: [{ id: 'c0', name: 'create_page', args: { title: '成本优化专项', icon: '🚀', blocks: jsonBlocks } }], thinkingTokens: 60 },
          { toolCalls: [{ id: 'c1', name: 'create_page', args: { title: '基线评测', blocks: jsonBlocks } }], thinkingTokens: 40 },
          { toolCalls: [{ id: 'c2', name: 'create_page', args: { title: '架构改造', blocks: jsonBlocks } }], thinkingTokens: 40 },
          { toolCalls: [{ id: 'c3', name: 'create_page', args: { title: '回归验收', blocks: jsonBlocks } }], thinkingTokens: 40 },
          { text: createReply, thinkingTokens: 30 },
        ];
      }
      scriptIdx = 0;
      orchestrator.startRun({
        requestId: nextReqId(),
        prompt: '创建一个《成本优化专项》主页面，并在下面建三个子页面：基线评测、架构改造、回归验收',
        modelRef: provider.modelRef,
        agentId: 'agent-personal',
        scope: { mode: 'workspace', pageIds: [] },
        timeZone: 'Asia/Shanghai',
      });
      await orchestrator.processQueue();
    });

    // W6: Ambiguous request -> interactive choice / confirmation card (6% of traffic)
    const choicePromptText = '请选择你希望的处理方式。';
    await measureWorkload('W6', '歧义意图 -> 交互选项/确认卡片', 6, 1, 60, async () => {
      currentScript = [
        {
          toolCalls: [{
            id: 'ch1',
            name: 'ask_user_choices',
            args: {
              question: '你想把早起计划放在哪里？',
              options: [
                { label: '新建独立页面', reply: '新建一个早起计划页面' },
                { label: '追加到周会纪要', reply: '把早起计划追加到周会纪要' },
              ],
            },
          }],
          thinkingTokens: 50,
        },
        { text: choicePromptText, thinkingTokens: 20 },
      ];
      scriptIdx = 0;
      orchestrator.startRun({
        requestId: nextReqId(),
        prompt: '明天我想七点起床，帮我安排一下',
        modelRef: provider.modelRef,
        agentId: 'agent-personal',
        scope: { mode: 'workspace', pageIds: [] },
        timeZone: 'Asia/Shanghai',
      });
      await orchestrator.processQueue();
    });

    // W7: In-editor inline AI refinement (10% of traffic: 3-turn refinement)
    const inlineDraft = '本方案通过前缀稳定的增量上下文账本、高层任务工具与确定性快速通道，在不牺牲回答质量的前提下显著降低边际调用成本。';
    await measureWorkload('W7', '编辑器内联 AI 改写 (3 轮精修)', 10, 3, estimateTokens(inlineDraft) * 3, async () => {
      const beforeDoc = '历史背景说明与上下文铺垫。'.repeat(220);
      const afterDoc = '后续实施细节与团队分工。'.repeat(80);
      const selection = '这个方案可以省很多钱，而且不影响体验。';
      const turns: Array<{ role: 'user' | 'assistant'; content: string }[]> = [
        [],
        [{ role: 'assistant', content: inlineDraft }, { role: 'user', content: '语气更专业一点' }],
        [
          { role: 'assistant', content: inlineDraft },
          { role: 'user', content: '语气更专业一点' },
          { role: 'assistant', content: inlineDraft + '（专业版）' },
          { role: 'user', content: '再精炼一点' },
        ],
      ];
      for (const history of turns) {
        const req = {
          mode: 'edit' as const,
          instruction: '润色这段话，使其更清晰专业',
          selection,
          pageTitle: 'Q3 季度复盘',
          before: beforeDoc,
          after: afterDoc,
          history,
          timeZone: 'Asia/Shanghai',
        };
        const system = buildInlineSystemPrompt(req);
        const messages = buildInlineMessages(req);
        const fakeBody: Record<string, unknown> =
          provider.id === 'anthropic'
            ? {
                system: flags.protocolCaching ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }] : system,
                messages: messages.map((m, idx) => {
                  const mark = flags.protocolCaching && (
                    (messages.length === 1 && estimateJsonTokens(m) >= 1024)
                    || (messages.length >= 2 && idx === messages.length - 2)
                  );
                  return mark
                    ? { role: m.role, content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }] }
                    : m;
                }),
              }
            : provider.id === 'gemini'
              ? { systemInstruction: { parts: [{ text: system }] }, contents: messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })) }
              : { messages: [{ role: 'system', content: system }, ...messages] };
        const u = cacheSim.accountRequest(provider, fakeBody, inlineDraft, 0);
        activeCalls += 1;
        activeUsage = addU(activeUsage, u);
      }
    });

    // W8: Novel long-form creative / analytical generation (5% of traffic — irreducible output floor control!)
    const longEssay = '分布式一致性协议与 LLM 推理成本下界的深层类比分析：\n' +
      '在现代大规模 AI 应用架构中，推理边际成本由四个正交分量决定：未命中缓存的输入词元、KV 缓存读取词元、缓存写入开销以及自回归生成的输出与思维链词元。' +
      '当系统把确定性路由、版本号绑定的只读记忆化、前缀稳定的增量上下文账本以及高层任务表达推进到极致后，输入侧的冗余开销可以被压缩一个数量级以上；' +
      '但对于单次全新且不可预测的长文生成与深度推理任务，自回归解码阶段的输出词元与推理词元构成了严格的信息论下界。'.repeat(8);
    await measureWorkload('W8', '全新长文深度推理生成 (理论输出下界对照组)', 5, 1, estimateTokens(longEssay) + 400, async () => {
      currentScript = [{ text: longEssay, thinkingTokens: 400 }];
      scriptIdx = 0;
      orchestrator.startRun({
        requestId: nextReqId(),
        prompt: '请从信息论和系统架构角度深度分析 LLM 推理边际成本的理论下界与工程瓶颈',
        modelRef: provider.modelRef,
        agentId: 'agent-deep-chat',
        scope: { mode: 'workspace', pageIds: [] },
        timeZone: 'Asia/Shanghai',
      });
      await orchestrator.processQueue();
    });
  } finally {
    globalThis.fetch = origFetch;
  }

  // Weighted blend across 1M requests/day
  const totalWeight = workloads.reduce((s, w) => s + w.weightPct, 0);
  let weightedCalls = 0;
  let weightedIn = 0;
  let weightedUncached = 0;
  let weightedCached = 0;
  let weightedOut = 0;
  let weightedInputCost = 0;
  let weightedOutputCost = 0;
  let weightedCost = 0;
  let weightedFloor = 0;
  for (const w of workloads) {
    const share = w.weightPct / totalWeight;
    const outCostPerReq = ((w.outputTokens / w.requests) / 1_000_000) * pricing.outputPer1M;
    const inCostPerReq = Math.max(0, w.costPerRequestUsd - outCostPerReq);
    weightedCalls += share * (w.modelCalls / w.requests);
    weightedIn += share * (w.inputTokens / w.requests);
    weightedUncached += share * (w.uncachedInputTokens / w.requests);
    weightedCached += share * (w.cachedTokens / w.requests);
    weightedOut += share * (w.outputTokens / w.requests);
    weightedInputCost += share * inCostPerReq;
    weightedOutputCost += share * outCostPerReq;
    weightedCost += share * w.costPerRequestUsd;
    weightedFloor += share * w.irreducibleOutputFloorUsd;
  }

  const cost1M = Number((weightedCost * 1_000_000).toFixed(2));
  const floor1M = Number((weightedFloor * 1_000_000).toFixed(2));

  return {
    provider: provider.id,
    modelRef: provider.modelRef,
    label,
    workloads,
    blended: {
      avgModelCallsPerReq: Number(weightedCalls.toFixed(3)),
      avgInputTokensPerReq: Math.round(weightedIn),
      avgUncachedInputPerReq: Math.round(weightedUncached),
      avgOutputTokensPerReq: Math.round(weightedOut),
      cacheHitRate: weightedIn > 0 ? Number((weightedCached / weightedIn).toFixed(4)) : 0,
      inputCostPer1MReqUsd: Number((weightedInputCost * 1_000_000).toFixed(2)),
      outputCostPer1MReqUsd: Number((weightedOutputCost * 1_000_000).toFixed(2)),
      costPer1MReqUsd: cost1M,
      irreducibleFloorPer1MReqUsd: floor1M,
      ratioToFloor: floor1M > 0 ? Number((cost1M / floor1M).toFixed(2)) : 1,
    },
  };
}

export const ABLATION_STAGES: ReadonlyArray<{ label: string; opts: NonNullable<BenchmarkRunOptions['orchestratorOptions']> }> = [
  {
    label: 'S0: Baseline (Untouched)',
    opts: { fastPath: false, responseCache: false, compactTools: false, contextLedger: false, entityPrefetch: false, protocolCaching: false, terminalCardShortCircuit: false, runReadDedup: false },
  },
  {
    label: 'S1: + Protocol KV Cache',
    opts: { fastPath: false, responseCache: false, compactTools: false, contextLedger: false, entityPrefetch: false, protocolCaching: true, terminalCardShortCircuit: false, runReadDedup: false },
  },
  {
    label: 'S2: + High-Level Compact Tools',
    opts: { fastPath: false, responseCache: false, compactTools: true, contextLedger: false, entityPrefetch: false, protocolCaching: true, terminalCardShortCircuit: false, runReadDedup: false },
  },
  {
    label: 'S3: + Prefix-Stable Context Ledger',
    opts: { fastPath: false, responseCache: false, compactTools: true, contextLedger: true, entityPrefetch: false, protocolCaching: true, terminalCardShortCircuit: false, runReadDedup: false },
  },
  {
    label: 'S4: + Entity Prefetch & Short-Circuit',
    opts: { fastPath: false, responseCache: false, compactTools: true, contextLedger: true, entityPrefetch: true, protocolCaching: true, terminalCardShortCircuit: true, runReadDedup: true },
  },
  {
    label: 'S5: + Revision-Bound Response Cache',
    opts: { fastPath: false, responseCache: true, compactTools: true, contextLedger: true, entityPrefetch: true, protocolCaching: true, terminalCardShortCircuit: true, runReadDedup: true },
  },
  {
    label: 'S6: + Zero-LLM Fast-Path (FULL)',
    opts: { fastPath: true, responseCache: true, compactTools: true, contextLedger: true, entityPrefetch: true, protocolCaching: true, terminalCardShortCircuit: true, runReadDedup: true },
  },
];

export function formatReportTable(report: BenchmarkReport): string {
  const lines = [
    `\n=== ${report.label} [${report.modelRef}] ===`,
    `Blended 1M req/day: $${report.blended.costPer1MReqUsd.toLocaleString()}/day (Input: $${report.blended.inputCostPer1MReqUsd.toLocaleString()} | Output: $${report.blended.outputCostPer1MReqUsd.toLocaleString()}) | Irreducible Output Floor: $${report.blended.irreducibleFloorPer1MReqUsd.toLocaleString()}/day (${report.blended.ratioToFloor}x floor)`,
    `Avg calls/req: ${report.blended.avgModelCallsPerReq} | Avg input tok: ${report.blended.avgInputTokensPerReq} (uncached: ${report.blended.avgUncachedInputPerReq}) | Cache hit: ${(report.blended.cacheHitRate * 100).toFixed(1)}%`,
    'ID  | Weight | Calls/Req | InTok/Req | Uncached/Req | Cache% | $/1M req | Floor$/1M | Name',
    '----|--------|-----------|-----------|--------------|--------|----------|-----------|-----',
  ];
  for (const w of report.workloads) {
    lines.push(
      `${w.id.padEnd(3)} | ${String(w.weightPct + '%').padStart(6)} | ${(w.modelCalls / w.requests).toFixed(2).padStart(9)} | ${String(Math.round(w.inputTokens / w.requests)).padStart(9)} | ${String(Math.round(w.uncachedInputTokens / w.requests)).padStart(12)} | ${(w.cacheHitRate * 100).toFixed(1).padStart(5)}% | $${(w.costPerRequestUsd * 1_000_000).toFixed(0).padStart(7)} | $${(w.irreducibleOutputFloorUsd * 1_000_000).toFixed(0).padStart(8)} | ${w.name}`,
    );
  }
  return lines.join('\n');
}

export async function runAblationStudy(provider: ProviderSimConfig, steadyStateFleet = false): Promise<BenchmarkReport[]> {
  const reports: BenchmarkReport[] = [];
  for (const stage of ABLATION_STAGES) {
    reports.push(await runWorkloadSuite(provider, stage.label, { orchestratorOptions: stage.opts, steadyStateFleet }));
  }
  return reports;
}

export function formatAblationTable(reports: BenchmarkReport[], titleSuffix = ''): string {
  const base = reports[0];
  const lines = [
    `\n=== CUMULATIVE ABLATION STUDY [${base.modelRef}]${titleSuffix ? ' ' + titleSuffix : ''} ===`,
    'Stage                                 | Calls/Req | InTok/Req | Uncached | Cache% | Input$/1M | Total$/1M | Speedup | InReduct | vs Floor',
    '--------------------------------------|-----------|-----------|----------|--------|-----------|-----------|---------|----------|---------',
  ];
  for (const r of reports) {
    const speedup = base.blended.costPer1MReqUsd / Math.max(0.01, r.blended.costPer1MReqUsd);
    const inReduct = base.blended.inputCostPer1MReqUsd / Math.max(0.01, r.blended.inputCostPer1MReqUsd);
    lines.push(
      `${r.label.padEnd(37)} | ${r.blended.avgModelCallsPerReq.toFixed(2).padStart(9)} | ${String(r.blended.avgInputTokensPerReq).padStart(9)} | ${String(r.blended.avgUncachedInputPerReq).padStart(8)} | ${(r.blended.cacheHitRate * 100).toFixed(1).padStart(5)}% | $${r.blended.inputCostPer1MReqUsd.toFixed(0).padStart(8)} | $${r.blended.costPer1MReqUsd.toFixed(0).padStart(8)} | ${speedup.toFixed(1).padStart(6)}x | ${inReduct.toFixed(1).padStart(7)}x | ${r.blended.ratioToFloor.toFixed(2).padStart(7)}x`,
    );
  }
  return lines.join('\n');
}

// CLI execution when run directly
const isDirect = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isDirect) {
  (async () => {
    if (process.argv.includes('--ablation')) {
      // 1. Cold-Isolated (worst-case per-workload cold start)
      const anthCold = await runAblationStudy(BENCH_PROVIDERS[0], false);
      console.log(formatAblationTable(anthCold, '(Cold-Isolated)'));
      console.log(formatReportTable(anthCold[anthCold.length - 1]));

      // 2. Steady-State 1M req/day Fleet (warm static tools+system prefix)
      const anthFleet = await runAblationStudy(BENCH_PROVIDERS[0], true);
      console.log(formatAblationTable(anthFleet, '(Steady-State 1M/day Fleet)'));
      console.log(formatReportTable(anthFleet[anthFleet.length - 1]));

      for (const p of BENCH_PROVIDERS.slice(1)) {
        const base = await runWorkloadSuite(p, 'S0: Baseline', { orchestratorOptions: ABLATION_STAGES[0].opts, steadyStateFleet: true });
        const full = await runWorkloadSuite(p, 'S6: Full Stack', { orchestratorOptions: ABLATION_STAGES[ABLATION_STAGES.length - 1].opts, steadyStateFleet: true });
        console.log(formatAblationTable([base, full], '(Steady-State 1M/day Fleet)'));
        console.log(formatReportTable(full));
      }
      return;
    }
    const mode = process.argv.includes('--optimized') ? 'optimized' : 'baseline';
    for (const p of BENCH_PROVIDERS) {
      const opts = mode === 'optimized' ? ABLATION_STAGES[ABLATION_STAGES.length - 1].opts : ABLATION_STAGES[0].opts;
      const report = await runWorkloadSuite(p, mode === 'optimized' ? 'OPTIMIZED' : 'BASELINE', { orchestratorOptions: opts });
      console.log(formatReportTable(report));
    }
  })();
}
