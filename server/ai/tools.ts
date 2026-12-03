import crypto from 'node:crypto';
import { type FunctionDeclaration } from '@google/genai';
import type { AgentCapabilityProfile, BlockInput, BlockOperation, ClientAction, ContextScope, PageWithBlocks, ToolChoiceOption, ToolReceipt } from '../../src/types/workspace';
import { blocksToMarkdown, buildImportPreview, extractBacklinkIds, extractBlockPlainText, isValidBlockType } from '../../src/lib/workspaceLogic';
import { RevisionConflictError, type WorkspaceStore } from '../db/store';
import type { AttachmentService } from '../files/attachments';
import type { WorkspaceDatabase } from '../db/seed';
import { getAllowedToolNames } from './agentProfiles';
import { resolveModelRef } from './providers';
import { authorizePageTarget, authorizeTool, shouldOfferConfirmation, type ToolIntent } from './toolAuthorization';

class NeedsConfirmationError extends Error {
  constructor(readonly confirmSummary: string) {
    super(confirmSummary);
  }
}

type Arguments = Record<string, unknown>;
type Specification = Record<string, unknown>;
interface ToolContext {
  runId: string;
  toolCallId: string;
  userInstruction: string;
  scope?: ContextScope;
  threadId?: string;
  resumeFrom?: string;
  attachments?: AttachmentService;
  signal?: AbortSignal;
  timeZone?: string;
  backup?: WorkspaceDatabase;
  source?: 'user' | 'ai';
  allowedTools?: ReadonlySet<string> | null;
  /** True only when invoked after the user explicitly tapped "确认执行" on a confirmation card. */
  confirmed?: boolean;
  cancelThread?: (threadId: string) => void;
}

export interface ToolExecutionResult {
  receipt: ToolReceipt;
  modelOutput: Record<string, unknown>;
}

const string = (description: string) => ({ type: 'string', description });
const integer = (description: string) => ({ type: 'integer', description });
const boolean = (description: string) => ({ type: 'boolean', description });
const array = (items: Specification) => ({ type: 'array', items });
const object = (properties: Record<string, Specification>, required: string[] = []) => ({
  type: 'object', properties, ...(required.length ? { required } : {}),
});
const id = string('稳定实体 ID');
const title = string('页面或对话标题');
const revision = integer('读取时看到的 revision，用于并发校验');
const offset = integer('从零开始的分页位置');
const limit = integer('本次读取上限');
const blockTypes = ['paragraph', 'heading_1', 'heading_2', 'heading_3', 'bullet_list', 'numbered_list', 'todo', 'toggle', 'quote', 'callout', 'table', 'code', 'image', 'attachment', 'subpage', 'divider'];
const blockSpec = object({
  id, parentBlockId: string('父内容块 ID，省略表示根块'),
  type: { type: 'string', enum: blockTypes }, content: string('正文，可用 Markdown 标记；引用格式 [[pageId|标题]]'),
  props: object({
    checked: boolean('待办完成状态'), collapsed: boolean('折叠状态'), details: string('折叠正文'),
    icon: string('图标'), language: string('代码语言'), rows: array(array(string('表格单元格'))),
    url: string('工作区附件链接或用户提供的链接'), attachmentId: id, fileName: string('附件名'),
    fileSize: integer('附件大小'), mimeType: string('文件类型'), caption: string('图片说明'),
    targetPageId: id, align: { type: 'string', enum: ['left', 'center', 'right'] },
    textColor: string('文字颜色'), backgroundColor: string('背景颜色'),
  }),
  props_json: string('可选。原始 props JSON，用于无损复制已有富文本结构'),
}, ['type']);
const blockOperation = object({
  type: { type: 'string', enum: ['insert', 'update', 'delete', 'reorder', 'replace_all'] },
  blockId: id, afterBlockId: id, parentBlockId: id, move_to_root: boolean('将目标块移到根级'),
  content: string('新正文，省略表示保留'), blockType: { type: 'string', enum: blockTypes },
  props_json: string('要更新的 props JSON'), block: blockSpec, blocks: array(blockSpec), blockIds: array(id),
}, ['type']);
const metadata = {
  page_id: id, base_revision: revision, title, icon: string('表情图标，空字符串清除'),
  favorite: boolean('是否收藏'), parent_id: string('父页面 ID，空字符串表示移入根目录'),
  cover_key: string('已有封面 ID，空字符串清除'),
};

function declare(name: string, description: string, schema: Specification, write?: ToolIntent) {
  return { name, description, schema, write };
}

