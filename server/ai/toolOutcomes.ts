import type { PageWithBlocks, ToolReceipt } from '../../src/types/workspace';

const label = (text: string) => Array.from(text.replace(/\s+/g, ' ').trim()).slice(0, 80).join('');
const markdown = (text: string) => label(text).replace(/[\\`*_{}[\]()<>#]/g, '\\$&');

/** Describe the committed state, never a model's proposed edit or a possibly stale argument. */
export function describePageChanges(before: PageWithBlocks | undefined, after: PageWithBlocks): string[] {
  const changes: string[] = [];
  if (!before) {
    if (!after.blocks.length) return ['创建了空白页面'];
    const headings = after.blocks.filter(block => block.type.startsWith('heading_')).slice(0, 3).map(block => `「${label(block.content)}」`);
    return [`写入 ${after.blocks.length} 处内容`, ...(headings.length ? ['包含 ' + headings.join('、')] : [])];
  }
  if (before.title !== after.title) changes.push(`标题由「${label(before.title || '无标题')}」改为「${label(after.title || '无标题')}」`);
  if (before.icon !== after.icon) changes.push(after.icon ? '更新了页面图标' : '清除了页面图标');
  if (before.parentId !== after.parentId) changes.push(after.parentId ? '调整了页面所属目录' : '移到了工作区根目录');
  if (before.favorite !== after.favorite) changes.push(after.favorite ? '收藏了页面' : '取消了收藏');
  if (before.coverKey !== after.coverKey) changes.push(after.coverKey ? '更新了封面' : '清除了封面');
  const old = new Map(before.blocks.map(block => [block.id, block]));
  const next = new Set(after.blocks.map(block => block.id));
  const added = after.blocks.filter(block => !old.has(block.id)).length;
  const removed = before.blocks.filter(block => !next.has(block.id)).length;
  const fingerprint = (block: PageWithBlocks['blocks'][number]) => JSON.stringify([block.type, block.content, block.props, block.parentBlockId]);
  const edited = after.blocks.filter(block => old.has(block.id) && fingerprint(old.get(block.id)!) !== fingerprint(block)).length;
  if (added) changes.push(`新增 ${added} 处内容`);
  if (edited) changes.push(`修改 ${edited} 处内容或排版`);
  if (removed) changes.push(`删除 ${removed} 处内容`);
  const excerpts = after.blocks.filter(block => old.has(block.id) && old.get(block.id)!.content !== block.content).slice(0, 2);
  for (const block of excerpts) {
    const beforeText = Array.from(label(old.get(block.id)!.content)).slice(0, 32).join('');
    const afterText = Array.from(label(block.content)).slice(0, 40).join('');
    changes.push(`「${beforeText || '空白'}」改为「${afterText || '空白'}」${block.content.length > 40 ? '（节选）' : ''}`);
  }
  if (!added && !removed && before.blocks.map(block => block.id).join('\0') !== after.blocks.map(block => block.id).join('\0')) changes.push('调整了内容顺序');
  return changes;
}

/** The paragraph buildToolOutcomeReply writes for confirmations that are still waiting; replaced once the user answers the card. */
export const PENDING_OUTCOME_PARAGRAPH = /(?:\n\n)?以下操作尚未执行：[^\n]*?请在卡片中确认。/g;

/** Text inside a quoted title or code span is a name, not an instruction: "永久删除《然后》" has one step, not two. */
const QUOTED_TEXT = /《[^》]*》|「[^」]*」|『[^』]*』|“[^”]*”|"[^"\n]*"|`[^`\n]*`/g;

/**
 * Does the user's request contain steps beyond the one that needs confirming ("永久删除《A》，然后新建《B》")? When it does, a confirmation
 * card must not end the run: the independent remaining steps still have to happen, in the same turn. Quoted titles are ignored, so a page
 * named 《然后》 or "Then and now" does not buy an extra paid model round.
 */
export function requestHasFollowUpSteps(instruction: string): boolean {
  const text = instruction.replace(QUOTED_TEXT, ' ');
  return /然后|接着|之后|随后|同时|另外|顺便|以及|并且|而且|(?:^|[，,；;、\n])\s*(?:再|并|同时)(?=[帮把将新创建写改整理移添加做])|并(?=[新创建写改整理移添加做把将])|\b(?:then|also|after that|and then|as well)\b/i.test(text)
    || /[，,；;]\s*(?:新建|创建|建一?[个篇]?|写一?[篇个]?|整理|修改|移动|添加|加上|把|将)/.test(text);
}

/** A reliable, zero-inference fallback and a factual explanation alongside action/confirmation cards. */
export function buildToolOutcomeReply(receipts: readonly ToolReceipt[]): string {
  const changed = receipts.filter(receipt => receipt.status === 'success' && (receipt.workspaceChanged || receipt.clientAction));
  const pending = receipts.filter(receipt => receipt.status === 'pending_confirmation');
  const lines: string[] = [];
  if (changed.length) {
    const items = changed.slice(-8).map(receipt => {
      const summary = markdown(receipt.summary);
      const page = receipt.pageTitle !== undefined && !receipt.summary.includes(receipt.pageTitle)
        ? `「${markdown(receipt.pageTitle || '无标题')}」` : '';
      return summary + page + (receipt.changes?.length ? '：' + receipt.changes.map(markdown).join('；') : '');
    });
    lines.push(items.length === 1 ? items[0] + '。' : '已完成：\n\n' + items.map(item => '- ' + item).join('\n'));
    if (changed.length > 8) lines.push(`另外完成了 ${changed.length - 8} 项操作，可展开操作记录查看。`);
  }
  if (pending.length) {
    lines.push('以下操作尚未执行：' + pending.map(receipt => markdown(receipt.summary.replace(/^需要你?确认[：:]?\s*/, ''))).join('；') + '。请在卡片中确认。');
  }
  const failures = receipts.filter((receipt, index) => receipt.status === 'error'
    && !receipts.slice(index + 1).some(later => later.status === 'success' && later.toolName === receipt.toolName && later.pageId === receipt.pageId));
  if (failures.length) lines.push('以下操作未完成：' + failures.map(receipt => markdown(receipt.summary)).join('；') + '。');
  if (!lines.length) {
    const choice = receipts.find(receipt => receipt.choices?.options.length);
    if (choice) return choice.choices!.question;
    const cancelled = receipts.find(receipt => receipt.status === 'cancelled');
    if (cancelled) return '已取消该操作，没有执行这项更改。';
    const error = receipts.find(receipt => receipt.status === 'error');
    if (error) return '这项操作没有完成：' + error.summary;
  }
  return lines.join('\n\n');
}

export function appendToolOutcome(content: string, receipts: readonly ToolReceipt[]): string {
  const reply = buildToolOutcomeReply(receipts);
  return reply ? (content.trimEnd() ? content.trimEnd() + '\n\n' : '') + reply : content;
}
