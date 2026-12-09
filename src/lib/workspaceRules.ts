import type { OutputStyle, RulePreset, RuleWritePolicy, StyleWriteMode } from '../types/workspace';

export const DEFAULT_STYLE_ID = 'style-balanced';

export const WRITE_POLICY_LABELS: Record<RuleWritePolicy, { label: string; short: string; description: string }> = {
  create_new: {
    label: '自动新建笔记',
    short: '新建笔记',
    description: '按结构模板直接创建新笔记并归档到目标目录',
  },
  append_target: {
    label: '写入指定笔记',
    short: '追加写入',
    description: '优先追加或更新到绑定的目标页面',
  },
  ask_first: {
    label: '先输出方案再落地',
    short: '先看后写',
    description: '先在对话里给出完整结果，经确认后再写入笔记',
  },
  chat_only: {
    label: '仅对话不落库',
    short: '仅对话',
    description: '只在对话中输出结构化结果，不改动工作区页面',
  },
};

export const STYLE_WRITE_MODE_LABELS: Record<StyleWriteMode, { label: string; short: string; description: string }> = {
  inherit: {
    label: '按当前助手权限',
    short: '默认权限',
    description: '沿用当前助手与模板的读写策略',
  },
  auto_write: {
    label: '直接写入笔记',
    short: '直写模式',
    description: '意图清晰时跳过冗长铺垫，直接落地到笔记并给出简短回执',
  },
  create_only: {
    label: '仅可新建笔记',
    short: '只新建',
    description: '允许创建新页面，禁止修改或删除已有笔记',
  },
  read_only: {
    label: '严格只读不改稿',
    short: '仅探讨',
    description: '后端硬性关闭写入与删除工具，绝不修改任何笔记',
  },
};

export const BUILT_IN_OUTPUT_STYLES: readonly OutputStyle[] = [
  {
    id: 'style-balanced',
    name: '默认平衡',
    description: '自然清晰、重点突出，适合日常协作与整理',
    instructions: '保持自然、直接、克制的表达：先给核心结论或执行结果，再用简洁层次展开，不堆砌客套话。',
    writeMode: 'inherit',
    isBuiltIn: true,
  },
  {
    id: 'style-concise',
    name: '精简直答',
    description: '结论先行、短句要点，零废话适合手机速读',
    instructions: '严格精简输出：结论放第一行，优先用 3~5 条短要点呈现，禁止寒暄、重复背景或长篇铺垫。',
    writeMode: 'inherit',
    isBuiltIn: true,
  },
  {
    id: 'style-structured',
    name: '结构化深度',
    description: '分节论证、逻辑严密，保留依据与可执行建议',
    instructions: '使用清晰的小节标题（H2/H3）组织内容，区分事实依据与推论，给出具体、可验证的步骤或判断，避免泛泛而谈。',
    writeMode: 'inherit',
    isBuiltIn: true,
  },
  {
    id: 'style-direct-write',
    name: '直接落笔记',
    description: '减少口头来回，直接按规则写进笔记并汇报改动',
    instructions: '当用户提供了素材、想法或整理要求时，直接调用工具创建或更新对应笔记页面，不要在聊天区先输出整篇草稿再反问；落地后用 2~3 句话说明写入位置与核心改动。',
    writeMode: 'auto_write',
    isBuiltIn: true,
  },
  {
    id: 'style-discuss-only',
    name: '仅探讨不改稿',
    description: '只思考、拆解与提建议，严格禁止修改任何笔记',
    instructions: '只进行讨论、批判性思考与草拟建议，绝对不要修改、移动或删除工作区中的任何页面。',
    writeMode: 'read_only',
    isBuiltIn: true,
  },
  // Permission styles. Projects and threads have stored these IDs since the project feature shipped,
  // so they must exist for the stored "只新建 / 仅对话" settings to be enforced.
  {
    id: 'style-create-only',
    name: '只新建笔记',
    description: '可以新建笔记，不修改、移动或删除已有页面',
    instructions: '需要保存内容时新建一篇笔记，不要改动已有页面。',
    writeMode: 'create_only',
    isBuiltIn: true,
  },
  {
    id: 'style-read-only',
    name: '仅对话只读',
    description: '只在对话中交流，不改动任何笔记',
    instructions: '只在对话中回答，不要新建、修改、移动或删除任何页面。',
    writeMode: 'read_only',
    isBuiltIn: true,
  },
];

export type NotePermission = 'normal' | 'create_only' | 'read_only';

/** Canonical style IDs used to store a project/thread note permission. */
export const PERMISSION_STYLE_IDS: Readonly<Record<Exclude<NotePermission, 'normal'>, string>> = {
  create_only: 'style-create-only',
  read_only: 'style-read-only',
};

export function isNotePermission(value: unknown): value is NotePermission {
  return value === 'normal' || value === 'create_only' || value === 'read_only';
}

export function styleIdForPermission(permission: NotePermission): string | null {
  return permission === 'normal' ? null : PERMISSION_STYLE_IDS[permission];
}

const WRITE_RANK: Record<StyleWriteMode, number> = { auto_write: 0, inherit: 0, create_only: 1, read_only: 2 };

