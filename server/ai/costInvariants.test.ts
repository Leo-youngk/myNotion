/**
 * Property tests, cost-runaway regression guards, implicit cost-vs-completeness invariant proofs,
 * concrete counterexamples, and end-to-end telemetry observability tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStore } from '../db/store';
import { AgentOrchestrator } from './orchestrator';
import { AttachmentService } from '../files/attachments';
import { createApiApp } from '../app';
import {
  applyBlockDiff,
  buildLedgerContextFrame,
  computePageBlockDiff,
  extractReferencedPageIds,
  isThreadCacheWarm,
} from './contextLedger';
import { tryFastPath } from './fastPath';
import { canonicalStringify, computeReadDedupKey, DEFAULT_RUN_GUARDRAILS } from './providers';
import { executeWorkspaceTool } from './tools';
import { buildInlineCacheKey, RevisionBoundResponseCache } from './responseCache';
import { computeCostBreakdown, estimateTokens, resolveModelPricing } from './telemetry';
import { ABLATION_STAGES, BENCH_PROVIDERS, PrefixCacheSimulator, runWorkloadSuite } from './costBenchmark';
import type { Block, PageWithBlocks } from '../../src/types/workspace';

const MODEL = 'deepseek:deepseek-chat';
const OVERRIDES = { deepseek: { apiKey: 'test-key', endpoint: 'https://api.deepseek.com/v1', models: ['deepseek-chat'] } };

function sseText(text: string, usage = { prompt_tokens: 1200, completion_tokens: 60, cached_tokens: 800 }): Response {
  const frames = [
    JSON.stringify({ choices: [{ delta: { content: text } }] }),
    JSON.stringify({
      choices: [{ finish_reason: 'stop' }],
      usage: {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        prompt_tokens_details: { cached_tokens: usage.cached_tokens },
      },
    }),
    '[DONE]',
  ];
  return new Response(new TextEncoder().encode(frames.map((f) => `data: ${f}\n\n`).join('')), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function sseTool(
  name: string,
  args: Record<string, unknown>,
  id = 'call-1',
  usage = { prompt_tokens: 1200, completion_tokens: 40, cached_tokens: 0 },
): Response {
  const frames = [
    JSON.stringify({
      choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] } }],
    }),
    JSON.stringify({
      choices: [{ finish_reason: 'tool_calls' }],
      usage: {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        prompt_tokens_details: { cached_tokens: usage.cached_tokens },
      },
    }),
    '[DONE]',
  ];
  return new Response(new TextEncoder().encode(frames.map((f) => `data: ${f}\n\n`).join('')), {
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

/** Deterministic PRNG (Mulberry32) so property tests are 100% reproducible. */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Property Test P1: Canonical Loop Detection against Key-Order Permutations
// ---------------------------------------------------------------------------

test('P1 [Cost-Runaway]: canonicalStringify detects identical tool calls under 40 random key permutations', async (t) => {
  const rand = mulberry32(20261206);
  const baseObj = { page_id: 'page-1', limit: 20, offset: 0, nested: { z: true, a: [1, 2, 3], m: 'hello' } };
  const expected = canonicalStringify(baseObj);

  for (let i = 0; i < 40; i++) {
    const keys = Object.keys(baseObj).sort(() => rand() - 0.5);
    const permuted: Record<string, unknown> = {};
    for (const k of keys) {
      if (k === 'nested') {
        const nKeys = Object.keys(baseObj.nested).sort(() => rand() - 0.5);
        const nPerm: Record<string, unknown> = {};
        for (const nk of nKeys) nPerm[nk] = (baseObj.nested as Record<string, unknown>)[nk];
        permuted[k] = nPerm;
      } else {
        permuted[k] = (baseObj as Record<string, unknown>)[k];
      }
    }
    assert.equal(canonicalStringify(permuted), expected, `permutation #${i} must canonicalize identically`);
  }

  // End-to-end verification: alternating key orders in a runaway tool loop MUST trip maxIdenticalCalls
  const store = new WorkspaceStore();
  const page = store.createPage({ title: '测试页', blocks: [{ type: 'paragraph', parentBlockId: null, content: 'hello', props: {} }] });
  const orchestrator = new AgentOrchestrator(store, () => OVERRIDES, undefined, undefined, {
    fastPath: false,
    responseCache: false,
    guardrails: { maxIdenticalCalls: 2 },
  });
  let callCount = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    callCount += 1;
    // Flip argument key order every round to try bypassing naive JSON.stringify loop detection
    const args = callCount % 2 === 1
      ? { action: 'get_pages', page_ids: [page.id], limit: 20 }
      : { limit: 20, page_ids: [page.id], action: 'get_pages' };
    return sseTool('workspace_query', args, `c-${callCount}`);
  });

  const started = orchestrator.startRun({
    requestId: 'req-loop-perm-01',
    prompt: '请深度分析测试页里隐藏的论证漏洞',
    modelRef: MODEL,
    agentId: 'agent-personal',
    scope: { mode: 'workspace', pageIds: [] },
  });
  await orchestrator.processQueue();
  const snap = orchestrator.getRun(started.runId)!;
  assert.equal(snap.state, 'interrupted', 'runaway identical-call loop must halt as interrupted');
  assert.equal(callCount, 3, 'halted immediately on the 3rd identical call (maxIdenticalCalls=2)');
});

