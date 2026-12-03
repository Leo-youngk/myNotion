import { iterateSse } from '../server/ai/sse';
type Api = (request: Request) => Promise<Response>;
const origin = 'https://mynotion.if5v.workers.dev';
/** Temporary release check. No credentials, request bodies, response text or workspace content are logged. */
export async function runReleaseSmoke(api: Api, assets: Fetcher, accessCode: string, id: string) {
  const log = (stage: string, fields: Record<string, unknown> = {}) => console.info('release_smoke', JSON.stringify({ id, stage, ...fields }));
  const auth = await api(new Request(origin + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ code: accessCode }) }));
  const cookie = auth.headers.get('Set-Cookie')?.split(';')[0] || '';
  if (!auth.ok || !cookie) throw new Error('SmokeAuthFailed');
  await auth.body?.cancel();
  async function call(path: string, method = 'GET', body?: unknown) {
    return api(new Request(origin + path, { method, headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  }
  let pageId: string | undefined, threadId: string | undefined, runId: string | undefined;
  try {
    const html = await (await assets.fetch(new Request(origin + '/'))).text();
    const entries = [...html.matchAll(/src="(\/assets\/[^"]+\.js)"/g)].map(m => m[1]);
    let code = '';
    const checked = new Set<string>();
    for (const path of entries) { code += await (await assets.fetch(new Request(origin + path))).text(); checked.add(path); }
    const dependencies = [...code.matchAll(/(?:assets\/)?((?:PageEditorView|PageIcon|pageSymbols)[a-zA-Z0-9_.-]*\.js)/g)].map(m => '/assets/' + m[1]);
    for (const path of [...new Set(dependencies)].slice(0, 10)) if (!checked.has(path)) { code += await (await assets.fetch(new Request(origin + path))).text(); checked.add(path); }
    const groups = ['星际漫游', '流动形态', '异想小物'].filter(name => code.includes(name));
    log('assets', { entryCount: entries.length, chunksChecked: checked.size, iconGroups: groups, passed: groups.length === 3 });
    const created = await call('/api/pages', 'POST', { title: 'Release icon verification (temporary)', icon: 'symbol:planet', opId: id + '-page' });
    if (created.status !== 201) throw new Error('SmokePageCreateFailed');
    pageId = (await created.json<{ id: string }>()).id;
    const patched = await call('/api/pages/' + pageId, 'PATCH', { icon: 'symbol:ghost' });
    if (!patched.ok) throw new Error('SmokeIconUpdateFailed');
    await patched.body?.cancel();
    const loaded = await (await call('/api/pages/' + pageId)).json<{ icon?: string }>();
    log('icon_persistence', { passed: loaded.icon === 'symbol:ghost' });
    const directResponse = await call('/api/providers/diagnostics', 'POST', { modelRef: 'gemini:gemini-4-neon', thinkingLevel: 'low' });
    const direct = await directResponse.json<Record<string, unknown>>();
    // The diagnostics route's report contains metadata only. Whitelist again before logging.
    log('direct', Object.fromEntries(['ok','modelRef','endpoint','traceId','httpStatus','headersMs','firstEventMs','firstTextMs','totalMs','failureStage','failureKind','code','category','upstreamStatus','finishReason','outputChars','thinkingLevel'].map(k => [k, direct[k]])));
    const createdRun = await call('/api/ai/runs', 'POST', {
      requestId: id + '-app', modelRef: 'gemini:gemini-4-neon', agentId: 'agent-personal',
      scope: { mode: 'workspace', pageIds: [] },
      prompt: 'Connectivity diagnostic. Do not read or modify the workspace, and do not call tools. Reply only OK.'
    });
    if (createdRun.status !== 201) throw new Error('SmokeRunCreateFailed');
    const identifiers = await createdRun.json<{ runId: string; threadId: string }>();
    runId = identifiers.runId; threadId = identifiers.threadId;
    const started = Date.now();
    let firstEventMs: number | null = null, firstDeltaMs: number | null = null;
    const eventsResponse = await call('/api/ai/runs/' + runId + '/events');
    for await (const data of iterateSse(eventsResponse, AbortSignal.timeout(170_000))) {
      const event = JSON.parse(data) as { type?: string };
      firstEventMs ??= Date.now() - started;
      if (event.type === 'delta') firstDeltaMs ??= Date.now() - started;
    }
    const snapshot = await (await call('/api/ai/runs/' + runId)).json<{ run?: { state?: string; text?: string; receipts?: unknown[]; modelRef?: string } }>();
    log('app', { runId, modelRef: snapshot.run?.modelRef, state: snapshot.run?.state, outputChars: snapshot.run?.text?.length || 0, toolReceipts: snapshot.run?.receipts?.length || 0, firstEventMs, firstDeltaMs, totalMs: Date.now() - started });
    log('complete', { passed: direct.ok === true && snapshot.run?.state === 'completed' && loaded.icon === 'symbol:ghost' && groups.length === 3 });
  } finally {
    if (runId) { const response = await call('/api/ai/runs/' + runId + '/cancel', 'POST', {}); await response.body?.cancel(); }
    if (threadId) { const response = await call('/api/threads/' + threadId, 'DELETE'); await response.body?.cancel(); }
    if (pageId) {
      const trashed = await call('/api/pages/' + pageId + '/trash', 'POST'); await trashed.body?.cancel();
      if (trashed.ok) { const deleted = await call('/api/pages/' + pageId, 'DELETE'); await deleted.body?.cancel(); log('own_page_cleanup', { passed: deleted.ok }); }
    }
    // Remove only the earlier synthetic comparison thread created by this release task.
    const earlier = await (await call('/api/ai/runs/run-9c46d489-dcbc-42bd-bf6a-de5f0997029f')).json<{ run?: { threadId?: string } }>();
    if (earlier.run?.threadId && earlier.run.threadId !== threadId) { const response = await call('/api/threads/' + earlier.run.threadId, 'DELETE'); await response.body?.cancel(); }
    log('cleanup', { ownThread: Boolean(threadId), ownPage: Boolean(pageId) });
  }
}