export const workspaceTools = [
  declare('search_workspace', '在标题、正文和对话中搜索，返回含块 ID 的命中。', object({ query: string('搜索词'), kind: { type: 'string', enum: ['page', 'thread', 'all'] }, limit }, ['query'])),
  declare('list_pages', '分页枚举全部页面、根页面或指定页面的子页面。', object({ parent_id: id, roots_only: boolean('仅根页面'), offset, limit })),
  declare('get_page', '用结构化块阅读页面，返回 total 和 next_offset。必须读到 next_offset 为 null 才能说已读完全。默认只读正常页面，查阅回收站页面需传 include_trash: true。', object({ page_id: id, block_id: id, heading_id: id, include_trash: boolean('是否允许只读查看回收站中的页面'), offset, limit }, ['page_id'])),
  declare('batch_get_pages', '一次读取多个页面，返回 pages 与不可读的 unavailable 列表（不会因单个缺失或回收站页面导致整批失败）。可按每个页面的 next_offset 分页。', object({ page_ids: array(id), include_trash: boolean('是否允许只读查看回收站中的页面'), offset, limit }, ['page_ids'])),
  declare('list_children', '列出子页面。', object({ page_id: id }, ['page_id'])),
  declare('find_duplicate_pages', '查找正文完全一致的页面，用于整理重复笔记。', object({ offset, limit })),
  declare('find_broken_references', '查找指向不存在或已移入回收站页面的块引用。', object({ offset, limit })),
  declare('list_trash', '查看回收站，可分页。', object({ offset, limit })),
  declare('list_recent', '读取最近访问记录。', object({})),
  declare('create_page', '在根或父页面下创建页面，可以写入所有编辑器块类型。', object({ title, icon: metadata.icon, parent_id: id, blocks: array(blockSpec) }, ['title']), 'write'),
  declare('duplicate_page', '复制指定页面正文、图标和封面。', object({ page_id: id, title }, ['page_id']), 'write'),
  declare('update_page', '修改页面名称、父页面、封面、图标或收藏状态。仅填写需要改变的字段。', object(metadata, ['page_id', 'base_revision']), 'write'),
  declare('move_page', '移动页面或调整页面元数据。空 parent_id 表示根页面。', object(metadata, ['page_id', 'base_revision']), 'write'),
  declare('reorganize_pages', '在一个事务中移动多个页面。按需设置父页面和读取时的版本。', object({ moves: array(object({ page_id: id, parent_id: metadata.parent_id, base_revision: revision }, ['page_id', 'parent_id', 'base_revision'])) }, ['moves']), 'write'),
  declare('patch_blocks', '按版本执行块插入、编辑、删除、重排和嵌套移动。只修改相关块，保留其余格式。复制块时使用 insert 和新 ID。', object({ page_id: id, base_revision: revision, summary: string('写入摘要'), operations: array(blockOperation) }, ['page_id', 'base_revision', 'operations']), 'write'),
  declare('trash_page', '直接移入回收站。已经明确要求删除时调用，不需要确认。', object({ page_id: id, base_revision: revision }, ['page_id', 'base_revision']), 'trash'),
  declare('batch_trash_pages', '事务内将多个确定的页面移入回收站。', object({ targets: array(object({ page_id: id, base_revision: revision }, ['page_id', 'base_revision'])) }, ['targets']), 'trash'),
  declare('permanently_delete_page', '执行用户明确要求的永久删除。普通删除使用 trash_page。', object({ page_id: id, base_revision: revision }, ['page_id', 'base_revision']), 'permanent'),
  declare('empty_trash', '仅在用户要求清空回收站时执行。', object({}), 'empty_trash'),
  declare('restore_page', '从回收站恢复指定页面。', object({ page_id: id }, ['page_id']), 'restore'),
  declare('list_page_revisions', '查询页面版本、时间、摘要与操作者。', object({ page_id: id, offset, limit }, ['page_id'])),
  declare('read_page_revision', '分页读取历史版本快照，以便比较历史正文。', object({ page_id: id, revision, offset, limit }, ['page_id', 'revision'])),
  declare('restore_page_revision', '使用当前 revision 校验并恢复指定历史版本。', object({ page_id: id, revision, base_revision: revision }, ['page_id', 'revision', 'base_revision']), 'restore'),
  declare('list_tool_operations', '查询工作区 AI 写入回执及可恢复信息。', object({ task_id: id, offset, limit })),
  declare('undo_operation', '在仍可安全恢复时撤销指定 AI 写入。', object({ operation_id: id }, ['operation_id']), 'restore'),
  declare('list_threads', '分页列出历史对话，可配合 search_workspace 搜索对话。', object({ offset, limit })),
  declare('get_thread', '按消息分页读取用户指定的对话。', object({ thread_id: id, offset, limit }, ['thread_id'])),
  declare('update_thread', '重命名、置顶、切换指定模型或更新对话的页面引用范围。', object({ thread_id: id, title, pinned: boolean('置顶状态'), model_ref: string('provider:model'), page_ids: array(id) }, ['thread_id']), 'write'),
  declare('delete_threads', '直接删除用户指定的对话。', object({ thread_ids: array(id) }, ['thread_ids']), 'delete_thread'),
  declare('list_agents', '列出已有个人代理的配置。', object({})),
  declare('save_agent', '创建或修改个人代理；已有代理仅填写需要修改的字段。', object({ agent_id: id, name: title, icon: metadata.icon, description: string('简短说明'), instructions: string('代理指令'), scope: { type: 'string', enum: ['workspace', 'page'] }, capability_profile: { type: 'string', enum: ['workspace_admin', 'dialogue_notes'] } }), 'write'),
  declare('delete_agent', '删除用户指定的自定义代理。', object({ agent_id: id }, ['agent_id']), 'delete_agent'),
  declare('list_attachments', '查询用户在工作区上传的原始附件与解析状态。', object({ query: string('文件名关键字'), offset, limit })),
  declare('read_attachment', '按字符分段读取已解析的实际附件正文。检查状态、total 和 next_offset。', object({ attachment_id: id, offset, limit }, ['attachment_id'])),
  declare('attachment_references', '查询附件被哪些页面内容块或对话引用。', object({ attachment_id: id }, ['attachment_id'])),
  declare('insert_attachment', '将已上传附件作为正确类型的块插到指定页面。', object({ attachment_id: id, page_id: id, base_revision: revision, after_block_id: id }, ['attachment_id', 'page_id', 'base_revision']), 'write'),
  declare('delete_attachment', '移除未被引用的指定附件。', object({ attachment_id: id }, ['attachment_id']), 'delete_attachment'),
  declare('get_settings', '读取主题和默认模型等非敏感设置。', object({})),
  declare('update_settings', '按用户要求修改主题、默认模型、编辑器模型或当前对话模型。', object({ theme: { type: 'string', enum: ['system', 'light', 'dark'] }, default_model: string('provider:model'), editor_model: string('provider:model 或空字符串'), current_model: string('provider:model') }), 'settings'),
  declare('import_markdown', '把用户提供的文件正文导入工作区。可以读取已上传的 txt 或 Markdown。', object({ parent_id: id, attachment_ids: array(id), files: array(object({ name: title, content: string('Markdown 正文') }, ['name', 'content'])) }), 'write'),
  declare('export_workspace', '创建包含工作区内容与附件的本地备份下载。', object({}), 'export'),
  declare('export_page', '导出指定页面为 Markdown。', object({ page_id: id }, ['page_id']), 'export'),
  declare('restore_backup', '从指定且已上传的有效工作区备份恢复。', object({ attachment_id: id }, ['attachment_id']), 'restore_backup'),
  declare('navigate_workspace', '执行用户明确要求的界面定位、打开页面、对话、设置、回收站或搜索。', object({
    action: { type: 'string', enum: ['open_page', 'open_thread', 'open_settings', 'open_trash', 'search'] },
    page_id: id, block_id: id, thread_id: id, query: string('界面中显示的搜索词'),
  }, ['action']), 'navigate'),
  declare('ask_user_choices', '当用户意图有多种合理方案、落点不明确或需要选择偏好时，生成 2~4 个可一键点选的交互选项卡片，让用户轻点即可继续，而不是报错或让用户手动打长字。', object({
    question: string('简短明确的引导问题'),
    options: array(object({
      label: string('按钮主标题，简洁明了（2~16字）'),
      description: string('可选的简短补充说明'),
      reply: string('用户点击该选项后将发出的明确执行指令'),
    }, ['label', 'reply'])),
  }, ['question', 'options'])),
];

const toolsByName = new Map(workspaceTools.map((tool) => [tool.name, tool]));

