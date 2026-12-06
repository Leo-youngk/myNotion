import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, options, unicodeText, chunks } from '../../tests/property';
import { SseDataDecoder } from './sse';
import { splitMarkdownBlocks, StreamingMarkdownBlocks } from './markdownBlocks';
import { StreamTextPresenter } from './streamPresentation';
import { mergeThreadMessages } from './workspaceCache';
import { mergePageContent, diffPageBlocks, type PageContent } from './pageMerge';
import { normalizeSearchText, splitHighlightSegments, wouldCreateCycle, sanitizeHref } from './workspaceLogic';
import { parseUiSpec, uiSpecsInMessage } from './generatedUi';
import { computeDockBottomPx, computeSafeAreaInsets } from './viewport';
import { markdownToInline, inlineToMarkdown } from '../editor/convert';
import { buildModelIndex, filterModelGroups, visibleModels } from './modelGroups';
import { reasoningProfile, supportsReasoningEffort } from './modelReasoning';
import type { ChatMessage, ProviderMetadata } from '../types/workspace';

const sizes = fc.array(fc.integer({ min: 1, max: 32 }), { maxLength: 100 });

test('P01 SSE data survives every UTF-8 byte boundary, newline convention, repeated id and EOF framing', () => {
  fc.assert(fc.property(fc.array(unicodeText, { minLength: 1, maxLength: 8 }), sizes, fc.constantFrom('\n', '\r\n', '\r'), fc.boolean(), (values, cuts, nl, eof) => {
    const wire = values.map(v => 'id: same' + nl + 'data: ' + JSON.stringify({ v }) + nl + nl).join('');
    const bytes = new TextEncoder().encode(eof ? wire.slice(0, -nl.length * 2) : wire);
    const decoder = new TextDecoder('utf-8', { fatal: true }); const frames = new SseDataDecoder(); const actual: string[] = [];
    for (const part of chunks([...bytes], cuts)) actual.push(...frames.push(decoder.decode(new Uint8Array(part), { stream: true })));
    actual.push(...frames.push(decoder.decode(), true));
    assert.deepEqual(actual.map(s => JSON.parse(s).v), values);
  }), options);
});
test('P02 SSE limit includes accumulated data lines, not just the unfinished line', () => {
  fc.assert(fc.property(fc.integer({ min: 8, max: 100 }), n => {
    const parser = new SseDataDecoder(n);
    assert.throws(() => { for (let i = 0; i <= n; i++) parser.push('data: x\n'); }, /事件过大/);
  }), options);
});

