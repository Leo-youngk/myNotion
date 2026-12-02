export interface AiAction {
  id: string;
  label: string;
  icon: string;
  /** Instruction sent to the model. */
  prompt: string;
  /** Result is better inserted below than replacing the selection (summaries, explanations). */
  insertBelow?: boolean;
  group: string;
  /** Extra text the user must add (e.g. topic), so the action pre-fills the prompt box instead of running. */
  needsInput?: boolean;
}

export const EDIT_ACTIONS: AiAction[] = [
  { id: 'improve', group: '编辑选区', icon: '✨', label: '改进写作', prompt: '改进这段文字的表达，使其更清晰、流畅、有说服力，保留原意。' },
  { id: 'fix', group: '编辑选区', icon: '✓', label: '修正拼写和语法', prompt: '修正错别字、标点和语法错误，除此之外不要改动。' },
  { id: 'typeset', group: '编辑选区', icon: '¶', label: '保留原意，重新排版', prompt: '逐字保留原文内容，只优化排版结构：合理使用标题、列表、引用与加粗强调。' },
  { id: 'shorter', group: '编辑选区', icon: '↙', label: '缩短', prompt: '在保留关键信息的前提下把这段文字缩短到约一半长度。' },
  { id: 'longer', group: '编辑选区', icon: '↗', label: '扩写', prompt: '扩写这段文字，补充细节、例子或论证，使内容更充实。' },
  { id: 'simplify', group: '编辑选区', icon: '◎', label: '简化语言', prompt: '用更简单直白、易懂的语言改写这段文字。' },
  { id: 'tone-pro', group: '改变语气', icon: '👔', label: '更专业', prompt: '用专业、正式的语气改写。' },
  { id: 'tone-casual', group: '改变语气', icon: '😊', label: '更口语化', prompt: '用轻松、口语化的语气改写。' },
  { id: 'tone-direct', group: '改变语气', icon: '➤', label: '更直接', prompt: '用直接、简洁、果断的语气改写，去掉冗余的修饰。' },
  { id: 'tr-en', group: '翻译', icon: '🌐', label: '翻译为英文', prompt: '翻译为地道的英文。' },
  { id: 'tr-zh', group: '翻译', icon: '🌐', label: '翻译为中文', prompt: '翻译为地道的简体中文。' },
  { id: 'tr-ja', group: '翻译', icon: '🌐', label: '翻译为日文', prompt: '翻译为自然的日文。' },
  { id: 'summarize', group: '基于选区生成', icon: '≡', label: '总结', prompt: '用简洁的要点总结这段内容。', insertBelow: true },
  { id: 'explain', group: '基于选区生成', icon: '?', label: '解释', prompt: '用通俗易懂的方式解释这段内容的含义。', insertBelow: true },
  { id: 'actions', group: '基于选区生成', icon: '☐', label: '提取待办事项', prompt: '从这段内容中提取可执行的待办事项，输出为 Markdown 待办清单（- [ ] ）。', insertBelow: true },
];

export const WRITE_ACTIONS: AiAction[] = [
  { id: 'continue', group: '写作', icon: '✍', label: '继续写作', prompt: '根据上文自然地续写一到两段内容。' },
  { id: 'summary', group: '基于本页', icon: '≡', label: '总结本页', prompt: '用简洁的要点总结本页的全部内容。' },
  { id: 'page-actions', group: '基于本页', icon: '☐', label: '提取本页待办', prompt: '从本页内容中提取可执行的待办事项，输出为 Markdown 待办清单（- [ ] ）。' },
  { id: 'page-translate', group: '基于本页', icon: '🌐', label: '将本页翻译为英文', prompt: '把本页的全部内容翻译为地道的英文，保持原有结构。' },
  { id: 'brainstorm', group: '起草', icon: '💡', label: '头脑风暴：', prompt: '围绕以下主题头脑风暴，列出多样、具体的想法：', needsInput: true },
  { id: 'outline', group: '起草', icon: '☰', label: '写大纲：', prompt: '为以下主题写一份层次清晰的大纲：', needsInput: true },
  { id: 'todo', group: '起草', icon: '☑', label: '生成待办清单：', prompt: '为以下目标生成可执行的待办清单（Markdown - [ ] 格式）：', needsInput: true },
  { id: 'article', group: '起草', icon: '📝', label: '写一篇文章：', prompt: '写一篇结构完整的文章，主题是：', needsInput: true },
  { id: 'table', group: '起草', icon: '▦', label: '生成表格：', prompt: '用 Markdown 表格整理以下内容：', needsInput: true },
];