export const OPENAI_TOOLS_SCHEMA = workspaceTools.map(({ name, description, schema }) => ({
  type: 'function', function: { name, description, parameters: schema },
}));
export const ANTHROPIC_TOOLS_SCHEMA = workspaceTools.map(({ name, description, schema }) => ({ name, description, input_schema: schema }));
export const GEMINI_TOOL_DECLARATIONS: FunctionDeclaration[] = workspaceTools.map(({ name, description, schema }) => ({
  name, description, parametersJsonSchema: schema,
}));

export function getToolSchemasForAllowed(allowedTools?: ReadonlySet<string> | null) {
  if (!allowedTools) {
    return {
      openai: OPENAI_TOOLS_SCHEMA,
      anthropic: ANTHROPIC_TOOLS_SCHEMA,
      gemini: GEMINI_TOOL_DECLARATIONS,
    };
  }
  const filtered = workspaceTools.filter((tool) => allowedTools.has(tool.name));
  return {
    openai: filtered.map(({ name, description, schema }) => ({
      type: 'function', function: { name, description, parameters: schema },
    })),
    anthropic: filtered.map(({ name, description, schema }) => ({ name, description, input_schema: schema })),
    gemini: filtered.map(({ name, description, schema }): FunctionDeclaration => ({
      name, description, parametersJsonSchema: schema,
    })),
  };
}

export function getToolSchemasForProfile(profile: AgentCapabilityProfile) {
  return getToolSchemasForAllowed(getAllowedToolNames(profile));
}

function pagination<T>(rows: readonly T[], args: Arguments, defaultLimit = 40, maxLimit = 150) {
  const start = Math.max(0, Number.isSafeInteger(args.offset) ? Number(args.offset) : 0);
  const count = Math.min(maxLimit, Math.max(1, Number.isSafeInteger(args.limit) ? Number(args.limit) : defaultLimit));
  return { items: rows.slice(start, start + count), offset: start, total: rows.length, next_offset: start + count < rows.length ? start + count : null };
}

function value(args: Arguments, key: string): string {
  const result = args[key];
  if (typeof result !== 'string' || !result.trim()) throw new Error('缺少有效参数 ' + key);
  return result.trim();
}

function revisionOf(args: Arguments, key = 'base_revision'): number {
  if (!Number.isSafeInteger(args[key]) || Number(args[key]) < 1) throw new Error('请先读取当前页面版本');
  return Number(args[key]);
}

function records(input: unknown, max = 100): Arguments[] {
  if (!Array.isArray(input) || input.length > max || input.some((entry) => !entry || Array.isArray(entry) || typeof entry !== 'object')) throw new Error('列表参数无效或超出本批操作大小');
  return input;
}

function ids(input: unknown, max = 100): string[] {
  if (!Array.isArray(input) || input.length > max || input.some((item) => typeof item !== 'string' || !item.trim())) throw new Error('实体 ID 列表无效');
  return Array.from(new Set(input));
}

function properties(input: Arguments): BlockInput['props'] {
  const source = typeof input.props_json === 'string' ? JSON.parse(input.props_json) : input.props;
  if (source === undefined) return {};
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('内容块属性无效');
  return source;
}

function block(input: Arguments): BlockInput {
  const type = input.type ?? 'paragraph';
  if (typeof type !== 'string' || !isValidBlockType(type)) throw new Error('不支持的块类型');
  return {
    id: typeof input.id === 'string' ? input.id : undefined, type,
    parentBlockId: typeof input.parentBlockId === 'string' ? input.parentBlockId : null,
    content: typeof input.content === 'string' ? input.content : '', props: properties(input),
  };
}

function operations(input: unknown): BlockOperation[] {
  return records(input, 500).map((op) => {
    const blockId = typeof (op.blockId ?? op.block_id) === 'string' ? String(op.blockId ?? op.block_id) : '';
    switch (op.type) {
      case 'insert': {
        const rawAfter = op.afterBlockId ?? op.after_block_id;
        const afterBlockId = rawAfter === null ? null : typeof rawAfter === 'string' ? rawAfter : undefined;
        const blockSource = (op.block && typeof op.block === 'object' && !Array.isArray(op.block))
          ? (op.block as Arguments)
          : ({ ...op, type: op.blockType ?? op.block_type ?? 'paragraph' } as Arguments);
        return { type: 'insert', afterBlockId, block: block(blockSource) };
      }
      case 'replace_all': return { type: 'replace_all', blocks: records(op.blocks, 3_000).map(block) };
      case 'reorder': return { type: 'reorder', blockIds: ids(op.blockIds, 3_000) };
      case 'delete':
        if (!blockId) throw new Error('缺少要删除的块 ID');
        return { type: 'delete', blockId };
      case 'update': {
        if (!blockId) throw new Error('缺少要更新的块 ID');
        const kind = op.blockType ?? op.block_type;
        if (kind !== undefined && (typeof kind !== 'string' || !isValidBlockType(kind))) throw new Error('不支持的块类型');
        return { type: 'update', blockId,
          content: typeof op.content === 'string' ? op.content : undefined,
          blockType: kind as BlockInput['type'] | undefined,
          parentBlockId: op.move_to_root ? null : typeof op.parentBlockId === 'string' ? op.parentBlockId : undefined,
          props: op.props_json !== undefined || op.props !== undefined ? properties(op) : undefined,
        };
      }
      default: throw new Error('未知内容块操作');
    }
  });
}

function requirePage(store: WorkspaceStore, pageId: string, includeTrash = false): PageWithBlocks {
  const page = store.getPage(pageId);
  if (!page) throw new Error('未找到页面 ' + pageId);
  if (page.deletedAt && !includeTrash) {
    throw new Error(`页面「${page.title || pageId}」(${pageId}) 已在回收站中（如需查看内容请传 include_trash: true）`);
  }
  return page;
}

function pageData(store: WorkspaceStore, page: PageWithBlocks, args: Arguments) {
  const { blocks, ...meta } = page;
  let selected = args.block_id ? blocks.filter((item) => item.id === args.block_id) : blocks;
  if (typeof args.heading_id === 'string') {
    const start = blocks.findIndex((entry) => entry.id === args.heading_id && entry.type.startsWith('heading_'));
    if (start < 0) throw new Error('未找到指定章节标题');
    const depth = Number(blocks[start].type.slice(-1));
    const end = blocks.findIndex((entry, index) => index > start && entry.type.startsWith('heading_') && Number(entry.type.slice(-1)) <= depth);
    selected = blocks.slice(start, end === -1 ? undefined : end);
  }
  if (args.block_id && !selected.length) throw new Error('未找到指定内容块');
  const paged = pagination(selected, args, 80, 180);
  const enrichedItems = paged.items.map((item) => {
    if (item.type !== 'subpage' || !item.props.targetPageId) return item;
    const target = store.getPage(item.props.targetPageId);
    const target_status = !target ? 'missing' : target.deletedAt ? 'trashed' : 'active';
    return { ...item, target_status };
  });
  return { ...meta, in_trash: Boolean(page.deletedAt), blocks: { ...paged, items: enrichedItems } };
}

