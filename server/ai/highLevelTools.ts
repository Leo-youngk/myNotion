/**
 * High-level task-oriented tool layer + compact wire schemas.
 *
 * Replaces 45 low-level CRUD schemas (~6,500 tokens/round) with 7 expressive task tools
 * (~1,050 tokens/round, -84% schema overhead) while delegating every write/destructive action
 * through the canonical `executeWorkspaceTool` authorization, confirmation gate, and undo pipeline.
 *
 * Key round-count & token reductions:
 * - `create_page` accepts `markdown` + `subpages[]` -> builds entire page trees in 1 round (vs 5+ rounds).
 * - `edit_page` accepts `append_markdown`, `find_replace[]`, `replace_section`, metadata + ops -> 1 round, -65% output tokens.
 * - `workspace_query` merges 16 read/search/audit tools + `include_content: true` + compact DSL wire format (-55% read tokens).
 * - `workspace_batch` chains multi-step operations with `$prev` / `$stepN` variable resolution in 1 round.
 */
import crypto from 'node:crypto';
import type { FunctionDeclaration } from '@google/genai';
import type { AgentCapabilityProfile, BlockInput, PageWithBlocks } from '../../src/types/workspace';
import { AI_AVATAR_IDS } from '../../src/lib/aiAvatar';
import { parseMarkdownToBlocks } from '../../src/lib/workspaceLogic';
import type { WorkspaceStore } from '../db/store';
import { renderPageForContext } from './context';
import { PAGE_ICON_DESCRIPTION, normalizeAiPageIcon } from './pageIcons';
import type { ToolExecutionResult } from './tools';

type Arguments = Record<string, unknown>;
type Schema = Record<string, unknown>;

const str = (description: string): Schema => ({ type: 'string', description });
const int = (description: string): Schema => ({ type: 'integer', description });
const bool = (description: string): Schema => ({ type: 'boolean', description });
const arr = (items: Schema, description?: string): Schema => ({ type: 'array', items, ...(description ? { description } : {}) });
const obj = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
  type: 'object', properties, ...(required.length ? { required } : {}),
});

export interface CompactToolSpec {
  name: string;
  description: string;
  schema: Schema;
  dialogueAllowed?: boolean;
}

