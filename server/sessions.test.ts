/** Sessions are per login, revocable and bound to the access code; login guessing is limited for the workspace. */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { WorkspaceStore } from './db/store';
import { memorySql, type SqlDriver } from './db/sql';
import { createApiApp } from './app';
import { AgentOrchestrator } from './ai/orchestrator';
import { ProviderSettings } from './ai/providerSettings';
import { AttachmentService } from './files/attachments';

function appFor(sql: SqlDriver, code: () => string | undefined) {
  const store = new WorkspaceStore(sql);
  const blobs = { put: async () => {}, get: async () => null, delete: async () => {} };
  const providers = new ProviderSettings(store, () => 'session-test-secret');
  const attachments = new AttachmentService(store, blobs, async () => '');
  const orchestrator = new AgentOrchestrator(store, providers.read, blobs, attachments);
  return { store, app: createApiApp({ store, orchestrator, providers, attachments, blobs, accessCode: code, requireAuthentication: true, scheduleWork: async () => {} }) };
}

const cookieOf = (response: Response) => response.headers.get('Set-Cookie')?.split(';')[0] ?? '';
const login = (app: ReturnType<typeof appFor>['app'], code: string, ip = '203.0.113.1') =>
  app.request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify({ code }) });
const get = (app: ReturnType<typeof appFor>['app'], path: string, cookie: string) => app.request(path, { headers: { Cookie: cookie } });

test('each login gets its own random session; logout revokes only that device', async () => {
  const { app } = appFor(memorySql(), () => 'correct horse battery');
  const phone = cookieOf(await login(app, 'correct horse battery'));
  const laptop = cookieOf(await login(app, 'correct horse battery'));
  assert.notEqual(phone, laptop);
  assert.ok(!phone.includes(crypto.createHmac('sha256', 'correct horse battery').update('mynotion-session-v1').digest('hex')), 'the cookie is not derived from the code');
  assert.equal((await get(app, '/api/bootstrap', phone)).status, 200);
  const out = await app.request('/api/auth/logout', { method: 'POST', headers: { Cookie: phone } });
  assert.equal(out.status, 200);
  assert.equal((await get(app, '/api/export', phone)).status, 401, 'a replayed cookie after logout is rejected');
  assert.equal((await get(app, '/api/bootstrap', laptop)).status, 200, 'other devices stay signed in');
});

test('sign out everywhere revokes all sessions, and changing the access code invalidates them', async () => {
  const sql = memorySql();
  let code = 'first code value';
  const { app } = appFor(sql, () => code);
  const a = cookieOf(await login(app, code));
  const b = cookieOf(await login(app, code));
  assert.equal((await app.request('/api/auth/logout-all', { method: 'POST', headers: { Cookie: a } })).status, 200);
  assert.equal((await get(app, '/api/bootstrap', a)).status, 401);
  assert.equal((await get(app, '/api/bootstrap', b)).status, 401);
  assert.equal((await app.request('/api/auth/logout-all', { method: 'POST' })).status, 401, 'signing everyone out needs a session');
  const c = cookieOf(await login(app, code));
  code = 'rotated code value';
  assert.equal((await get(app, '/api/bootstrap', c)).status, 401, 'sessions belong to the code they were issued under');
});

test('pre-v2 cookies keep installed devices signed in once, are exchanged for a session, and stop after sign-out-everywhere', async () => {
  const { app } = appFor(memorySql(), () => 'legacy code value');
  const legacy = 'mn_session=' + crypto.createHmac('sha256', 'legacy code value').update('mynotion-session-v1').digest('hex');
  const first = await get(app, '/api/bootstrap', legacy);
  assert.equal(first.status, 200);
  const upgraded = cookieOf(first);
  assert.ok(upgraded.startsWith('mn_session=') && upgraded !== legacy, 'a random session replaces the legacy cookie');
  assert.equal((await get(app, '/api/bootstrap', upgraded)).status, 200);
  await app.request('/api/auth/logout-all', { method: 'POST', headers: { Cookie: upgraded } });
  assert.equal((await get(app, '/api/bootstrap', legacy)).status, 401, 'legacy cookies are refused after sign-out-everywhere');
});

test('login guessing is limited for the whole workspace, across addresses and restarts', async () => {
  const sql = memorySql();
  const { app } = appFor(sql, () => 'a long access code');
  for (let i = 0; i < 10; i++) assert.equal((await login(app, 'wrong-' + i, '198.51.100.' + i)).status, 401);
  assert.equal((await login(app, 'a long access code', '192.0.2.77')).status, 429, 'rotating addresses does not reset the budget');
  const restarted = appFor(sql, () => 'a long access code').app;
  assert.equal((await login(restarted, 'a long access code', '192.0.2.78')).status, 429, 'a restart does not reset it either');
});

test('without an access code only loopback hosts may use the API, and API responses are never sniffed', async () => {
  const store = new WorkspaceStore();
  const blobs = { put: async () => {}, get: async () => null, delete: async () => {} };
  const providers = new ProviderSettings(store, () => undefined);
  const attachments = new AttachmentService(store, blobs, async () => '');
  const app = createApiApp({ store, orchestrator: new AgentOrchestrator(store, providers.read, blobs, attachments), providers, attachments, blobs, accessCode: () => undefined, scheduleWork: async () => {} });
  const local = await app.request('http://localhost:3000/api/bootstrap');
  assert.equal(local.status, 200);
  assert.equal(local.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal((await app.request('http://rebind.attacker.test:3000/api/export')).status, 403, 'a DNS-rebinding origin cannot read the workspace');
});
