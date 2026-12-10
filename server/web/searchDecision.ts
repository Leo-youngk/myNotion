/**
 * Automatic web search decision. Runs locally on every turn (no model call, microseconds) and answers:
 * does this turn need the public web, might it, or is it a task the model can do with what it has?
 *
 * How the answer is used depends on the model, following the split Open WebUI and LobeHub make:
 * - Tool-calling models always get web_search / web_fetch (a stable tool list keeps the prompt cache warm) and
 *   decide themselves (Onyx/LibreChat style guidance in the tool descriptions). The decision only adds a short
 *   per-turn hint when the need is clear, and the "not configured" notice.
 * - Models without tool calling cannot ask, so the server retrieves for them: URLs the user gave are read
 *   directly, a clear need gets queries from the lightweight planner, and only an ambiguous turn with real
 *   signals (named entities, a follow-up to a searched turn) asks the planner whether to search at all.
 *   Plain chat, writing, translation, maths and note work never pay for a search or a planner call.
 */

export type SearchNeed = 'none' | 'maybe' | 'needed';

export type SearchReason =
  | 'explicit_request' | 'user_url' | 'time_sensitive' | 'fact_check' | 'high_stakes' | 'external_entity'
  | 'follow_up' | 'local_task' | 'workspace_only' | 'chat' | 'general_knowledge';

export interface SearchDecision {
  need: SearchNeed;
  reasons: SearchReason[];
  /** External http(s) URLs written by the user in this message (to read, not search). */
  urls: string[];
  /** For a "maybe": strong enough that a model without tools should ask the planner (one small call). */
  plannerWorthy: boolean;
  /** The previous reply used the web. A rewrite of it then needs a "no search" hint: models tend to keep searching. */
  afterSearch?: boolean;
}

export interface SearchDecisionInput {
  prompt: string;
  /** Previous turns, oldest first (only the last few matter). `searched` marks a reply that used the web. */
  history?: readonly { role: 'user' | 'assistant'; content: string; searched?: boolean }[];
  hasAttachments?: boolean;
  /** The user referenced notes or a selection for this turn. */
  hasWorkspaceContext?: boolean;
  now?: Date;
}