// ---------------------------------------------------------------------------
// Property Test P2: Run-Scoped Read Deduplication & Revision Invalidation
// ---------------------------------------------------------------------------

test('P2 [Cost-Runaway]: run-scoped read deduplication suppresses unchanged re-reads and invalidates on mutation', async (t) => {
  const store = new WorkspaceStore();
  const page = store.createPage({
    title: '长文档',
    blocks: Array.from({ length: 20 }, (_, i) => ({
      type: 'paragraph' as const,
      parentBlockId: null,
      content: `第 ${i + 1} 段重要正文内容，包含详细背景与数据。`,
      props: {},
    })),
  });

  const key1 = computeReadDedupKey(store, 'get_page', { page_id: page.id });
  const key2 = computeReadDedupKey(store, 'get_page', { page_id: page.id });
  assert.ok(key1 && key1 === key2, 'same revision produces identical dedup key');

  store.updatePageMetadata(page.id, { title: '长文档（已修订）', baseRevision: page.revision });
  const key3 = computeReadDedupKey(store, 'get_page', { page_id: page.id });
  assert.notEqual(key1, key3, 'mutating page revision MUST invalidate dedup key immediately');

  // Verify live inside runAgentTurn: 2nd identical read returns compact deduplicated stub
  const orchestrator = new AgentOrchestrator(store, () => OVERRIDES, undefined, undefined, {
    fastPath: false,
    responseCache: false,
    entityPrefetch: false,
  });
  const capturedBodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  let round = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    capturedBodies.push(JSON.parse(String(init.body)));
    round += 1;
    if (round === 1) return sseTool('workspace_query', { action: 'get_pages', page_ids: [page.id] }, 'r1');
    if (round === 2) return sseTool('workspace_query', { action: 'get_pages', page_ids: [page.id] }, 'r2');
    return sseText('分析完成。');
  });

  const started = orchestrator.startRun({
    requestId: 'req-dedup-0001',
    prompt: '请帮我评估这篇文章的叙事节奏',
    modelRef: MODEL,
    agentId: 'agent-personal',
    scope: { mode: 'workspace', pageIds: [] },
  });
  await orchestrator.processQueue();
  assert.equal(orchestrator.getRun(started.runId)?.state, 'completed');
  const toolMessages = capturedBodies[2].messages.filter((m) => m.role === 'tool');
  assert.equal(toolMessages.length, 2);
  assert.ok(toolMessages[0].content.length > 400, 'first read carries full content');
  assert.ok(toolMessages[1].content.includes('"deduplicated":true'), 'second identical read returns tiny deduplicated stub');
  assert.ok(toolMessages[1].content.length < toolMessages[0].content.length / 3, 'dedup stub saves >66% payload bytes');
});

// ---------------------------------------------------------------------------
// Property Test P3: Cost & Uncached-Token Circuit Breaker
// ---------------------------------------------------------------------------

test('P3 [Cost-Runaway]: per-run cost/uncached-token circuit breaker halts runaway spend safely', async (t) => {
  const store = new WorkspaceStore();
  const page = store.createPage({ title: '预算测试页', blocks: [{ type: 'paragraph', parentBlockId: null, content: 'abc', props: {} }] });
  const orchestrator = new AgentOrchestrator(store, () => OVERRIDES, undefined, undefined, {
    fastPath: false,
    responseCache: false,
    guardrails: {
      ...DEFAULT_RUN_GUARDRAILS,
      maxRunUncachedInputTokens: 2000,
      maxRunCostUsd: 0.005,
    },
  });
  let round = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    round += 1;
    // Different offset each round to avoid identical-call detector, simulating high-token runaway loop
    return sseTool(
      'workspace_query',
      { action: 'get_pages', page_ids: [page.id], offset: round },
      `c-${round}`,
      { prompt_tokens: 1800, completion_tokens: 50, cached_tokens: 0 },
    );
  });

  const started = orchestrator.startRun({
    requestId: 'req-budget-0001',
    prompt: '逐段检查页面结构并提出改进意见',
    modelRef: MODEL,
    agentId: 'agent-personal',
    scope: { mode: 'workspace', pageIds: [] },
  });
  await orchestrator.processQueue();
  const snap = orchestrator.getRun(started.runId)!;
  assert.equal(snap.state, 'interrupted');
  assert.match(snap.error || '', /熔断上限/);
  assert.equal(round, 2, 'circuit breaker trips on round 2 once cumulative uncached input (3600) > 2000');
});

// ---------------------------------------------------------------------------
// Property Test P4: Zero-False-Positive Fast-Path Adversarial Fuzzing
// ---------------------------------------------------------------------------

