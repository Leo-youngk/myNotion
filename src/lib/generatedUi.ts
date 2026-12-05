export type UiPlanItem = { id: string; text: string; date?: string };
export type UiSpec = { v: 1; id: string; title: string } & (
  { type: 'pages'; pageIds: string[] } |
  { type: 'plan'; items: UiPlanItem[] } |
  { type: 'comparison'; columns: { title: string; points: string[] }[] }
);
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const text = (x: unknown, max = 500): x is string => typeof x === 'string' && x.trim().length > 0 && x.length <= max;
export const validUiDate = (x: unknown): x is string => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) && !Number.isNaN(Date.parse(x)) && new Date(x).toISOString().slice(0, 10) === x;
export function parseUiSpec(raw: string): UiSpec | null {
  if (raw.length > 32000) return null;
  try {
    const x: unknown = JSON.parse(raw);
    if (!record(x) || x.v !== 1 || !text(x.id, 64) || !/^[\w-]+$/.test(x.id) || !text(x.title, 120)) return null;
    const base = { v: 1 as const, id: x.id, title: x.title };
    if (x.type === 'pages' && Array.isArray(x.pageIds) && x.pageIds.length > 0 && x.pageIds.length <= 50 && x.pageIds.every(p => text(p, 128))) return { ...base, type: 'pages', pageIds: [...new Set(x.pageIds as string[])] };
    if (x.type === 'plan' && Array.isArray(x.items) && x.items.length > 0 && x.items.length <= 50 && x.items.every(i => record(i) && text(i.id, 64) && /^[\w-]+$/.test(i.id) && text(i.text) && (i.date === undefined || validUiDate(i.date))) && new Set(x.items.map(i => i.id)).size === x.items.length) return { ...base, type: 'plan', items: x.items.map(i => ({ id: i.id, text: i.text, ...(i.date ? { date: i.date } : {}) })) };
    if (x.type === 'comparison' && Array.isArray(x.columns) && x.columns.length >= 2 && x.columns.length <= 4 && x.columns.every(c => record(c) && text(c.title, 80) && Array.isArray(c.points) && c.points.length <= 20 && c.points.every(p => text(p)))) return { ...base, type: 'comparison', columns: x.columns.map(c => ({ title: c.title, points: [...c.points] })) };
  } catch { /* Incomplete streaming JSON is held until the next chunk. */ }
  return null;
}
function completeUiBlocks(content: string): { spec: UiSpec; start: number; end: number }[] {
  // Only top-level fenced blocks count; examples nested inside longer code fences cannot become actions.
  const found: { spec: UiSpec; start: number; end: number }[] = []; let offset = 0;
  let fence: { char: string; length: number; ui: boolean; lines: string[]; start: number } | null = null;
  for (const line of content.split('\n')) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence) { if (m) fence = { char: m[1][0], length: m[1].length, ui: m[2].trim() === 'mynotion-ui', lines: [], start: offset }; }
    else if (m && m[1][0] === fence.char && m[1].length >= fence.length && !m[2].trim()) {
      if (fence.ui) { const spec = parseUiSpec(fence.lines.join('\n')); if (spec) found.push({ spec, start: fence.start, end: Math.min(content.length, offset + line.length + 1) }); } fence = null;
    } else fence.lines.push(line);
    offset += line.length + 1;
  }
  return found;
}
export function uiSpecsInMessage(content: string): UiSpec[] { return completeUiBlocks(content).map(block => block.spec); }
/** Copy/insert exports readable Markdown rather than the internal UI schema. */
export function uiMessageAsMarkdown(content: string): string {
  let output = ''; let end = 0;
  for (const block of completeUiBlocks(content)) { output += content.slice(end, block.start) + uiAsMarkdown(block.spec) + '\n'; end = block.end; }
  return end ? output + content.slice(end) : content;
}
export function uiAsMarkdown(spec: UiSpec): string {
  if (spec.type === 'plan') return '## ' + spec.title + '\n\n' + spec.items.map(i => '- [ ] ' + (i.date ? i.date + ' ' : '') + i.text).join('\n');
  if (spec.type === 'comparison') return '## ' + spec.title + '\n\n' + spec.columns.map(c => '### ' + c.title + '\n' + c.points.map(p => '- ' + p).join('\n')).join('\n\n');
  return '## ' + spec.title + '\n\n' + spec.pageIds.map(id => '[[' + id + '|页面]]').join('\n');
}
export function uiReplyRulesForPrompt(prompt: string): string {
  let shape = '';
  if (/对比|比较|两种观点|不同观点/.test(prompt)) shape = '"type":"comparison","columns":[{"title":"观点一","points":["论据"]},{"title":"观点二","points":["论据"]}]';
  else if (/计划|安排|日程/.test(prompt)) shape = '"type":"plan","items":[{"id":"t1","text":"任务"}]';
  else if (/(笔记|页面)/.test(prompt) && /整理|列出|集合|分组/.test(prompt)) shape = '"type":"pages","pageIds":["已知页面ID"]';
  if (!shape) return '';
  return '\n需要交互展示时，在当前回复用 ```mynotion-ui 包裹合法JSON：{"v":1,"id":"unique-id","title":"标题",' + shape + '}。计划任务可带date:"YYYY-MM-DD"。普通解释仍用文字，不重复相同表格。用户已明确要求创建/保存/修改时直接执行工具，不用表单再次确认。';
}
