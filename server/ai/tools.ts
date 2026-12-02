import crypto from 'node:crypto';
import { Type, type FunctionDeclaration } from '@google/genai';
import type { BlockOperation, ToolReceipt } from '../../src/types/workspace';
import { isValidBlockType } from '../../src/lib/workspaceLogic';
import { RevisionConflictError, type WorkspaceStore } from '../db/store';

export interface ToolExecutionResult {
  receipt: ToolReceipt;
  modelOutput: Record<string, unknown>;
}

export const GEMINI_TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'search_workspace',
    description: '在个人知识库中检索页面标题、正文内容与对话历史，返回候选摘要与稳定 ID。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: '搜索关键词' },
        limit: { type: Type.INTEGER, description: '返回结果数量上限，默认 10' },
      },
      required: ['query'],
    },
  },
  {
    name: 'get_page',
    description: '读取指定页面的完整标题、元信息、当前 revision 以及结构化内容块（含稳定 block_id）。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        page_id: { type: Type.STRING, description: '要读取的页面 ID' },
      },
      required: ['page_id'],
    },
  },
  {
    name: 'create_page',
    description: '在工作区根目录或指定父页面下创建真实的新页面与内容块。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        parent_id: { type: Type.STRING, description: '可选，父页面 ID；为空则在根目录创建' },
        title: { type: Type.STRING, description: '新页面标题' },
        icon: { type: Type.STRING, description: '可选，单个 Emoji 图标' },
        blocks: {
          type: Type.ARRAY,
          description: '结构化内容块列表',
          items: {
            type: Type.OBJECT,
            properties: {
              type: {
                type: Type.STRING,
                description:
                  '块类型：paragraph, heading_1, heading_2, heading_3, bullet_list, numbered_list, todo, toggle, quote, callout, code, divider',
              },
              content: { type: Type.STRING, description: '块正文内容' },
              checked: { type: Type.BOOLEAN, description: '仅 todo 块使用' },
              details: { type: Type.STRING, description: '仅 toggle 块展开内容使用' },
              icon: { type: Type.STRING, description: '仅 callout 块使用' },
            },
            required: ['type', 'content'],
          },
        },
      },
      required: ['title'],
    },
  },
  {
    name: 'patch_blocks',
    description: '原子修改已有页面的内容块（支持插入、更新、删除或整体重新排版），并返回新版本号。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        page_id: { type: Type.STRING, description: '目标页面 ID' },
        base_revision: { type: Type.INTEGER, description: '读取页面时获取的当前 revision' },
        summary: { type: Type.STRING, description: '本次修改的简短中文说明' },
        operations: {
          type: Type.ARRAY,
          description: '有序块操作数组',
          items: {
            type: Type.OBJECT,
            properties: {
              type: { type: Type.STRING, description: '操作类型：insert, update, delete, replace_all' },
              block_id: { type: Type.STRING, description: 'update/delete 时的目标块 ID' },
              after_block_id: { type: Type.STRING, description: 'insert 时插在哪个块之后' },
              block_type: { type: Type.STRING, description: '块类型' },
              content: { type: Type.STRING, description: '块文本内容' },
              checked: { type: Type.BOOLEAN, description: 'todo 勾选状态' },
              details: { type: Type.STRING, description: 'toggle 展开内容' },
              blocks: {
                type: Type.ARRAY,
                description: '仅 replace_all 时提供完整块数组',
                items: {
                  type: Type.OBJECT,
                  properties: {
                    type: { type: Type.STRING },
                    content: { type: Type.STRING },
                    checked: { type: Type.BOOLEAN },
                    details: { type: Type.STRING },
                  },
                },
              },
            },
            required: ['type'],
          },
        },
      },
      required: ['page_id', 'operations'],
    },
  },
  {
    name: 'move_page',
    description: '修改页面的父页面位置、收藏状态、标题或图标。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        page_id: { type: Type.STRING, description: '目标页面 ID' },
        parent_id: { type: Type.STRING, description: '新父页面 ID，传 "ROOT" 表示移到根目录' },
        title: { type: Type.STRING, description: '新标题（可选）' },
        icon: { type: Type.STRING, description: '新图标（可选）' },
        favorite: { type: Type.BOOLEAN, description: '是否收藏（可选）' },
      },
      required: ['page_id'],
    },
  },
  {
    name: 'list_children',
    description: '浏览根目录或指定父页面下的所有子页面层级结构。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        parent_id: { type: Type.STRING, description: '父页面 ID，留空则列出私人根目录页面' },
      },
    },
  },
  {
    name: 'trash_page',
    description: '将页面移入回收站（破坏性操作，将先请求用户明确确认后才执行）。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        page_id: { type: Type.STRING, description: '要移入回收站的页面 ID' },
        reason: { type: Type.STRING, description: '删除原因说明' },
      },
      required: ['page_id'],
    },
  },
  {
    name: 'read_attachment',
    description: '读取已上传附件的元信息与提取文本。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        attachment_id: { type: Type.STRING, description: '附件 ID' },
      },
      required: ['attachment_id'],
    },
  },
];

