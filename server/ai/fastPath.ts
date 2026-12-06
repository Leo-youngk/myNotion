/**
 * Zero-LLM Deterministic Fast-Path Engine.
 *
 * Moves purely mechanical, closed-form, unambiguous workspace queries and single-step commands
 * out of the LLM inference loop (0 model calls, 0 tokens, $0.0000 marginal cost) while routing
 * every mutation through `executeWorkspaceTool` so authorization, `dialogue_notes` boundaries,
 * `forceConfirm`, confirmation cards, and undo receipts remain 100% identical.
 *
 * Zero-False-Positive Contract:
 * Any prompt that is multi-clause, ambiguous, analytical, generative, has attachments, uses
 * regenerate/continuation, or matches an agent with custom persona instructions MUST return `null`
 * and fall through cleanly to the full LLM.
 */
import type { AgentCapabilityProfile, ContextScope, Page, ToolReceipt } from '../../src/types/workspace';
import type { WorkspaceStore } from '../db/store';
import { localDateParts, resolveTimeZone, DEFAULT_TIME_ZONE } from './clock';
import { getAllowedToolNames } from './agentProfiles';
import { executeWorkspaceTool } from './tools';

export interface FastPathRequest {
  store: WorkspaceStore;
  prompt: string;
  scope: ContextScope;
  runId: string;
  threadId: string;
  timeZone?: string;
  now?: Date;
  allowedTools?: ReadonlySet<string> | null;
  capabilityProfile?: AgentCapabilityProfile;
  forceConfirm?: boolean;
  customInstructions?: string;
  hasAttachments?: boolean;
  isRegenerate?: boolean;
  isContinuation?: boolean;
}

export interface FastPathMatch {
  intent: string;
  text: string;
  receipts: ToolReceipt[];
  callsAvoided: number;
}

/** Any analytical, generative, multi-step, or reasoning cue immediately disqualifies fast-path. */
const COMPLEX_OR_GENERATIVE_RE = /(总结|摘要|概括|分析|对比|比较|润色|改写|扩写|重写|翻译|建议|帮我写|起草|撰写|整理成|提炼|解释|为什么|为何|怎么|如何|思路|大纲|方案|计划|规划|评价|评审|归纳|梳理|生成|创作|继续|并且|然后|顺便|同时|另外|以及|再把|接着|summarize|summary|analy[sz]e|compare|rewrite|polish|translate|draft|explain|why|how|outline|plan|and then)/i;

function normalizePrompt(raw: string): string {
  return raw.trim().replace(/[？?！!。.\s]+$/g, '').trim();
}