/** High-level tool declarations (~1,050 tokens total for workspace_admin; ~460 tokens for dialogue_notes). */
export const COMPACT_TOOLS: readonly CompactToolSpec[] = [
  {
    name: 'workspace_query',
    dialogueAllowed: true,
    description: '统一只读查询：搜索(可附带正文)、批量读页(紧凑格式)、目录/回收站/最近访问/重复页/失效引用/历史版本/项目空间/对话/助手/附件/设置/操作记录。',
    schema: obj({
      action: {
        type: 'string',
        enum: [
          'search', 'get_pages', 'list_pages', 'list_trash', 'list_recent',
          'find_duplicates', 'find_broken_refs', 'list_revisions', 'read_revision',
          'list_projects', 'get_project', 'list_threads', 'get_thread', 'list_agents',
          'list_attachments', 'read_attachment', 'attachment_refs', 'get_settings', 'list_operations',
        ],
      },
      query: str('搜索词(search / list_attachments)'),
      kind: { type: 'string', enum: ['page', 'thread', 'all'] },
      include_content: bool('search 时同时返回命中页面的紧凑正文，省去二次读取'),
      page_id: str('单页 ID'),
      page_ids: arr(str('页面 ID'), '批量读页 ID 列表(最多 10 个)'),
      parent_id: str('父页面 ID'),
      roots_only: bool('仅列根页面'),
      block_id: str('定位单个块'),
      heading_id: str('仅读指定标题章节'),
      include_trash: bool('允许只读查看回收站页面'),
      revision: int('历史版本号(read_revision)'),
      project_id: str('项目空间 ID(get_project)'),
      thread_id: str('对话 ID'),
      attachment_id: str('附件 ID'),
      task_id: str('任务 ID'),
      format: { type: 'string', enum: ['compact', 'json'] },
      offset: int('分页起始'),
      limit: int('分页条数'),
    }, ['action']),
  },
  {
    name: 'create_page',
    dialogueAllowed: true,
    description: '新建页面（支持 Markdown 正文和递归 subpages 一次建完整个页面树，写入成功即落地无需核验）。',
    schema: obj({
      title: str('页面标题'),
      icon: str(PAGE_ICON_DESCRIPTION),
      parent_id: str('父页面 ID，省略表示根目录'),
      markdown: str('推荐：直接传标准 Markdown 正文（标题用 ##/###，列表/待办/引用/代码块/表格自动转块）'),
      blocks: arr({ type: 'object' }, '可选：结构化块数组（仅需自定义 props/嵌套时使用）'),
      subpages: arr(obj({
        title: str('子页面标题'),
        icon: str('页面图标，目录见 create_page.icon'),
        markdown: str('子页面 Markdown 正文'),
        blocks: arr({ type: 'object' }),
      }, ['title']), '可选：同一次调用原子创建子页面树'),
    }, ['title']),
  },
  {
    name: 'edit_page',
    description: '高层编辑已有页面：同时支持改标题/图标/收藏/父页面、追加 Markdown、局部查找替换、替换章节、整页 Markdown 改写、底层块 ops 或插入附件。',
    schema: obj({
      page_id: str('页面 ID'),
      base_revision: int('读取时的 revision'),
      summary: str('修改摘要'),
      title: str('新标题'),
      icon: str('symbol:ID，矢量目录见 create_page.icon；空字符串清除'),
      favorite: bool('是否收藏'),
      parent_id: str('新父页面 ID，空字符串移到根目录'),
      cover_key: str('封面 ID，空字符串清除'),
      append_markdown: str('追加 Markdown（可配合 after_block_id 插入到指定块之后）'),
      after_block_id: str('插入锚点块 ID'),
      find_replace: arr(obj({
        find: str('要查找的原文'),
        replace: str('替换为'),
        all: bool('是否全部替换，默认 true'),
      }, ['find', 'replace']), '局部文本替换列表'),
      replace_section: obj({
        heading_id: str('章节标题块 ID'),
        markdown: str('该章节的新 Markdown 内容（不含标题本身或含新标题）'),
      }, ['heading_id', 'markdown']),
      markdown: str('整页 Markdown 改写（大幅删减会弹出确认卡片）'),
      operations: arr({ type: 'object' }, '底层块操作(insert/update/delete/reorder/replace_all)'),
      insert_attachment_id: str('将已上传附件插入此页面'),
    }, ['page_id', 'base_revision']),
  },
  {
    name: 'manage_pages',
    description: '页面生命周期与批量管理：复制、移动、批量整理、移入回收站、恢复、永久删除、清空回收站、恢复历史版本、撤销 AI 操作、导入 Markdown、导出页面。',
    schema: obj({
      action: {
        type: 'string',
        enum: [
          'duplicate', 'move', 'reorganize', 'trash', 'batch_trash',
          'restore', 'permanently_delete', 'empty_trash',
          'restore_revision', 'undo', 'import_markdown', 'export_page',
        ],
      },
      page_id: str('页面 ID'),
      base_revision: int('当前 revision'),
      title: str('复制后的新标题'),
      parent_id: str('目标父页面 ID，空字符串表示根目录'),
      moves: arr(obj({ page_id: str('页面 ID'), parent_id: str('父页面 ID'), base_revision: int('revision') }, ['page_id', 'parent_id', 'base_revision'])),
      targets: arr(obj({ page_id: str('页面 ID'), base_revision: int('revision') }, ['page_id', 'base_revision'])),
      revision: int('要恢复的历史版本号'),
      operation_id: str('要撤销的操作 ID'),
      attachment_ids: arr(str('附件 ID')),
      files: arr(obj({ name: str('文件名'), content: str('Markdown 正文') }, ['name', 'content'])),
    }, ['action']),
  },
  {
    name: 'manage_workspace',
    description: '工作区与系统管理：界面导航、修改设置与全局个人偏好、管理项目空间/对话/助手/附件、导出/恢复备份。',
    schema: obj({
      action: {
        type: 'string',
        enum: [
          'navigate', 'update_settings', 'save_project', 'delete_project',
          'update_thread', 'delete_threads', 'save_agent', 'delete_agent',
          'delete_attachment', 'export_workspace', 'restore_backup',
        ],
      },
      nav_action: { type: 'string', enum: ['open_page', 'open_thread', 'open_project', 'open_projects', 'open_notes', 'open_chats', 'open_settings', 'open_trash', 'search'] },
      page_id: str('页面 ID'),
      block_id: str('块 ID'),
      project_id: str('项目空间 ID（update_thread 传空字符串可移出项目）'),
      thread_id: str('对话 ID'),
      thread_ids: arr(str('对话 ID')),
      query: str('搜索词'),
      theme: { type: 'string', enum: ['system', 'light', 'dark'] },
      global_rules: str('全局个人偏好与长期规则（所有对话自动遵守）'),
      ai_avatar: { type: 'string', enum: [...AI_AVATAR_IDS] },
      default_model: str('provider:model'),
      editor_model: str('provider:model 或空字符串'),
      current_model: str('provider:model'),
      default_model_ref: str('项目默认模型 provider:model 或空字符串'),
      title: str('对话标题'),
      pinned: bool('是否置顶'),
      page_ids: arr(str('页面 ID')),
      knowledge_page_ids: arr(str('项目参考笔记 ID 列表')),
      default_parent_page_id: str('项目新建笔记默认父页面 ID，空字符串表示根目录'),
      permission: { type: 'string', enum: ['normal', 'create_only', 'read_only'], description: '笔记权限：normal 正常读写 / create_only 只新建 / read_only 仅对话只读' },
      style_id: str('对话输出风格 ID'),
      agent_id: str('助手 ID'),
      name: str('项目名或助手名'),
      icon: str('助手图标（emoji 或已有助手图标标识）'),
      enable_youtube: bool('启用 YouTube 搜索和字幕提取'),
      description: str('简短说明'),
      instructions: str('项目或助手固定指令'),
      scope: { type: 'string', enum: ['workspace', 'page'] },
      capability_profile: { type: 'string', enum: ['workspace_admin', 'dialogue_notes'] },
      attachment_id: str('附件 ID'),
    }, ['action']),
  },
  {
    name: 'workspace_batch',
    description: '在单轮内顺序执行多个工具步骤；后续步骤可用 "$prev.page_id" 或 "$step0.page_id" 引用前序结果，大幅减少往返轮次。传 atomic: true 可在某步失败时自动回滚前面可撤销步骤。',
    schema: obj({
      atomic: bool('可选，设为 true 时若中途报错会自动尝试回滚前面已完成的可撤销步骤'),
      steps: arr(obj({
        tool: str('工具名（如 create_page / edit_page / manage_pages / workspace_query）'),
        args: { type: 'object', description: '工具参数对象' },
      }, ['tool', 'args']), '按序执行的步骤（最多 12 步）'),
    }, ['steps']),
  },
  {
    name: 'ask_user_choices',
    dialogueAllowed: true,
    description: '意图有多种方案或落点不明时，生成 2~4 个可一键点选的交互选项卡片。',
    schema: obj({
      question: str('简短引导问题'),
      options: arr(obj({
        label: str('按钮标题(2~16字)'),
        description: str('可选简短说明'),
        reply: str('点选后发出的明确指令'),
      }, ['label', 'reply'])),
    }, ['question', 'options']),
  },
];

