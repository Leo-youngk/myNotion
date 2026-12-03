import test from 'node:test';
import assert from 'node:assert/strict';
import { createSeedDatabase, WELCOME_PAGE_ID } from '../../server/db/seed';
import { WorkspaceStore } from '../../server/db/store';

test('a brand-new workspace gets the 开始使用 checklist page', () => {
  const db = createSeedDatabase({ welcome: true });
  assert.equal(db.pages.length, 1);
  const [page] = db.pages;
  assert.equal(page.id, WELCOME_PAGE_ID);
  assert.equal(page.title, '开始使用');
  assert.equal(page.icon, '👋');
  const blocks = db.blocks.filter((b) => b.pageId === WELCOME_PAGE_ID);
  assert.ok(blocks.filter((b) => b.type === 'todo').length >= 5);
  assert.ok(blocks.some((b) => b.content.includes('AI 服务')));
  assert.equal(db.revisions[0].pageId, WELCOME_PAGE_ID);
  assert.equal(db.recent[0].targetId, WELCOME_PAGE_ID);
});

test('welcome page can be disabled and never leaks into a restored backup', () => {
  assert.equal(createSeedDatabase({ welcome: false }).pages.length, 0);

  const store = new WorkspaceStore({
    load: () => createSeedDatabase({ welcome: true }),
    save: () => {},
  });
  assert.ok(store.getPage(WELCOME_PAGE_ID));
  store.replaceDatabase(createSeedDatabase({ welcome: false }));
  assert.equal(store.getPage(WELCOME_PAGE_ID), null);
});

test('existing workspaces are loaded as-is (no welcome page injected)', () => {
  const existing = createSeedDatabase({ welcome: false });
  const store = new WorkspaceStore({ load: () => existing, save: () => {} });
  assert.equal(store.listActivePages().length, 0);
});