/** Permission implied by a style. Unknown legacy IDs still map by their canonical permission ID. */
export function permissionOfStyle(styles: readonly OutputStyle[] | undefined, styleId?: string | null): NotePermission {
  if (!styleId) return 'normal';
  if (styleId === PERMISSION_STYLE_IDS.read_only) return 'read_only';
  if (styleId === PERMISSION_STYLE_IDS.create_only) return 'create_only';
  const style = (styles && styles.length ? styles : BUILT_IN_OUTPUT_STYLES).find((item) => item.id === styleId);
  return style?.writeMode === 'read_only' ? 'read_only' : style?.writeMode === 'create_only' ? 'create_only' : 'normal';
}

/** The stricter of two permissions: a project setting is a ceiling that a thread style cannot widen. */
export function strictestPermission(...values: NotePermission[]): NotePermission {
  return values.reduce<NotePermission>((acc, value) => (WRITE_RANK[value === 'normal' ? 'inherit' : value] > WRITE_RANK[acc === 'normal' ? 'inherit' : acc] ? value : acc), 'normal');
}

export const BUILT_IN_RULE_PRESETS: readonly RulePreset[] = [
  {
    id: 'preset-structured-note',
    name: '结构化笔记归档',
    icon: 'file-text',
    description: '将零散想法或资料按固定三段结构沉淀为规范笔记',
    triggerHint: '整理想法、记笔记、归档资料、把聊天内容存成结构化笔记',
    promptInstruction: '将用户输入提炼为清晰、可复用的结构化笔记。禁止编造用户未提供的事实；若有模糊信息，在文末单列「待确认问题」而不是擅自猜测。',
    structureOutline: ['核心结论', '关键要点', '行动清单（使用待办块）'],
    titleTemplate: '{{topic}}',
    writePolicy: 'create_new',
    showInQuickActions: true,
    isBuiltIn: true,
    updatedAt: '2026-12-09T00:00:00Z',
  },
  {
    id: 'preset-weekly-review',
    name: '周报 / 复盘整理',
    icon: 'calendar',
    description: '按进展、阻塞与下周计划固定格式输出复盘笔记',
    triggerHint: '写周报、每周复盘、阶段总结、工作汇报',
    promptInstruction: '严格按以下复盘框架整理，每条尽量包含具体产出或量化结果；区分「已完成」「进行中/阻塞」与「下周优先级」，避免空洞形容词。',
    structureOutline: ['本周核心进展', '问题与反思', '下周重点计划（待办）'],
    titleTemplate: '{{date}} 周报复盘',
    writePolicy: 'create_new',
    showInQuickActions: false,
    isBuiltIn: true,
    updatedAt: '2026-12-09T00:00:00Z',
  },
  {
    id: 'preset-deep-read',
    name: '深度精读拆解',
    icon: 'book-open',
    description: '拆解长文、PDF 或 YouTube 视频，提炼论点与原话依据',
    triggerHint: '精读文章、拆解 PDF、总结 YouTube 视频或播客、读书笔记',
    promptInstruction: '基于真实原文做深度拆解：先用一句话概括核心命题，再列出关键论据（如有时间戳或页码请保留引用），指出反直觉或值得质疑的观点，最后给出可落地的启发。绝不编造原文未提及的细节。',
    structureOutline: ['一句话核心命题', '关键论点与原文依据', '反直觉洞见与思考', '可落地行动启发'],
    titleTemplate: '精读 · {{topic}}',
    writePolicy: 'create_new',
    showInQuickActions: true,
    isBuiltIn: true,
    updatedAt: '2026-12-09T00:00:00Z',
  },
  {
    id: 'preset-strict-polish',
    name: '严格润色校对',
    icon: 'sparkles',
    description: '只优化语病、清晰度与标点，绝不改原意或擅自扩写',
    triggerHint: '润色文字、校对语病、优化排版但不改原意',
    promptInstruction: '严格保留原文的核心观点、论据顺序和事实边界。仅修正语病、消除啰嗦重复、统一全角标点并提升段落节奏；严禁擅自新增观点、删除关键细节或篡改结论。修改后用 2~3 条简短列出主要改动点。',
    structureOutline: ['润色后正文', '主要改动说明'],
    writePolicy: 'ask_first',
    showInQuickActions: true,
    isBuiltIn: true,
    updatedAt: '2026-12-09T00:00:00Z',
  },
  {
    id: 'preset-extract-todos',
    name: '提取行动清单',
    icon: 'check-square',
    description: '从笔记或对话中抽离可执行待办，标明优先级与依赖',
    triggerHint: '提取待办、梳理下一步行动、把会议或笔记转成任务清单',
    promptInstruction: '只提取明确、可执行的行动项，每条以动词开头；按 P0/P1/P2 或时间顺序分组，并将不确定的前提条件单独放在「待确认」下。',
    structureOutline: ['立即执行（待办）', '待跟进与确认'],
    writePolicy: 'append_target',
    showInQuickActions: true,
    isBuiltIn: true,
    updatedAt: '2026-12-09T00:00:00Z',
  },
];

export function resolveOutputStyle(styles: readonly OutputStyle[] | undefined, styleId?: string | null): OutputStyle {
  const list = styles && styles.length > 0 ? styles : BUILT_IN_OUTPUT_STYLES;
  if (styleId) {
    const found = list.find((item) => item.id === styleId);
    if (found) return found;
  }
  return list.find((item) => item.id === DEFAULT_STYLE_ID) ?? list[0] ?? BUILT_IN_OUTPUT_STYLES[0];
}