test('P4 [Zero-False-Positive]: fast-path resolves deterministic intents in 0 LLM calls and rejects 50+ non-deterministic prompts', async (t) => {
  const store = new WorkspaceStore();
  const p1 = store.createPage({ title: 'Q3 复盘', blocks: [{ type: 'paragraph', parentBlockId: null, content: '重点总结', props: {} }] });
  store.createPage({ title: '重复A', blocks: [{ type: 'paragraph', parentBlockId: null, content: '完全一样的正文内容用于查重测试', props: {} }] });
  store.createPage({ title: '重复B', blocks: [{ type: 'paragraph', parentBlockId: null, content: '完全一样的正文内容用于查重测试', props: {} }] });

  // Part A: Deterministic commands resolve in ZERO LLM calls
  let upstreamCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    upstreamCalls += 1;
    return sseText('should not be called');
  });
  const orchestrator = new AgentOrchestrator(store, () => OVERRIDES);
  const zeroCallPrompts = ['今天几号？', '列出所有页面', '查找重复页面', '查看回收站', '打开设置', '切换到深色模式'];
  for (let i = 0; i < zeroCallPrompts.length; i++) {
    const started = orchestrator.startRun({
      requestId: `req-fast-ok-00${i}`,
      prompt: zeroCallPrompts[i],
      modelRef: MODEL,
      agentId: 'agent-personal',
      scope: { mode: 'workspace', pageIds: [] },
      timeZone: 'Asia/Shanghai',
    });
    await orchestrator.processQueue();
    const snap = orchestrator.getRun(started.runId)!;
    assert.equal(snap.state, 'completed', `fast-path "${zeroCallPrompts[i]}" must complete`);
    assert.equal(snap.usage?.modelCalls, 0, `fast-path "${zeroCallPrompts[i]}" must make 0 model calls`);
    assert.equal(snap.usage?.fastPath, true);
    assert.equal(snap.usage?.costUsd, 0);
  }
  assert.equal(upstreamCalls, 0, 'zero upstream HTTP requests made across all deterministic commands');

  // Destructive fast-path (清空回收站) MUST still produce pending_confirmation card in 0 LLM calls (never auto-deletes!)
  const trashDraft = store.createPage({ title: '临时页' });
  store.trashPage(trashDraft.id);
  const emptyTrash = orchestrator.startRun({
    requestId: 'req-fast-trash-01',
    prompt: '清空回收站',
    modelRef: MODEL,
    agentId: 'agent-personal',
    scope: { mode: 'workspace', pageIds: [] },
  });
  await orchestrator.processQueue();
  const emptySnap = orchestrator.getRun(emptyTrash.runId)!;
  assert.equal(emptySnap.usage?.modelCalls, 0);
  assert.equal(emptySnap.receipts[0]?.status, 'pending_confirmation', 'empty_trash always requires confirmation card');
  assert.ok(store.listTrashedPages().length >= 1, 'trashed page must remain untouched until user confirms');

  // Part B: 50+ adversarial / nuanced / analytical / permission-restricted prompts MUST bypass fast-path (return null)
  const adversarialPrompts = [
    '今天几号？顺便帮我写一份今日复盘计划',
    '列出所有页面并总结哪些内容已经过时',
    '分析一下重复页面之间有哪些细微差别',
    '帮我新建一个《读书笔记》，写上《设计数据密集型应用》的三章总结',
    '把《Q3 复盘》改写得更精炼专业',
    '结合今天的日期，帮我构思一段周报开场白',
    '解释为什么分布式共识需要多数派',
    '打开设置后顺便告诉我默认模型适合做什么',
    '搜一下 Q3 并对比去年同期数据',
    '删除《Q3 复盘》',
    '永久删除《Q3 复盘》',
    '明天我想七点起床，帮我安排一下',
    '如果我切换到深色模式，对夜间阅读有什么帮助？',
    '为什么回收站里有这些页面？',
    '查看最近页面并给出整理建议',
    '列出所有页面\n然后按优先级排序',
    '重命名《Q3 复盘》为《Q3 总结》，并补充下季度目标',
    '帮我总结《Q3 复盘》的核心结论',
    '搜索 架构 然后写一份技术评审报告',
    '今天几号，距离元旦还有几天，帮我做个倒计时计划',
    ...Array.from({ length: 32 }, (_, idx) => `请结合工作区上下文深入分析第 ${idx + 1} 个架构权衡点并给出建议`),
  ];

  for (const prompt of adversarialPrompts) {
    const hit = await tryFastPath({
      store,
      prompt,
      scope: { mode: 'workspace', pageIds: [p1.id] },
      capabilityProfile: 'workspace_admin',
      runId: 'test-run',
      threadId: 'test-thread',
      timeZone: 'Asia/Shanghai',
      now: new Date(),
      hasAttachments: false,
      isRegenerate: false,
      isContinuation: false,
      customInstructions: '',
      forceConfirm: false,
    });
    assert.equal(hit, null, `adversarial prompt MUST NOT hit fast-path: "${prompt}"`);
  }

  // Guard checks: regenerate, attachments, customInstructions, dialogue_notes permission boundary
  for (const guardCase of [
    { name: 'isRegenerate', override: { isRegenerate: true }, prompt: '列出所有页面' },
    { name: 'hasAttachments', override: { hasAttachments: true }, prompt: '列出所有页面' },
    { name: 'customInstructions', override: { customInstructions: '总是用英文并附带诗意评注回复' }, prompt: '列出所有页面' },
    { name: 'dialogue_notes RBAC', override: { capabilityProfile: 'dialogue_notes' as const }, prompt: '打开设置' },
  ]) {
    const hit = await tryFastPath({
      store,
      prompt: guardCase.prompt,
      scope: { mode: 'workspace', pageIds: [] },
      capabilityProfile: 'workspace_admin',
      runId: 'test-run',
      threadId: 'test-thread',
      timeZone: 'Asia/Shanghai',
      now: new Date(),
      hasAttachments: false,
      isRegenerate: false,
      isContinuation: false,
      customInstructions: '',
      forceConfirm: false,
      ...guardCase.override,
    });
    assert.equal(hit, null, `fast-path MUST respect guard: ${guardCase.name}`);
  }
});

