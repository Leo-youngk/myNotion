import { createHash } from 'node:crypto';
import type { WorkspaceStore } from '../db/store';
import type { ToolExecutionResult } from './tools';

/** Explicit allowlist: tools such as transcript extraction and choice cards have side effects too. */
export const CACHEABLE_READ_TOOLS: ReadonlySet<string> = new Set([
  'workspace_query', 'search_workspace', 'list_pages', 'get_page', 'batch_get_pages', 'list_children',
  'find_duplicate_pages', 'find_broken_references', 'list_trash', 'list_recent',
  'list_page_revisions', 'read_page_revision', 'list_tool_operations', 'list_threads',
  'get_thread', 'list_agents', 'list_projects', 'get_project', 'list_attachments', 'read_attachment', 'read_conversation',
  'attachment_references', 'get_settings', 'search_youtube_videos',
]);
export const PARALLEL_READ_LIMIT = 4;

export interface ToolEfficiencyMetrics {
  modelRequests: number;
  toolCalls: number;
  readCacheHits: number;
  parallelReadBatches: number;
  reusedResultChars: number;
}

/** Object order is irrelevant to arguments; array order and every scalar value are significant. */
export function canonicalArguments(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
}

/** Per-run only. No responses, credentials or user data cross a run / permission boundary. */
export class ToolReadCache {
  private entries = new Map<string, { promise: Promise<ToolExecutionResult>; chars?: number }>();
  private storedChars = 0;
  private remove(key: string) {
    this.storedChars -= this.entries.get(key)?.chars ?? 0;
    this.entries.delete(key);
  }
  constructor(private readonly store: WorkspaceStore, private readonly metrics: ToolEfficiencyMetrics) {}

  async read(name: string, args: Record<string, unknown>, opId: string, execute: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> {
    // All observable dependencies, including backlinks, parsing status and undo history.
    const version = this.store.cacheVersion('pages', 'blocks', 'revisions', 'threads', 'messages', 'attachments',
      'agents', 'projects', 'recent', 'theme', 'globalRules', 'aiAvatar', 'defaultModelRef', 'fastModelRef', 'toolOperations');
    const key = version + ':' + canonicalArguments([name, args]);
    let entry = this.entries.get(key);
    if (entry) this.metrics.readCacheHits++;
    else {
      entry = { promise: execute() };
      if (this.entries.size >= 64) this.remove(this.entries.keys().next().value!);
      this.entries.set(key, entry);
    }
    try {
      const output = await entry.promise;
      // Failed reads can become ready without a persisted data change (e.g. an upstream retry).
      if (this.entries.get(key) === entry) {
        if (output.receipt.status !== 'success') this.remove(key);
        else if (entry.chars === undefined) {
          entry.chars = JSON.stringify(output.modelOutput).length;
          this.storedChars += entry.chars;
          // Bound retained source text per run, even when a page contains exceptionally large blocks.
          while (this.storedChars > 512_000) this.remove(this.entries.keys().next().value!);
        }
      }
      return { receipt: { ...output.receipt, opId }, modelOutput: output.modelOutput };
    } catch (error) {
      if (this.entries.get(key) === entry) this.remove(key);
      throw error;
    }
  }
}

/** Lossless references only: the original full result stays in this same provider transcript. */
export class ToolResultReferences {
  private references = new Map<string, string>();
  constructor(private readonly metrics: ToolEfficiencyMetrics) {}

  encode(name: string, output: Record<string, unknown>): Record<string, unknown> {
    if (!CACHEABLE_READ_TOOLS.has(name) || output.ok !== true) return output;
    const json = JSON.stringify(output);
    if (json.length < 1024) return output;
    const hash = createHash('sha256').update(name + ':' + json).digest('hex');
    const previous = this.references.get(hash);
    if (previous) {
      const reference = { ok: true, same_result_as: previous, note: '完整结果与本轮对话中该 result_ref 完全一致，请复用原文。' };
      this.metrics.reusedResultChars += Math.max(0, json.length - JSON.stringify(reference).length);
      return reference;
    }
    const ref = 'read-' + this.references.size;
    this.references.set(hash, ref);
    return { ...output, result_ref: ref };
  }
}
