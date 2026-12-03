import { parseAttachment } from './files/parse';
import assert from 'node:assert/strict';
import test from 'node:test';
import { WorkspaceStore } from './db/store';
import { ProviderSettings } from './ai/providerSettings';
import { AttachmentService } from './files/attachments';
import { AgentOrchestrator } from './ai/orchestrator';
import { createApiApp } from './app';
import { executeWorkspaceTool } from './ai/tools';
import { DEFAULT_AI_AVATAR } from '../src/lib/aiAvatar';

function createFixture() {
  const store = new WorkspaceStore();
  const memory = new Map<string, Uint8Array>();
  const blobs = {
    put: async (path: string, data: Uint8Array) => { memory.set(path, data); },
    get: async (path: string) => memory.get(path) ?? null,
    delete: async (path: string) => { memory.delete(path); },
  };
  const providers = new ProviderSettings(store, () => 'test-secret');
  const attachments = new AttachmentService(store, blobs, parseAttachment);
  const orchestrator = new AgentOrchestrator(store, providers.read, blobs, attachments);
  const app = createApiApp({
    store,
    providers,
    attachments,
    orchestrator,
    blobs,
    requireAuthentication: false,
    accessCode: () => undefined,
    scheduleWork: async () => {},
  });
  return { store, app };
}

test('aiAvatar persists across PATCH /api/settings, bootstrap, workspace events, and backup restore', async () => {
  const { store, app } = createFixture();

  const initialBootstrap = await (await app.request('/api/bootstrap')).json() as { aiAvatar: string; eventCursor: number };
  assert.equal(initialBootstrap.aiAvatar, DEFAULT_AI_AVATAR);

  // Valid update persists and emits settings.updated event
  const patchRes = await app.request('/api/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ aiAvatar: 'cat' }),
  });
  assert.equal(patchRes.status, 200);
  const patchJson = await patchRes.json() as { aiAvatar: string };
  assert.equal(patchJson.aiAvatar, 'cat');

  const updatedBootstrap = await (await app.request('/api/bootstrap')).json() as { aiAvatar: string };
  assert.equal(updatedBootstrap.aiAvatar, 'cat');

  const events = store.eventsSince(initialBootstrap.eventCursor).events;
  const settingsEvent = events.find((e) => e.type === 'settings.updated');
  assert.ok(settingsEvent && settingsEvent.type === 'settings.updated');
  assert.equal(settingsEvent.settings.aiAvatar, 'cat');

  // Invalid avatar value is safely ignored and preserves persisted avatar
  const badRes = await app.request('/api/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ aiAvatar: 'invalid-avatar' }),
  });
  assert.equal(badRes.status, 200);
  const badJson = await badRes.json() as { aiAvatar: string };
  assert.equal(badJson.aiAvatar, 'cat');

  // Backup export + replaceDatabase preserves aiAvatar
  const exported = store.exportWorkspace();
  assert.equal(exported.data.aiAvatar, 'cat');
  store.setAiAvatar('planet');
  assert.equal(store.getAiAvatar(), 'planet');
  store.replaceDatabase(exported.data);
  assert.equal(store.getAiAvatar(), 'cat');
});

test('AI settings tools read and update ai_avatar cleanly', async () => {
  const { store } = createFixture();
  const baseCtx = {
    runId: 'run-avatar',
    scope: { mode: 'workspace' as const, pageIds: [] },
    userInstruction: '把 AI 助手头像换成画家 beret',
    confirmed: true,
  };

  const update = await executeWorkspaceTool(store, 'update_settings', { ai_avatar: 'beret' }, { ...baseCtx, toolCallId: 'call-1' });
  assert.equal(update.receipt.status, 'success');
  assert.equal(store.getAiAvatar(), 'beret');

  const read = await executeWorkspaceTool(store, 'get_settings', {}, { ...baseCtx, toolCallId: 'call-2' });
  assert.equal(read.receipt.status, 'success');
  assert.equal((read.modelOutput as { ai_avatar?: string }).ai_avatar, 'beret');
});

test('GET /api/pages/:id honors ETag / If-None-Match with 304 Not Modified', async () => {
  const { store, app } = createFixture();
  const page = store.createPage({ title: '缓存测试页面' });

  const first = await app.request(`/api/pages/${encodeURIComponent(page.id)}`);
  assert.equal(first.status, 200);
  const etag = first.headers.get('ETag');
  assert.ok(etag);

  const cached = await app.request(`/api/pages/${encodeURIComponent(page.id)}`, {
    headers: { 'If-None-Match': etag },
  });
  assert.equal(cached.status, 304);

  // After mutating the page, ETag changes and returns 200 with fresh data
  store.updatePageMetadata(page.id, { title: '已更新标题' });
  const fresh = await app.request(`/api/pages/${encodeURIComponent(page.id)}`, {
    headers: { 'If-None-Match': etag },
  });
  assert.equal(fresh.status, 200);
  const json = await fresh.json() as { title: string };
  assert.equal(json.title, '已更新标题');
});
