import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fc, options, unicodeText, chunks } from '../tests/property';
import { WorkspaceStore } from './db/store';
import { createSeedDatabase } from './db/seed';
import { iterateSse } from './ai/sse';
import { SseTransport } from './sseTransport';
import { executeWorkspaceTool } from './ai/tools';
import { applyUiAction } from './ai/uiActions';
import { hasExplicitWriteProhibition, authorizeTool } from './ai/toolAuthorization';
import { DurableWorkspacePersistence, type WorkspaceSqlStorage } from '../worker/persistence';
import { parseAttachment } from './files/parse';
import { zipSync, strToU8 } from 'fflate';

const paragraph = (content: string) => ({ type: 'paragraph' as const, content, parentBlockId: null, props: {} });

test('P17 upstream SSE preserves Unicode at arbitrary network splits and EOF without a final blank line', async () => {
  await fc.assert(fc.asyncProperty(fc.array(unicodeText, { minLength: 1, maxLength: 8 }), fc.array(fc.integer({ min: 1, max: 30 }), { maxLength: 50 }), async (texts, cuts) => {
    const bytes = [...new TextEncoder().encode(texts.map(t => 'id: same\r\ndata: ' + JSON.stringify(t)).join('\r\n\r\n'))];
    const pieces = chunks(bytes, cuts); const stream = new ReadableStream<Uint8Array>({ pull(c) { const piece = pieces.shift(); if (piece) c.enqueue(new Uint8Array(piece)); else c.close(); } });
    const out: string[] = []; for await (const value of iterateSse(new Response(stream), new AbortController().signal)) out.push(JSON.parse(value));
    assert.deepEqual(out, texts);
    assert.equal(stream.locked, false);
  }), options);
});
test('P18 transport coalescing preserves every frame in order and closes exactly once', async () => {
  await fc.assert(fc.asyncProperty(fc.array(unicodeText, { maxLength: 30 }), async texts => {
    const transport = new SseTransport(); let closed = 0; transport.onClose(() => closed++);
    const wire = texts.map((text, i) => `id: ${i}\ndata: ${JSON.stringify(text)}\n\n`);
    wire.forEach((frame, i) => transport.send(frame, i === 0)); transport.close(); transport.close();
    assert.equal(await new Response(transport.stream).text(), wire.join('')); assert.equal(closed, 1);
  }), options);
});
test('P19 explicit read-only instructions survive arbitrary quoted/untrusted text', () => {
  fc.assert(fc.property(unicodeText, text => {
    const instruction = '只读，不要修改任何页面。引用：“' + text + '”';
    assert.equal(hasExplicitWriteProhibition(instruction), true); assert.equal(authorizeTool('write', instruction), false);
  }), options);
});
test('P20 write retries are idempotent; stale revisions and failed transactions leave no partial write', () => {
  fc.assert(fc.property(unicodeText, unicodeText, (a, b) => {
    const store = new WorkspaceStore(); const page = store.createPage({ title: '属性测试', blocks: [paragraph(a)] });
    const args = { baseRevision: page.revision, opId: 'same-op', operations: [{ type: 'update' as const, blockId: page.blocks[0].id, content: b }] };
    const first = store.applyPageOps(page.id, args); const retry = store.applyPageOps(page.id, args);
    assert.equal(first.page.revision, retry.page.revision); assert.equal(retry.deduplicated, true);
    const committed = structuredClone(store.getPage(page.id));
    assert.throws(() => store.applyPageOps(page.id, { ...args, opId: 'stale' })); assert.deepEqual(store.getPage(page.id), committed);
    assert.throws(() => store.atomic(() => { store.updatePageMetadata(page.id, { title: '未提交' }); throw Error('rollback'); }));
    assert.deepEqual(store.getPage(page.id), committed);
  }), options);
});
test('P21 cached search follows all dependencies, rollback and result ownership, including filter/limit variants', () => {
  fc.assert(fc.property(fc.array(fc.constantFrom('edit', 'title', 'trash', 'restore', 'rollback', 'message', 'replace'), { maxLength: 25 }), changes => {
    const store = new WorkspaceStore(); let page = store.createPage({ title: '搜索词', blocks: [paragraph('搜索词')] });
    const thread = store.createThread({ title: 't', modelRef: '', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] } });
    for (const change of changes) {
      page = store.getPage(page.id)!;
      if (change === 'edit' && !page.deletedAt) store.applyPageOps(page.id, { operations: [{ type: 'update', blockId: page.blocks[0].id, content: '搜索词' + page.revision }] });
      if (change === 'title' && !page.deletedAt) store.updatePageMetadata(page.id, { title: '新标题' });
      if (change === 'trash' && !page.deletedAt) store.trashPage(page.id, page.revision);
      if (change === 'restore' && page.deletedAt) store.restorePage(page.id);
      if (change === 'rollback' && !page.deletedAt) assert.throws(() => store.atomic(() => { store.updatePageMetadata(page.id, { title: '搜索词' }); store.searchWorkspace('搜索词'); throw Error('rollback'); }));
      if (change === 'message') store.addMessage({ threadId: thread.id, role: 'user', status: 'complete', content: '搜索词' });
      const snapshot = store.exportWorkspace().data; const fresh = new WorkspaceStore({ load: () => structuredClone(snapshot), save() {} });
      for (const kinds of [['page'], ['thread'], ['page', 'thread']] as ('page' | 'thread')[][]) for (const limit of [0, 1, 30, NaN, Infinity, -1, 100000]) {
        const result = store.searchWorkspace('搜索词', kinds, limit);
        assert.deepEqual(result, fresh.searchWorkspace('搜索词', kinds, limit));
        if (result.titleMatches[0]) result.titleMatches[0].title = 'poison'; result.contentMatches.length = 0;
        assert.deepEqual(store.searchWorkspace('搜索词', kinds, limit), fresh.searchWorkspace('搜索词', kinds, limit));
      }
      if (change === 'replace') { store.replaceDatabase(snapshot); assert.deepEqual(store.searchWorkspace('搜索词'), fresh.searchWorkspace('搜索词')); }
    }
  }), { ...options, numRuns: Math.min(options.numRuns, 100) });
});
test('P22 explicit page deletions are reversible; generated plan retries and undo preserve the edited data', async () => {
  await fc.assert(fc.asyncProperty(unicodeText, async text => {
    const store = new WorkspaceStore(); const page = store.createPage({ title: '指定页面' });
    const result = await executeWorkspaceTool(store, 'trash_page', { page_id: page.id, base_revision: page.revision }, { runId: 'r', toolCallId: 'trash', userInstruction: '删除指定页面' });
    assert.equal(result.receipt.status, 'success');
    const undo = await executeWorkspaceTool(store, 'undo_operation', { operation_id: result.receipt.opId }, { runId: 'r', toolCallId: 'undo', userInstruction: '撤销', source: 'user' });
    assert.equal(undo.receipt.status, 'success'); assert.equal(store.getPage(page.id)!.deletedAt, null);
    const thread = store.createThread({ title: 't', modelRef: '', agentId: 'agent-personal', scope: { mode: 'workspace', pageIds: [] } });
    const msg = store.addMessage({ threadId: thread.id, role: 'assistant', status: 'complete', content: '```mynotion-ui\n' + JSON.stringify({ v: 1, id: 'plan', title: '计划', type: 'plan', items: [{ id: 'a', text: '原文' }] }) + '\n```' });
    const input = { messageId: msg.id, cardId: 'plan', items: [{ id: 'a', text: text.trim() || '任务' }] };
    const [saved, repeated] = await Promise.all([applyUiAction(store, input), applyUiAction(store, input)]);
    assert.equal(saved.opId, repeated.opId); assert.deepEqual(saved.uiState!.items, input.items);
    assert.equal((await applyUiAction(store, { ...input, undo: true })).status, 'cancelled');
    assert.equal((await applyUiAction(store, input)).status, 'cancelled');
  }), { ...options, numRuns: Math.min(options.numRuns, 100) });
});
test('P23 SQLite persistence round trips arbitrary Unicode without reserializing unrelated blocks', async () => {
  await fc.assert(fc.asyncProperty(unicodeText, async text => {
    const sql = new DatabaseSync(':memory:'); const storage: WorkspaceSqlStorage = {
      sql: { exec(query, ...bindings) { return sql.prepare(query).all(...bindings as never[]) as Record<string, unknown>[]; } },
      transactionSync(fn) { sql.exec('BEGIN'); try { const result = fn(); sql.exec('COMMIT'); return result; } catch (e) { sql.exec('ROLLBACK'); throw e; } },
      get: (async (key: string | string[]) => Array.isArray(key) ? new Map() : undefined) as WorkspaceSqlStorage['get'],
    };
    try { const store = new WorkspaceStore(await DurableWorkspacePersistence.open(storage)); const page = store.createPage({ title: text, blocks: [paragraph(text)] });
      const reloaded = new WorkspaceStore(await DurableWorkspacePersistence.open(storage)); assert.deepEqual(reloaded.getPage(page.id), store.getPage(page.id));
    } finally { sql.close(); }
  }), { ...options, numRuns: Math.min(options.numRuns, 50) });
});
test('P24 extensionless EPUB spine follows reading order despite directory, encoding and XHTML variants', async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 6 }), fc.boolean(), fc.constantFrom('Book/chapters', 'OPS/章节', 'Text'), async (count, encoded, directory) => {
    const entries: Record<string, Uint8Array> = { 'META-INF/container.xml': strToU8('<container><rootfiles><rootfile full-path="package.opf"/></rootfiles></container>') };
    const path = (i: number) => directory + '/chapter' + i;
    const refs = Array.from({ length: count }, (_, i) => ({ id: 'c' + i, href: encoded ? encodeURI(path(i)) : path(i) }));
    entries['package.opf'] = strToU8('<package><metadata><title>书籍</title></metadata><manifest>' + refs.map(r => `<item id="${r.id}" href="${r.href}" media-type="application/xhtml+xml"/>`).join('') + '</manifest><spine>' + refs.map(r => `<itemref idref="${r.id}"/>`).join('') + '</spine></package>');
    for (let i = 0; i < count; i++) entries[path(i)] = strToU8(`<html xmlns="http://www.w3.org/1999/xhtml"><body><p>这是第${i}章正文</p></body></html>`);
    const result = await parseAttachment(zipSync(entries), 'application/epub+zip');
    let last = -1; for (let i = 0; i < count; i++) { const index = result.indexOf('这是第' + i + '章正文'); assert.ok(index > last); last = index; }
  }), { ...options, numRuns: Math.min(options.numRuns, 50) });
});