test('P03 Markdown chunking agrees with known top-level blocks and keeps fenced/math blank lines', () => {
  const block = fc.constantFrom('中文段落', '- 任务甲\n- 任务乙', '````markdown\n```ts\n\nconst n = 1\n```\n````', '$$\na = b\n\nc = d\n$$', '> 引用\n> 正文');
  fc.assert(fc.property(fc.array(block, { maxLength: 10 }), sizes, (blocks, cuts) => {
    const source = blocks.join('\n\n'); assert.deepEqual(splitMarkdownBlocks(source), blocks);
    const scanner = new StreamingMarkdownBlocks(); let text = '';
    for (const part of chunks([...source], cuts)) { text += part.join(''); assert.deepEqual(scanner.update(text), splitMarkdownBlocks(text)); }
    assert.deepEqual(scanner.update(source), blocks);
    assert.deepEqual(scanner.update('替换后的正文'), ['替换后的正文']);
  }), options);
});
test('P04 Blank prefixes never become content blocks', () => {
  fc.assert(fc.property(fc.array(fc.constantFrom(' ', '\t', '\n', '\r\n'), { maxLength: 30 }), parts => {
    assert.deepEqual(splitMarkdownBlocks(parts.join('')), []);
    assert.deepEqual(splitMarkdownBlocks(parts.join('') + '\n正文'), ['正文']);
  }), options);
});
test('P05 visible streaming text stays an authoritative prefix and catches up within its reveal budget', () => {
  fc.assert(fc.property(fc.array(unicodeText, { minLength: 1, maxLength: 20 }), parts => {
    const presenter = new StreamTextPresenter(); let source = ''; let time = 0;
    for (const part of parts) { source += part; presenter.update(source, true, time); const before = presenter.text; presenter.advance(time + 16); assert.ok(source.startsWith(presenter.text)); assert.ok(presenter.text.startsWith(before)); time += 20; }
    presenter.advance(time + 200); assert.equal(presenter.text, source);
    presenter.update('替换', false, time + 201); assert.equal(presenter.text, '替换');
  }), options);
});
test('P06 stale message hydration cannot resurrect a saved UI card after undo', () => {
  fc.assert(fc.property(unicodeText, text => {
    const base: ChatMessage = { id: 'm', threadId: 't', role: 'assistant', status: 'complete', content: text, createdAt: '2026-12-06' };
    const saved = { opId: 'save', toolName: 'create_page', status: 'success' as const, uiCardId: 'card', summary: '保存' };
    const undone = { opId: 'undo', toolName: 'undo_operation', status: 'cancelled' as const, uiCardId: 'card', summary: '撤销' };
    for (const [local, incoming] of [[saved, undone], [undone, saved]]) {
      const merged = mergeThreadMessages([{ ...base, toolReceipts: [local] }], [{ ...base, toolReceipts: [incoming] }]);
      assert.deepEqual(merged[0].toolReceipts, [undone]);
      assert.deepEqual(mergeThreadMessages([], [{ ...base, toolReceipts: [local, incoming] }])[0].toolReceipts, [undone]);
    }
  }), options);
});
test('P07 message refresh never truncates received text or regresses a terminal status', () => {
  fc.assert(fc.property(unicodeText, unicodeText, (head, tail) => {
    const base: ChatMessage = { id: 'm', threadId: 't', role: 'assistant', status: 'complete', content: head + tail, createdAt: '2026-12-06' };
    const merged = mergeThreadMessages([base], [{ ...base, status: 'streaming', content: head }]);
    assert.equal(merged[0].content, head + tail); assert.equal(merged[0].status, 'complete');
    assert.deepEqual(mergeThreadMessages(merged, merged), merged);
  }), options);
});
test('P08 three-way editing preserves disjoint changes and rejects conflicting writes', () => {
  fc.assert(fc.property(unicodeText, unicodeText, (a, b) => {
    const base: PageContent = { title: '标题', blocks: [{ id: 'a', parentBlockId: null, type: 'paragraph', content: '', props: {} }, { id: 'b', parentBlockId: null, type: 'paragraph', content: '', props: {} }] };
    const local = structuredClone(base); local.blocks[0].content = a;
    const remote = structuredClone(base); remote.blocks[1].content = b;
    const merged = mergePageContent(base, local, remote)!; assert.ok(merged); assert.equal(merged.blocks[0].content, a); assert.equal(merged.blocks[1].content, b);
    assert.deepEqual(diffPageBlocks(base.blocks, base.blocks), []);
    if (a && b && a !== b) { remote.blocks[0].content = b; assert.equal(mergePageContent(base, local, remote), null); }
  }), options);
});
test('P09 search normalization is idempotent and highlighting preserves original Unicode exactly', () => {
  fc.assert(fc.property(unicodeText, fc.constantFrom('中', 'é', '😀', '１', '*', ''), (text, query) => {
    assert.equal(normalizeSearchText(normalizeSearchText(text)), normalizeSearchText(text));
    assert.equal(splitHighlightSegments(text, query).map(p => p.text).join(''), text);
  }), options);
});
test('P10 page ancestry rejects precisely the ancestors that reach the moved page', () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 50 }), fc.nat(), (n, value) => {
    const pages = Array.from({ length: n }, (_, i) => ({ id: 'p' + i, parentId: i ? 'p' + (i - 1) : null }));
    const moved = value % n;
    for (let parent = 0; parent < n; parent++) assert.equal(wouldCreateCycle(pages, 'p' + moved, 'p' + parent), parent >= moved);
  }), options);
});
test('P11 inline serialization round trips arbitrary literal Unicode and Markdown metacharacters', () => {
  fc.assert(fc.property(unicodeText, text => {
    const encoded = inlineToMarkdown([{ type: 'text', text, styles: {} }]);
    assert.equal(markdownToInline(encoded).map(i => i.type === 'text' ? i.text : '').join(''), text);
  }), options);
});
test('P12 UI schemas reject unknown executable components and incomplete fences never authorize actions', () => {
  fc.assert(fc.property(unicodeText, fc.integer({ min: 0, max: 100 }), (text, value) => {
    const spec = { v: 1, id: 'plan', type: 'plan', title: '计划', items: [{ id: 't', text: text.trim() || '任务' }] };
    const json = JSON.stringify(spec); assert.ok(parseUiSpec(json)); assert.equal(parseUiSpec(JSON.stringify({ ...spec, type: 'script', src: text })), null);
    const prefix = '```mynotion-ui\n' + json.slice(0, value % json.length); assert.deepEqual(uiSpecsInMessage(prefix), []);
  }), options);
});
test('P13 unsafe URL protocols never become clickable links', () => {
  fc.assert(fc.property(fc.constantFrom('javascript:', 'data:', 'vbscript:', 'file:'), unicodeText, (scheme, text) => assert.equal(sanitizeHref(scheme + text), null)), options);
});
test('P14 native safe areas never shrink supplied insets; keyboard docking remains finite', () => {
  fc.assert(fc.property(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 60 }), fc.boolean(), (top, bottom, keyboard) => {
    const area = computeSafeAreaInsets({ ua: 'iPhone', maxTouchPoints: 5, screenWidth: 393, screenHeight: 852, standalone: true, portrait: true, envTop: top, envBottom: bottom });
    assert.ok(area.effectiveSafeTop >= top && area.effectiveSafeBottom >= bottom);
    assert.ok(Number.isFinite(computeDockBottomPx(bottom, keyboard)));
  }), options);
});
test('P15 model groups never duplicate a model and keep a selected model visible', () => {
  fc.assert(fc.property(fc.array(fc.integer({ min: 0, max: 20 }), { maxLength: 40 }), ids => {
    const provider = { id: 'fixture', name: '服务', configured: true, protocol: 'openai_compatible', models: ids.map(i => ({ id: 'm' + i, modelName: 'model' + i, label: '模型' + i, providerId: 'fixture' })) } as ProviderMetadata;
    const groups = filterModelGroups(buildModelIndex([provider]), ''); const models = groups.flatMap(g => g.models);
    assert.equal(new Set(models.map(m => m.id)).size, models.length);
    if (models.length) assert.equal(visibleModels(models, models.at(-1)!.id, 1).models[0].id, models.at(-1)!.id);
  }), options);
});
test('P16 reasoning menus contain only efforts accepted by their protocol', () => {
  fc.assert(fc.property(fc.constantFrom('gemini-4-neon', 'gemini-2.5-pro', 'gpt-6', 'deepseek-v4', 'claude-opus-5', 'unknown'), fc.constantFrom('gemini', 'openai', 'openai_compatible', 'anthropic'), (model, protocol) => {
    const profile = reasoningProfile(model, protocol); assert.equal(new Set(profile.levels).size, profile.levels.length);
    for (const effort of profile.levels) assert.equal(supportsReasoningEffort(model, protocol, effort), true);
    assert.equal(supportsReasoningEffort(model, protocol, 'auto'), true);
  }), options);
});