function parsedAttachment(store: WorkspaceStore, attachmentId: string) {
  const attachment = store.getAttachment(attachmentId);
  if (!attachment) throw new Error('附件不存在');
  return attachment;
}

function matchNamedTarget(prompt: string, title: string, id: string, period: RegExp): boolean {
  return prompt.includes(id) || (title && prompt.includes(title)) || period.test(prompt);
}

function buildConfirmationSummary(store: WorkspaceStore, name: string, args: Arguments): string {
  switch (name) {
    case 'trash_page': {
      const pid = typeof args.page_id === 'string' ? args.page_id.trim() : '';
      const page = pid ? store.getPage(pid) : undefined;
      return `确认将「${page?.title || pid || '指定页面'}」移入回收站？`;
    }
    case 'batch_trash_pages': {
      const count = Array.isArray(args.targets) ? args.targets.length : 0;
      return `确认将 ${count || '指定'} 个页面移入回收站？`;
    }
    case 'permanently_delete_page': {
      const pid = typeof args.page_id === 'string' ? args.page_id.trim() : '';
      const page = pid ? store.getPage(pid) : undefined;
      return `确认永久删除「${page?.title || pid || '指定页面'}」？（不可恢复）`;
    }
    case 'empty_trash': {
      const count = store.listTrashedPages().length;
      return `确认清空回收站（永久删除 ${count} 个页面）？`;
    }
    case 'delete_threads': {
      const count = Array.isArray(args.thread_ids) ? args.thread_ids.length : 0;
      return `确认删除 ${count || '指定'} 条对话记录？`;
    }
    case 'delete_agent': {
      const aid = typeof args.agent_id === 'string' ? args.agent_id.trim() : '';
      const agent = store.listAgents().find((a) => a.id === aid);
      return `确认删除个人代理「${agent?.name || aid || '指定代理'}」？`;
    }
    case 'delete_attachment': {
      const attId = typeof args.attachment_id === 'string' ? args.attachment_id.trim() : '';
      const att = attId ? store.getAttachment(attId) : undefined;
      return `确认移除附件「${att?.fileName || attId || '指定附件'}」？`;
    }
    case 'restore_backup':
      return '确认从备份恢复整个工作区？（将替换当前数据）';
    default:
      return '确认执行此敏感操作？';
  }
}

