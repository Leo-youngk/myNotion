/**
 * Lazy screen loaders. Everything here is precached by the service worker, so "warming" only saves
 * parse + evaluation time and can wait for a quiet moment or for a sign of intent (a finger on a row).
 */
type AiChatPanelComponent = typeof import('../components/AiChatPanel').AiChatPanel;

/** Set once the chat panel chunk is evaluated; lets a blank chat mount synchronously inside flushSync on the first tap. */
export let resolvedAiChatPanel: AiChatPanelComponent | null = null;
let aiChatPanelImport: Promise<{ default: AiChatPanelComponent }> | null = null;

export const loadAiChatPanel = () => {
  if (!aiChatPanelImport) {
    aiChatPanelImport = import('../components/AiChatPanel').then((m) => {
      resolvedAiChatPanel = m.AiChatPanel;
      return { default: m.AiChatPanel };
    }, (error) => {
      aiChatPanelImport = null; // a failed chunk fetch must be retryable
      throw error;
    });
  }
  return aiChatPanelImport;
};
export const loadSearchView = () => import('../components/SearchView');
export const loadSettingsView = () => import('../components/SettingsView');
export const loadNotionEditor = () => import('../editor/NotionEditor');

/** Fire-and-forget variants for pointer-down handlers: failures are retried by the real lazy import later. */
export const warmEditor = () => { void loadNotionEditor().catch(() => {}); };
export const warmChatPanel = () => { void loadAiChatPanel().catch(() => {}); };