test('P25 speculative reads coalesce and logout invalidation prevents stale commits for arbitrary completion order', async () => {
  const { SharedRead } = await import('./sharedRead');
  await fc.assert(fc.asyncProperty(fc.boolean(), unicodeText, async (oldFirst, value) => {
    const reads = new SharedRead<string>(); let old!: (v: string) => void; let fresh!: (v: string) => void; const committed: string[] = [];
    const first = reads.run('key', () => new Promise<string>(resolve => { old = resolve; }), v => { committed.push('old'); return v; });
    await Promise.resolve(); reads.clear();
    const rejected = assert.rejects(first, /失效/);
    const next = reads.run('key', () => new Promise<string>(resolve => { fresh = resolve; }), v => { committed.push('new'); return v; });
    assert.equal(reads.run('key', async () => 'duplicate', v => v), next); await Promise.resolve();
    if (oldFirst) { old(value); fresh(value); } else { fresh(value); old(value); }
    await rejected; assert.equal(await next, value); assert.deepEqual(committed, ['new']);
  }), options);
});
test('P26 burst refreshes always observe a mutation arriving during the first refresh', async () => {
  const { CoalescedTask } = await import('./coalescedTask');
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 30 }), async n => {
    const queue = new CoalescedTask(); let release!: () => void; let calls = 0;
    const task = async () => { calls++; if (calls === 1) await new Promise<void>(r => { release = r; }); };
    const first = queue.run(task); await Promise.resolve();
    for (let i = 0; i < n; i++) assert.equal(queue.run(task), first);
    release(); await first; assert.equal(calls, 2);
  }), options);
});
test('P27 every vector icon chosen by AI remains a valid user-selectable icon', async () => {
  const { PAGE_SYMBOLS, parsePageSymbol, formatPageSymbol } = await import('./pageSymbols');
  fc.assert(fc.property(fc.constantFrom(...PAGE_SYMBOLS.map(s => s.id)), id => {
    assert.equal(parsePageSymbol(formatPageSymbol(id))?.id, id);
  }), options);
});
