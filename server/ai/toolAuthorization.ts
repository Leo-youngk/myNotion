import type { ContextScope, Page } from '../../src/types/workspace';

export type ToolIntent = 'write' | 'trash' | 'permanent' | 'empty_trash' | 'restore' | 'delete_thread' | 'delete_agent' | 'delete_attachment' | 'settings' | 'navigate' | 'export' | 'restore_backup';

const instructions: Record<ToolIntent, RegExp> = {
  write: /创建|新建|建个|建一个|补建|补上|加上|加到|放到|添加|插入|更新|改写|修改|改一下|改成|替换|删掉|删除|移除|整理|整合|保存|存成|存为|存到|存下来|写成|写入|写进|写到|记录|记一下|记到|记在|备忘|沉淀|汇总成|起草|润色|扩写|优化|修复|清理|勾选|打勾|同步|做成.{0,6}(笔记|页面|文档)|生成.{0,6}(笔记|页面|文档)|调整|合并|复制|搬到|转到|移动|重命名|改名|重排|导入|收藏|置顶|撤销|取消收藏|取消置顶|排版|归档|\b(create|add|insert|edit|rewrite|replace|update|write|draft|polish|expand|fix|clean|check|sync|make|organize|organise|duplicate|merge|move|rename|remove|delete|import|pin|undo|favorite|format|save|record|note|compile|capture)\b/i,
  trash: /删除|删掉|删这|删它|删了|删去|删一下|移入回收站|放进回收站|丢进回收站|清理|合并|\b(trash|delete|remove|merge)\b/i,
  permanent: /永久.{0,10}(删除|清除|移除|删掉)|彻底.{0,10}(删除|清除|删掉)|不可恢复.{0,10}(删除|删掉)|\b(permanently delete|delete permanently|permanent deletion|purge)\b/i,
  empty_trash: /清空.{0,6}回收站|回收站.{0,6}清空|清除回收站(里的)?所有|\b(empty|clear|purge) (the )?(trash|recycle bin)\b/i,
  restore: /恢复|还原|撤销|回滚|\b(restore|recover|undo|revert)\b/i,
  delete_thread: /删除|删掉|删这|删它|删了|移除|\b(delete|remove)\b/i,
  delete_agent: /删除|删掉|删这|删它|删了|移除|\b(delete|remove)\b/i,
  delete_attachment: /删除|删掉|删这|删它|删了|清理|移除|\b(delete|remove)\b/i,
  settings: /改.{0,8}(主题|模型|设置|深色|浅色)|切换|设置|启用|设为|换成|深色模式|浅色模式|\b(switch|set|change|enable)\b/i,
  navigate: /打开|跳到|定位|前往|显示|展示|看一下|带我去|\b(open|show|navigate|jump|go to)\b/i,
  export: /导出|下载|备份|\b(export|download|backup|back up)\b/i,
  restore_backup: /从.{0,30}备份恢复|用.{0,30}备份.{0,6}(恢复|还原)|恢复.{0,12}备份|\brestore (from )?(the )?backup\b/i,
};

function directClauses(prompt: string): string[] {
  return prompt.normalize('NFKC')
    .replace(/`{1,3}[\s\S]*?`{1,3}|“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/g, ' ')
    .split(/[。；;\n!?！？]+|(?:，|,)\s*(?:然后|并且|并|接着|再|then|and)?\s*|\s*(?:然后|并且|并|接着)\s*(?=(?:创建|新建|保存|存成|存为|写成|写入|整理|整合|排版|记录|沉淀|生成|更新|修改))/i)
    .map((clause) => clause.trim())
    .filter((clause) => clause && !/^(如果|假设|不要|别|禁止|不必|请勿|请只|只读|仅|分析|解释|复述|翻译|总结|假如|what if|don't|do not|never|explain|summarize|quote|translate)/iu.test(clause)
      && !/\b(do not|don't|never)\s+|(?:不要|不能|不得|别|禁止|不需要)\s*(永久|彻底|删除|清空|修改|恢复|改动)/i.test(clause));
}

export function authorizeTool(intent: ToolIntent, prompt: string): boolean {
  const allowed = directClauses(prompt);
  const qualified = allowed.filter((clause) => instructions[intent].test(clause));
  if (intent === 'trash') {
    return qualified.some((clause) => !instructions.permanent.test(clause) && !instructions.empty_trash.test(clause));
  }
  return qualified.length > 0;
}

export function authorizePageTarget(intent: ToolIntent, prompt: string, scope: ContextScope, page: Page): boolean {
  if (intent !== 'trash' && intent !== 'permanent') return true;
  const normalized = prompt.normalize('NFKC');
  if (!authorizeTool(intent, normalized)) return false;
  if (normalized.includes(page.id) || (page.title && normalized.includes(page.title))) return true;
  if (scope.pageIds.includes(page.id) && /这|该|当前|选中|所选|引用|this|current|selected|referenced/i.test(normalized)) return true;
  return intent === 'trash' && /重复|空白|空页面|所有|全部|这些|合并|duplicate|blank|empty|\ball\b|these|merge/i.test(normalized);
}