export const HIGH_LEVEL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'workspace_query',
  'edit_page',
  'manage_pages',
  'manage_workspace',
  'workspace_batch',
]);

export function getCompactToolSchemasForProfile(profile: AgentCapabilityProfile) {
  const list = profile === 'dialogue_notes'
    ? COMPACT_TOOLS.filter((t) => t.dialogueAllowed)
    : COMPACT_TOOLS;
  return {
    openai: list.map(({ name, description, schema }) => ({
      type: 'function' as const,
      function: { name, description, parameters: schema },
    })),
    anthropic: list.map(({ name, description, schema }) => ({
      name,
      description,
      input_schema: schema,
    })),
    gemini: list.map(({ name, description, schema }): FunctionDeclaration => ({
      name,
      description,
      parametersJsonSchema: schema,
    })),
  };
}

/** Map a `workspace_query` action to the corresponding legacy read tool name (for permission checks). */
const QUERY_ACTION_TO_LEGACY: Record<string, string> = {
  search: 'search_workspace',
  get_pages: 'batch_get_pages',
  list_pages: 'list_pages',
  list_trash: 'list_trash',
  list_recent: 'list_recent',
  find_duplicates: 'find_duplicate_pages',
  find_broken_refs: 'find_broken_references',
  list_revisions: 'list_page_revisions',
  read_revision: 'read_page_revision',
  list_projects: 'list_projects',
  get_project: 'get_project',
  list_threads: 'list_threads',
  get_thread: 'get_thread',
  list_agents: 'list_agents',
  list_attachments: 'list_attachments',
  read_attachment: 'read_attachment',
  attachment_refs: 'attachment_references',
  get_settings: 'get_settings',
  list_operations: 'list_tool_operations',
};

