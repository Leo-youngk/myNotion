import test from 'node:test';
import assert from 'node:assert/strict';
import { decideWebSearch, searchHintForModel, type SearchNeed } from './searchDecision';

const NOW = new Date('2026-12-10T08:00:00Z');
type Case = [prompt: string, need: SearchNeed, plannerWorthy?: boolean];

test('turns that need the web: real-time facts, explicit requests, links, verification and official details', () => {
  const cases: Case[] = [
    ['今天上海天气怎么样', 'needed'],
    ['英伟达现在的股价是多少？', 'needed'],
    ['最新的 iPhone 有哪些新功能，帮我总结一下', 'needed'],
    ['2026 年诺贝尔物理学奖颁给了谁', 'needed'],
    ['帮我搜一下 Cloudflare Durable Objects 的定价', 'needed'],
    ['联网查一下 Bun 1.3 的更新内容', 'needed'],
    ['看看这个 https://example.com/post/42 讲了什么', 'needed'],
    ['听说喝咖啡会导致骨质疏松，是真的吗', 'needed'],
    ['去日本旅游需要什么签证？', 'needed'],
    ['美元兑人民币汇率', 'needed'],
    ['What is the latest version of Node.js?', 'needed'],
    ['search the web for Exa API rate limits', 'needed'],
    ['根据我的笔记，React 最新版本有哪些破坏性变更？', 'needed'],
    ['OpenAI 最近发布了什么新模型', 'needed'],
  ];
  for (const [prompt, need] of cases) assert.equal(decideWebSearch({ prompt, now: NOW }).need, need, prompt);
});

test('turns that never pay for a search: chat, writing, translation, maths, code and note work', () => {
  const cases: Case[] = [
    ['你好', 'none'],
    ['谢谢！', 'none'],
    ['把下面这段翻译成英文：今天的会议推迟到下午三点，价格方案明天再定。', 'none'],
    ['帮我润色这段话：我们最近在做一个新产品', 'none'],
    ['写一首关于秋天的诗', 'none'],
    ['帮我写一篇关于今年春节的作文', 'none'],
    ['计算 3.5 * 12 + 7', 'none'],
    ['128*37=?', 'none'],
    ['帮我把这段代码重构成 async/await', 'none'],
    ['总结一下这篇笔记', 'none'],
    ['把我的笔记按主题整理一下', 'none'],
    ['新建一个页面叫周报', 'none'],
    ['给这个项目起个名字', 'none'],
    ['Translate this to Chinese: the latest release fixes the price bug.', 'none'],
    ['proofread: Their going to the store today.', 'none'],
  ];
  for (const [prompt, need] of cases) assert.equal(decideWebSearch({ prompt, now: NOW }).need, need, prompt);
});

test('ambiguous turns are left to the model; only real signals are worth a planner call for tool-less models', () => {
  const generic = decideWebSearch({ prompt: '什么是量子纠缠？', now: NOW });
  assert.equal(generic.need, 'maybe');
  assert.equal(generic.plannerWorthy, false, 'textbook knowledge: a tool-less model answers directly');
  for (const prompt of ['介绍一下 DeepSeek V4', '《三体》的作者还写过什么书？', 'Qwen3 和 GPT-5 哪个更适合写代码？']) {
    const decision = decideWebSearch({ prompt, now: NOW });
    assert.equal(decision.need, 'maybe', prompt);
    assert.equal(decision.plannerWorthy, true, prompt);
  }
  assert.equal(decideWebSearch({ prompt: '为什么天空是蓝色的', now: NOW }).plannerWorthy, false);
});

test('multi-turn: a short follow-up to a searched reply may need fresh results', () => {
  const history = [
    { role: 'user' as const, content: '苹果公司最新财报怎么样' },
    { role: 'assistant' as const, content: '根据 Apple 官网…', searched: true },
  ];
  const followUp = decideWebSearch({ prompt: '那微软呢？', history, now: NOW });
  assert.equal(followUp.need, 'maybe');
  assert.equal(followUp.plannerWorthy, true);
  assert.deepEqual(followUp.reasons, ['follow_up']);
  // The same words after an ordinary chat turn are just chat.
  const noSearch = decideWebSearch({ prompt: '那微软呢？', history: [{ role: 'assistant', content: '好的' }], now: NOW });
  assert.equal(noSearch.plannerWorthy, false);
  // Asking to rewrite the previous answer stays local even after a search.
  assert.equal(decideWebSearch({ prompt: '把上面的回答改写得更简洁', history, now: NOW }).need, 'none');
});

test('a pasted article does not trigger on the dates and prices inside it', () => {
  const article = '请帮我总结下面的文章：\n' + '今天股价大涨，最新财报显示营收增长。'.repeat(40) + '\n以上，谢谢。';
  assert.equal(decideWebSearch({ prompt: article, now: NOW }).need, 'none');
});

test('user URLs are extracted for direct reading and trailing punctuation is dropped', () => {
  const decision = decideWebSearch({ prompt: '读一下 https://example.com/a?x=1）和 https://news.example.org/b。', now: NOW });
  assert.deepEqual(decision.urls, ['https://example.com/a?x=1', 'https://news.example.org/b']);
  assert.deepEqual(decision.reasons, ['user_url']);
});

test('date and time questions are answered from the clock, but "today" plus a changing fact still searches', () => {
  for (const prompt of ['今天几号？', '现在几点了', '今天星期几', '今天几号，距离元旦还有几天，帮我做个倒计时计划', "what's the date today?"]) {
    assert.notEqual(decideWebSearch({ prompt, now: NOW }).need, 'needed', prompt);
  }
  for (const prompt of ['今天几号？顺便看看北京天气', '今天有什么新闻']) {
    assert.equal(decideWebSearch({ prompt, now: NOW }).need, 'needed', prompt);
  }
});

test('rewriting a searched reply tells a tool model not to search again', () => {
  const history = [{ role: 'user' as const, content: 'Node.js 最新 LTS 是哪个' }, { role: 'assistant' as const, content: 'v26 …', searched: true }];
  const decision = decideWebSearch({ prompt: '把上面的回答整理成表格', history, now: NOW });
  assert.equal(decision.need, 'none');
  assert.match(searchHintForModel(decision), /不要再联网检索/);
  assert.equal(searchHintForModel(decideWebSearch({ prompt: '把上面的回答整理成表格', now: NOW })), '', 'no hint without a searched reply');
});