export const OPENAI_TOOLS_SCHEMA = GEMINI_TOOL_DECLARATIONS.map((decl) => ({
  type: 'function' as const,
  function: {
    name: decl.name,
    description: decl.description,
    parameters: convertGeminiSchemaToJsonSchema(decl.parameters),
  },
}));

export const ANTHROPIC_TOOLS_SCHEMA = GEMINI_TOOL_DECLARATIONS.map((decl) => ({
  name: decl.name,
  description: decl.description,
  input_schema: convertGeminiSchemaToJsonSchema(decl.parameters),
}));

function convertGeminiSchemaToJsonSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  const s = schema as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof s.type === 'string') {
    out.type = s.type.toLowerCase();
  }
  if (typeof s.description === 'string') out.description = s.description;
  if (Array.isArray(s.required)) out.required = s.required;
  if (s.properties && typeof s.properties === 'object') {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(s.properties as Record<string, unknown>)) {
      props[k] = convertGeminiSchemaToJsonSchema(v);
    }
    out.properties = props;
  }
  if (s.items) {
    out.items = convertGeminiSchemaToJsonSchema(s.items);
  }
  return out;
}

function normalizeRawBlocks(rawBlocks: unknown): {
  parentBlockId: null;
  type: ReturnType<typeof toSafeBlockType>;
  content: string;
  props: Record<string, unknown>;
}[] {
  if (!Array.isArray(rawBlocks)) return [];
  return rawBlocks.map((item) => {
    const obj = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const type = toSafeBlockType(String(obj.type || 'paragraph'));
    const props: Record<string, unknown> = {};
    if (typeof obj.checked === 'boolean') props.checked = obj.checked;
    if (typeof obj.details === 'string') {
      props.details = obj.details;
      props.collapsed = false;
    }
    if (typeof obj.icon === 'string') props.icon = obj.icon;
    if (typeof obj.language === 'string') props.language = obj.language;
    if (Array.isArray(obj.rows)) props.rows = obj.rows;
    return {
      parentBlockId: null,
      type,
      content: typeof obj.content === 'string' ? obj.content : '',
      props,
    };
  });
}

function toSafeBlockType(raw: string) {
  return isValidBlockType(raw) ? raw : 'paragraph';
}

