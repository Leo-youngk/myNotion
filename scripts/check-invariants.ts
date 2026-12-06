import assert from 'node:assert/strict';
import { wouldCreateCycle } from '../src/lib/workspaceLogic';
import { mergeThreadMessages } from '../src/lib/workspaceCache';
import type { ChatMessage, ToolReceipt } from '../src/types/workspace';
// Independent bounded model: enumerate every parent graph on <=5 pages, retain forests,
// then check every possible single-page reparenting against a full-graph cycle oracle.
const cycle = (parents: number[]) => parents.some((_, start) => {
  const seen = new Set<number>(); let p = start;
  while (p !== -1) { if (seen.has(p)) return true; seen.add(p); p = parents[p]; }
  return false;
});
let forests = 0, reparentings = 0;
for (let n = 1; n <= 5; n++) {
  for (let graph = 0; graph < (n + 1) ** n; graph++) {
    let code = graph; const parents = Array.from({ length: n }, () => { const value = code % (n + 1) - 1; code = Math.floor(code / (n + 1)); return value; });
    if (cycle(parents)) continue; forests++;
    const pages = parents.map((parent, i) => ({ id: 'p' + i, parentId: parent < 0 ? null : 'p' + parent }));
    for (let moved = 0; moved < n; moved++) for (let parent = -1; parent < n; parent++) {
      const changed = parents.slice(); changed[moved] = parent;
      assert.equal(wouldCreateCycle(pages, 'p' + moved, parent < 0 ? null : 'p' + parent), cycle(changed)); reparentings++;
    }
  }
}
const base: ChatMessage = { id: 'm', threadId: 't', role: 'assistant', status: 'complete', content: '', createdAt: '2026-12-06' };
const saved: ToolReceipt = { opId: 'save', uiCardId: 'card', toolName: 'create_page', status: 'success', summary: '' };
const undone: ToolReceipt = { opId: 'undo', uiCardId: 'card', toolName: 'undo_operation', status: 'cancelled', summary: '' };
// All streams of the two terminal snapshots up to length 8, including repeated stale saves.
let receiptSequences = 0;
for (let length = 1; length <= 8; length++) for (let mask = 0; mask < 2 ** length; mask++) {
  let messages: ChatMessage[] = []; let cancelled = false;
  for (let i = 0; i < length; i++) {
    const receipt = mask & (1 << i) ? undone : saved; cancelled ||= receipt === undone;
    messages = mergeThreadMessages(messages, [{ ...base, toolReceipts: [receipt] }]);
    assert.deepEqual(messages[0].toolReceipts, [cancelled ? undone : saved]);
  }
  receiptSequences++;
}
console.log(JSON.stringify({ boundedModelChecks: { maxPages: 5, forests, reparentings, receiptSequences }, result: 'passed', scope: 'finite enumeration, not whole-application formal verification' }));