function runTool(store: WorkspaceStore, name: string, args: Arguments, context: ToolContext, opId: string): ToolExecutionResult {
  const scope = context.scope ?? { mode: 'workspace', pageIds: [] };
  const success = (summary: string, output: Arguments = {}, fields: Partial<ToolReceipt> = {}): ToolExecutionResult => ({
    receipt: { opId, toolName: name, status: 'success', summary, ...fields }, modelOutput: { ok: true, ...output },
  });
  const pageResult = (summary: string, page: PageWithBlocks, previousRevision?: number) => success(summary,
    { page_id: page.id, title: page.title, revision: page.revision },
    { pageId: page.id, pageTitle: page.title, pageIcon: page.icon, revision: page.revision, previousRevision });
  const action = (clientAction: ClientAction, summary: string) => success(summary, { client_action: clientAction.type }, { clientAction });
  const targetPage = (targetArgs: Arguments, intent: ToolIntent) => {
    const page = requirePage(store, value(targetArgs, 'page_id'), intent === 'permanent');
    if (!context.confirmed && !authorizePageTarget(intent, context.userInstruction, scope, page)) {
      if (shouldOfferConfirmation(intent, context.userInstruction)) {
        throw new NeedsConfirmationError(buildConfirmationSummary(store, name, args));
      }
      throw new Error('请识别用户明确指定的删除目标');
    }
    if (!context.confirmed && /空白|空页面|\bblank\b/i.test(context.userInstruction) && page.blocks.some((item) => extractBlockPlainText(item).trim() || item.type === 'image' || item.type === 'attachment' || item.type === 'subpage')) {
      throw new Error('页面包含内容，不符合空白页面条件');
    }
    return page;
  };
  switch (name) {
    case 'search_workspace':
      return success('检索工作区', store.searchWorkspace(value(args, 'query'), args.kind === 'page' ? ['page'] : args.kind === 'thread' ? ['thread'] : ['page', 'thread'], Math.min(80, Math.max(1, Number(args.limit) || 10))));
    case 'get_page': {
      const includeTrash = args.include_trash === true;
      const page = requirePage(store, value(args, 'page_id'), includeTrash);
      return success((page.deletedAt ? '读取回收站页面「' : '读取「') + page.title + '」', pageData(store, page, args));
    }
    case 'batch_get_pages': {
      const includeTrash = args.include_trash === true;
      const pageIds = ids(args.page_ids, 10);
      const found: ReturnType<typeof pageData>[] = [];
      const unavailable: Array<{ page_id: string; reason: 'trashed' | 'not_found'; title?: string }> = [];
      const batchArgs = { ...args, limit: Math.min(50, Number(args.limit) || 20) };
      for (const pageId of pageIds) {
        const page = store.getPage(pageId);
        if (!page) {
          unavailable.push({ page_id: pageId, reason: 'not_found' });
        } else if (page.deletedAt && !includeTrash) {
          unavailable.push({ page_id: pageId, reason: 'trashed', title: page.title });
        } else {
          found.push(pageData(store, page, batchArgs));
        }
      }
      return success(
        found.length ? `批量读取 ${found.length} 个页面` : '批量读取页面（无可用正常页面）',
        { pages: found, ...(unavailable.length ? { unavailable } : {}) },
      );
    }
    case 'list_pages':
      return success('列出页面', pagination(store.listActivePages().filter((page) => args.roots_only ? !page.parentId : typeof args.parent_id === 'string' ? page.parentId === args.parent_id : true), args));
    case 'list_children':
      return success('列出子页面', { children: requirePage(store, value(args, 'page_id')).children });
    case 'list_trash': return success('查看回收站', pagination(store.listTrashedPages(), args));
    case 'list_recent': return success('读取最近访问', { recent: store.getRecent() });
    case 'find_duplicate_pages': {
      const groups = new Map<string, { id: string; title: string }[]>();
      for (const page of store.listActivePages()) {
        const full = store.getPage(page.id)!;
        const key = blocksToMarkdown('', full.blocks).trim();
        if (!full.blocks.some((entry) => extractBlockPlainText(entry).trim())) continue;
        const peers = groups.get(key) ?? [];
        peers.push({ id: page.id, title: page.title });
        groups.set(key, peers);
      }
      return success('查找重复页面', pagination([...groups.values()].filter((group) => group.length > 1), args));
    }
    case 'find_broken_references': {
      const references = store.listActivePages().flatMap((page) => store.getPage(page.id)!.blocks.flatMap((entry) =>
        extractBacklinkIds([entry]).flatMap((targetId) => {
          const target = store.getPage(targetId);
          if (target && !target.deletedAt) return [];
          return [{
            pageId: page.id,
            pageTitle: page.title,
            blockId: entry.id,
            targetId,
            reason: target?.deletedAt ? 'trashed' : 'missing',
            ...(target?.title ? { targetTitle: target.title } : {}),
          }];
        })));
      return success('查找失效引用', pagination(references, args));
    }
    case 'create_page': {
      const parentId = typeof args.parent_id === 'string' ? args.parent_id || null : null;
      const created = store.createPage({
        title: value(args, 'title'),
        parentId,
        icon: typeof args.icon === 'string' ? args.icon : undefined,
        blocks: args.blocks ? records(args.blocks, 3_000).map(block) : undefined,
        actor: 'ai',
        opId,
      });
      const result = pageResult('已创建页面', created);
      if (parentId) {
        const parent = store.getPage(parentId);
        if (parent) {
          result.modelOutput.parent_id = parent.id;
          result.modelOutput.parent_revision = parent.revision;
          result.modelOutput.parent_link_inserted = true;
        }
      }
      return result;
    }
    case 'duplicate_page':
      return pageResult('已复制页面', store.duplicatePage(value(args, 'page_id'), typeof args.title === 'string' ? args.title : undefined, 'ai', opId));
    case 'update_page':
    case 'move_page': {
      const previous = requirePage(store, value(args, 'page_id'));
      const updated = store.updatePageMetadata(previous.id, {
        title: typeof args.title === 'string' ? args.title : undefined,
        parentId: typeof args.parent_id === 'string' ? args.parent_id || null : undefined,
        icon: typeof args.icon === 'string' ? args.icon || null : undefined,
        coverKey: typeof args.cover_key === 'string' ? args.cover_key || null : undefined,
        favorite: typeof args.favorite === 'boolean' ? args.favorite : undefined,
        baseRevision: revisionOf(args), actor: 'ai',
      });
      const result = pageResult('已更新「' + updated.title + '」', updated, previous.revision);
      result.modelOutput.undo_metadata = { title: previous.title, parentId: previous.parentId, icon: previous.icon, coverKey: previous.coverKey, favorite: previous.favorite };
      return result;
    }
    case 'reorganize_pages': {
      const changes = records(args.moves);
      const baseline = changes.map((move) => {
        const page = requirePage(store, value(move, 'page_id'));
        if (page.revision !== revisionOf(move)) throw new RevisionConflictError(page);
        return page;
      });
      const pages = changes.map((move, index) => store.updatePageMetadata(baseline[index].id, { parentId: typeof move.parent_id === 'string' ? move.parent_id || null : null, actor: 'ai' }));
      return success('已移动 ' + pages.length + ' 个页面', { pages: pages.map((page) => page.id) });
    }
    case 'patch_blocks': {
      const pageId = value(args, 'page_id');
      const baseRevision = revisionOf(args);
      const current = requirePage(store, pageId);
      if (current.revision !== baseRevision) throw new RevisionConflictError(current);
      const parsedOps = operations(args.operations);
      let knownIds = new Set(current.blocks.map((b) => b.id));
      for (const op of parsedOps) {
        if (op.type === 'replace_all') {
          knownIds = new Set(op.blocks.map((b) => b.id).filter((bid): bid is string => typeof bid === 'string' && bid.length > 0));
        } else if (op.type === 'insert') {
          if (op.block.id) knownIds.add(op.block.id);
        } else if (op.type === 'update') {
          if (!knownIds.has(op.blockId)) throw new Error('未找到指定内容块 ' + op.blockId);
        } else if (op.type === 'delete') {
          if (!knownIds.has(op.blockId)) throw new Error('未找到指定内容块 ' + op.blockId);
          knownIds.delete(op.blockId);
        }
      }
      const applied = store.applyPageOps(pageId, { baseRevision, operations: parsedOps, opId, actor: 'ai', summary: typeof args.summary === 'string' ? args.summary : undefined });
      return pageResult('已修改「' + applied.page.title + '」', applied.page, applied.previousRevision);
    }
    case 'trash_page':
    case 'batch_trash_pages': {
      const targetInputs = name === 'trash_page' ? [args] : records(args.targets);
      // Validate existence and revisions for every target first so stale revisions throw RevisionConflictError before offering confirmation.
      for (const input of targetInputs) {
        const page = requirePage(store, value(input, 'page_id'), false);
        if (page.revision !== revisionOf(input)) throw new RevisionConflictError(page);
      }
      const selected = targetInputs.map((input) => targetPage(input, 'trash'));
      for (const page of selected) store.trashPage(page.id);
      return success('已移入回收站 ' + selected.length + ' 个指定页面', { page_ids: selected.map((page) => page.id) },
        selected.length === 1 ? { pageId: selected[0].id, pageTitle: selected[0].title, previousRevision: selected[0].revision } : {});
    }
    case 'permanently_delete_page': {
      const page = requirePage(store, value(args, 'page_id'), true);
      const rev = revisionOf(args);
      if (page.revision !== rev) throw new RevisionConflictError(page);
      targetPage(args, 'permanent');
      store.permanentlyDeletePage(page.id, true, rev);
      return success('已永久删除「' + page.title + '」', { page_id: page.id }, { pageId: page.id, previousRevision: page.revision });
    }
    case 'empty_trash': {
      const deleted = store.emptyTrash();
      return success('已清空回收站，永久删除 ' + deleted.length + ' 个页面', { count: deleted.length });
    }
    case 'restore_page': {
      const restored = store.restorePage(value(args, 'page_id'));
      return pageResult('已恢复页面', requirePage(store, restored.id));
    }
    case 'list_page_revisions':
      return success('读取页面版本记录', pagination(store.listPageRevisions(value(args, 'page_id')).map(({ blocksSnapshot, ...meta }) => ({ ...meta, blockCount: blocksSnapshot.length })), args));
    case 'read_page_revision': {
      const target = store.listPageRevisions(value(args, 'page_id')).find((item) => item.newRevision === revisionOf(args, 'revision'));
      if (!target) throw new Error('历史版本不存在');
      return success('读取历史版本', { title: target.title, blocks: pagination(target.blocksSnapshot, args, 80, 180) });
    }
    case 'restore_page_revision': {
      const previous = revisionOf(args);
      return pageResult('已恢复指定历史版本', store.restorePageRevision(value(args, 'page_id'), revisionOf(args, 'revision'), previous, 'ai', opId), previous);
    }
    case 'list_tool_operations':
      return success('查询 AI 操作历史', pagination(store.listToolOperations(typeof args.task_id === 'string' ? args.task_id : undefined).map(({ modelOutput, fingerprint, ...log }) => log).reverse(), args));
    case 'undo_operation': {
      const log = store.getToolOperation(value(args, 'operation_id'));
      if (!log?.reversible || log.receipt.status !== 'success') throw new Error('该操作没有可用的撤销记录');
      const { receipt, modelOutput } = log;
      if (receipt.toolName === 'trash_page' || receipt.toolName === 'batch_trash_pages') {
        const targets = ids(modelOutput.page_ids);
        targets.forEach((id) => store.restorePage(id));
        return success('已恢复回收站页面', { page_ids: targets });
      }
      const page = requirePage(store, receipt.pageId || '');
      if (page.revision !== receipt.revision) throw new Error('页面已有后续修改，请选择具体历史版本恢复');
      if (receipt.toolName === 'create_page' || receipt.toolName === 'duplicate_page') {
        store.trashPage(page.id, page.revision);
        return success('已将创建的页面移入回收站', { page_id: page.id });
      }
      const metadata = modelOutput.undo_metadata as Parameters<WorkspaceStore['updatePageMetadata']>[1] | undefined;
      if (metadata) return pageResult('已撤销页面属性修改', store.updatePageMetadata(page.id, { ...metadata, baseRevision: page.revision, actor: 'ai' }), page.revision);
      if (!receipt.previousRevision) throw new Error('上一个版本不存在');
      return pageResult('已撤销页面修改', store.restorePageRevision(page.id, receipt.previousRevision, page.revision, 'ai', opId), page.revision);
    }
    case 'list_threads': return success('列出对话', pagination(store.listThreads(), args));
    case 'get_thread': {
      const thread = store.getThread(value(args, 'thread_id'));
      if (!thread) throw new Error('对话不存在');
      const { messages, ...meta } = thread;
      return success('读取对话', { ...meta, messages: pagination(messages, args, 20, 80) });
    }
    case 'update_thread': {
      const threadId = value(args, 'thread_id');
      const scope = args.page_ids ? { mode: 'page' as const, pageIds: ids(args.page_ids) } : undefined;
      scope?.pageIds.forEach((pageId) => requirePage(store, pageId));
      let modelRef: string | undefined;
      if (typeof args.model_ref === 'string') {
        if (args.model_ref !== '' && !resolveModelRef(args.model_ref)) {
          throw new Error('无效的模型标识 ' + args.model_ref);
        }
        modelRef = args.model_ref;
      }
      const updated = store.updateThread(threadId, {
        title: typeof args.title === 'string' ? args.title : undefined, pinned: typeof args.pinned === 'boolean' ? args.pinned : undefined,
        modelRef, scope,
      });
      return success('已更新对话', { thread_id: updated.id });
    }
    case 'delete_threads': {
      const threadIds = ids(args.thread_ids);
      const prompt = context.userInstruction;
      let timeZone = context.timeZone || 'Asia/Shanghai';
      try { Intl.DateTimeFormat('zh-CN', { timeZone }); } catch { timeZone = 'Asia/Shanghai'; }
      const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
      const yesterday = /昨天|昨日|yesterday/i.test(prompt);
      const today = /今天|今日|today/i.test(prompt);
      const targetDate = today || yesterday ? format.format(new Date(Date.now() - (yesterday ? 86_400_000 : 0))) : undefined;
      for (const id of threadIds) {
        const thread = store.getThread(id);
        if (!thread) throw new Error('对话不存在');
        const explicitCurrent = id === context.threadId && /(?:当前|这条|这个|本次).{0,6}(对话|聊天)|(?:this|current) (chat|thread|conversation)/i.test(prompt);
        const authorized = explicitCurrent || matchNamedTarget(prompt, thread.title, id, /这些|全部|所有|these|\ball\b/i);
        const onDate = targetDate && format.format(new Date(thread.createdAt)) === targetDate;
        if (!context.confirmed && (targetDate ? !onDate : !authorized)) {
          if (shouldOfferConfirmation('delete_thread', prompt)) {
            throw new NeedsConfirmationError(buildConfirmationSummary(store, name, args));
          }
          throw new Error('对话与用户指定的删除范围不匹配');
        }
      }
      for (const id of threadIds) {
        if (id !== context.threadId) context.cancelThread?.(id);
        store.deleteThread(id);
      }
      return success('已删除 ' + threadIds.length + ' 条对话', { thread_ids: threadIds });
    }
    case 'list_agents': return success('列出代理', { agents: store.listAgents() });
    case 'save_agent': {
      const prior = store.listAgents().find((agent) => agent.id === args.agent_id);
      const capabilityProfile: AgentCapabilityProfile | undefined =
        args.capability_profile === 'dialogue_notes' || args.capability_profile === 'workspace_admin'
          ? args.capability_profile
          : prior?.capabilityProfile;
      const agent = store.upsertAgent({ id: prior?.id, name: typeof args.name === 'string' ? args.name : prior?.name || value(args, 'name'),
        icon: typeof args.icon === 'string' ? args.icon : prior?.icon || '✦', description: typeof args.description === 'string' ? args.description : prior?.description || '',
        instructions: typeof args.instructions === 'string' ? args.instructions : prior?.instructions || '',
        defaultScope: args.scope === 'page' ? 'page' : args.scope === 'workspace' ? 'workspace' : prior?.defaultScope || 'workspace',
        capabilityProfile,
      });
      return success('已保存代理', { agent_id: agent.id });
    }
    case 'delete_agent': {
      const agent = store.listAgents().find((item) => item.id === value(args, 'agent_id'));
      if (!agent) throw new Error('代理不存在');
      if (!context.confirmed && !matchNamedTarget(context.userInstruction, agent.name, agent.id, /这个代理|当前代理|this agent/i)) {
        if (shouldOfferConfirmation('delete_agent', context.userInstruction)) {
          throw new NeedsConfirmationError(buildConfirmationSummary(store, name, args));
        }
        throw new Error('无法确认用户指向的代理');
      }
      store.deleteAgent(agent.id);
      return success('已删除代理', { agent_id: agent.id });
    }
    case 'list_attachments': {
      const query = typeof args.query === 'string' ? args.query.toLowerCase() : '';
      const rows = store.listAttachments().filter((item) => item.fileName.toLowerCase().includes(query));
      return success('列出附件', pagination(rows.map(({ extractedText, storagePath, ...meta }) => meta), args));
    }
    case 'read_attachment': {
      const attachment = parsedAttachment(store, value(args, 'attachment_id'));
      const text = attachment.extractedText;
      if (text === undefined) throw new Error(attachment.parseError || (attachment.parseStatus === 'vision' ? '图片需要会话所选模型支持视觉输入' : '附件正文尚未解析'));
      const start = Math.max(0, Number.isSafeInteger(args.offset) ? Number(args.offset) : 0);
      const count = Math.min(50_000, Math.max(1, Number(args.limit) || 20_000));
      return success('读取附件正文「' + attachment.fileName + '」', {
        attachment_id: attachment.id, file_name: attachment.fileName, text: text.slice(start, start + count),
        offset: start, total: text.length, next_offset: start + count < text.length ? start + count : null,
      });
    }
    case 'attachment_references':
      return success('读取附件引用关系', store.attachmentReferences(value(args, 'attachment_id')));
    case 'insert_attachment': {
      const attachment = parsedAttachment(store, value(args, 'attachment_id'));
      const applied = store.applyPageOps(value(args, 'page_id'), {
        baseRevision: revisionOf(args), opId, actor: 'ai', operations: [{ type: 'insert', afterBlockId: typeof args.after_block_id === 'string' ? args.after_block_id : undefined, block: {
          type: attachment.mimeType.startsWith('image/') ? 'image' : 'attachment', parentBlockId: null, content: attachment.fileName,
          props: { url: attachment.url, attachmentId: attachment.id, fileName: attachment.fileName, fileSize: attachment.size, mimeType: attachment.mimeType },
        } }],
      });
      return pageResult('已插入附件引用', applied.page, applied.previousRevision);
    }
    case 'delete_attachment': {
      const attachment = parsedAttachment(store, value(args, 'attachment_id'));
      if (!context.confirmed && !matchNamedTarget(context.userInstruction, attachment.fileName, attachment.id, /未引用|无引用|不再使用|unused|unreferenced/i)) {
        if (shouldOfferConfirmation('delete_attachment', context.userInstruction)) {
          throw new NeedsConfirmationError(buildConfirmationSummary(store, name, args));
        }
        throw new Error('无法确认用户指向的附件');
      }
      store.queueAttachmentDeletion(attachment.id);
      return success('已移除附件，原文件将后台清理', { attachment_id: attachment.id });
    }
    case 'get_settings':
      return success('读取应用设置', { theme: store.getTheme(), default_model: store.getDefaultModelRef(), editor_model: store.getFastModelRef() });
    case 'update_settings': {
      if (typeof args.default_model === 'string' && args.default_model !== '' && !resolveModelRef(args.default_model)) {
        throw new Error('无效的默认模型标识 ' + args.default_model);
      }
      if (typeof args.editor_model === 'string' && args.editor_model !== '' && !resolveModelRef(args.editor_model)) {
        throw new Error('无效的编辑器模型标识 ' + args.editor_model);
      }
      if (typeof args.current_model === 'string' && args.current_model !== '' && !resolveModelRef(args.current_model)) {
        throw new Error('无效的当前对话模型标识 ' + args.current_model);
      }
      if (args.theme === 'system' || args.theme === 'light' || args.theme === 'dark') store.setTheme(args.theme);
      if (typeof args.default_model === 'string') store.setDefaultModelRef(args.default_model);
      if (typeof args.editor_model === 'string') store.setFastModelRef(args.editor_model);
      if (context.threadId && typeof args.current_model === 'string' && args.current_model !== '') store.updateThread(context.threadId, { modelRef: args.current_model });
      return success('已更新指定应用设置', { theme: store.getTheme(), default_model: store.getDefaultModelRef(), editor_model: store.getFastModelRef() });
    }
    case 'import_markdown': {
      const files = args.files ? records(args.files, 30).map((item) => ({ name: value(item, 'name'), content: String(item.content ?? '') })) : [];
      for (const id of args.attachment_ids ? ids(args.attachment_ids, 30) : []) {
        const attachment = parsedAttachment(store, id);
        if (attachment.extractedText === undefined) throw new Error('附件尚无可导入的正文');
        files.push({ name: attachment.fileName, content: attachment.extractedText });
      }
      if (!files.length) throw new Error('需要用户提供可导入的内容');
      const created = store.importPages(buildImportPreview(files, () => 'imp-' + crypto.randomUUID()), typeof args.parent_id === 'string' ? args.parent_id || null : null, 'ai');
      return success('已导入 ' + created.length + ' 个页面', { pages: created.map((page) => page.id) });
    }
    case 'export_workspace': return action({ type: 'export_workspace' }, '已生成工作区备份下载指令');
    case 'export_page': return action({ type: 'export_page', pageId: requirePage(store, value(args, 'page_id')).id }, '已生成页面导出指令');
    case 'restore_backup': {
      if (!context.backup) throw new Error('备份数据不可用');
      store.replaceDatabase(context.backup, context.threadId);
      return success('已恢复工作区备份', { pages: store.listActivePages().length });
    }
    case 'navigate_workspace':
      if (args.action === 'open_page') {
        const page = requirePage(store, value(args, 'page_id'));
        const blockId = typeof args.block_id === 'string' ? args.block_id : undefined;
        if (blockId && !page.blocks.some((item) => item.id === blockId)) throw new Error('内容块不存在');
        return action({ type: 'open_page', pageId: page.id, blockId }, '已请求打开指定页面');
      }
      if (args.action === 'open_thread') {
        const thread = store.getThread(value(args, 'thread_id'));
        if (!thread) throw new Error('对话不存在');
        return action({ type: 'open_thread', threadId: thread.id }, '已请求打开指定对话');
      }
      if (args.action === 'search') return action({ type: 'search', query: value(args, 'query') }, '已请求打开搜索结果');
      if (args.action === 'open_settings' || args.action === 'open_trash') return action({ type: args.action }, '已请求打开应用入口');
      throw new Error('未知界面指令');
    case 'ask_user_choices': {
      const question = value(args, 'question');
      const rawOptions = records(args.options, 6);
      const options: ToolChoiceOption[] = rawOptions
        .map((item) => ({
          label: value(item, 'label'),
          description: typeof item.description === 'string' && item.description.trim() ? item.description.trim() : undefined,
          reply: value(item, 'reply'),
        }))
        .slice(0, 5);
      if (options.length === 0) throw new Error('请至少提供 1 个选项');
      return success(
        '已生成选项供选择',
        { question, option_count: options.length, presented_to_user: true },
        { choices: { question, options } },
      );
    }
    default: throw new Error('未知工作区操作');
  }
}