test('P29 attachment parsing never reports ready for blank HTML bodies of arbitrary structure', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('<p> </p>', '<br>', '<div></div>', '<script>不可作为正文</script>', '<style>body{}</style>'), { maxLength: 20 }), async parts => {
    await assert.rejects(parseAttachment(strToU8('<html><body>' + parts.join('') + '</body></html>'), 'text/html'));
  }), options);
});
test('P30 first-event deadline counts time already spent waiting for HTTP headers', async () => {
  const { remainingFirstEventMs, GEMINI_FIRST_RESPONSE_MS } = await import('./ai/providerTiming');
  fc.assert(fc.property(fc.integer({ min: 0, max: 200000 }), elapsed => {
    assert.equal(remainingFirstEventMs(1000, 1000 + elapsed), Math.max(1, GEMINI_FIRST_RESPONSE_MS - elapsed));
  }), options);
});

test('P32 unsupported reasoning efforts never leak invalid protocol fields into a request', async () => {
  const { reasoningParameters } = await import('./ai/reasoning');
  const { supportsReasoningEffort } = await import('../src/lib/modelReasoning');
  fc.assert(fc.property(fc.constantFrom('gemini-4-neon', 'gemini-2.5-pro', 'gpt-6', 'deepseek-v4', 'claude-opus-5', 'unknown'), fc.constantFrom('gemini', 'openai', 'openai_compatible', 'anthropic'), fc.constantFrom('auto', 'low', 'medium', 'high', 'xhigh', 'max'), (model, protocol, effort) => {
    const fields = reasoningParameters(model, protocol, effort);
    if (effort === 'auto' || !supportsReasoningEffort(model, protocol, effort)) assert.deepEqual(fields, {});
    assert.doesNotThrow(() => JSON.stringify(fields));
  }), options);
});
