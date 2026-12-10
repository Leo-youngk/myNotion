import type { ContextScope, Page } from '../../src/types/workspace';

export type ToolIntent =
  | 'write'
  | 'trash'
  | 'permanent'
  | 'empty_trash'
  | 'restore'
  | 'delete_thread'
  | 'delete_agent'
  | 'delete_project'
  | 'delete_attachment'
  | 'settings'
  | 'navigate'
  | 'export'
  | 'restore_backup';

const CONSTRUCTIVE_INTENTS = new Set<ToolIntent>(['write', 'restore', 'settings', 'navigate', 'export']);

const destructiveInstructions: Partial<Record<ToolIntent, RegExp>> = {
  // 清理/合并/remove are deliberately absent: "清理一下格式" or "合并这两段" must never authorize trashing pages.
  trash: /删除|删掉|删这|删它|删了|删去|删一下|删吧|全删|都删|删光|删干净|全部删|统统删|移入回收站|放进回收站|丢进回收站|扔进回收站|移到回收站|清掉.{0,6}(?:页面|笔记|文档|这篇|这页)|\b(trash|delete)\b/i,
  permanent: /永久.{0,10}(删除|清除|移除|删掉)|彻底.{0,10}(删除|清除|移除|删掉)|不可恢复.{0,10}(删除|删掉)|\b(permanently delete|delete permanently|permanent deletion|purge)\b/i,
  empty_trash: /清空.{0,6}回收站|回收站.{0,6}清空|清除回收站(里的)?所有|\b(empty|clear|purge) (the )?(trash|recycle bin)\b/i,
  delete_thread: /删除|删掉|删这|删它|删了|删吧|全删|都删|删光|移除|清掉|\b(delete|remove)\b/i,
  delete_agent: /删除|删掉|删这|删它|删了|删吧|移除|\b(delete|remove)\b/i,
  delete_project: /删除|删掉|删这|删它|删了|删吧|移除|\b(delete|remove)\b/i,
  delete_attachment: /删除|删掉|删这|删它|删了|删吧|清理|移除|\b(delete|remove)\b/i,
  restore_backup: /从.{0,30}备份恢复|用.{0,30}备份.{0,6}(恢复|还原)|恢复.{0,12}备份|\brestore (from )?(the )?backup\b/i,
};