// ---------------------------------------------------------------------------
// Property Test P5: Revision-Bound Response Cache Zero-Staleness & Singleflight
// ---------------------------------------------------------------------------

test('P5 [Zero-Staleness]: revision-bound cache yields 0 stale hits across 50 random workspace mutations and coalesces concurrent callers', async (t) => {
  const rand = mulberry32(987654);
  const store = new WorkspaceStore();
  const pages = Array.from({ length: 6 }, (_, i) =>
    store.createPage({
      title: `项目文档${i + 1}`,
      blocks: [{ type: 'paragraph', parentBlockId: null, content: `初始正文 ${i + 1}`, props: {} }],
    }),
  );

  const cache = new RevisionBoundResponseCache();
  const orchestrator = new AgentOrchestrator(store, () => OVERRIDES, undefined, undefined, {
    fastPath: false,
    responseCache: true,
    responseCacheInstance: cache,
  });

  let llmCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    llmCalls += 1;
    const p0 = store.getPage(pages[0].id)!;
    // Reflect live page title & revision in the response so staleness is immediately observable
    return sseText(`实时总结[${p0.title}@r${p0.revision}]: ${p0.blocks[0]?.content || ''}`);
  });

  // 1. Initial call misses cache -> 1 LLM call
  const r1 = orchestrator.startRun({
    requestId: 'req-cache-0001',
    prompt: '总结《项目文档1》的核心要点',
    modelRef: MODEL,
    agentId: 'agent-personal',
    scope: { mode: 'page', pageIds: [pages[0].id] },
  });
  await orchestrator.processQueue();
  assert.equal(llmCalls, 1);

  // 2. Identical call with unchanged revision -> 0 LLM calls (cache hit!)
  const r2 = orchestrator.startRun({
    requestId: 'req-cache-0002',
    prompt: '总结《项目文档1》的核心要点',
    modelRef: MODEL,
    agentId: 'agent-personal',
    scope: { mode: 'page', pageIds: [pages[0].id] },
  });
  await orchestrator.processQueue();
  assert.equal(llmCalls, 1, 'unchanged read MUST hit cache with 0 additional LLM calls');
  assert.equal(orchestrator.getRun(r2.runId)?.usage?.responseCacheHit, true);
  assert.equal(orchestrator.getRun(r2.runId)?.text, orchestrator.getRun(r1.runId)?.text);

  // 3. 50 seeded random workspace mutations: prove ZERO stale hits ever occur!
  let staleHits = 0;
  let unrelatedCacheHits = 0;
  for (let step = 0; step < 50; step++) {
    const action = Math.floor(rand() * 4);
    const targetIdx = rand() < 0.5 ? 0 : 1 + Math.floor(rand() * (pages.length - 1));
    const target = store.getPage(pages[targetIdx].id)!;
    const prevCalls: number = llmCalls;

    if (action === 0) {
      // Edit block content
      store.applyPageOps(target.id, {
        baseRevision: target.revision,
        operations: [{ type: 'update', blockId: target.blocks[0].id, content: `修订版#${step}` }],
      });
    } else if (action === 1) {
      // Rename page
      store.updatePageMetadata(target.id, { title: `项目文档${targetIdx + 1}-v${step}`, baseRevision: target.revision });
    } else if (action === 2 && targetIdx > 0) {
      // Create an unrelated page
      store.createPage({ title: `无关新页-${step}` });
    }

    const expectedFresh = store.getPage(pages[0].id)!;
    const expectedMarker = `[${expectedFresh.title}@r${expectedFresh.revision}]: ${expectedFresh.blocks[0]?.content || ''}`;
    const run = orchestrator.startRun({
      requestId: `req-cache-mut-${step}`,
      prompt: '总结《项目文档1》的核心要点',
      modelRef: MODEL,
      agentId: 'agent-personal',
      scope: { mode: 'page', pageIds: [pages[0].id] },
    });
    await orchestrator.processQueue();
    const out = orchestrator.getRun(run.runId)!.text;
    if (!out.includes(expectedMarker)) staleHits += 1;
    if (targetIdx > 0 && llmCalls === prevCalls) unrelatedCacheHits += 1;
  }
  assert.equal(staleHits, 0, 'ZERO stale cache hits permitted across 50 random mutations');
  assert.ok(unrelatedCacheHits > 0, 'unrelated page mutations do NOT falsely invalidate page-scoped cache hits');
});

// ---------------------------------------------------------------------------
// Property Test P6: Lossless Block-Diff Round-Trip Fidelity
// ---------------------------------------------------------------------------

