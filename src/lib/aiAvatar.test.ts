import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AI_AVATAR_CATALOG,
  AI_AVATAR_IDS,
  DEFAULT_AI_AVATAR,
  formatAgentAvatarIcon,
  getAiAvatarMeta,
  getGlobalAiAvatar,
  isAiAvatarId,
  normalizeAiAvatarId,
  parseAgentAvatarIcon,
  setGlobalAiAvatar,
  subscribeGlobalAiAvatar,
} from './aiAvatar';
import { hasBootstrapChanged } from './workspaceCache';
import type { BootstrapPayload } from '../types/workspace';

test('AI avatar catalog defines all 9 distinct companions with Chinese labels', () => {
  assert.equal(AI_AVATAR_IDS.length, 9);
  assert.equal(AI_AVATAR_CATALOG.length, 9);
  assert.deepEqual(
    AI_AVATAR_CATALOG.map((item) => item.id),
    ['cloud', 'note', 'cat', 'bot', 'planet', 'ghost', 'blocks', 'beret', 'flower']
  );
  for (const item of AI_AVATAR_CATALOG) {
    assert.ok(isAiAvatarId(item.id));
    assert.ok(item.name.trim().length > 0);
    assert.ok(item.tagline.trim().length > 0);
    assert.equal(getAiAvatarMeta(item.id).name, item.name);
  }
});

test('normalizeAiAvatarId falls back safely for unknown or non-string values', () => {
  assert.equal(normalizeAiAvatarId('cat'), 'cat');
  assert.equal(normalizeAiAvatarId('planet'), 'planet');
  assert.equal(normalizeAiAvatarId('unknown-avatar'), DEFAULT_AI_AVATAR);
  assert.equal(normalizeAiAvatarId(null), DEFAULT_AI_AVATAR);
  assert.equal(normalizeAiAvatarId(undefined), DEFAULT_AI_AVATAR);
  assert.equal(isAiAvatarId(''), false);
  assert.equal(isAiAvatarId('beret'), true);
});

test('parseAgentAvatarIcon and formatAgentAvatarIcon handle global, avatar tokens, and emojis', () => {
  assert.deepEqual(parseAgentAvatarIcon('notion-ai'), { kind: 'global' });
  assert.deepEqual(parseAgentAvatarIcon(undefined), { kind: 'global' });
  assert.deepEqual(parseAgentAvatarIcon(''), { kind: 'global' });

  const catToken = formatAgentAvatarIcon('cat');
  assert.equal(catToken, 'avatar:cat');
  assert.deepEqual(parseAgentAvatarIcon(catToken), { kind: 'avatar', avatarId: 'cat' });

  // Invalid avatar token falls back cleanly to global companion
  assert.deepEqual(parseAgentAvatarIcon('avatar:nonexistent'), { kind: 'global' });

  assert.deepEqual(parseAgentAvatarIcon('💬'), { kind: 'emoji', text: '💬' });
  assert.deepEqual(parseAgentAvatarIcon('  ✦  '), { kind: 'emoji', text: '✦' });
});

test('global AI avatar store notifies subscribers on change and deduplicates identical updates', () => {
  const initial = getGlobalAiAvatar();
  let notifications = 0;
  const unsubscribe = subscribeGlobalAiAvatar(() => {
    notifications += 1;
  });

  try {
    setGlobalAiAvatar('ghost');
    assert.equal(getGlobalAiAvatar(), 'ghost');
    const afterFirst = notifications;
    // Setting the exact same avatar should not emit a redundant notification
    setGlobalAiAvatar('ghost');
    assert.equal(notifications, afterFirst);

    setGlobalAiAvatar('flower');
    assert.equal(getGlobalAiAvatar(), 'flower');
    assert.equal(notifications, afterFirst + 1);
  } finally {
    unsubscribe();
    setGlobalAiAvatar(initial);
  }
});

test('hasBootstrapChanged detects aiAvatar updates', () => {
  const base: BootstrapPayload = {
    user: { name: 'Test', initial: 'T' },
    theme: 'light',
    aiAvatar: 'cloud',
    defaultModelRef: '',
    fastModelRef: '',
    pages: [],
    trashedPages: [],
    threads: [],
    recent: [],
    agents: [],
    providers: [],
    eventCursor: 1,
  };
  assert.equal(hasBootstrapChanged(base, { ...base }), false);
  assert.equal(hasBootstrapChanged(base, { ...base, aiAvatar: 'beret' }), true);
});
