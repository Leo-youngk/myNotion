/**
 * Real upgrade check in workerd: the previous release writes a workspace into persisted Durable Object storage,
 * then this release boots on the same storage. Everything a user had must still be there, polling clients must keep
 * their event cursor, and new writes must survive another restart.
 *
 *   node --import tsx scripts/smoke-upgrade.ts <previous-bundle-root> <current-bundle-root>
 *
 * Each root contains backend-worker-bundle/ and parser-worker-bundle/ (wrangler deploy --dry-run --outdir output).
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const [previousRoot, currentRoot] = process.argv.slice(2).map((path) => resolve(path));
if (!previousRoot || !currentRoot) throw new Error('usage: smoke-upgrade.ts <previous-bundle-root> <current-bundle-root>');
const persist = mkdtempSync(join(tmpdir(), 'mynotion-upgrade-'));

const fixtureModel = `export default { async fetch(request) {
  const body = await request.json();
  const prompt = body.messages.findLast((m) => m.role === 'user')?.content || '';
  const text = typeof prompt === 'string' && prompt.includes('[Q2]') ? '升级后的回答' : '升级前的回答：保留这段文字';
  return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\\n\\ndata: ' + JSON.stringify({ choices: [{ finish_reason: 'stop' }] }) + '\\n\\ndata: [DONE]\\n\\n', { headers: { 'Content-Type': 'text/event-stream' } });
} };`;

async function boot(root: string, existingCookie?: string) {
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      cf: false,
      rootPath: root,
      workers: [
        { name: 'mynotion', modules: true, modulesRoot: root + '/backend-worker-bundle', scriptPath: root + '/backend-worker-bundle/index.js',
          compatibilityDate: '2026-10-15', compatibilityFlags: ['nodejs_compat'],
          durableObjects: { WORKSPACE: { className: 'WorkspaceDO', useSQLite: true } },
          serviceBindings: { PARSER: 'mynotion-parser', ASSETS: 'fixture-model' },
          outboundService: 'fixture-model',
          bindings: { ACCESS_CODE: 'upgrade-access', OPENCODE_GO_API_KEY: 'fixture-key', OPENCODE_GO_BASE_URL: 'https://fixture-provider.test/v1' } },
        { name: 'mynotion-parser', modules: true, modulesRoot: root + '/parser-worker-bundle', scriptPath: root + '/parser-worker-bundle/parser.js', compatibilityDate: '2026-10-15', compatibilityFlags: ['nodejs_compat'] },
        { name: 'fixture-model', modules: true, script: fixtureModel, compatibilityDate: '2026-10-15' },
      ],
    }),
    resourcePersistencePath: persist,
  } as ConstructorParameters<typeof Miniflare>[0]);
  await mf.ready;
  const worker = await mf.getWorker('mynotion');
  let cookie = '';
  const call = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') => {
    for (let attempt = 0; attempt < 60; attempt++) {
      const response = await worker.fetch('https://local.test' + path, {
        method, headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-MyNotion-Icons': 'symbol-v1' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      // A large v1 workspace migrates in slices; the client simply retries 503 "migrating".
      if (response.status === 503 && (await response.clone().json().catch(() => ({})) as { migrating?: boolean }).migrating) { await new Promise((r) => setTimeout(r, 200)); continue; }
      return response;
    }
    throw new Error('workspace stayed in migration');
  };
  if (existingCookie) {
    // An installed iPhone keeps the cookie it got from the previous release; it must stay signed in.
    cookie = existingCookie;
    const first = await call('/api/bootstrap');
    assert.equal(first.status, 200, 'a device signed in before the upgrade stays signed in');
    const exchanged = first.headers.get('Set-Cookie')?.split(';')[0];
    if (exchanged) cookie = exchanged;
  } else {
    const login = await call('/api/auth/login', { code: 'upgrade-access' });
    assert.equal(login.status, 200, await login.clone().text());
    cookie = login.headers.get('Set-Cookie')!.split(';')[0];
  }
  const json = async <T = any>(path: string, body?: unknown, method?: string) => {
    const response = await call(path, body, method);
    assert.ok(response.ok, path + ' -> ' + response.status + ' ' + await response.clone().text());
    return response.json() as Promise<T>;
  };
  return { mf, call, json, cookie: () => cookie };
}

const paragraph = (content: string) => ({ type: 'paragraph', content, parentBlockId: null, props: {} });

try {
  // ---- previous release writes a workspace ----
  const before = await boot(previousRoot);
  const parent = await before.json('/api/pages', { title: '升级前的父页面', blocks: [paragraph('第一段 upgrade-marker'), { type: 'todo', content: '待办', parentBlockId: null, props: { checked: true } }, paragraph('第三段')] });
  const child = await before.json('/api/pages', { title: '子页面', parentId: parent.id, blocks: [paragraph(`引用 [[${parent.id}|父页面]]`)] });
  let current = await before.json('/api/pages/' + parent.id);
  for (let i = 0; i < 5; i++) {
    current = (await before.json('/api/pages/' + parent.id + '/ops', { baseRevision: current.revision, opId: 'before-edit-' + i, operations: [{ type: 'update', blockId: current.blocks[2].id, content: '第三段 修改' + i }] })).page;
  }
  const trashed = await before.json('/api/pages', { title: '要删除的页面' });
  await before.json('/api/pages/' + trashed.id + '/trash', {});
  const run = await before.json('/api/ai/runs', { requestId: 'upgrade-run-1', prompt: '升级前的问题', modelRef: 'opencode_go:deepseek-v4.1-flash', scope: { mode: 'workspace', pageIds: [] } });
  const events = await (await before.call('/api/ai/runs/' + run.runId + '/events')).text();
  assert.ok(events.includes('升级前的回答'), events.slice(0, 500));
  const attachment = await before.json('/api/attachments', { fileName: '书.txt', mimeType: 'text/plain', base64Data: Buffer.from('附件全文：升级前').toString('base64') });
  for (let i = 0; i < 100 && (await before.json('/api/attachments/' + attachment.id + '/status')).parseStatus !== 'ready'; i++) await new Promise((r) => setTimeout(r, 30));
  await before.json('/api/settings', { theme: 'dark' }, 'PATCH');
  const snapshot = {
    bootstrap: await before.json('/api/bootstrap'),
    parent: await before.json('/api/pages/' + parent.id),
    child: await before.json('/api/pages/' + child.id),
    thread: await before.json('/api/threads/' + run.threadId),
    revisions: (await before.json('/api/pages/' + parent.id + '/revisions')).revisions as { newRevision: number }[],
  };
  const cursor = snapshot.bootstrap.eventCursor as number;
  const previousCookie = before.cookie();
  await before.mf.dispose();

  // ---- this release boots on the same storage, with the cookie the device already has ----
  const after = await boot(currentRoot, previousCookie);
  const bootstrap = await after.json('/api/bootstrap');
  const pick = (b: any) => ({
    theme: b.theme,
    pages: b.pages.map((p: any) => [p.id, p.title, p.parentId, p.revision, p.icon]).sort(),
    trashed: b.trashedPages.map((p: any) => [p.id, p.title]).sort(),
    threads: b.threads.map((t: any) => [t.id, t.title]).sort(),
    agents: b.agents.map((a: any) => a.id),
  });
  assert.deepEqual(pick(bootstrap), pick(snapshot.bootstrap), 'bootstrap survives the upgrade');
  const pageShape = (p: any) => ({ title: p.title, revision: p.revision, blocks: p.blocks.map((b: any) => [b.id, b.type, b.content, JSON.stringify(b.props), b.orderKey]), children: p.children.map((c: any) => c.id), backlinks: p.backlinks.map((l: any) => l.pageId) });
  assert.deepEqual(pageShape(await after.json('/api/pages/' + parent.id)), pageShape(snapshot.parent), 'page content, order, children and backlinks survive');
  assert.deepEqual(pageShape(await after.json('/api/pages/' + child.id)), pageShape(snapshot.child));
  const thread = await after.json('/api/threads/' + run.threadId);
  assert.deepEqual(thread.messages.map((m: any) => [m.id, m.role, m.content]), snapshot.thread.messages.map((m: any) => [m.id, m.role, m.content]), 'chat history survives');
  const revisions = (await after.json('/api/pages/' + parent.id + '/revisions')).revisions as { newRevision: number }[];
  assert.deepEqual(revisions.map((r) => r.newRevision), snapshot.revisions.map((r) => r.newRevision), 'page history survives');
  const search = await after.json('/api/search?q=' + encodeURIComponent('upgrade-marker'));
  assert.equal(search.contentMatches[0]?.id, parent.id, 'search finds migrated content');
  const shortSearch = await after.json('/api/search?q=' + encodeURIComponent('一段'));
  assert.equal(shortSearch.contentMatches[0]?.id, parent.id, 'two-character Chinese search finds migrated content');
  const blob = await after.call('/api/attachments/' + attachment.id);
  assert.equal(Buffer.from(await blob.arrayBuffer()).toString(), '附件全文：升级前', 'attachment bytes survive');
  const poll = await after.json('/api/workspace/events?after=' + cursor);
  assert.equal(poll.reset, false, 'a client polling from before the upgrade keeps its cursor');
  // Writes after the upgrade, then another restart.
  const latest = await after.json('/api/pages/' + parent.id);
  const saved = await after.json('/api/pages/' + parent.id + '/ops', { baseRevision: latest.revision, opId: 'after-edit', operations: [{ type: 'insert', afterBlockId: latest.blocks[0].id, block: paragraph('升级后插入') }] });
  assert.equal(saved.page.blocks[1].content, '升级后插入');
  // Sub-page links and moves use JSON queries on stored blocks; exercise them on real Durable Object SQLite.
  const newChild = await after.json('/api/pages', { title: '升级后的子页面', parentId: parent.id });
  let withLink = await after.json('/api/pages/' + parent.id);
  assert.ok(withLink.blocks.some((b: any) => b.type === 'subpage' && b.props.targetPageId === newChild.id), 'creating a child adds its link block');
  await after.json('/api/pages/' + newChild.id, { parentId: null }, 'PATCH');
  withLink = await after.json('/api/pages/' + parent.id);
  assert.ok(!withLink.blocks.some((b: any) => b.type === 'subpage' && b.props.targetPageId === newChild.id), 'moving a child away removes its link block');
  const followUp = await after.json('/api/ai/runs', { requestId: 'upgrade-run-2', threadId: run.threadId, prompt: '升级后的问题 [Q2]', modelRef: 'opencode_go:deepseek-v4.1-flash', scope: { mode: 'workspace', pageIds: [] } });
  assert.ok((await (await after.call('/api/ai/runs/' + followUp.runId + '/events')).text()).includes('升级后的回答'));
  await after.mf.dispose();
  const again = await boot(currentRoot);
  assert.equal((await again.json('/api/pages/' + parent.id)).blocks[1].content, '升级后插入', 'post-upgrade writes survive a restart');
  assert.equal((await again.json('/api/threads/' + run.threadId)).messages.length, snapshot.thread.messages.length + 2);
  const referenceProject = await again.json('/api/projects', { name: '升级项目验证', defaultParentPageId: parent.id });
  const referenceNote = await again.json('/api/projects/' + referenceProject.project.id + '/knowledge', { opId: 'upgrade-project-note' });
  assert.equal(referenceNote.parentId, parent.id, 'project-created notes use the saved folder');
  await again.json('/api/settings', { globalRules: '升级后保留规则' }, 'PATCH');
  const cursorBeforeRollback = (await again.json('/api/bootstrap')).eventCursor as number;
  await again.mf.dispose();

  // ---- rolled back: the previous release works on its own table again, then this release returns ----
  const rolledBack = await boot(previousRoot);
  const oldChild = await rolledBack.json('/api/pages/' + child.id);
  await rolledBack.json('/api/pages/' + child.id + '/ops', { baseRevision: oldChild.revision, opId: 'rollback-edit', operations: [{ type: 'insert', afterBlockId: oldChild.blocks[0].id, block: paragraph('回滚期间写的') }] });
  const rollbackPage = await rolledBack.json('/api/pages', { title: '回滚期间新建', blocks: [paragraph('rollback-marker')] });
  await rolledBack.mf.dispose();
  const returned = await boot(currentRoot);
  const returnedChild = await returned.json('/api/pages/' + child.id);
  assert.deepEqual(returnedChild.blocks.map((b: any) => b.content), [`引用 [[${parent.id}|父页面]]`, '回滚期间写的'], 'an edit made while rolled back comes forward');
  assert.equal((await returned.json('/api/pages/' + rollbackPage.id)).blocks[0].content, 'rollback-marker', 'a page created while rolled back comes forward');
  assert.equal((await returned.json('/api/search?q=rollback-marker')).contentMatches[0]?.id, rollbackPage.id, 'reconciled blocks are searchable');
  assert.equal((await returned.json('/api/pages/' + parent.id)).blocks[1].content, '升级后插入', 'pages the old release did not touch keep their v2 edits');
  assert.equal((await returned.json('/api/threads/' + run.threadId)).messages.length, snapshot.thread.messages.length + 2, 'v2 chat turns survive the round trip');
  const returnedEvents = await returned.json('/api/workspace/events?after=' + cursorBeforeRollback);
  if (snapshot.bootstrap.workspaceEpoch === undefined) {
    assert.equal(returnedEvents.reset, true, 'v1 rollback clients reload once after the reconcile');
  } else {
    assert.equal(returnedEvents.reset, false, 'clients can catch up incrementally across a same-schema rollback');
    assert.ok(returnedEvents.events.some((event: { entityId: string }) => event.entityId === rollbackPage.id));
    const settings = await returned.json('/api/bootstrap');
    assert.equal(settings.globalRules, '升级后保留规则');
    assert.ok(settings.projects.find((project: { id: string }) => project.id === referenceProject.project.id)?.knowledgePageIds.includes(referenceNote.id));
  }
  await returned.mf.dispose();
  console.log('Upgrade smoke passed: previous-release workspace (pages, order, links, trash, history, chat, attachment, settings, event cursor) survived the v2 storage migration in workerd, new writes persisted across restarts, and work done after a rollback came forward on the next upgrade.');
} finally {
  // workerd may still hold the SQLite files for a moment on Windows; cleanup is best effort.
  try { rmSync(persist, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* left in the temp directory */ }
}
