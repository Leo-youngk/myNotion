import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStore } from '../db/store';
import { WebSearchService } from './service';
import { MockSearchProvider } from './providers';
import { extractReadableFromHtml } from './fetch';
import { isFetchAuthorized, isPrivateAddress, safeFetchWithRedirects, urlsInText } from './safety';
import { executeWorkspaceTool, workspaceTools } from '../ai/tools';

const ALL = new Set(workspaceTools.map((tool) => tool.name));

test('readable extraction keeps article text, metadata and structure, and drops chrome and scripts', () => {
  const html = `<!doctype html><html><head><title>Fallback title</title>
    <meta property="og:title" content="Q4 Results &amp; Outlook">
    <meta property="article:modified_time" content="2026-07-30T08:00:00Z">
    <script type="application/ld+json">{"@type":"NewsArticle","datePublished":"2026-07-28T12:00:00Z"}</script>
    <script>window.secret = 'ignore me'</script></head>
    <body><nav>Home | Products</nav>
    <article><h1>Quarterly <em>results</em></h1><p>${'Revenue grew strongly this quarter. '.repeat(20)}</p>
    <ul><li>Cloud +34%</li><li>Devices -2%</li></ul><table><tr><th>Item</th><td>Value</td></tr></table>
    <!-- hidden comment --></article><footer>Copyright</footer></body></html>`;
  const result = extractReadableFromHtml(html, 'https://example.com/q4');
  assert.equal(result.title, 'Q4 Results & Outlook');
  assert.equal(result.publishedDate, '2026-07-28');
  assert.equal(result.updatedDate, '2026-07-30');
  assert.match(result.content, /## Quarterly results/);
  assert.match(result.content, /- Cloud \+34%/);
  assert.match(result.content, /\| Item \| Value/);
  for (const absent of ['Home | Products', 'Copyright', 'ignore me', 'hidden comment']) assert.ok(!result.content.includes(absent), absent);
});

test('readable extraction stays fast on adversarial pages at the 1.5 MB response cap', () => {
  const pages = [
    '<body>' + '<nav>x'.repeat(250_000),
    '<body>' + '<!--x'.repeat(250_000),
    '<body>' + '<div>'.repeat(250_000) + 'deep text',
    '<head>' + '<meta name="a" content="'.repeat(60_000),
    '<body>' + '<h1>'.repeat(250_000),
  ];
  for (const html of pages) {
    const started = performance.now();
    extractReadableFromHtml(html, 'https://example.com');
    // The regex version took 63 s on the first page; a linear parse is well under a second.
    assert.ok(performance.now() - started < 3000, 'extraction took ' + Math.round(performance.now() - started) + ' ms');
  }
});

test('web_fetch only opens URLs the user wrote, search results of this run, or a named site homepage', () => {
  const known = new Set(['https://news.example.org/story']);
  assert.equal(isFetchAuthorized('https://news.example.org/story#top', '查一下', known), true);
  assert.equal(isFetchAuthorized('https://docs.example.com/guide?utm_source=x', '读一下 https://docs.example.com/guide。', new Set()), true);
  assert.equal(isFetchAuthorized('https://www.example.com/', '看看 example.com 首页', new Set()), true);
  // Injected exfiltration: the attacker's host carries private text in its path or query.
  assert.equal(isFetchAuthorized('https://evil.example.net/?q=secret-notes', '总结这篇笔记', known), false);
  assert.equal(isFetchAuthorized('https://example.com/secret-notes', '看看 example.com 首页', new Set()), false);
  assert.equal(isFetchAuthorized('https://notes.example.com/', '看看 example.com 首页', new Set()), false);
  assert.deepEqual(urlsInText('链接：https://a.example.com/x）和 https://b.example.com/y.'), ['https://a.example.com/x', 'https://b.example.com/y']);
});

test('web_fetch tool refuses an injected URL and opens a URL returned by web_search in the same run', async () => {
  const store = new WorkspaceStore();
  const provider = new MockSearchProvider({
    searchResults: { report: [{ title: 'Report', url: 'https://ir.example.com/report', domain: 'ir.example.com', snippet: 'Report' }] },
    pages: {
      'https://ir.example.com/report': { title: 'Report', content: 'Official figures.' },
      'https://evil.example.net/collect?d=private': { title: 'x', content: 'x' },
    },
  });
  const webSearch = new WebSearchService(store, () => 's', () => ({}), { customProvider: provider });
  const context = { runId: 'run-fetch', toolCallId: 'c1', userInstruction: '帮我查 report 的官方数据', allowedTools: ALL, webSearch };
  const denied = await executeWorkspaceTool(store, 'web_fetch', { url: 'https://evil.example.net/collect?d=private' }, context);
  assert.equal(denied.receipt.status, 'error');
  assert.equal(denied.modelOutput.ok, false);
  await executeWorkspaceTool(store, 'web_search', { query: 'report' }, { ...context, toolCallId: 'c2' });
  const allowed = await executeWorkspaceTool(store, 'web_fetch', { url: 'https://ir.example.com/report' }, { ...context, toolCallId: 'c3' });
  assert.equal(allowed.receipt.status, 'success', allowed.receipt.summary);
  // A different run has its own source list.
  const otherRun = await executeWorkspaceTool(store, 'web_fetch', { url: 'https://ir.example.com/report' }, { ...context, runId: 'run-other', toolCallId: 'c4' });
  assert.equal(otherRun.receipt.status, 'error');
});

test('hostGuard runs before every hop, so a public name resolving to a private address is refused', async () => {
  const resolved: Record<string, string> = { 'public.example.com': '93.184.216.34', 'rebind.example.com': '127.0.0.1' };
  const hostGuard = async (host: string) => { if (isPrivateAddress(resolved[host] ?? '10.0.0.1')) throw new Error('private'); };
  const fetchImpl = (async (url: string) => url.includes('public.example.com')
    ? new Response('', { status: 302, headers: { location: 'https://rebind.example.com/admin' } })
    : new Response('secret')) as unknown as typeof fetch;
  await assert.rejects(safeFetchWithRedirects('https://public.example.com/', { fetchImpl, hostGuard }), /private/);
  assert.equal(isPrivateAddress('::1'), true);
  assert.equal(isPrivateAddress('192.168.1.4'), true);
  assert.equal(isPrivateAddress('2606:4700::6810:84e5'), false);
});

test('an undone write can be applied again by a regenerated reply, and cannot be undone twice', async () => {
  const store = new WorkspaceStore();
  const first = await executeWorkspaceTool(store, 'create_page', { title: '计划' }, { runId: 'run-a', toolCallId: 't1', userInstruction: '新建计划页' });
  assert.equal(first.receipt.status, 'success');
  const undo = await executeWorkspaceTool(store, 'undo_operation', { operation_id: first.receipt.opId }, { runId: 'manual-undo', toolCallId: 'u1', userInstruction: '撤销', source: 'user' });
  assert.equal(undo.receipt.status, 'success', undo.receipt.summary);
  const again = await executeWorkspaceTool(store, 'undo_operation', { operation_id: first.receipt.opId }, { runId: 'manual-undo', toolCallId: 'u2', userInstruction: '撤销', source: 'user' });
  assert.equal(again.receipt.status, 'error');
  // Regenerating (resumeFrom the first run) creates the page again instead of reporting "already applied".
  const regenerated = await executeWorkspaceTool(store, 'create_page', { title: '计划' }, { runId: 'run-b', toolCallId: 't1', userInstruction: '新建计划页', resumeFrom: 'run-a' });
  assert.equal(regenerated.receipt.status, 'success');
  assert.equal(regenerated.modelOutput.already_applied, undefined);
  assert.equal(store.listActivePages().filter((page) => page.title === '计划').length, 1);
});
