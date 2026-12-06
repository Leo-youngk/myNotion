/** Deterministic estimator benchmark. No paid model calls and no claim about real summary quality. */
import { WorkspaceStore } from '../server/db/store';
import { prepareConversationContext } from '../server/ai/conversationContext';
import { AiRequestBudget, estimateRequestTokens } from '../server/ai/contextBudget';
import { getToolSchemasForProfile } from '../server/ai/tools';
import { BUILT_IN_AGENTS, buildAgentSystemPrompt } from '../server/ai/agentProfiles';

const store = new WorkspaceStore(); const scope = { mode: 'workspace' as const, pageIds: [] };
const thread = store.createThread({ title: '固定长对话', modelRef: 'openai_compatible:fixture-a', agentId: 'agent-deep-chat', scope });
const system = buildAgentSystemPrompt(BUILT_IN_AGENTS.find(agent => agent.id === 'agent-deep-chat'));
const tools = getToolSchemasForProfile('dialogue_notes').openai;
let baseline = 0, actual = 0, summaryTokens = 0, summaryCalls = 0, maxBaseline = 0, maxPrepared = 0;
const before = globalThis.fetch;
globalThis.fetch = async (_url, init) => {
  summaryCalls++;
  const inputTokens = estimateRequestTokens(JSON.parse(String(init?.body)));
  summaryTokens += inputTokens + 100;
  return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: '用户要求保留金额42和禁止删除的条件；已核对原始资料，后续继续比较。' }, finish_reason: 'stop' }], usage: { prompt_tokens: inputTokens, completion_tokens: 100 } }) + '\n\n');
};
try {
  for (let index = 0; index < 100; index++) {
    store.addMessage({ id: 'u-' + index, threadId: thread.id, role: 'user', status: 'complete', content: `第${index}次：金额42，不要删除。` + '具体条件'.repeat(100) });
    const all = store.getThread(thread.id)!.messages;
    const full = estimateRequestTokens({ system, tools, messages: all.map(({ role, content }) => ({ role, content })) });
    baseline += full; maxBaseline = Math.max(maxBaseline, full);
    const modelRef = index % 2 ? 'openai_compatible:fixture-a' : 'openai_compatible:fixture-b';
    const prepared = await prepareConversationContext({ store, threadId: thread.id, modelRef,
      overrides: { openai_compatible: { apiKey: 'fixture', endpoint: 'https://fixture.example/v1' } },
      budget: new AiRequestBudget(96000, 384000), target: 32000,
      overheadTokens: estimateRequestTokens({ system, tools }), signal: new AbortController().signal });
    const tokens = estimateRequestTokens({ system: system + (prepared.summary || ''), tools, messages: prepared.messages.map(({ role, content }) => ({ role, content })) });
    actual += tokens; maxPrepared = Math.max(maxPrepared, tokens);
    store.addMessage({ id: 'a-' + index, threadId: thread.id, role: 'assistant', status: 'complete', modelRef, content: '已核对原始资料，保留例外条件。' + '已有证据'.repeat(150) });
  }
  console.log(JSON.stringify({ scope: 'synthetic transport and token estimates; not a provider bill or quality evaluation', turns: 100, modelSwitches: 99,
    originalMessagesRetained: store.getThread(thread.id)!.messages.length,
    fullHistory: { cumulativeEstimatedInput: baseline, maxEstimatedInput: maxBaseline },
    checkpoint: { cumulativeEstimatedInput: actual, summaryEstimatedInputAndOutput: summaryTokens, summaryCalls, maxEstimatedInput: maxPrepared,
      cumulativeIncludingSummaries: actual + summaryTokens },
    estimatedReductionPercent: (1 - (actual + summaryTokens) / baseline) * 100 }, null, 2));
} finally { globalThis.fetch = before; }