export function executeWorkspaceTool(
  store: WorkspaceStore,
  toolName: string,
  args: Record<string, unknown>,
  options: { runId: string; confirmed?: boolean }
): ToolExecutionResult {
  const opId = `op-${options.runId}-${crypto.randomUUID().slice(0, 6)}`;

  try {
    switch (toolName) {
      case 'search_workspace': {
        const query = String(args.query || '').trim();
        const limit = typeof args.limit === 'number' ? Math.min(30, Math.max(1, args.limit)) : 10;
        const result = store.searchWorkspace(query, ['page', 'thread'], limit);
        const total = result.titleMatches.length + result.contentMatches.length;
        return {
          receipt: {
            opId,
            toolName,
            status: 'success',
            summary: `检索「${query}」命中 ${total} 条结果`,
          },
          modelOutput: {
            query,
            title_matches: result.titleMatches,
            content_matches: result.contentMatches,
          },
        };
      }

      case 'get_page': {
        const pageId = String(args.page_id || '').trim();
        const page = store.getPage(pageId);
        if (!page || page.deletedAt) {
          return {
            receipt: {
              opId,
              toolName,
              status: 'error',
              summary: `未找到页面 ${pageId}`,
              error: '页面不存在或已删除',
            },
            modelOutput: { error: 'Page not found' },
          };
        }
        return {
          receipt: {
            opId,
            toolName,
            status: 'success',
            pageId: page.id,
            pageTitle: page.title,
            pageIcon: page.icon,
            revision: page.revision,
            summary: `读取页面《${page.title}》(r${page.revision})`,
          },
          modelOutput: {
            id: page.id,
            title: page.title,
            icon: page.icon,
            parent_id: page.parentId,
            revision: page.revision,
            blocks: page.blocks.map((b) => ({
              id: b.id,
              type: b.type,
              content: b.content,
              props: b.props,
            })),
            children: page.children.map((c) => ({ id: c.id, title: c.title, icon: c.icon })),
          },
        };
      }

      case 'list_children': {
        const parentId = args.parent_id ? String(args.parent_id) : null;
        const children = store
          .listActivePages()
          .filter((p) => p.parentId === parentId)
          .map((p) => ({ id: p.id, title: p.title, icon: p.icon, revision: p.revision }));
        return {
          receipt: {
            opId,
            toolName,
            status: 'success',
            summary: `列出 ${children.length} 个页面`,
          },
          modelOutput: { parent_id: parentId, pages: children },
        };
      }

      case 'create_page': {
        const title = String(args.title || '无标题').trim();
        const parentId = args.parent_id && args.parent_id !== 'ROOT' ? String(args.parent_id) : null;
        const icon = typeof args.icon === 'string' && args.icon.trim() ? args.icon.trim() : null;
        const blocks = normalizeRawBlocks(args.blocks);
        const created = store.createPage({
          parentId,
          title,
          icon,
          blocks,
          opId,
          actor: 'ai',
        });
        return {
          receipt: {
            opId,
            toolName,
            status: 'success',
            pageId: created.id,
            pageTitle: created.title,
            pageIcon: created.icon,
            revision: created.revision,
            summary: `已创建页面《${created.title}》(${created.blocks.length} 个块 · r${created.revision})`,
          },
          modelOutput: {
            ok: true,
            op_id: opId,
            page_id: created.id,
            title: created.title,
            revision: created.revision,
            block_count: created.blocks.length,
          },
        };
      }

      case 'patch_blocks': {
        const pageId = String(args.page_id || '').trim();
        const baseRevision = typeof args.base_revision === 'number' ? args.base_revision : undefined;
        const rawOps = Array.isArray(args.operations) ? args.operations : [];
        const ops: BlockOperation[] = [];

        for (const raw of rawOps) {
          if (!raw || typeof raw !== 'object') continue;
          const o = raw as Record<string, unknown>;
          if (o.type === 'replace_all') {
            ops.push({ type: 'replace_all', blocks: normalizeRawBlocks(o.blocks) });
          } else if (o.type === 'insert') {
            ops.push({
              type: 'insert',
              afterBlockId: typeof o.after_block_id === 'string' ? o.after_block_id : undefined,
              block: {
                parentBlockId: null,
                type: toSafeBlockType(String(o.block_type || 'paragraph')),
                content: typeof o.content === 'string' ? o.content : '',
                props: {
                  ...(typeof o.checked === 'boolean' ? { checked: o.checked } : {}),
                  ...(typeof o.details === 'string' ? { details: o.details, collapsed: false } : {}),
                },
              },
            });
          } else if (o.type === 'update' && typeof o.block_id === 'string') {
            ops.push({
              type: 'update',
              blockId: o.block_id,
              content: typeof o.content === 'string' ? o.content : undefined,
              blockType: typeof o.block_type === 'string' ? toSafeBlockType(o.block_type) : undefined,
              props: {
                ...(typeof o.checked === 'boolean' ? { checked: o.checked } : {}),
                ...(typeof o.details === 'string' ? { details: o.details } : {}),
              },
            });
          } else if (o.type === 'delete' && typeof o.block_id === 'string') {
            ops.push({ type: 'delete', blockId: o.block_id });
          }
        }

        if (ops.length === 0) {
          return {
            receipt: {
              opId,
              toolName,
              status: 'error',
              summary: '没有有效的块更新操作，未执行写入',
              error: 'operations 为空',
            },
            modelOutput: { ok: false, error: 'No valid operations provided' },
          };
        }

        const summary = typeof args.summary === 'string' && args.summary.trim()
          ? args.summary.trim()
          : `更新 ${ops.length} 处内容块`;

        try {
          const result = store.applyPageOps(pageId, {
            baseRevision,
            operations: ops,
            opId,
            actor: 'ai',
            summary,
          });
          return {
            receipt: {
              opId,
              toolName,
              status: 'success',
              pageId: result.page.id,
              pageTitle: result.page.title,
              pageIcon: result.page.icon,
              revision: result.page.revision,
              previousRevision: result.previousRevision,
              summary: `${summary}（r${result.previousRevision} → r${result.page.revision}）`,
            },
            modelOutput: {
              ok: true,
              op_id: opId,
              page_id: result.page.id,
              revision: result.page.revision,
              summary,
            },
          };
        } catch (err) {
          if (err instanceof RevisionConflictError) {
            return {
              receipt: {
                opId,
                toolName,
                status: 'error',
                pageId,
                summary: `写入冲突：页面已更新至 r${err.currentPage.revision}，未覆盖内容`,
                error: err.message,
              },
              modelOutput: {
                ok: false,
                conflict: true,
                current_revision: err.currentPage.revision,
                error: err.message,
              },
            };
          }
          throw err;
        }
      }

      case 'move_page': {
        const pageId = String(args.page_id || '').trim();
        const patch: { parentId?: string | null; title?: string; icon?: string | null; favorite?: boolean } = {};
        if (args.parent_id !== undefined) {
          patch.parentId = args.parent_id === 'ROOT' || args.parent_id === '' ? null : String(args.parent_id);
        }
        if (typeof args.title === 'string') patch.title = args.title;
        if (typeof args.icon === 'string') patch.icon = args.icon || null;
        if (typeof args.favorite === 'boolean') patch.favorite = args.favorite;

        const updated = store.updatePageMetadata(pageId, { ...patch, actor: 'ai' });
        return {
          receipt: {
            opId,
            toolName,
            status: 'success',
            pageId: updated.id,
            pageTitle: updated.title,
            pageIcon: updated.icon,
            revision: updated.revision,
            summary: `已更新页面《${updated.title}》元信息 (r${updated.revision})`,
          },
          modelOutput: {
            ok: true,
            op_id: opId,
            page_id: updated.id,
            revision: updated.revision,
          },
        };
      }

      case 'trash_page': {
        const pageId = String(args.page_id || '').trim();
        const target = store.getPage(pageId);
        if (!target || target.deletedAt) {
          return {
            receipt: {
              opId,
              toolName,
              status: 'error',
              summary: '目标页面不存在或已在回收站',
              error: '页面不存在',
            },
            modelOutput: { ok: false, error: 'Page not found' },
          };
        }

        if (!options.confirmed) {
          return {
            receipt: {
              opId,
              toolName,
              status: 'pending_confirmation',
              pageId: target.id,
              pageTitle: target.title,
              pageIcon: target.icon,
              summary: `请求将《${target.title}》移入回收站（需手动确认）`,
              pendingArgs: { page_id: pageId, reason: args.reason || '' },
            },
            modelOutput: {
              status: 'awaiting_user_confirmation',
              message: `删除操作属于破坏性操作，已向用户展示确认卡片，等待用户批准将《${target.title}》移入回收站。`,
            },
          };
        }

        store.trashPage(pageId);
        return {
          receipt: {
            opId,
            toolName,
            status: 'success',
            pageId: target.id,
            pageTitle: target.title,
            pageIcon: target.icon,
            summary: `已将《${target.title}》移入回收站（可在设置-回收站恢复）`,
          },
          modelOutput: { ok: true, op_id: opId, trashed_page_id: pageId },
        };
      }

      case 'read_attachment': {
        const attId = String(args.attachment_id || '').trim();
        const att = store.getAttachment(attId);
        if (!att) {
          return {
            receipt: {
              opId,
              toolName,
              status: 'error',
              summary: `未找到附件 ${attId}`,
              error: '附件不存在',
            },
            modelOutput: { ok: false, error: 'Attachment not found' },
          };
        }
        return {
          receipt: {
            opId,
            toolName,
            status: 'success',
            summary: `读取附件 ${att.fileName}`,
          },
          modelOutput: {
            id: att.id,
            fileName: att.fileName,
            mimeType: att.mimeType,
            size: att.size,
            extractedText: att.extractedText || '(二进制附件，无纯文本内容)',
          },
        };
      }

      default:
        return {
          receipt: {
            opId,
            toolName,
            status: 'error',
            summary: `未知工具: ${toolName}`,
            error: 'Unsupported tool',
          },
          modelOutput: { error: `Unknown tool ${toolName}` },
        };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : '工具执行失败';
    return {
      receipt: {
        opId,
        toolName,
        status: 'error',
        summary: `未执行：${msg}`,
        error: msg,
      },
      modelOutput: { ok: false, error: msg },
    };
  }
}