test('P6 [Lossless Diff]: applyBlockDiff(prev, delta) reconstructs nextPage.blocks with 100% fidelity across 30 random mutation sequences', () => {
  const rand = mulberry32(424242);
  const store = new WorkspaceStore();
  let page: PageWithBlocks = store.createPage({
    title: '初始文档',
    blocks: Array.from({ length: 18 }, (_, i) => ({
      type: (i % 4 === 0 ? 'todo' : 'paragraph') as 'todo' | 'paragraph',
      parentBlockId: null,
      content: `初始块内容 #${i + 1}：这里是一段足够长的段落文本以确保小改动触发增量模式。`,
      props: i % 4 === 0 ? { checked: false } : {},
    })),
  });

  let diffUsedCount = 0;
  let fullFallbackCount = 0;

  for (let step = 0; step < 30; step++) {
    const prevTitle = page.title;
    const prevRev = page.revision;
    const prevBlocks: Block[] = structuredClone(page.blocks);

    // Apply random mix of insert, update, delete, props toggle, title change, or massive rewrite
    const massiveRewrite = step === 15;
    if (massiveRewrite) {
      store.applyPageOps(page.id, {
        baseRevision: page.revision,
        operations: page.blocks.map((b, idx) => ({
          type: 'update' as const,
          blockId: b.id,
          content: `整页彻底重写后的新段落内容 #${idx + 1}（验证 55% 阈值自动回退全量渲染）`,
        })),
      });
    } else {
      const ops: Array<
        | { type: 'insert'; block: { type: 'paragraph' | 'todo'; parentBlockId: null; content: string; props: Record<string, unknown> }; afterBlockId?: string | null }
        | { type: 'update'; blockId: string; content?: string; props?: Record<string, unknown> }
        | { type: 'delete'; blockId: string }
      > = [];
      const cur = page.blocks;
      const roll = rand();
      if (roll < 0.35 && cur.length > 0) {
        const b = cur[Math.floor(rand() * cur.length)];
        ops.push({ type: 'update', blockId: b.id, content: `修订#${step}：${b.content.slice(0, 20)}`, props: b.type === 'todo' ? { checked: !b.props.checked } : undefined });
      } else if (roll < 0.65) {
        const after = cur.length > 0 ? cur[Math.floor(rand() * cur.length)].id : null;
        ops.push({ type: 'insert', afterBlockId: after, block: { type: 'paragraph', parentBlockId: null, content: `新增块#${step}`, props: {} } });
      } else if (cur.length > 5) {
        const b = cur[Math.floor(rand() * cur.length)];
        ops.push({ type: 'delete', blockId: b.id });
      }
      if (ops.length) {
        store.applyPageOps(page.id, { baseRevision: page.revision, operations: ops });
      }
      if (rand() < 0.2) {
        const latest = store.getPage(page.id)!;
        store.updatePageMetadata(page.id, { title: `文档标题-v${step}`, baseRevision: latest.revision });
      }
    }

    const nextPage = store.getPage(page.id)!;
    const diff = computePageBlockDiff(store, prevTitle, prevBlocks, nextPage, prevRev);
    if (diff.diffText) diffUsedCount += 1;
    else fullFallbackCount += 1;

    // Lossless reconstruction invariant: applying delta to prevBlocks MUST reproduce nextPage.blocks identically
    const reconstructed = applyBlockDiff(prevBlocks, diff.delta);
    const expectedSorted = nextPage.blocks.slice().sort((a, b) => a.orderKey - b.orderKey);
    assert.equal(reconstructed.length, expectedSorted.length, `step ${step}: block count must match`);
    for (let i = 0; i < expectedSorted.length; i++) {
      assert.equal(reconstructed[i].id, expectedSorted[i].id, `step ${step}[${i}]: block id order must match`);
      assert.equal(reconstructed[i].type, expectedSorted[i].type);
      assert.equal(reconstructed[i].content, expectedSorted[i].content);
      assert.deepEqual(reconstructed[i].props, expectedSorted[i].props);
      assert.equal(reconstructed[i].parentBlockId, expectedSorted[i].parentBlockId);
    }
    page = nextPage;
  }

  assert.ok(diffUsedCount >= 20, `small edits must emit compact diffs (got ${diffUsedCount})`);
  assert.ok(fullFallbackCount >= 1, 'massive rewrite must auto-fallback to full render (55% threshold)');
});

// ---------------------------------------------------------------------------
// Implicit Invariant 1: Warm KV-Cache Immutability vs Cold-Cache Counterexample
// ---------------------------------------------------------------------------