const URL_RE = /https?:\/\/[^\s<>"'`\u3000-\u303f\uff01-\uff0f\uff1a-\uff20]+/gi;

// Asking for the web in so many words always wins.
const EXPLICIT = /(搜一下|搜一搜|搜搜|搜索一下|帮我搜|搜索(?:下|网上|互联网|最新)|上网(?:查|搜|看)|联网|网上(?:查|搜|找|有没有)|查一下(?:网上|最新|官网)|去(?:网上|官网)|谷歌|google|bing一下|百度一下|look\s*(?:it\s*)?up|search\s+(?:the\s+)?(?:web|internet|online)|search\s+for|browse|google\s+it|find\s+(?:online|sources))/i;

// Things that change faster than any model's training data.
const TIME_SENSITIVE = /(今天|今日|昨天|昨日|明天|今晚|本周|这周|上周|下周|本月|这个月|上个月|今年|去年|近期|最近|最新|目前|现在|当前|此刻|实时|刚刚|新闻|动态|头条|热搜|发布会|发布了|上线|更新了|新版本|最新版|版本号|价格|报价|多少钱|股价|市值|行情|汇率|油价|金价|币价|天气|气温|台风|地震|比分|赛果|赛程|排名|榜单|票房|选举|大选|民调|政策|新规|法规|财报|营收|融资|估值|裁员|收购|上市|开盘|收盘|几点开门|营业时间|还开着吗|latest|today|tonight|yesterday|this (?:week|month|year)|current(?:ly)?|right now|recent(?:ly)?|news|breaking|release(?:d| notes)?|launch(?:ed)?|price|stock|exchange rate|weather|forecast|score|standings|election|earnings|quarterly)/i;

// Date and time questions are answered from the clock the model is given ("今天几号", "距离元旦还有几天").
const CLOCK = /(?:今天|今日|现在|当前|此刻)(?:是)?(?:几月)?(?:几号|几日|星期几|周几|礼拜几|几点(?:钟|了)?|的?日期|的?时间)|几点了|距离?.{1,12}?还有(?:几|多少)天|what(?:'s| is) (?:the )?(?:date|time)(?: today| now)?|what day is (?:it|today)/gi;

const FACT_CHECK = /(是真的吗|真的假的|是不是真的|属实吗|辟谣|谣言|核实|核查|求证|查证|证实|有没有依据|出处|来源是|原文在哪|引用来源|fact[- ]?check|is it true|verify|debunk|citation|source\?)/i;

// Wrong answers here cost the user money, health or a trip; they should come from current official sources.
const HIGH_STAKES = /(官网|官方网站|官方文档|电话|地址|怎么去|签证|入境|航班|列车|时刻表|门票|预约|报名|截止|申请条件|税率|个税|社保|公积金|利率|药物?(?:剂量|说明书)|副作用|召回|保修|official (?:site|docs|website)|documentation for|api reference|visa|flight|schedule|opening hours|deadline|tax rate|dosage|recall)/i;

// The user wants something done to text they gave or to their notes; the answer is in the conversation.
const LOCAL_TASK = /^(?:请|帮我|麻烦|能不能|可以)?\s*(?:把|将)?.{0,30}?(翻译|译成|译为|翻成|润色|改写|重写|改一下|校对|纠错|改错|精简|扩写|缩写|续写|仿写|总结|概括|摘要|提炼|归纳|整理|排版|格式化|转成|转换成|改成|列成|做成表格|写一(?:篇|首|段|封|个)|写个|起(?:个)?标题|取(?:个)?名|起名|帮我想|头脑风暴|解释(?:一下)?(?:这段|这个|下面)|计算|算一下|算算|求解|解方程|化简|证明|推导|写代码|写一个函数|实现一个|重构|debug|修复这段|translate|rewrite|paraphrase|proofread|polish|summari[sz]e|tl;?dr|draft|compose|brainstorm|calculate|compute|solve|prove|refactor|implement|write (?:a|an|me|the))/i;

// Clearly about the user's own workspace.
const WORKSPACE = /(我的笔记|我的页面|我的文档|这篇笔记|这个页面|这篇|这页|本页|上面(?:这|的)|下面(?:这|的)|附件|这份文件|工作区|知识库|新建(?:一个)?(?:页面|笔记)|整理(?:我的|这些)?笔记|移到|移动到|归档|回收站|删除(?:这|那)|待办|标签|目录|my notes?|this (?:page|note|doc)|workspace|attachment)/i;

const CHAT = /^(?:你好|您好|嗨|哈喽|hello|hi|hey|在吗|谢谢|多谢|感谢|thanks?|thank you|好的|好|ok|okay|嗯|哦|收到|明白|再见|bye|早上好|晚安|good (?:morning|night))[\s!！。.,，~～?？]*$/i;

const PRONOUN_FOLLOW_UP = /^(?:那|那么|那它|它|他|她|他们|这个|这家|那家|那个|然后呢|还有呢|还有吗|具体呢|详细(?:点|说说)|多少|什么时候|为什么|怎么样|呢|and|what about|how about|then|why|when|how much|more)/i;

// A product, organisation, work or person the model may not know (or not know recently): a title in quotes,
// a multi-word proper name, a versioned name (GPT-5, iPhone 17, M4 Pro), or an uncommon acronym.
const ENTITY = /(《[^》]{1,40}》|「[^」]{1,30}」|“[^”]{1,30}”|\b[A-Z][a-zA-Z0-9]+(?:[ .-][A-Z0-9][a-zA-Z0-9]*)+\b|\b[A-Za-z]{2,}[-_ ]?\d+(?:\.\d+)*[a-zA-Z]?\b|(?:公司|集团|品牌|型号|芯片|大模型|游戏|电影|电视剧|小说|导演|演员|歌手|球队|大学|医院|景点|餐厅|酒店|开源项目))/;
const COMMON_ACRONYM = /\b(?:AI|API|APP|URL|CSS|HTML|SQL|PDF|JSON|HTTP|HTTPS|CPU|GPU|RAM|USB|PPT|OK|iOS|PWA|LLM)\b/g;
const UNCOMMON_ACRONYM = /\b[A-Z]{3,6}\b/;

const MATH = /^[\d\s+\-*/×÷^().=%,，。？?xX]+$|\d+(?:\.\d+)?\s*[+\-*/×÷^]\s*\d+/;

const QUESTION = /([?？]\s*$|吗[?？。]?\s*$|呢[?？。]?\s*$|^(?:什么|谁|哪|哪里|哪个|哪些|多少|几|怎么|怎样|如何|为何|为什么|是否|有没有|能否|介绍|讲讲|说说)|(?:是什么|是谁|在哪|有哪些|怎么样|如何|多少|几个|介绍一下|讲讲|说说)|^(?:what|who|where|which|when|why|how|is|are|does|do|can|should|tell me))/i;

function externalUrls(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(URL_RE)) {
    const raw = match[0].replace(/[.,;:!?)\]}>」』）]+$/, '');
    try {
      const url = new URL(raw);
      if (url.protocol === 'http:' || url.protocol === 'https:') found.add(url.toString());
    } catch { /* not a URL */ }
  }
  return [...found].slice(0, 4);
}

/** Recent year mentions (this year or later, or last year next to a "now" word) mean recent facts. */
function mentionsRecentYear(text: string, now: Date): boolean {
  const year = now.getUTCFullYear();
  for (const match of text.matchAll(/(?:19|20)\d{2}/g)) {
    const value = Number(match[0]);
    if (value >= year) return true;
    if (value === year - 1 && /(最新|目前|现在|新|最近|latest|new|current)/i.test(text)) return true;
  }
  return false;
}

/**
 * The instruction part of a message. A request followed by its material ("翻译成英文：…", "总结下面的文章：\n…")
 * keeps the material out of the signals: a pasted article mentions prices and dates without asking about them.
 */