function stripQuotes(raw: string): string {
  return raw.trim().replace(/^[《「“"'`【\[](.*)[》」”"'`】\]]$/, '$1').trim();
}

function resolveUniqueActivePage(store: WorkspaceStore, targetRaw: string, scope: ContextScope): Page | null {
  const cleaned = stripQuotes(targetRaw);
  if (!cleaned) return null;
  if (/^(当前页面|这页|这篇|当前页|本页|this page)$/i.test(cleaned)) {
    if (scope.pageIds.length === 1) {
      const p = store.getPage(scope.pageIds[0]);
      return p && !p.deletedAt ? p : null;
    }
    return null;
  }
  const active = store.listActivePages();
  const byId = active.find((p) => p.id === cleaned);
  if (byId) return byId;
  const norm = cleaned.toLowerCase();
  const exact = active.filter((p) => p.title.trim().toLowerCase() === norm);
  return exact.length === 1 ? exact[0] : null;
}

function resolveUniqueTrashedPage(store: WorkspaceStore, targetRaw: string): Page | null {
  const cleaned = stripQuotes(targetRaw);
  if (!cleaned) return null;
  const trashed = store.listTrashedPages();
  const byId = trashed.find((p) => p.id === cleaned);
  if (byId) return byId;
  const norm = cleaned.toLowerCase();
  const exact = trashed.filter((p) => p.title.trim().toLowerCase() === norm);
  return exact.length === 1 ? exact[0] : null;
}

/**
 * Attempt deterministic zero-LLM execution. Returns `null` whenever intelligence,
 * disambiguation, or generative capability is needed.
 */
export async function tryFastPath(req: FastPathRequest): Promise<FastPathMatch | null> {
  const {
    store,
    prompt,
    scope,
    runId,
    threadId,
    timeZone = DEFAULT_TIME_ZONE,
    now = new Date(),
    allowedTools: explicitAllowedTools,
    capabilityProfile,
    forceConfirm,
    customInstructions,
    hasAttachments,
    isRegenerate,
    isContinuation,
  } = req;
  const allowedTools = explicitAllowedTools ?? (capabilityProfile ? getAllowedToolNames(capabilityProfile) : null);

  if (isRegenerate || isContinuation || hasAttachments) return null;
  if (customInstructions && customInstructions.trim().length > 0) return null;

  const raw = prompt.trim();
  if (!raw || raw.length > 96 || raw.includes('\n')) return null;
  if (COMPLEX_OR_GENERATIVE_RE.test(raw)) return null;

  const clean = normalizePrompt(raw);
  if (!clean) return null;

  const execTool = (name: string, args: Record<string, unknown>, suffix = 'fp') =>
    executeWorkspaceTool(store, name, args, {
      runId,
      toolCallId: `fp-${suffix}`,
      userInstruction: raw,
      scope,
      threadId,
      timeZone,
      allowedTools,
      capabilityProfile,
      forceConfirm,
    });

  // 1. Exact Date / Time / Day-of-week queries (0 tool calls, 0 LLM calls)
  if (/^(?:请问)?(?:今天(?:是)?(?:几月)?几号|今天(?:的)?日期(?:是什么)?|今天(?:是)?星期几|今天周几|现在(?:是)?几点(?:了)?|当前时间(?:是什么)?|几点了|what(?:'s| is) (?:the )?(?:date|time)(?: today| now)?|what day is (?:it|today))$/i.test(clean)) {
    const tz = resolveTimeZone(timeZone);
    const clock = localDateParts(now, tz);
    return {
      intent: 'clock',
      text: `现在是 ${clock.date}（${clock.weekday}）${clock.time}（${tz}）。`,
      receipts: [],
      callsAvoided: 1,
    };
  }

  // 2. Deterministic Workspace Inventory & Audits (read-only)
  if (/^(?:请)?(?:列出|查看|显示|看看)?(?:我的|工作区(?:里|的)?|全部|所有)?(?:页面|笔记)(?:列表|目录)?$|^(?:查看|显示)?工作区目录$|^list (?:all )?pages$/i.test(clean)) {
    const pages = store.listActivePages();
    if (!pages.length) {
      return { intent: 'list_pages', text: '工作区目前还没有页面。', receipts: [], callsAvoided: 2 };
    }
    const preview = pages.slice(0, 30).map((p) => `- ${p.icon ? p.icon + ' ' : ''}${p.title || '无标题'}（\`${p.id}\` · r${p.revision}）`);
    const more = pages.length > 30 ? `\n\n另有 ${pages.length - 30} 篇未展开。` : '';
    return {
      intent: 'list_pages',
      text: `工作区共有 **${pages.length}** 篇页面：\n\n${preview.join('\n')}${more}`,
      receipts: [],
      callsAvoided: 2,
    };
  }

  if (/^(?:请)?(?:查看|列出|显示|看看)?回收站(?:里(?:有)?什么|列表|页面)?$|^list trash$/i.test(clean)) {
    if (allowedTools && !allowedTools.has('list_trash')) return null;
    const trashed = store.listTrashedPages();
    if (!trashed.length) {
      return { intent: 'list_trash', text: '回收站目前是空的。', receipts: [], callsAvoided: 2 };
    }
    const lines = trashed.slice(0, 30).map((p) => `- ${p.title || '无标题'}（\`${p.id}\`）`);
    return {
      intent: 'list_trash',
      text: `回收站中共有 **${trashed.length}** 个页面：\n\n${lines.join('\n')}`,
      receipts: [],
      callsAvoided: 2,
    };
  }

  if (/^(?:请)?(?:查看|列出|显示)?最近(?:访问|打开)(?:的页面|记录)?$|^list recent$/i.test(clean)) {
    if (allowedTools && !allowedTools.has('list_recent')) return null;
    const recent = store.getRecent();
    if (!recent.length) {
      return { intent: 'list_recent', text: '暂无最近访问记录。', receipts: [], callsAvoided: 2 };
    }
    const lines = recent.slice(0, 15).map((r) => `- ${r.kind === 'page' ? '📄' : '💬'} ${r.title}（\`${r.targetId}\`）`);
    return {
      intent: 'list_recent',
      text: `最近访问的 **${Math.min(recent.length, 15)}** 项记录：\n\n${lines.join('\n')}`,
      receipts: [],
      callsAvoided: 2,
    };
  }

  if (/^(?:请)?(?:查找|检查|列出|看看)(?:有没有)?重复(?:的)?(?:页面|笔记)$|^find duplicate(?:s| pages)$/i.test(clean)) {
    if (allowedTools && !allowedTools.has('find_duplicate_pages')) return null;
    const res = await execTool('find_duplicate_pages', {}, 'dups');
    if (res.receipt.status !== 'success') return null;
    const groups = Array.isArray(res.modelOutput.items) ? (res.modelOutput.items as Array<Array<{ id: string; title: string }>>) : [];
    if (!groups.length) {
      return { intent: 'find_duplicates', text: '未发现正文完全一致的重复页面。', receipts: [res.receipt], callsAvoided: 2 };
    }
    const lines = groups.slice(0, 15).map((g, i) => `${i + 1}. ` + g.map((p) => `「${p.title || '无标题'}」(\`${p.id}\`)`).join('、'));
    return {
      intent: 'find_duplicates',
      text: `找到 **${groups.length}** 组正文完全一致的重复页面：\n\n${lines.join('\n')}`,
      receipts: [res.receipt],
      callsAvoided: 2,
    };
  }

  if (/^(?:请)?(?:查找|检查|列出|看看)(?:有没有)?(?:失效|损坏|断开)(?:的)?(?:引用|链接)$|^断链检查$|^find broken (?:refs|references|links)$/i.test(clean)) {
    if (allowedTools && !allowedTools.has('find_broken_references')) return null;
    const res = await execTool('find_broken_references', {}, 'broken');
    if (res.receipt.status !== 'success') return null;
    const refs = Array.isArray(res.modelOutput.items) ? (res.modelOutput.items as Array<{ pageTitle: string; targetId: string; reason: string; targetTitle?: string }>) : [];
    if (!refs.length) {
      return { intent: 'find_broken_refs', text: '所有页面引用均有效，未发现失效或指向回收站的链接。', receipts: [res.receipt], callsAvoided: 2 };
    }
    const lines = refs.slice(0, 20).map((r) => `- 「${r.pageTitle || '无标题'}」引用了 \`${r.targetId}\`${r.targetTitle ? `（${r.targetTitle}）` : ''} — ${r.reason === 'trashed' ? '已在回收站' : '不存在'}`);
    return {
      intent: 'find_broken_refs',
      text: `发现 **${refs.length}** 处失效引用：\n\n${lines.join('\n')}`,
      receipts: [res.receipt],
      callsAvoided: 2,
    };
  }

  if (/^(?:请)?(?:列出|查看|显示)?(?:所有|全部|历史)?对话(?:列表)?$|^list threads$/i.test(clean)) {
    if (allowedTools && !allowedTools.has('list_threads')) return null;
    const threads = store.listThreads();
    if (!threads.length) return { intent: 'list_threads', text: '目前还没有历史对话。', receipts: [], callsAvoided: 2 };
    const lines = threads.slice(0, 20).map((t) => `- ${t.pinned ? '📌 ' : ''}${t.title}（\`${t.id}\`）`);
    return { intent: 'list_threads', text: `共有 **${threads.length}** 条对话：\n\n${lines.join('\n')}`, receipts: [], callsAvoided: 2 };
  }

  if (/^(?:请)?(?:列出|查看|显示)?(?:所有|全部)?(?:AI\s*)?(?:助手|代理)(?:列表)?$|^有哪些\s*(?:AI\s*)?(?:助手|代理)$|^list agents$/i.test(clean)) {
    if (allowedTools && !allowedTools.has('list_agents')) return null;
    const agents = store.listAgents();
    const lines = agents.map((a) => `- ${a.name}（${a.description || a.capabilityProfile || 'workspace_admin'}）`);
    return { intent: 'list_agents', text: `共有 **${agents.length}** 个 AI 助手：\n\n${lines.join('\n')}`, receipts: [], callsAvoided: 2 };
  }

  if (/^(?:请)?(?:列出|查看|显示)?(?:所有|全部)?附件(?:列表)?$|^list attachments$/i.test(clean)) {
    if (allowedTools && !allowedTools.has('list_attachments')) return null;
    const atts = store.listAttachments();
    if (!atts.length) return { intent: 'list_attachments', text: '工作区目前没有已上传的附件。', receipts: [], callsAvoided: 2 };
    const lines = atts.slice(0, 20).map((a) => `- ${a.fileName}（\`${a.id}\` · ${a.parseStatus || 'ready'}）`);
    return { intent: 'list_attachments', text: `共有 **${atts.length}** 个附件：\n\n${lines.join('\n')}`, receipts: [], callsAvoided: 2 };
  }

  if (/^(?:请)?(?:查看|显示)?(?:当前)?(?:应用)?设置$|^get settings$/i.test(clean)) {
    if (allowedTools && !allowedTools.has('get_settings')) return null;
    const themeLabel = store.getTheme() === 'dark' ? '深色' : store.getTheme() === 'light' ? '浅色' : '跟随系统';
    return {
      intent: 'get_settings',
      text: `当前应用设置：\n- 主题：${themeLabel}\n- 默认模型：\`${store.getDefaultModelRef() || '未设置'}\`\n- 编辑器模型：\`${store.getFastModelRef() || '跟随默认模型'}\`\n- 助手头像：\`${store.getAiAvatar()}\``,
      receipts: [],
      callsAvoided: 2,
    };
  }

  // 3. Pure Search (no synthesis/reasoning)
  const searchMatch = clean.match(/^(?:请)?(?:帮我)?(?:搜索|搜一下|搜|查找|查一下|search)\s*[：:\s]?\s*(.+)$/i);
  if (searchMatch) {
    const query = stripQuotes(searchMatch[1]);
    if (query.length >= 1 && query.length <= 40 && !/[，,；;。]/.test(query)) {
      const res = await execTool('search_workspace', { query, kind: 'all', limit: 15 }, 'search');
      if (res.receipt.status !== 'success') return null;
      const titleMatches = Array.isArray(res.modelOutput.titleMatches) ? (res.modelOutput.titleMatches as Array<{ kind: string; id: string; title: string }>) : [];
      const contentMatches = Array.isArray(res.modelOutput.contentMatches) ? (res.modelOutput.contentMatches as Array<{ kind: string; id: string; title: string; snippet?: string }>) : [];
      if (!titleMatches.length && !contentMatches.length) {
        return { intent: 'search', text: `未找到包含「${query}」的页面或对话。`, receipts: [res.receipt], callsAvoided: 2 };
      }
      const sections: string[] = [];
      if (titleMatches.length) {
        sections.push('**标题命中**\n' + titleMatches.slice(0, 10).map((m) => `- ${m.kind === 'page' ? '📄' : '💬'} ${m.title}（\`${m.id}\`）`).join('\n'));
      }
      if (contentMatches.length) {
        sections.push('**正文命中**\n' + contentMatches.slice(0, 10).map((m) => `- ${m.kind === 'page' ? '📄' : '💬'} ${m.title}${m.snippet ? `：${m.snippet}` : ''}`).join('\n'));
      }
      return {
        intent: 'search',
        text: `关于「${query}」的检索结果：\n\n${sections.join('\n\n')}`,
        receipts: [res.receipt],
        callsAvoided: 2,
      };
    }
  }

  // 4. Deterministic UI Navigation (only for workspace_admin)
  if (!allowedTools || allowedTools.has('navigate_workspace')) {
    if (/^(?:请)?(?:打开|进入|跳转到?)设置(?:页面)?$|^open settings$/i.test(clean)) {
      const res = await execTool('navigate_workspace', { action: 'open_settings' }, 'nav');
      if (res.receipt.status === 'success') {
        return { intent: 'navigate', text: '已为你打开设置。', receipts: [res.receipt], callsAvoided: 2 };
      }
    }
    if (/^(?:请)?(?:打开|进入|跳转到?)回收站$|^open trash$/i.test(clean)) {
      const res = await execTool('navigate_workspace', { action: 'open_trash' }, 'nav');
      if (res.receipt.status === 'success') {
        return { intent: 'navigate', text: '已为你打开回收站。', receipts: [res.receipt], callsAvoided: 2 };
      }
    }
    const openPageMatch = clean.match(/^(?:请)?(?:帮我)?(?:打开|跳转到?)(?:页面)?\s*(.+)$/);
    if (openPageMatch) {
      const target = resolveUniqueActivePage(store, openPageMatch[1], scope);
      if (target) {
        const res = await execTool('navigate_workspace', { action: 'open_page', page_id: target.id }, 'nav');
        if (res.receipt.status === 'success') {
          return { intent: 'navigate', text: `已为你打开「${target.title || '无标题'}」。`, receipts: [res.receipt], callsAvoided: 2 };
        }
      }
    }

    // 5. Deterministic Theme Switching
    const themeMap: Array<[RegExp, 'dark' | 'light' | 'system', string]> = [
      [/^(?:请)?(?:帮我)?(?:切换到?|改成|开启|设为|设置(?:主题)?为)(?:深色|暗黑|夜间)(?:模式|主题)?$/, 'dark', '深色'],
      [/^(?:请)?(?:帮我)?(?:切换到?|改成|开启|设为|设置(?:主题)?为)(?:浅色|亮色|日间|白色)(?:模式|主题)?$/, 'light', '浅色'],
      [/^(?:请)?(?:帮我)?(?:把)?主题(?:切换|改|设)?(?:为|成)?跟随系统$/, 'system', '跟随系统'],
    ];
    for (const [re, theme, label] of themeMap) {
      if (re.test(clean)) {
        const res = await execTool('update_settings', { theme }, 'theme');
        if (res.receipt.status === 'success') {
          return { intent: 'update_settings', text: `已将主题切换为**${label}**模式。`, receipts: [res.receipt], callsAvoided: 2 };
        }
      }
    }

    // 6. Deterministic Exact Single-Page Mutations (all routed through executeWorkspaceTool!)
    const renameMatch = clean.match(/^(?:请)?(?:帮我)?把(.+?)(?:重命名为|改名为|改标题为|标题改为)\s*(.+)$/);
    if (renameMatch) {
      const target = resolveUniqueActivePage(store, renameMatch[1], scope);
      const nextTitle = stripQuotes(renameMatch[2]);
      if (target && nextTitle) {
        const res = await execTool('update_page', { page_id: target.id, base_revision: target.revision, title: nextTitle }, 'rename');
        if (res.receipt.status === 'success') {
          return { intent: 'rename_page', text: `已将「${target.title || '无标题'}」重命名为「${nextTitle}」。`, receipts: [res.receipt], callsAvoided: 2 };
        }
      }
    }

    const favMatch = clean.match(/^(?:请)?(?:帮我)?(取消)?收藏(?:页面)?\s*(.+)$/);
    if (favMatch) {
      const favorite = !favMatch[1];
      const target = resolveUniqueActivePage(store, favMatch[2], scope);
      if (target) {
        const res = await execTool('update_page', { page_id: target.id, base_revision: target.revision, favorite }, 'fav');
        if (res.receipt.status === 'success') {
          return { intent: 'favorite_page', text: `${favorite ? '已收藏' : '已取消收藏'}「${target.title || '无标题'}」。`, receipts: [res.receipt], callsAvoided: 2 };
        }
      }
    }

    const dupMatch = clean.match(/^(?:请)?(?:帮我)?复制(?:页面)?\s*(.+)$/);
    if (dupMatch) {
      const target = resolveUniqueActivePage(store, dupMatch[1], scope);
      if (target) {
        const res = await execTool('duplicate_page', { page_id: target.id }, 'dup');
        if (res.receipt.status === 'success') {
          return { intent: 'duplicate_page', text: `已复制「${target.title || '无标题'}」为「${res.receipt.pageTitle || '副本'}」。`, receipts: [res.receipt], callsAvoided: 2 };
        }
      }
    }

    const restoreMatch = clean.match(/^(?:请)?(?:帮我)?(?:从回收站)?恢复(?:页面)?\s*(.+)$/);
    if (restoreMatch) {
      const target = resolveUniqueTrashedPage(store, restoreMatch[1]);
      if (target) {
        const res = await execTool('restore_page', { page_id: target.id }, 'restore');
        if (res.receipt.status === 'success') {
          return { intent: 'restore_page', text: `已从回收站恢复「${target.title || '无标题'}」。`, receipts: [res.receipt], callsAvoided: 2 };
        }
      }
    }

    if (/^(?:请)?(?:帮我)?清空回收站$|^empty trash$/i.test(clean)) {
      const res = await execTool('empty_trash', {}, 'empty_trash');
      if (res.receipt.status === 'pending_confirmation') {
        return { intent: 'empty_trash', text: '已生成确认卡片，请点击「确认执行」以清空回收站。', receipts: [res.receipt], callsAvoided: 2 };
      }
      if (res.receipt.status === 'error' && String(res.receipt.error || '').includes('已经是空的')) {
        return { intent: 'empty_trash', text: '回收站已经是空的，无需清空。', receipts: [res.receipt], callsAvoided: 2 };
      }
    }

    if (/^(?:请)?(?:帮我)?导出(?:整个)?工作区(?:备份)?$|^export workspace$/i.test(clean)) {
      const res = await execTool('export_workspace', {}, 'export');
      if (res.receipt.status === 'success') {
        return { intent: 'export_workspace', text: '已为你触发工作区备份下载。', receipts: [res.receipt], callsAvoided: 2 };
      }
    }

    const exportPageMatch = clean.match(/^(?:请)?(?:帮我)?导出(?:页面)?\s*(.+?)(?:\s*为\s*markdown)?$/i);
    if (exportPageMatch) {
      const target = resolveUniqueActivePage(store, exportPageMatch[1], scope);
      if (target) {
        const res = await execTool('export_page', { page_id: target.id }, 'export_page');
        if (res.receipt.status === 'success') {
          return { intent: 'export_page', text: `已为你导出「${target.title || '无标题'}」。`, receipts: [res.receipt], callsAvoided: 2 };
        }
      }
    }

    // Create explicitly blank page with an exact title
    const createBlankMatch = clean.match(/^(?:请)?(?:帮我)?(?:新建|创建)(?:一个|一篇)?空白(?:页面|笔记)[：:\s]*(.+)$/);
    if (createBlankMatch) {
      const newTitle = stripQuotes(createBlankMatch[1]);
      if (newTitle && newTitle.length <= 60) {
        const res = await execTool('create_page', { title: newTitle }, 'create_blank');
        if (res.receipt.status === 'success') {
          return { intent: 'create_blank_page', text: `已新建空白页面「${newTitle}」。`, receipts: [res.receipt], callsAvoided: 2 };
        }
      }
    }
  }

  return null;
}