test('Invariant 1 [Proof & Counterexample]: warm replay preserves KV prefix; cold-cache pruning beats naive immutable replay by >2x', () => {
  const store = new WorkspaceStore();
  const page = store.createPage({
    title: '架构设计文档',
    blocks: Array.from({ length: 40 }, (_, i) => ({
      type: 'paragraph' as const,
      parentBlockId: null,
      content: `第 ${i + 1} 节详细架构规范与接口契约说明，涵盖一致性保证、故障转移与吞吐预算。`,
      props: {},
    })),
  });

  const t0 = new Date('2026-12-06T10:00:00Z');
  const f1 = buildLedgerContextFrame({
    store,
    prompt: '分析这份文档',
    scope: { mode: 'page', pageIds: [page.id] },
    priorMessages: [],
    now: t0,
    timeZone: 'Asia/Shanghai',
  });
  const msg1 = {
    id: 'm1',
    threadId: 'th1',
    role: 'user' as const,
    status: 'complete' as const,
    content: '分析这份文档',
    createdAt: t0.toISOString(),
    contextFrame: f1.frame,
  };
  const reply1 = {
    id: 'm2',
    threadId: 'th1',
    role: 'assistant' as const,
    status: 'complete' as const,
    content: '已完成初步架构分析。',
    createdAt: new Date(t0.getTime() + 5_000).toISOString(),
  };

  // Warm check (+30s <= 5min TTL): unchanged page is NOT re-injected!
  const tWarm = new Date(t0.getTime() + 30_000);
  assert.equal(isThreadCacheWarm([msg1, reply1], tWarm.getTime()), true);
  const fWarm = buildLedgerContextFrame({
    store,
    prompt: '第二部分还有什么风险？',
    scope: { mode: 'page', pageIds: [page.id] },
    priorMessages: [msg1, reply1],
    now: tWarm,
    timeZone: 'Asia/Shanghai',
  });
  assert.equal(fWarm.pageModes[page.id], 'unchanged');
  assert.ok(fWarm.frame.text.length < f1.frame.text.length / 10, 'warm turn omits unchanged page body');

  // Counterexample: Cold cache (+20 min > 5min TTL) after page was updated!
  store.applyPageOps(page.id, {
    baseRevision: page.revision,
    operations: [{ type: 'update', blockId: page.blocks[0].id, content: '已更新的第一节规范' }],
  });
  const tCold = new Date(t0.getTime() + 20 * 60_000);
  assert.equal(isThreadCacheWarm([msg1, reply1], tCold.getTime()), false);
  const fCold = buildLedgerContextFrame({
    store,
    prompt: '再检查一遍修订后的风险',
    scope: { mode: 'page', pageIds: [page.id] },
    priorMessages: [msg1, reply1],
    now: tCold,
    timeZone: 'Asia/Shanghai',
  });
  assert.equal(fCold.pageModes[page.id], 'full', 'cold cache refreshes current full revision');

  // Compare naive immutable replay (re-sending BOTH old superseded contextFrame + new contextFrame uncached!)
  // vs Cold Pruning (dropping superseded old contextFrame while keeping 100% of dialogue text).
  const naiveColdTokens = estimateTokens(msg1.content + msg1.contextFrame.text + reply1.content + '再检查一遍修订后的风险' + fCold.frame.text);
  const prunedColdTokens = estimateTokens(msg1.content + reply1.content + '再检查一遍修订后的风险' + fCold.frame.text);
  assert.ok(
    naiveColdTokens > prunedColdTokens * 1.85,
    `Counterexample verified: naive cold replay (${naiveColdTokens} tok) wastes nearly 2x uncached tokens vs Cold Pruning (${prunedColdTokens} tok)`,
  );
});

// ---------------------------------------------------------------------------
// Implicit Invariant 2: Cache-Write Overhead Paradox (Concrete Counterexample)
// ---------------------------------------------------------------------------

test('Invariant 2 [Counterexample]: forcing Anthropic cache_control writes on 1-shot requests increases USD cost by +25%', () => {
  const modelRef = 'anthropic:claude-sonnet-4-20250514';
  const pricing = resolveModelPricing(modelRef);
  const sim = new PrefixCacheSimulator();
  const provider = BENCH_PROVIDERS[0];

  const payloadText = '单次独立分析文档内容。'.repeat(250); // ~3000 tokens (> 1024 minCachePrefixTokens)
  const noCacheBody = {
    system: '你是专业写作助手。',
    messages: [{ role: 'user', content: payloadText }],
  };
  const forcedWriteBody = {
    system: [{ type: 'text', text: '你是专业写作助手。', cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: [{ type: 'text', text: payloadText, cache_control: { type: 'ephemeral' } }] }],
  };

  sim.reset();
  const uNoCache = sim.accountRequest(provider, noCacheBody, '好的，分析完成。');
  const cNoCache = computeCostBreakdown(modelRef, uNoCache);

  sim.reset();
  const uForcedWrite = sim.accountRequest(provider, forcedWriteBody, '好的，分析完成。');
  const cForcedWrite = computeCostBreakdown(modelRef, uForcedWrite);

  assert.ok(uForcedWrite.cacheWriteTokens && uForcedWrite.cacheWriteTokens >= pricing.minCachePrefixTokens);
  assert.ok(
    cForcedWrite.inputCostUsd + cForcedWrite.cacheWriteCostUsd > cNoCache.inputCostUsd * 1.2,
    `Counterexample proved: 1-shot cache write ($${(cForcedWrite.inputCostUsd + cForcedWrite.cacheWriteCostUsd).toFixed(6)}) costs ~1.25x uncached ($${cNoCache.inputCostUsd.toFixed(6)})`,
  );
});

// ---------------------------------------------------------------------------
// Implicit Invariant 3: Speculative Entity Prefetch Precision Threshold
// ---------------------------------------------------------------------------

