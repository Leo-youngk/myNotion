import type { SearchDecision } from './searchDecision';
import { sanitizeSearchQuery } from './safety';

/**
 * Search queries for a model that cannot call tools, written by the lightweight model (Open WebUI's query
 * generation, made stricter): JSON only, at most three short keyword queries, an empty list when no search helps.
 * It runs only when the local decision says a turn needs the web or a "maybe" carries real signals, so plain
 * chat never pays for it. Only the resulting keywords leave the server; the planner itself is the user's own
 * model provider, which already receives the conversation.
 */

export interface PlannerInput {
  prompt: string;
  history?: readonly { role: 'user' | 'assistant'; content: string }[];
  decision: SearchDecision;
  now: Date;
  timeZone?: string;
  /** One non-streaming completion on the lightweight model; resolves to the raw text. */
  complete: (system: string, user: string, signal: AbortSignal) => Promise<string>;
  signal: AbortSignal;
  timeoutMs?: number;
}

export interface PlannedSearch {
  queries: string[];
  source: 'planner' | 'local' | 'skipped';
  /** Why no search runs (planner said none, planner failed on a "maybe"). */
  skipReason?: string;
}

const PLANNER_SYSTEM = `你是搜索查询规划器。判断回答最后一条用户消息是否需要检索公开互联网，并给出检索词。
规则：
- 只输出一个 JSON 对象：{"queries": ["..."]}，不要任何解释。
- 需要实时信息、近期事件、价格行情、版本发布、冷门或专有事实、核实说法、官方规定时，给出 1~3 条检索词；常识、写作、翻译、计算、闲聊、整理用户自己的内容不需要检索，返回 {"queries": []}。
- 检索词是简短关键词（不超过 12 个词），用用户的语言，第一条最重要；产品、公司和技术名称保留原文（如 Bun、Node.js），技术或海外话题可以加一条英文检索词。
- 只有问题限定了时间（"今天""今年""某月某日"）才写具体日期；"最新""现在"不要加日期，搜索默认返回较新的结果。
- 只写公开主题词。不要写人名以外的个人信息、笔记原文、附件内容、账号、密码、电话、地址等隐私。
- 指代词（"它""那家公司"）要结合对话还原成具体名称；"那 X 呢"这类追问沿用上一问的信息需求（上一问需要检索，这一问通常也需要）。`;

/** Keywords from the request itself when the planner is unavailable: the instruction line, minus filler words. */
export function localQueryFromPrompt(prompt: string): string | null {
  const firstLine = prompt.trim().split(/\n/)[0] || '';
  const stripped = firstLine
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^(?:请|麻烦|帮我|帮忙|能不能|可以|你能|请你|我想知道|我想问|问一下|告诉我|查一下|搜一下|搜索一下|联网查一下|上网查一下)+/g, '')
    .replace(/(?:是什么|是多少|怎么样|有哪些|吗|呢|吧|啊|呀|谢谢|，?帮我(?:总结|整理)一下)[?？!！。.]*$/g, '')
    .replace(/[?？!！。,，]+/g, ' ')
    .trim();
  try {
    const query = sanitizeSearchQuery(Array.from(stripped).slice(0, 60).join(''));
    return query.length >= 2 ? query : null;
  } catch {
    return null;
  }
}

function parseQueries(raw: string): string[] | null {
  const start = raw.lastIndexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as { queries?: unknown };
    if (!Array.isArray(parsed.queries)) return null;
    const out: string[] = [];
    for (const item of parsed.queries) {
      if (typeof item !== 'string') continue;
      try {
        const query = sanitizeSearchQuery(item);
        if (!out.includes(query)) out.push(query);
      } catch { /* empty after sanitising */ }
      if (out.length >= 3) break;
    }
    return out;
  } catch {
    return null;
  }
}

export async function planSearchQueries(input: PlannerInput): Promise<PlannedSearch> {
  const { decision } = input;
  if (decision.need === 'none' || (decision.need === 'maybe' && !decision.plannerWorthy)) {
    return { queries: [], source: 'skipped', skipReason: 'not_needed' };
  }
  const recent = (input.history || []).slice(-4)
    .map((turn) => `${turn.role === 'user' ? '用户' : '助手'}：${Array.from(turn.content.replace(/\s+/g, ' ')).slice(0, 300).join('')}`)
    .join('\n');
  const date = new Intl.DateTimeFormat('zh-CN', { timeZone: input.timeZone || 'Asia/Shanghai', dateStyle: 'full' }).format(input.now);
  const user = `今天是 ${date}。\n${recent ? '<对话>\n' + recent + '\n</对话>\n' : ''}<最后一条用户消息>\n${Array.from(input.prompt).slice(0, 1200).join('')}\n</最后一条用户消息>`;
  const controller = new AbortController();
  const abort = () => controller.abort();
  input.signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, input.timeoutMs ?? 6_000);
  try {
    const raw = await input.complete(PLANNER_SYSTEM, user, controller.signal);
    const queries = parseQueries(raw);
    if (queries) {
      return queries.length ? { queries, source: 'planner' } : { queries: [], source: 'skipped', skipReason: 'planner_none' };
    }
  } catch {
    input.signal.throwIfAborted();
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener('abort', abort);
  }
  // The planner failed or answered nonsense. A clear need still searches with the request's own keywords
  // (never the whole message); an uncertain turn is answered without the web.
  if (decision.need === 'needed') {
    const query = localQueryFromPrompt(input.prompt);
    if (query) return { queries: [query], source: 'local' };
  }
  return { queries: [], source: 'skipped', skipReason: 'planner_failed' };
}