const reversible = new Set(['create_page', 'duplicate_page', 'trash_page', 'batch_trash_pages', 'patch_blocks', 'insert_attachment', 'move_page', 'update_page', 'restore_page_revision']);

function validatePendingConfirmationTarget(store: WorkspaceStore, name: string, args: Arguments): void {
  if (name === 'trash_page') {
    const page = requirePage(store, value(args, 'page_id'), false);
    if (page.revision !== revisionOf(args)) throw new RevisionConflictError(page);
  } else if (name === 'batch_trash_pages') {
    for (const input of records(args.targets)) {
      const page = requirePage(store, value(input, 'page_id'), false);
      if (page.revision !== revisionOf(input)) throw new RevisionConflictError(page);
    }
  } else if (name === 'permanently_delete_page') {
    const page = requirePage(store, value(args, 'page_id'), true);
    if (page.revision !== revisionOf(args)) throw new RevisionConflictError(page);
  } else if (name === 'empty_trash') {
    if (store.listTrashedPages().length === 0) throw new Error('回收站已经是空的');
  } else if (name === 'delete_threads') {
    for (const id of ids(args.thread_ids)) {
      if (!store.getThread(id)) throw new Error('对话不存在');
    }
  } else if (name === 'delete_agent') {
    if (!store.listAgents().some((a) => a.id === value(args, 'agent_id'))) throw new Error('代理不存在');
  } else if (name === 'delete_attachment') {
    parsedAttachment(store, value(args, 'attachment_id'));
  } else if (name === 'restore_backup') {
    const att = parsedAttachment(store, value(args, 'attachment_id'));
    if (!att.extractedText) throw new Error('请指定已上传并解析的有效工作区备份');
  }
}