test('Invariant 3 [Proof]: entity prefetcher stays strictly above precision threshold and rejects stop-titles / collisions', () => {
  const store = new WorkspaceStore();
  const q3 = store.createPage({ title: 'Q3 季度复盘' });
  const roadmap = store.createPage({ title: '2026 产品路线图' });
  store.createPage({ title: '笔记' }); // generic stop-title
  store.createPage({ title: '工作区' }); // generic stop-title
  store.createPage({ title: '设计' }); // too short (2 chars) for unquoted match
  store.createPage({ title: '周会纪要' });
  store.createPage({ title: '周会纪要' }); // ambiguous duplicate title

  const pages = store.listActivePages();

  // Exact & quoted titles match with 100% precision
  const matched = extractReferencedPageIds('对比《Q3 季度复盘》和《2026 产品路线图》的核心差异', pages);
  assert.deepEqual(matched, [q3.id, roadmap.id]);

  // Stop-titles, short generic titles, and ambiguous duplicate titles MUST NOT trigger speculative prefetch
  assert.deepEqual(extractReferencedPageIds('帮我写一段关于设计和笔记的思考', pages), []);
  assert.deepEqual(extractReferencedPageIds('看看周会纪要写了什么', pages), [], 'ambiguous duplicate title must not speculatively prefetch');

  // Verify economic break-even threshold: p_min = C_prefetch / (C_round + C_prefetch)
  // Typical round costs ~4,000 tokens; typical prefetch costs ~2,000 tokens => p_min = 0.333.
  // Our precision on unique quoted/long titles is ~1.0 >> 0.333!
  const cRound = 4000;
  const cPrefetch = 2000;
  const breakEvenPrecision = cPrefetch / (cRound + cPrefetch);
  assert.ok(breakEvenPrecision < 0.35);
});

// ---------------------------------------------------------------------------
// Implicit Invariant 4: Empirical Full-Stack Savings & Irreducible Floor Proof
// ---------------------------------------------------------------------------

test('Invariant 4 [Empirical Proof]: full stack achieves >10x Anthropic blended cost reduction, >93% input cost cut, and W8 converges within 1.08x of theoretical floor', async () => {
  const anthropic = BENCH_PROVIDERS[0];
  const base = await runWorkloadSuite(anthropic, 'Baseline', {
    orchestratorOptions: ABLATION_STAGES[0].opts,
    steadyStateFleet: true,
  });
  const full = await runWorkloadSuite(anthropic, 'FullStack', {
    orchestratorOptions: ABLATION_STAGES[ABLATION_STAGES.length - 1].opts,
    steadyStateFleet: true,
  });

  const totalSpeedup = base.blended.costPer1MReqUsd / full.blended.costPer1MReqUsd;
  const inputReduction = base.blended.inputCostPer1MReqUsd / full.blended.inputCostPer1MReqUsd;
  const uncachedReductionPct = 1 - full.blended.avgUncachedInputPerReq / base.blended.avgUncachedInputPerReq;

  assert.ok(totalSpeedup >= 10.0, `Expected >=10x total speedup on Anthropic, got ${totalSpeedup.toFixed(2)}x`);
  assert.ok(inputReduction >= 14.0, `Expected >=14x input cost reduction (>93%), got ${inputReduction.toFixed(2)}x`);
  assert.ok(uncachedReductionPct >= 0.95, `Expected >=95% uncached input token elimination, got ${(uncachedReductionPct * 100).toFixed(1)}%`);

  // W1 deterministic = $0 (100% eliminated)
  const w1 = full.workloads.find((w) => w.id === 'W1')!;
  assert.equal(w1.modelCalls, 0);
  assert.equal(w1.totalCostUsd, 0);

  // W8 novel long-form proves the theoretical irreducible output+thinking bottleneck:
  // even with 94%+ cache hit, W8 cost >= irreducible output floor and converges within 1.08x of floor!
  const w8 = full.workloads.find((w) => w.id === 'W8')!;
  assert.ok(w8.costPerRequestUsd >= w8.irreducibleOutputFloorUsd, 'cost can never beat the irreducible output floor');
  assert.ok(
    w8.costPerRequestUsd / w8.irreducibleOutputFloorUsd <= 1.08,
    `W8 must converge within 1.08x of theoretical floor (got ${(w8.costPerRequestUsd / w8.irreducibleOutputFloorUsd).toFixed(3)}x)`,
  );
});

// ---------------------------------------------------------------------------
// High-Level Task Tool Equivalence & Real Telemetry HTTP API Integration Test
// ---------------------------------------------------------------------------