function splitInstruction(prompt: string): { head: string; instruction: string } {
  const text = prompt.trim();
  const delimited = text.match(/^(.{1,120}?)(?:[:：]\s*|\n)([\s\S]+)$/);
  const head = (delimited ? delimited[1] : text).slice(0, 240);
  const payload = delimited ? delimited[2] : '';
  const lines = text.split(/\n+/).map((line) => line.trim()).filter(Boolean);
  const tail = lines.length > 2 ? lines[lines.length - 1].slice(-160) : '';
  const long = text.length > 360 || payload.length > 80;
  return { head, instruction: long ? [head, tail].filter(Boolean).join('\n') : text };
}

// "哪个更适合写代码" asks about writing code; it does not ask to write any.
const VERB_AS_TOPIC = /(适合|擅长|用来|用于|能不能|可不可以|会不会|怎么|如何|哪个|哪些|是否|好不好|推荐)[^，。,.!?！？]{0,6}(写代码|翻译|总结|计算|写作|润色|编程)/;

export function decideWebSearch(input: SearchDecisionInput): SearchDecision {
  const now = input.now ?? new Date();
  const prompt = String(input.prompt || '');
  const urls = externalUrls(prompt);
  const { head, instruction: text } = splitInstruction(prompt.replace(URL_RE, ' '));
  const reasons: SearchReason[] = [];
  const lastAssistant = [...(input.history || [])].reverse().find((turn) => turn.role === 'assistant');
  const afterSearch = Boolean(lastAssistant?.searched);
  const result = (need: SearchNeed, plannerWorthy = false): SearchDecision => ({ need, reasons, urls, plannerWorthy, ...(afterSearch ? { afterSearch } : {}) });

  if (!text.trim() && !urls.length) return result('none');
  if (EXPLICIT.test(text)) { reasons.push('explicit_request'); return result('needed'); }
  if (urls.length) {
    // A link the user gave is read (not searched).
    reasons.push('user_url');
    return result('needed');
  }

  const localTask = LOCAL_TASK.test(head) && !VERB_AS_TOPIC.test(head);
  const workspace = WORKSPACE.test(text) || Boolean(input.hasWorkspaceContext && /这|上面|下面|它|this|it/i.test(text));
  const timeSensitive = TIME_SENSITIVE.test(text.replace(CLOCK, ' ')) || mentionsRecentYear(text, now);
  const factCheck = FACT_CHECK.test(text);
  const highStakes = HIGH_STAKES.test(text);

  if (CHAT.test(text.trim())) { reasons.push('chat'); return result('none'); }
  if (MATH.test(text.trim())) { reasons.push('local_task'); return result('none'); }

  // Transforming given text, maths and code are self-contained even when the material mentions "today" or a price,
  // unless the request itself asks for current facts ("用最新汇率换算一下").
  const asksForCurrentFacts = /(最新|实时|现在的|当前的|今天的|latest|current|today'?s|live)/i.test(head);
  if (localTask && !FACT_CHECK.test(head) && !asksForCurrentFacts) {
    reasons.push('local_task');
    return result('none');
  }
  if (factCheck) reasons.push('fact_check');
  if (timeSensitive) reasons.push('time_sensitive');
  if (highStakes) reasons.push('high_stakes');
  if (reasons.length) {
    // "根据我的笔记，最新的…" needs both; the model reads the notes and searches.
    if (workspace) reasons.push('workspace_only');
    return result('needed');
  }
  if (workspace || input.hasAttachments) { reasons.push('workspace_only'); return result('none'); }

  if (afterSearch && (text.length <= 40 || PRONOUN_FOLLOW_UP.test(text.trim()))) {
    reasons.push('follow_up');
    return result('maybe', true);
  }
  const entity = ENTITY.test(text) || UNCOMMON_ACRONYM.test(text.replace(COMMON_ACRONYM, ' '));
  if (entity && QUESTION.test(text)) {
    reasons.push('external_entity');
    return result('maybe', true);
  }
  if (QUESTION.test(text)) { reasons.push('general_knowledge'); return result('maybe'); }
  reasons.push('chat');
  return result('none');
}

/** One-line hint for a tool-calling model when the need is clear (goes into this turn's context, not the system prompt). */
export function searchHintForModel(decision: SearchDecision): string {
  if (decision.need === 'none' && decision.afterSearch && decision.reasons.includes('local_task')) {
    return '[联网判断] 本轮是对已有内容的整理或改写，直接基于对话里已有的信息完成，不要再联网检索。';
  }
  if (decision.need !== 'needed') return '';
  if (decision.reasons.includes('user_url')) {
    return `[联网判断] 用户给出了网页链接：${decision.urls.join('、')}。先用 web_fetch 阅读原文再回答。`;
  }
  const why = decision.reasons.includes('explicit_request') ? '用户要求联网查找'
    : decision.reasons.includes('fact_check') ? '需要核实外部事实'
      : decision.reasons.includes('high_stakes') ? '涉及需以官方最新信息为准的事项'
        : '涉及可能已变化的实时信息';
  const both = decision.reasons.includes('workspace_only') ? '先读相关笔记，再' : '';
  return `[联网判断] ${why}：${both}用 web_search（只用简短关键词）检索，对关键结论用 web_fetch 阅读原文后再回答。`;
}