/** Parse Markdown text into BlockInput[] ready for createPage / patch_blocks. */
export function markdownToBlockInputs(markdown: string): BlockInput[] {
  const { blocks } = parseMarkdownToBlocks(markdown, () => 'blk-' + crypto.randomUUID(), { extractTitle: false });
  return blocks.map(({ id: _id, ...rest }) => rest);
}

/** Compact DSL rendering of a page for `workspace_query(get_pages)` / `search(include_content: true)`. */
export function renderCompactPagePayload(
  store: WorkspaceStore,
  page: PageWithBlocks,
  options: { blockId?: string; headingId?: string; offset?: number; limit?: number } = {},
) {
  let selected = options.blockId ? page.blocks.filter((b) => b.id === options.blockId) : page.blocks;
  if (options.headingId) {
    const start = page.blocks.findIndex((b) => b.id === options.headingId && b.type.startsWith('heading_'));
    if (start < 0) throw new Error('未找到指定章节标题');
    const depth = Number(page.blocks[start].type.slice(-1));
    const end = page.blocks.findIndex((b, idx) => idx > start && b.type.startsWith('heading_') && Number(b.type.slice(-1)) <= depth);
    selected = page.blocks.slice(start, end === -1 ? undefined : end);
  }
  const start = Math.max(0, Number.isSafeInteger(options.offset) ? Number(options.offset) : 0);
  const count = Math.min(180, Math.max(1, Number.isSafeInteger(options.limit) ? Number(options.limit) : 80));
  const slice = selected.slice(start, start + count);
  const slicedPage: PageWithBlocks = { ...page, blocks: slice };
  return {
    id: page.id,
    title: page.title,
    revision: page.revision,
    parentId: page.parentId,
    ...(page.deletedAt ? { in_trash: true } : {}),
    total_blocks: selected.length,
    offset: start,
    next_offset: start + count < selected.length ? start + count : null,
    content: renderPageForContext(store, slicedPage, 16_000),
  };
}

/** Resolve `$prev.field` and `$stepN.field` placeholders in `workspace_batch` arguments. */
function interpolateBatchArgs(value: unknown, stepOutputs: readonly Record<string, unknown>[]): unknown {
  if (typeof value === 'string') {
    const exactMatch = value.match(/^\$(prev|step(\d+))\.([a-zA-Z0-9_]+)$/);
    if (exactMatch) {
      const target = exactMatch[1] === 'prev'
        ? stepOutputs[stepOutputs.length - 1]
        : stepOutputs[Number(exactMatch[2])];
      if (target && exactMatch[3] in target) return target[exactMatch[3]];
      return value;
    }
    return value.replace(/\$(prev|step(\d+))\.([a-zA-Z0-9_]+)/g, (full, kind, idx, key) => {
      const target = kind === 'prev' ? stepOutputs[stepOutputs.length - 1] : stepOutputs[Number(idx)];
      if (target && target[key] !== undefined && target[key] !== null) return String(target[key]);
      return full;
    });
  }
  if (Array.isArray(value)) return value.map((item) => interpolateBatchArgs(item, stepOutputs));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Arguments).map(([k, v]) => [k, interpolateBatchArgs(v, stepOutputs)]));
  }
  return value;
}

export type LegacyExecutor = (
  name: string,
  args: Arguments,
  subCallSuffix?: string,
) => Promise<ToolExecutionResult>;