export async function executeWorkspaceTool(store: WorkspaceStore, name: string, args: Arguments, context: ToolContext): Promise<ToolExecutionResult> {
  const opId = context.runId + ':' + context.toolCallId;
  const tool = toolsByName.get(name);
  const fingerprint = crypto.createHash('sha256').update(JSON.stringify([name, args])).digest('hex');
  const existing = store.getToolOperation(opId);
  const resumed = tool?.write && context.resumeFrom ? store.findResumedOperation(context.resumeFrom, fingerprint) : undefined;
  if (resumed) return { receipt: resumed.receipt, modelOutput: resumed.modelOutput };
  if (existing?.fingerprint === fingerprint) return { receipt: existing.receipt, modelOutput: existing.modelOutput };
  const finish = (result: ToolExecutionResult) => {
    if (tool?.write && result.receipt.status === 'success') {
      if (!result.receipt.clientAction) result.receipt.workspaceChanged = true;
      result.receipt.reversible = reversible.has(name);
    }
    if (tool?.write) store.recordToolOperation(opId, {
      taskId: context.runId, toolCallId: context.toolCallId, fingerprint, receipt: result.receipt, modelOutput: result.modelOutput,
      executedAt: new Date().toISOString(), reversible: result.receipt.status === 'success' && reversible.has(name),
    });
    return result;
  };
  try {
    if (existing) throw new Error('操作 ID 已用于不同的参数');
    if (!tool) throw new Error('未知工具 ' + name);
    if (context.allowedTools && !context.allowedTools.has(name)) {
      throw new Error('当前代理未开放此系统操作权限（仅支持创建、读取与排版笔记）');
    }
    if (tool.write && !context.confirmed && !authorizeTool(tool.write, context.userInstruction)) {
      if (shouldOfferConfirmation(tool.write, context.userInstruction)) {
        validatePendingConfirmationTarget(store, name, args);
        throw new NeedsConfirmationError(buildConfirmationSummary(store, name, args));
      }
      throw new Error('本次用户指令未授权此写入或界面操作');
    }
    if (!tool.write) return runTool(store, name, args, context, opId);
    if (name === 'restore_backup') {
      const attachment = parsedAttachment(store, value(args, 'attachment_id'));
      if (!context.attachments || !attachment.extractedText) {
        throw new Error('请指定已上传并解析的有效工作区备份');
      }
      if (!context.confirmed && !matchNamedTarget(context.userInstruction, attachment.fileName, attachment.id, /这个|这份|上传的|附件|this|attached/i)) {
        if (shouldOfferConfirmation('restore_backup', context.userInstruction)) {
          throw new NeedsConfirmationError(buildConfirmationSummary(store, name, args));
        }
        throw new Error('请指定已上传并解析的有效工作区备份');
      }
      if (store.listRuns().some((run) => run.threadId !== context.threadId && (run.state === 'queued' || run.state === 'running'))) throw new Error('其他 AI 任务仍在运行');
      context.backup = await context.attachments.prepareRestore(JSON.parse(attachment.extractedText));
    }
    context.signal?.throwIfAborted();
    return store.atomic(() => finish(runTool(store, name, args, context, opId)), { source: context.source || 'ai', operationId: opId });
  } catch (error) {
    if (error instanceof NeedsConfirmationError) {
      return {
        receipt: {
          opId,
          toolName: name,
          status: 'pending_confirmation',
          summary: error.confirmSummary,
          pendingArgs: args,
        },
        modelOutput: {
          ok: false,
          status: 'pending_confirmation',
          message: '已向用户展示确认卡片，等待用户点击“确认执行”。请简短提示用户确认，切勿重复调用同一工具。',
        },
      };
    }
    const message = error instanceof Error ? error.message : '工具执行失败';
    const result: ToolExecutionResult = { receipt: { opId, toolName: name, status: 'error', summary: message, error: message }, modelOutput: { ok: false, error: message } };
    if (error instanceof RevisionConflictError) result.modelOutput.current_revision = error.currentPage.revision;
    if (!existing && tool?.write) finish(result);
    return result;
  }
}