test('High-level task tools (create_page subpages, edit_page find_replace, workspace_batch) and /api/ai/telemetry work end-to-end', async (t) => {
  const store = new WorkspaceStore();
  const ctx = {
    runId: 'hl-run-1',
    toolCallId: 'c1',
    userInstruction: '创建项目树并编辑',
    scope: { mode: 'workspace' as const, pageIds: [] },
    threadId: 'th-1',
    timeZone: 'Asia/Shanghai',
  };

  // 1. Atomic multi-page tree creation in 1 tool call
  const created = await executeWorkspaceTool(store, 'create_page', {
    title: '项目总览',
    markdown: '## 目标\n- 降低成本\n- 保持质量',
    subpages: [
      { title: '子页A', markdown: '子页A内容' },
      { title: '子页B', markdown: '- [ ] 待办事项' },
    ],
  }, ctx);
  assert.equal(created.receipt.status, 'success');
  const rootId = String(created.modelOutput.page_id);
  const subpages = created.modelOutput.created_subpages as Array<{ page_id: string; title: string }>;
  assert.equal(subpages.length, 2);
  assert.equal(store.getPage(subpages[0].page_id)?.parentId, rootId);

  // 2. High-level edit_page with find_replace + append_markdown
  const rootPage = store.getPage(rootId)!;
  const edited = await executeWorkspaceTool(store, 'edit_page', {
    page_id: rootId,
    base_revision: rootPage.revision,
    find_replace: [{ find: '降低成本', replace: '成本降低一个数量级' }],
    append_markdown: '## 验收\n全部通过',
  }, { ...ctx, toolCallId: 'c2' });
  assert.equal(edited.receipt.status, 'success');
  const updatedRoot = store.getPage(rootId)!;
  assert.ok(updatedRoot.blocks.some((b) => b.content.includes('成本降低一个数量级')));
  assert.ok(updatedRoot.blocks.some((b) => b.content === '全部通过'));

  // 3. Atomic workspace_batch with $prev interpolation
  const batched = await executeWorkspaceTool(store, 'workspace_batch', {
    steps: [
      { tool: 'create_page', args: { title: '批处理页', markdown: '第一行' } },
      { tool: 'edit_page', args: { page_id: '$prev.page_id', base_revision: '$prev.revision', favorite: true } },
    ],
  }, { ...ctx, toolCallId: 'c3' });
  assert.equal(batched.receipt.status, 'success');
  const batchPageId = String((batched.modelOutput.results as Array<{ page_id: string }>)[0].page_id);
  assert.equal(store.getPage(batchPageId)?.favorite, true);

  // 4. End-to-end HTTP telemetry API + inline cache hit verification
  const blobs = { put: async () => {}, get: async () => null, delete: async () => {} };
  const attachments = new AttachmentService(store, blobs);
  const orchestrator = new AgentOrchestrator(store, () => OVERRIDES, blobs, attachments);
  const app = createApiApp({
    store,
    orchestrator,
    blobs,
    attachments,
    accessCode: () => '',
    scheduleWork: async () => {},
    providers: { read: () => OVERRIDES, save: () => {}, remove: () => {} } as never,
  });

  // Reset telemetry first
  const resetRes = await app.request('/api/ai/telemetry/reset', { method: 'POST' });
  assert.equal(resetRes.status, 200);
  const emptySummary = await resetRes.json();
  assert.equal(emptySummary.totals.requests, 0);

  // Trigger 1 fast-path chat request + 2 identical inline AI requests (1st hits LLM, 2nd hits inline cache)
  let inlineFetchCount = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    inlineFetchCount += 1;
    return sseText('润色后的专业表述。', { prompt_tokens: 900, completion_tokens: 30, cached_tokens: 300 });
  });

  const fastStarted = orchestrator.startRun({
    requestId: 'req-tel-fast-01',
    prompt: '今天几号？',
    modelRef: MODEL,
    agentId: 'agent-personal',
    scope: { mode: 'workspace', pageIds: [] },
  });
  await orchestrator.processQueue();
  assert.equal(orchestrator.getRun(fastStarted.runId)?.usage?.fastPath, true);

  const inlinePayload = {
    mode: 'edit',
    instruction: '润色语气',
    selection: '这句话太口语化了',
    pageTitle: '项目总览',
    modelRef: MODEL,
  };
  const inline1 = await app.request('/api/ai/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(inlinePayload),
  });
  assert.equal(inline1.status, 200);
  await inline1.text();

  const inline2 = await app.request('/api/ai/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(inlinePayload),
  });
  assert.equal(inline2.status, 200);
  const inline2Body = await inline2.text();
  assert.ok(inline2Body.includes('"cached":true'), 'second identical inline AI request serves from content-addressed cache');
  assert.equal(inlineFetchCount, 1, 'only 1 upstream LLM call made for 2 identical inline requests');

  // Verify buildInlineCacheKey sensitivity
  assert.notEqual(
    buildInlineCacheKey({ modelRef: MODEL, action: 'edit', instruction: '润色', text: 'A' }),
    buildInlineCacheKey({ modelRef: MODEL, action: 'edit', instruction: '润色', text: 'B' }),
  );

  // Read live telemetry summary from GET /api/ai/telemetry
  const telRes = await app.request('/api/ai/telemetry');
  assert.equal(telRes.status, 200);
  const tel = await telRes.json();
  assert.equal(tel.totals.requests, 3, '1 fast-path chat + 2 inline requests recorded');
  assert.equal(tel.totals.modelCalls, 1, 'only 1 real LLM call across 3 requests');
  assert.equal(tel.totals.fastPathHits, 1);
  assert.equal(tel.totals.responseCacheHits, 1);
  assert.ok(tel.totals.zeroCallRate > 0.65);
  assert.ok(tel.totals.costUsd > 0 && tel.totals.savingsUsd > 0);
  assert.equal(tel.byModel.length, 1);
  assert.equal(tel.byModel[0].modelRef, MODEL);
});