/**
 * Execute one of the high-level task tools by translating it cleanly onto the canonical
 * workspace tool pipeline (preserving 100% of authorization, confirmation gates, and undo).
 */
export async function executeHighLevelTool(
  store: WorkspaceStore,
  name: string,
  args: Arguments,
  allowedTools: ReadonlySet<string> | null | undefined,
  opId: string,
  execLegacy: LegacyExecutor,
): Promise<ToolExecutionResult> {
  const errResult = (message: string): ToolExecutionResult => ({
    receipt: { opId, toolName: name, status: 'error', summary: message, error: message },
    modelOutput: { ok: false, error: message },
  });

  if (name === 'workspace_query') {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    const legacyName = QUERY_ACTION_TO_LEGACY[action];
    if (!legacyName) return errResult('未知查询类型 ' + action);
    if (allowedTools && !allowedTools.has(legacyName)) {
      return errResult('当前 AI 助手未开放此操作权限（自由聊天只能读取内容和新建笔记）');
    }

    if (action === 'search') {
      const searchRes = await execLegacy('search_workspace', {
        query: args.query,
        kind: args.kind,
        limit: args.limit ?? 10,
      }, 'search');
      if (searchRes.receipt.status !== 'success' || args.include_content !== true) return searchRes;
      // Enrich top matching pages with compact DSL content in the SAME round!
      const titleMatches = Array.isArray(searchRes.modelOutput.titleMatches) ? searchRes.modelOutput.titleMatches as Array<{ kind: string; id: string }> : [];
      const contentMatches = Array.isArray(searchRes.modelOutput.contentMatches) ? searchRes.modelOutput.contentMatches as Array<{ kind: string; id: string }> : [];
      const pageIds = Array.from(new Set([...titleMatches, ...contentMatches].filter((m) => m.kind === 'page').map((m) => m.id))).slice(0, 4);
      const pages = pageIds
        .map((pid) => store.getPage(pid))
        .filter((p): p is PageWithBlocks => Boolean(p && !p.deletedAt))
        .map((p) => renderCompactPagePayload(store, p, { limit: 60 }));
      return {
        receipt: { ...searchRes.receipt, toolName: 'workspace_query', summary: `检索工作区并读取 ${pages.length} 篇命中页面` },
        modelOutput: { ...searchRes.modelOutput, pages },
      };
    }

    if (action === 'get_pages') {
      const rawIds = Array.isArray(args.page_ids)
        ? args.page_ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : typeof args.page_id === 'string' && args.page_id.trim()
          ? [args.page_id.trim()]
          : [];
      if (!rawIds.length) return errResult('缺少 page_id 或 page_ids');
      if (args.format === 'json') {
        return rawIds.length === 1
          ? execLegacy('get_page', { ...args, page_id: rawIds[0] }, 'get')
          : execLegacy('batch_get_pages', { ...args, page_ids: rawIds }, 'batch_get');
      }
      const includeTrash = args.include_trash === true;
      const pages: ReturnType<typeof renderCompactPagePayload>[] = [];
      const unavailable: Array<{ page_id: string; reason: string; title?: string }> = [];
      for (const pid of rawIds.slice(0, 10)) {
        const page = store.getPage(pid);
        if (!page) unavailable.push({ page_id: pid, reason: 'not_found' });
        else if (page.deletedAt && !includeTrash) unavailable.push({ page_id: pid, reason: 'trashed', title: page.title });
        else {
          pages.push(renderCompactPagePayload(store, page, {
            blockId: typeof args.block_id === 'string' ? args.block_id : undefined,
            headingId: typeof args.heading_id === 'string' ? args.heading_id : undefined,
            offset: Number.isSafeInteger(args.offset) ? Number(args.offset) : undefined,
            limit: Number.isSafeInteger(args.limit) ? Number(args.limit) : undefined,
          }));
        }
      }
      return {
        receipt: { opId, toolName: 'workspace_query', status: 'success', summary: `读取 ${pages.length} 个页面` },
        modelOutput: { ok: true, pages, ...(unavailable.length ? { unavailable } : {}) },
      };
    }

    return execLegacy(legacyName, args, action);
  }

  // All mutating high-level tools are strictly blocked for dialogue_notes
  if (allowedTools && !allowedTools.has('patch_blocks')) {
    return errResult('当前 AI 助手未开放此操作权限（自由聊天只能读取内容和新建笔记）');
  }

  if (name === 'edit_page') {
    const pageId = typeof args.page_id === 'string' ? args.page_id.trim() : '';
    let baseRev = Number(args.base_revision);
    if (!pageId || !Number.isSafeInteger(baseRev) || baseRev < 1) {
      return errResult('edit_page 需要有效的 page_id 和 base_revision');
    }
    const page = store.getPage(pageId);
    if (!page || page.deletedAt) return errResult('未找到页面 ' + pageId);

    const hasMeta = args.title !== undefined || args.icon !== undefined || args.favorite !== undefined
      || args.parent_id !== undefined || args.cover_key !== undefined;
    const ops: Arguments[] = Array.isArray(args.operations) ? [...(args.operations as Arguments[])] : [];

    // 1. Replace entire page from Markdown
    if (typeof args.markdown === 'string') {
      const blocks = markdownToBlockInputs(args.markdown);
      ops.push({ type: 'replace_all', blocks });
    }

    // 2. Replace a specific heading section from Markdown
    if (args.replace_section && typeof args.replace_section === 'object') {
      const sec = args.replace_section as { heading_id?: string; markdown?: string };
      const headingId = typeof sec.heading_id === 'string' ? sec.heading_id.trim() : '';
      const startIdx = page.blocks.findIndex((b) => b.id === headingId && b.type.startsWith('heading_'));
      if (startIdx < 0) return errResult('未找到指定章节标题 ' + headingId);
      const depth = Number(page.blocks[startIdx].type.slice(-1));
      const endIdx = page.blocks.findIndex((b, idx) => idx > startIdx && b.type.startsWith('heading_') && Number(b.type.slice(-1)) <= depth);
      const sectionBlocks = page.blocks.slice(startIdx + 1, endIdx === -1 ? undefined : endIdx);
      for (const blk of sectionBlocks) ops.push({ type: 'delete', blockId: blk.id });
      const newBlocks = markdownToBlockInputs(String(sec.markdown ?? ''));
      if (newBlocks.length) {
        ops.push({ type: 'insert', afterBlockId: headingId, blocks: newBlocks });
      }
    }

    // 3. Find & replace across blocks
    if (Array.isArray(args.find_replace) && args.find_replace.length) {
      const rules = args.find_replace as Array<{ find?: unknown; replace?: unknown; all?: unknown }>;
      let matchedAny = false;
      for (const blk of page.blocks) {
        let next = blk.content;
        for (const rule of rules) {
          const needle = typeof rule?.find === 'string' ? rule.find : '';
          if (!needle) continue;
          const repl = typeof rule?.replace === 'string' ? rule.replace : '';
          const replaceAll = rule?.all !== false;
          if (next.includes(needle)) {
            next = replaceAll ? next.split(needle).join(repl) : next.replace(needle, repl);
          }
        }
        if (next !== blk.content) {
          matchedAny = true;
          ops.push({ type: 'update', blockId: blk.id, content: next });
        }
      }
      if (!matchedAny && !ops.length && !hasMeta && typeof args.append_markdown !== 'string') {
        return errResult('未在页面中找到匹配的查找内容');
      }
    }

    // 4. Append Markdown blocks
    if (typeof args.append_markdown === 'string' && args.append_markdown.trim()) {
      const blocks = markdownToBlockInputs(args.append_markdown);
      if (blocks.length) {
        ops.push({
          type: 'insert',
          ...(typeof args.after_block_id === 'string' && args.after_block_id.trim() ? { afterBlockId: args.after_block_id.trim() } : {}),
          blocks,
        });
      }
    }

    // Plan, then commit: everything the later steps (metadata, attachment) can reject is checked before the first write, so a bad
    // parent_id / icon / attachment fails the whole edit instead of leaving the content step applied (review C12).
    // Anything unforeseen is rolled back by executeWorkspaceTool, which holds the page as it was before the call.
    if (hasMeta) {
      try { normalizeAiPageIcon(args.icon); } catch (error) { return errResult((error instanceof Error ? error.message : '页面图标无效') + '；页面未做任何修改'); }
      if (typeof args.parent_id === 'string' && args.parent_id.trim()) {
        const parentId = args.parent_id.trim();
        const parent = store.getPage(parentId);
        if (!parent || parent.deletedAt) return errResult('目标父页面不存在或在回收站中；页面未做任何修改');
        for (let cursor: string | null = parentId, hops = 0; cursor && hops < 100; hops++) {
          if (cursor === pageId) return errResult('不能将页面移动到自身或其子页面下；页面未做任何修改');
          cursor = store.getPage(cursor)?.parentId ?? null;
        }
      }
    }
    if (typeof args.insert_attachment_id === 'string' && args.insert_attachment_id.trim() && !store.getAttachment(args.insert_attachment_id.trim())) {
      return errResult('附件不存在；页面未做任何修改');
    }

    let lastResult: ToolExecutionResult | null = null;
    if (ops.length) {
      lastResult = await execLegacy('patch_blocks', {
        page_id: pageId,
        base_revision: baseRev,
        summary: typeof args.summary === 'string' ? args.summary : '编辑页面内容',
        operations: ops,
      }, 'patch');
      if (lastResult.receipt.status !== 'success') return lastResult;
      if (typeof lastResult.receipt.revision === 'number') baseRev = lastResult.receipt.revision;
    }

    if (hasMeta) {
      lastResult = await execLegacy('update_page', {
        page_id: pageId,
        base_revision: baseRev,
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.icon !== undefined ? { icon: args.icon } : {}),
        ...(args.favorite !== undefined ? { favorite: args.favorite } : {}),
        ...(args.parent_id !== undefined ? { parent_id: args.parent_id } : {}),
        ...(args.cover_key !== undefined ? { cover_key: args.cover_key } : {}),
      }, 'meta');
      if (lastResult.receipt.status !== 'success') return lastResult;
      if (typeof lastResult.receipt.revision === 'number') baseRev = lastResult.receipt.revision;
    }

    if (typeof args.insert_attachment_id === 'string' && args.insert_attachment_id.trim()) {
      lastResult = await execLegacy('insert_attachment', {
        attachment_id: args.insert_attachment_id.trim(),
        page_id: pageId,
        base_revision: baseRev,
        ...(typeof args.after_block_id === 'string' ? { after_block_id: args.after_block_id } : {}),
      }, 'attach');
    }

    return lastResult ?? errResult('edit_page 至少需要指定一项修改（metadata / append_markdown / find_replace / replace_section / markdown / operations / insert_attachment_id）');
  }

  if (name === 'manage_pages') {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    const map: Record<string, string> = {
      duplicate: 'duplicate_page',
      move: 'move_page',
      reorganize: 'reorganize_pages',
      trash: 'trash_page',
      batch_trash: 'batch_trash_pages',
      restore: 'restore_page',
      permanently_delete: 'permanently_delete_page',
      empty_trash: 'empty_trash',
      restore_revision: 'restore_page_revision',
      undo: 'undo_operation',
      import_markdown: 'import_markdown',
      export_page: 'export_page',
    };
    const legacyName = map[action];
    if (!legacyName) return errResult('未知页面管理操作 ' + action);
    return execLegacy(legacyName, args, action);
  }

  if (name === 'manage_workspace') {
    const action = typeof args.action === 'string' ? args.action.trim() : '';
    if (action === 'navigate') {
      return execLegacy('navigate_workspace', { ...args, action: args.nav_action }, 'nav');
    }
    const map: Record<string, string> = {
      update_settings: 'update_settings',
      save_project: 'save_project',
      delete_project: 'delete_project',
      update_thread: 'update_thread',
      delete_threads: 'delete_threads',
      save_agent: 'save_agent',
      delete_agent: 'delete_agent',
      delete_attachment: 'delete_attachment',
      export_workspace: 'export_workspace',
      restore_backup: 'restore_backup',
    };
    const legacyName = map[action];
    if (!legacyName) return errResult('未知工作区管理操作 ' + action);
    return execLegacy(legacyName, args, action);
  }

  if (name === 'workspace_batch') {
    const steps = Array.isArray(args.steps) ? (args.steps as Array<{ tool?: unknown; args?: unknown }>) : [];
    const atomicMode = args.atomic === true;
    if (!steps.length || steps.length > 12) return errResult('workspace_batch 需要 1~12 个步骤');
    const outputs: Record<string, unknown>[] = [];
    const completedReceipts: ToolExecutionResult['receipt'][] = [];
    let lastReceipt = null as ToolExecutionResult['receipt'] | null;
    let lastClientAction: ToolExecutionResult['receipt']['clientAction'];
    let anyWorkspaceChanged = false;
    for (let i = 0; i < steps.length; i++) {
      const stepTool = typeof steps[i]?.tool === 'string' ? steps[i].tool as string : '';
      const rawStepArgs = steps[i]?.args && typeof steps[i].args === 'object' ? (steps[i].args as Arguments) : {};
      if (!stepTool || stepTool === 'workspace_batch') return errResult(`第 ${i + 1} 步工具名无效`);
      const resolvedArgs = interpolateBatchArgs(rawStepArgs, outputs) as Arguments;
      const res = await execLegacy(stepTool, resolvedArgs, `step${i}`);
      outputs.push(res.modelOutput);
      lastReceipt = res.receipt;
      if (res.receipt.clientAction) lastClientAction = res.receipt.clientAction;
      if (res.receipt.workspaceChanged) anyWorkspaceChanged = true;
      if (res.receipt.status === 'pending_confirmation' || res.receipt.status === 'error') {
        let rolledBack = false;
        const rollbackErrors: string[] = [];
        const reversibleOps = completedReceipts.filter((r) => r.reversible).map((r) => r.opId);
        if (atomicMode && res.receipt.status === 'error' && reversibleOps.length > 0) {
          rolledBack = true;
          for (const subOpId of reversibleOps.slice().reverse()) {
            const undoRes = await execLegacy('undo_operation', { operation_id: subOpId }, `rollback_${subOpId}`);
            if (undoRes.receipt.status !== 'success') {
              rolledBack = false;
              rollbackErrors.push(undoRes.receipt.error || `回滚 ${subOpId} 失败`);
            }
          }
        }
        const partialNote =
          completedReceipts.length > 0
            ? rolledBack
              ? `（前 ${completedReceipts.length} 步已自动回滚）`
              : `（前 ${completedReceipts.length} 步已完成，第 ${i + 1} 步${res.receipt.status === 'pending_confirmation' ? '待确认' : '失败'}）`
            : '';
        return {
          receipt: {
            ...res.receipt,
            summary: res.receipt.summary + partialNote,
            batchSummary: {
              completed: rolledBack ? 0 : completedReceipts.length,
              total: steps.length,
              failedStep: i + 1,
              rolledBack,
              undoOpIds: rolledBack ? [] : reversibleOps,
            },
          },
          modelOutput: {
            ok: false,
            stopped_at_step: i,
            completed: rolledBack ? 0 : completedReceipts.length,
            total: steps.length,
            rolled_back: rolledBack,
            ...(rollbackErrors.length ? { rollback_errors: rollbackErrors } : {}),
            undo_op_ids: rolledBack ? [] : reversibleOps,
            results: outputs,
            error: res.receipt.error,
            status: res.receipt.status,
          },
        };
      }
      completedReceipts.push(res.receipt);
    }
    const undoOpIds = completedReceipts.filter((r) => r.reversible).map((r) => r.opId);
    return {
      receipt: {
        opId,
        toolName: 'workspace_batch',
        status: 'success',
        summary: `批量完成 ${steps.length} 步操作`,
        pageId: lastReceipt?.pageId,
        pageTitle: lastReceipt?.pageTitle,
        revision: lastReceipt?.revision,
        ...(lastClientAction ? { clientAction: lastClientAction } : {}),
        workspaceChanged: anyWorkspaceChanged || outputs.some(out => Boolean(out.page_id || out.project_id || out.workspace_changed)),
        reversible: undoOpIds.length > 0,
        batchSummary: {
          completed: steps.length,
          total: steps.length,
          undoOpIds,
        },
      },
      modelOutput: { ok: true, completed: steps.length, total: steps.length, undo_op_ids: undoOpIds, results: outputs },
    };
  }

  return errResult('未知高层工具 ' + name);
}