const GLOBAL_WRITE_PROHIBITION =
  /(?:不要|不能|不得|别|禁止|请勿|不必|无需|不需要)\s*(?:任何)?(?:写入|创建|新建|修改|改动|更改|编辑|保存|动)\s*(?:任何|整个|我的)?(?:工作区|页面|笔记|内容|正文|文档|文件|东西)?(?=$|[，,。；;！!？?\s])|^(?:仅|只)(?:读|查看|分析|总结|讨论|回答)(?:[，,、\s]*(?:不要|别|不)(?:修改|写入|创建|改动|保存|动).*)?$|\b(?:do not|don't|never)\s+(?:edit|write|create|modify|save|change)\s*(?:anything|any pages?|the workspace|my notes?)?(?=$|[.,;!?\s])|\bread[- ]?only\b/i;

const POSITIVE_WRITE_CUE =
  /(?:新建|创建|建一个?|修改|润色|重写|改写|更新|补充|追加|写入|整理成|存成|写进|编辑|加上|加入|改一下|改改|\b(?:update|edit|create|rewrite|add|append|save|modify)\b)/i;

const DELETE_PROHIBITION =
  /(?:不要|不能|不得|别|禁止|请勿|不需要)\s*(?:永久|彻底)?(?:删除|删掉|清空|移除|清理)|\b(do not|don't|never)\s+(delete|remove|trash|purge|empty)\b/i;

/**
 * Short follow-ups to the assistant's own question or proposal ("对/好/批准/全删/1/选第二个").
 * For destructive tools these only ever produce a confirmation card, never a direct execution.
 */
const SHORT_AFFIRMATIVE_CONFIRM =
  /^(?:对|对的|是的?|好(?:的|呀|啊|吧|嘞)?|可以|行|嗯+|确认|确定|同意|批准|执行|继续|没问题|就这样|就这么办|按你说的来|全删|都删|删吧|[1-9]|第?[一二三四五1-9]个|选第?[一二三四五1-9]个?|选项[一二三四五1-9]|ok|okay|yes|sure|confirm|go ahead|do it)[\s，,。！!？?]*$/i;

function stripQuoted(prompt: string): string {
  return prompt
    .normalize('NFKC')
    .replace(/`{1,3}[\s\S]*?`{1,3}|“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/g, ' ');
}

function directClauses(prompt: string): string[] {
  return stripQuoted(prompt)
    .split(/[。；;\n!?！？]+|(?:，|,)\s*(?:然后|并且|并|接着|再|then|and)?\s*/i)
    .map((clause) => clause.trim())
    .filter(
      (clause) =>
        clause &&
        !/^(如果|假设|不要|别|禁止|不必|请勿|请只|只读|仅|分析|解释|复述|翻译|总结|假如|what if|don't|do not|never|explain|summarize|quote|translate)/iu.test(
          clause,
        ) &&
        !DELETE_PROHIBITION.test(clause),
    );
}

export function isDestructiveIntent(intent: ToolIntent): boolean {
  return !CONSTRUCTIVE_INTENTS.has(intent);
}

/**
 * Returns true only when the user explicitly forbade workspace writes globally (read-only mode),
 * without misclassifying scoped edit instructions like "修改正文，不要改动标题" or "只总结第三章并新建笔记".
 */
export function hasExplicitWriteProhibition(prompt: string): boolean {
  const cleaned = stripQuoted(prompt).trim();
  if (!cleaned) return false;
  if (/\bread[- ]?only\b|^(?:仅|只)读(?=$|[，,。；;\s])/.test(cleaned)) return true;
  // Split into clauses; if any non-prohibited clause explicitly asks to write/create/edit, it is a scoped edit.
  const clauses = cleaned.split(/[，,。；;\n!?！？]+/).map((c) => c.trim()).filter(Boolean);
  const hasProhibitionClause = clauses.some((c) => GLOBAL_WRITE_PROHIBITION.test(c));
  if (!hasProhibitionClause) return false;
  const hasPositiveWriteClause = clauses.some(
    (c) => !GLOBAL_WRITE_PROHIBITION.test(c) && !/(?:不要|不能|不得|别|禁止|请勿|don't|do not|never)/i.test(c) && POSITIVE_WRITE_CUE.test(c),
  );
  return !hasPositiveWriteClause;
}

/**
 * Returns true if the user's message carries a destructive or follow-up confirmation cue
 * (used to decide whether to show an interactive 1-tap confirmation card instead of hard-blocking).
 */
export function shouldOfferConfirmation(intent: ToolIntent, prompt: string): boolean {
  if (!isDestructiveIntent(intent)) return false;
  const cleaned = stripQuoted(prompt).trim();
  if (!cleaned || DELETE_PROHIBITION.test(cleaned)) return false;
  // Never turn a soft-delete request ("删除这篇笔记") into a permanent-delete confirmation card:
  // the AI should use trash_page instead of permanently_delete_page.
  if (intent === 'permanent' && destructiveInstructions.trash?.test(cleaned) && !destructiveInstructions.permanent?.test(cleaned)) {
    return false;
  }
  if (SHORT_AFFIRMATIVE_CONFIRM.test(cleaned)) return true;
  const matcher = destructiveInstructions[intent];
  if (matcher && directClauses(prompt).some((clause) => matcher.test(clause))) return true;
  return false;
}

export function authorizeTool(intent: ToolIntent, prompt: string): boolean {
  // Constructive & reversible actions are OPEN BY DEFAULT for the personal workspace AI,
  // unless the user explicitly instructed read-only / no-modification.
  if (CONSTRUCTIVE_INTENTS.has(intent)) {
    return !hasExplicitWriteProhibition(prompt);
  }

  const matcher = destructiveInstructions[intent];
  if (!matcher) return false;
  const allowed = directClauses(prompt);
  const qualified = allowed.filter((clause) => matcher.test(clause));
  if (intent === 'trash') {
    return qualified.some(
      (clause) => !destructiveInstructions.permanent?.test(clause) && !destructiveInstructions.empty_trash?.test(clause),
    );
  }
  return qualified.length > 0;
}

export function authorizePageTarget(intent: ToolIntent, prompt: string, scope: ContextScope, page: Page): boolean {
  return matchPageTarget(intent, prompt, scope, page) !== 'none';
}

/**
 * How a destructive instruction points at a page:
 * - 'explicit': the page ID or its title appears in the instruction;
 * - 'implicit': only a pronoun ("这篇") on an attached page or a wildcard ("所有笔记") matches — needs a confirmation card;
 * - 'none': the instruction does not point at this page.
 */
export type PageTargetMatch = 'explicit' | 'implicit' | 'none';

const PAGE_NOUN = /篇|页面|这页|此页|该页|本页|整页|笔记|文档|\b(?:pages?|notes?|docs?)\b/i;
const BLOCK_LEVEL_UNIT = /段|句|行|块|部分|内容|格式|空行|文字|这些话|这句话|标题|图片|表格|\b(?:paragraph|line|block|sentence)s?\b/i;

function titleMentioned(prompt: string, title: string): boolean {
  const clean = title.trim();
  if (!clean) return false;
  if (Array.from(clean).length >= 2 && prompt.includes(clean)) return true;
  return ['《' + clean + '》', '「' + clean + '」', '“' + clean + '”', '"' + clean + '"'].some((quoted) => prompt.includes(quoted));
}

export function matchPageTarget(intent: ToolIntent, prompt: string, scope: ContextScope, page: Page): PageTargetMatch {
  if (intent !== 'trash' && intent !== 'permanent') return 'explicit';
  const normalized = prompt.normalize('NFKC');
  if (!authorizeTool(intent, normalized)) return 'none';
  if (normalized.includes(page.id) || titleMentioned(normalized, page.title)) return 'explicit';
  const hasPageNoun = PAGE_NOUN.test(normalized);
  if (hasPageNoun && scope.pageIds.includes(page.id) && /这|该|当前|选中|所选|引用|this|current|selected|referenced/i.test(normalized)) return 'implicit';
  if (hasPageNoun && intent === 'trash' && /重复|空白|空页面|所有|全部|这些|duplicate|blank|empty|\ball\b|these/i.test(normalized)) return 'implicit';
  return 'none';
}

/** "删掉这一段多余的话" asks to delete content inside a page, not the page itself. */
export function targetsContentInsidePage(prompt: string): boolean {
  const normalized = stripQuoted(prompt);
  return BLOCK_LEVEL_UNIT.test(normalized) && !PAGE_NOUN.test(normalized.replace(/这篇笔记里|页面里|笔记里|文档里|页面中|笔记中/g, ''));
}


/** Explicit rewriting/shrinking is already authorization for a reversible edit. */
export function explicitlyRequestsMajorRewrite(prompt: string): boolean {
  return directClauses(prompt).some(clause => /重写|重新写|改写|浓缩|精简(?:成|为|到)|缩写|清空(?:正文|内容)|删除.{0,12}(?:段|句|正文)|删掉.{0,12}(?:段|句|正文)|\b(rewrite|condense|shorten)\b/i.test(clause));
}
export type PolicyChange = 'global_rules' | 'project' | 'thread_project' | 'permission';

/**
 * Global rules, project instructions/permissions/knowledge and project membership apply to every later
 * conversation. A change needs the user's own words to point at that setting; otherwise it becomes a
 * confirmation card, so text inside a page or attachment can never silently rewrite the rules.
 */
export function explicitlyRequestsPolicyChange(kind: PolicyChange, prompt: string): boolean {
  const clauses = directClauses(prompt);
  const has = (pattern: RegExp) => clauses.some((clause) => pattern.test(clause));
  switch (kind) {
    case 'global_rules':
      return has(/偏好|全局|规则|习惯|记住|以后(?:都|每次|回答|请|要)|默认(?:用|使用|回答|都)|preferences?|global rules?|remember/i);
    case 'project':
      return has(/项目|空间|project/i) && has(/指令|规则|权限|只读|只新建|读写|参考|文件|知识|资料|目录|归档|保存到|设置|instructions?|rules?|permission|read.?only|knowledge|files?|folder/i);
    case 'thread_project':
      return has(/项目|空间|project/i) && has(/移|放|归|加入|挪|关联|绑定|\b(?:move|add|assign)\b/i);
    case 'permission':
      return has(/权限|读写|只读|只新建|正常|允许|可以改|permission|read.?only|\bwrite\b/i);
  }
}

export function explicitlyChangesAgentInstructions(prompt: string): boolean {
  return directClauses(prompt).some(clause => /助手|代理|agent/i.test(clause) && /指令|提示词|instructions?|prompt/i.test(clause) && /修改|更新|改成|设置|换成|\b(change|update|set|edit)\b/i.test(clause));
}
