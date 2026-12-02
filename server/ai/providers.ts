import { GoogleGenAI, type Content, type Part } from '@google/genai';
import type {
  ModelOption,
  ProviderMetadata,
  ProviderProtocol,
  ToolReceipt,
} from '../../src/types/workspace';
import { validateSafeExternalUrl } from '../../src/lib/workspaceLogic';
import type { WorkspaceStore } from '../db/store';
import {
  ANTHROPIC_TOOLS_SCHEMA,
  executeWorkspaceTool,
  GEMINI_TOOL_DECLARATIONS,
  OPENAI_TOOLS_SCHEMA,
} from './tools';

export interface ProviderTestResult {
  ok: boolean;
  protocol: ProviderProtocol;
  latencyMs: number;
  message: string;
  detectedModels?: string[];
  capabilities?: {
    streaming: boolean;
    tools: boolean;
    vision: boolean;
  };
}

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function parseModelList(envVal: string | undefined, fallback: string[]): string[] {
  if (!envVal || !envVal.trim()) return fallback;
  return envVal
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Returns non-secret provider metadata for /api/bootstrap and /settings.
 * Never returns API keys or secret tokens.
 */
export function getProvidersMetadata(): ProviderMetadata[] {
  const hasGemini = Boolean(process.env.GEMINI_API_KEY?.trim() && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY');
  const hasOpenAI = Boolean(process.env.OPENAI_API_KEY?.trim());
  const hasCompat = Boolean(process.env.OPENAI_COMPAT_API_KEY?.trim() && process.env.OPENAI_COMPAT_BASE_URL?.trim());
  const hasAnthropic = Boolean(process.env.ANTHROPIC_API_KEY?.trim());

  const geminiModels: ModelOption[] = [
    {
      id: 'gemini:gemini-4-hydrogen',
      providerId: 'gemini',
      protocol: 'gemini',
      modelName: 'gemini-4-hydrogen',
      label: 'Gemini 4 Hydrogen',
      capabilities: { streaming: true, tools: true, structuredOutput: true, vision: true, contextWindow: 1000000 },
    },
    {
      id: 'gemini:gemini-3.1-flash-lite',
      providerId: 'gemini',
      protocol: 'gemini',
      modelName: 'gemini-3.1-flash-lite',
      label: 'Gemini 3.1 Flash Lite',
      capabilities: { streaming: true, tools: true, structuredOutput: true, vision: true, contextWindow: 1000000 },
    },
  ];

  const openaiModels: ModelOption[] = parseModelList(process.env.OPENAI_MODELS, ['gpt-4o', 'gpt-4o-mini']).map((m) => ({
    id: `openai:${m}`,
    providerId: 'openai',
    protocol: 'openai',
    modelName: m,
    label: m,
    capabilities: { streaming: true, tools: true, structuredOutput: true, vision: true, contextWindow: 128000 },
  }));

  const compatModels: ModelOption[] = parseModelList(process.env.OPENAI_COMPAT_MODELS, ['deepseek-chat', 'qwen-max']).map((m) => ({
    id: `openai_compatible:${m}`,
    providerId: 'openai_compatible',
    protocol: 'openai_compatible',
    modelName: m,
    label: m,
    capabilities: { streaming: true, tools: true, structuredOutput: false, vision: false, contextWindow: 64000 },
  }));

  const anthropicModels: ModelOption[] = parseModelList(
    process.env.ANTHROPIC_MODELS,
    ['claude-sonnet-4-20250514', 'claude-3-5-haiku-20241022']
  ).map((m) => ({
    id: `anthropic:${m}`,
    providerId: 'anthropic',
    protocol: 'anthropic',
    modelName: m,
    label: m,
    capabilities: { streaming: true, tools: true, structuredOutput: true, vision: true, contextWindow: 200000 },
  }));

  return [
    {
      id: 'gemini',
      name: 'Gemini 原生协议',
      protocol: 'gemini',
      configured: hasGemini,
      baseUrlDisplay: 'generativelanguage.googleapis.com (服务端内置)',
      models: geminiModels,
      envVarHint: 'GEMINI_API_KEY',
    },
    {
      id: 'openai',
      name: 'OpenAI 原生协议',
      protocol: 'openai',
      configured: hasOpenAI,
      baseUrlDisplay: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      models: openaiModels,
      envVarHint: 'OPENAI_API_KEY',
    },
    {
      id: 'openai_compatible',
      name: 'OpenAI Compatible 网关',
      protocol: 'openai_compatible',
      configured: hasCompat,
      baseUrlDisplay: process.env.OPENAI_COMPAT_BASE_URL || '未配置服务端网关地址',
      models: compatModels,
      envVarHint: 'OPENAI_COMPAT_API_KEY / OPENAI_COMPAT_BASE_URL',
    },
    {
      id: 'anthropic',
      name: 'Anthropic Messages 协议',
      protocol: 'anthropic',
      configured: hasAnthropic,
      baseUrlDisplay: process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
      models: anthropicModels,
      envVarHint: 'ANTHROPIC_API_KEY',
    },
  ];
}

export function resolveModelRef(modelRef: string): { protocol: ProviderProtocol; modelName: string } | null {
  if (!modelRef || !modelRef.includes(':')) return null;
  const idx = modelRef.indexOf(':');
  const protocol = modelRef.slice(0, idx) as ProviderProtocol;
  const modelName = modelRef.slice(idx + 1).trim();
  if (!['gemini', 'openai', 'openai_compatible', 'anthropic'].includes(protocol) || !modelName) {
    return null;
  }
  return { protocol, modelName };
}

export async function testProviderConnection(providerId: ProviderProtocol): Promise<ProviderTestResult> {
  const start = Date.now();
  try {
    if (providerId === 'gemini') {
      const ai = getGeminiClient();
      if (!ai) {
        return {
          ok: false,
          protocol: 'gemini',
          latencyMs: Date.now() - start,
          message: '服务端未检测到 GEMINI_API_KEY，请在 Secrets 面板配置。',
        };
      }
      const res = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: 'Reply with OK only.',
      });
      return {
        ok: Boolean(res.text),
        protocol: 'gemini',
        latencyMs: Date.now() - start,
        message: 'Gemini 原生协议连接成功，支持流式输出与工具调用',
        detectedModels: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
        capabilities: { streaming: true, tools: true, vision: true },
      };
    }

    if (providerId === 'openai' || providerId === 'openai_compatible') {
      const apiKey =
        providerId === 'openai'
          ? process.env.OPENAI_API_KEY?.trim()
          : process.env.OPENAI_COMPAT_API_KEY?.trim();
      const rawUrl =
        providerId === 'openai'
          ? process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'
          : process.env.OPENAI_COMPAT_BASE_URL || '';

      if (!apiKey || !rawUrl) {
        return {
          ok: false,
          protocol: providerId,
          latencyMs: Date.now() - start,
          message: `服务端环境变量未配置（需配置 ${providerId === 'openai' ? 'OPENAI_API_KEY' : 'OPENAI_COMPAT_API_KEY 与 OPENAI_COMPAT_BASE_URL'}）`,
        };
      }

      const urlCheck = validateSafeExternalUrl(rawUrl);
      if (!urlCheck.ok || !urlCheck.normalized) {
        return {
          ok: false,
          protocol: providerId,
          latencyMs: Date.now() - start,
          message: `地址校验失败：${urlCheck.reason}`,
        };
      }

      const resp = await fetch(`${urlCheck.normalized}/models`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      if (!resp.ok) {
        return {
          ok: false,
          protocol: providerId,
          latencyMs: Date.now() - start,
          message: `网关返回 HTTP ${resp.status}（请检查密钥或接口路径）`,
        };
      }
      const json = (await resp.json()) as { data?: { id: string }[] };
      const models = Array.isArray(json.data) ? json.data.slice(0, 12).map((m) => m.id) : [];
      return {
        ok: true,
        protocol: providerId,
        latencyMs: Date.now() - start,
        message: `连接成功，探测到 ${models.length} 个模型`,
        detectedModels: models,
        capabilities: { streaming: true, tools: true, vision: providerId === 'openai' },
      };
    }

    if (providerId === 'anthropic') {
      const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
      const rawUrl = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
      if (!apiKey) {
        return {
          ok: false,
          protocol: 'anthropic',
          latencyMs: Date.now() - start,
          message: '服务端未配置 ANTHROPIC_API_KEY',
        };
      }
      const urlCheck = validateSafeExternalUrl(rawUrl);
      if (!urlCheck.ok || !urlCheck.normalized) {
        return {
          ok: false,
          protocol: 'anthropic',
          latencyMs: Date.now() - start,
          message: `地址校验失败：${urlCheck.reason}`,
        };
      }
      const resp = await fetch(`${urlCheck.normalized}/v1/models`, {
        method: 'GET',
        headers: {
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      if (!resp.ok) {
        return {
          ok: false,
          protocol: 'anthropic',
          latencyMs: Date.now() - start,
          message: `Anthropic 接口返回 HTTP ${resp.status}`,
        };
      }
      return {
        ok: true,
        protocol: 'anthropic',
        latencyMs: Date.now() - start,
        message: 'Anthropic Messages 协议连接成功',
        capabilities: { streaming: true, tools: true, vision: true },
      };
    }

    return { ok: false, protocol: providerId, latencyMs: 0, message: '不支持的协议' };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '网络请求失败';
    return {
      ok: false,
      protocol: providerId,
      latencyMs: Date.now() - start,
      message: `连接失败：${msg}`,
    };
  }
}

export interface AgentRunCallbacks {
  onDelta: (chunk: string) => void;
  onToolStart: (toolName: string) => void;
  onToolResult: (receipt: ToolReceipt) => void;
  onConfirmationRequired: (receipt: ToolReceipt) => void;
}

export interface RunAgentTurnParams {
  store: WorkspaceStore;
  runId: string;
  modelRef: string;
  systemInstruction: string;
  history: { role: 'user' | 'assistant'; content: string }[];
  signal: AbortSignal;
  callbacks: AgentRunCallbacks;
}

/**
 * Runs a full streaming + multi-step tool-calling agent turn on the chosen protocol.
 * Never silently switches models; propagates real API errors clearly.
 */
export async function runAgentTurn(params: RunAgentTurnParams): Promise<{
  fullText: string;
  receipts: ToolReceipt[];
}> {
  const resolved = resolveModelRef(params.modelRef);
  if (!resolved) {
    throw new Error('请先在底部输入框选择一个有效模型后再发送。');
  }

  if (resolved.protocol === 'gemini') {
    return runGeminiTurn(params, resolved.modelName);
  }
  if (resolved.protocol === 'openai' || resolved.protocol === 'openai_compatible') {
    return runOpenAICompatibleTurn(params, resolved.protocol, resolved.modelName);
  }
  if (resolved.protocol === 'anthropic') {
    return runAnthropicTurn(params, resolved.modelName);
  }
  throw new Error(`不支持的模型协议: ${resolved.protocol}`);
}

function isRetryableUpstreamError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const status = (err as { status?: number; statusCode?: number })?.status ??
    (err as { statusCode?: number })?.statusCode;
  if (status === 429 || (typeof status === 'number' && status >= 500 && status < 600)) {
    return true;
  }
  return /\b(429|500|502|503|504|RESOURCE_EXHAUSTED|UNAVAILABLE|ECONNRESET|ETIMEDOUT|fetch failed)\b/i.test(msg);
}

/**
 * Bounded exponential backoff retry BEFORE first token/tool execution only (PDF p.11).
 * Never replays after any chunk or tool mutation has started.
 */
async function withPreFirstTokenRetry<T>(
  fn: () => Promise<T>,
  signal: AbortSignal,
  maxRetries = 2
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      if (signal.aborted || attempt >= maxRetries || !isRetryableUpstreamError(err)) {
        throw err;
      }
      const delayMs = 600 * Math.pow(2, attempt);
      attempt += 1;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error('请求已取消'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

async function runGeminiTurn(
  params: RunAgentTurnParams,
  modelName: string
): Promise<{ fullText: string; receipts: ToolReceipt[] }> {
  const ai = getGeminiClient();
  if (!ai) {
    throw new Error('未检测到服务端 GEMINI_API_KEY。请在 Settings > Secrets 配置密钥，或在模型选择器切换到已配置的其他协议。');
  }

  const contents: Content[] = params.history.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));

  const receipts: ToolReceipt[] = [];
  let fullText = '';
  const maxToolRounds = 5;

  for (let round = 0; round < maxToolRounds; round++) {
    if (params.signal.aborted) break;

    const stream = await withPreFirstTokenRetry(
      () =>
        ai.models.generateContentStream({
          model: modelName,
          contents,
          config: {
            systemInstruction: params.systemInstruction,
            tools: [{ functionDeclarations: GEMINI_TOOL_DECLARATIONS }],
          },
        }),
      params.signal,
      round === 0 && !fullText ? 2 : 0
    );

    const modelParts: Part[] = [];
    const functionCalls: { id?: string; name: string; args: Record<string, unknown> }[] = [];

    for await (const chunk of stream) {
      if (params.signal.aborted) break;
      const candidateParts = chunk.candidates?.[0]?.content?.parts;
      if (candidateParts) {
        for (const p of candidateParts) {
          modelParts.push(p);
          if (p.functionCall?.name) {
            functionCalls.push({
              id: p.functionCall.id,
              name: p.functionCall.name,
              args: (p.functionCall.args as Record<string, unknown>) || {},
            });
          }
        }
      }
      if (chunk.text) {
        fullText += chunk.text;
        params.callbacks.onDelta(chunk.text);
      }
    }

    if (params.signal.aborted || functionCalls.length === 0) {
      break;
    }

    // Push assistant content with functionCalls into history
    contents.push({
      role: 'model',
      parts: modelParts,
    });

    // Execute tools sequentially and send functionResponse parts back
    const responseParts: Part[] = [];
    for (const fc of functionCalls) {
      params.callbacks.onToolStart(fc.name);
      const exec = executeWorkspaceTool(params.store, fc.name, fc.args, { runId: params.runId });
      receipts.push(exec.receipt);
      if (exec.receipt.status === 'pending_confirmation') {
        params.callbacks.onConfirmationRequired(exec.receipt);
      } else {
        params.callbacks.onToolResult(exec.receipt);
      }
      responseParts.push({
        functionResponse: {
          id: fc.id,
          name: fc.name,
          response: exec.modelOutput,
        },
      });
    }

    contents.push({
      role: 'user',
      parts: responseParts,
    });
  }

  return { fullText, receipts };
}

async function runOpenAICompatibleTurn(
  params: RunAgentTurnParams,
  protocol: 'openai' | 'openai_compatible',
  modelName: string
): Promise<{ fullText: string; receipts: ToolReceipt[] }> {
  const apiKey =
    protocol === 'openai'
      ? process.env.OPENAI_API_KEY?.trim()
      : process.env.OPENAI_COMPAT_API_KEY?.trim();
  const rawBase =
    protocol === 'openai'
      ? process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'
      : process.env.OPENAI_COMPAT_BASE_URL || '';

  if (!apiKey || !rawBase) {
    throw new Error(
      `当前选择的 ${protocol === 'openai' ? 'OpenAI' : 'OpenAI Compatible'} 协议尚未在服务端配置环境变量，不会自动静默切换模型。请先配置或切换回 Gemini 4 Hydrogen。`
    );
  }
  const urlCheck = validateSafeExternalUrl(rawBase);
  if (!urlCheck.ok || !urlCheck.normalized) {
    throw new Error(`服务端网关地址不合法：${urlCheck.reason}`);
  }

  const messages: Record<string, unknown>[] = [
    { role: 'system', content: params.systemInstruction },
    ...params.history.map((m) => ({ role: m.role, content: m.content })),
  ];

  const receipts: ToolReceipt[] = [];
  let fullText = '';

  for (let round = 0; round < 5; round++) {
    if (params.signal.aborted) break;

    const resp = await withPreFirstTokenRetry(
      async () => {
        const r = await fetch(`${urlCheck.normalized}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: modelName,
            messages,
            tools: OPENAI_TOOLS_SCHEMA,
            stream: true,
          }),
          redirect: 'error',
          signal: params.signal,
        });
        if (!r.ok || !r.body) {
          const errText = await r.text().catch(() => '');
          const e = new Error(`上游模型接口返回 HTTP ${r.status}${errText ? `: ${errText.slice(0, 180)}` : ''}`) as Error & { status?: number };
          e.status = r.status;
          throw e;
        }
        return r;
      },
      params.signal,
      round === 0 && !fullText ? 2 : 0
    );

    if (!resp.body) {
      throw new Error('上游模型响应流为空');
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const toolCallMap = new Map<number, { id: string; name: string; arguments: string }>();

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const parsed = JSON.parse(payload) as {
            choices?: {
              delta?: {
                content?: string;
                tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[];
              };
            }[];
          };
          const delta = parsed.choices?.[0]?.delta;
          if (delta?.content) {
            fullText += delta.content;
            params.callbacks.onDelta(delta.content);
          }
          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              const curr = toolCallMap.get(tc.index) || { id: tc.id || `call_${tc.index}`, name: '', arguments: '' };
              if (tc.id) curr.id = tc.id;
              if (tc.function?.name) curr.name += tc.function.name;
              if (tc.function?.arguments) curr.arguments += tc.function.arguments;
              toolCallMap.set(tc.index, curr);
            }
          }
        } catch {
          // ignore malformed keepalive SSE chunk
        }
      }
    }

    if (toolCallMap.size === 0 || params.signal.aborted) break;

    const toolCalls = Array.from(toolCallMap.values());
    messages.push({
      role: 'assistant',
      content: fullText || null,
      tool_calls: toolCalls.map((tc) => ({
        id: tc.id,
        type: 'function',
        function: { name: tc.name, arguments: tc.arguments },
      })),
    });

    for (const tc of toolCalls) {
      params.callbacks.onToolStart(tc.name);
      let parsedArgs: Record<string, unknown> = {};
      try {
        parsedArgs = JSON.parse(tc.arguments || '{}') as Record<string, unknown>;
      } catch {
        parsedArgs = {};
      }
      const exec = executeWorkspaceTool(params.store, tc.name, parsedArgs, { runId: params.runId });
      receipts.push(exec.receipt);
      if (exec.receipt.status === 'pending_confirmation') {
        params.callbacks.onConfirmationRequired(exec.receipt);
      } else {
        params.callbacks.onToolResult(exec.receipt);
      }
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(exec.modelOutput),
      });
    }
  }

  return { fullText, receipts };
}

async function runAnthropicTurn(
  params: RunAgentTurnParams,
  modelName: string
): Promise<{ fullText: string; receipts: ToolReceipt[] }> {
  const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
  const rawBase = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
  if (!apiKey) {
    throw new Error('当前选择的 Anthropic 协议尚未在服务端配置 ANTHROPIC_API_KEY，请配置或切换至已就绪的模型。');
  }
  const urlCheck = validateSafeExternalUrl(rawBase);
  if (!urlCheck.ok || !urlCheck.normalized) {
    throw new Error(`服务端地址不合法：${urlCheck.reason}`);
  }

  const messages: Record<string, unknown>[] = params.history.map((m) => ({
    role: m.role,
    content: m.content,
  }));
  const receipts: ToolReceipt[] = [];
  let fullText = '';

  for (let round = 0; round < 5; round++) {
    if (params.signal.aborted) break;
    const resp = await withPreFirstTokenRetry(
      async () => {
        const r = await fetch(`${urlCheck.normalized}/v1/messages`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: modelName,
            max_tokens: 4096,
            system: params.systemInstruction,
            tools: ANTHROPIC_TOOLS_SCHEMA,
            messages,
          }),
          redirect: 'error',
          signal: params.signal,
        });
        if (!r.ok) {
          const errText = await r.text().catch(() => '');
          const e = new Error(`Anthropic 返回 HTTP ${r.status}${errText ? `: ${errText.slice(0, 180)}` : ''}`) as Error & { status?: number };
          e.status = r.status;
          throw e;
        }
        return r;
      },
      params.signal,
      round === 0 && !fullText ? 2 : 0
    );

    const data = (await resp.json()) as {
      content: { type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }[];
      stop_reason?: string;
    };

    const toolUses: { id: string; name: string; input: Record<string, unknown> }[] = [];
    for (const part of data.content || []) {
      if (part.type === 'text' && part.text) {
        fullText += part.text;
        params.callbacks.onDelta(part.text);
      } else if (part.type === 'tool_use' && part.id && part.name) {
        toolUses.push({ id: part.id, name: part.name, input: part.input || {} });
      }
    }

    if (toolUses.length === 0) break;

    messages.push({ role: 'assistant', content: data.content });
    const toolResults: Record<string, unknown>[] = [];
    for (const tu of toolUses) {
      params.callbacks.onToolStart(tu.name);
      const exec = executeWorkspaceTool(params.store, tu.name, tu.input, { runId: params.runId });
      receipts.push(exec.receipt);
      if (exec.receipt.status === 'pending_confirmation') {
        params.callbacks.onConfirmationRequired(exec.receipt);
      } else {
        params.callbacks.onToolResult(exec.receipt);
      }
      toolResults.push({
        type: 'tool_result',
        tool_use_id: tu.id,
        content: JSON.stringify(exec.modelOutput),
      });
    }
    messages.push({ role: 'user', content: toolResults });
  }

  return { fullText, receipts };
}

/**
 * Dedicated Inline Selection AI edit (returns clean rewritten text without modifying other blocks).
 */
export async function runInlineSelectionEdit(input: {
  modelRef: string;
  selectedText: string;
  instruction: string;
  pageTitle: string;
}): Promise<string> {
  const resolved = resolveModelRef(input.modelRef) || { protocol: 'gemini' as const, modelName: 'gemini-4-hydrogen' };
  const prompt = `你正在协助用户在 Notion 笔记《${input.pageTitle}》中编辑一段选中文本。
用户要求：${input.instruction}
原文选区：
"""
${input.selectedText}
"""
请严格只输出修改后的文本本身，不要添加任何引号、解释或前后缀。如果用户要求“保留原意，仅调整排版”，请完整保留字面含义并优化表达清晰度。`;

  if (resolved.protocol === 'gemini') {
    const ai = getGeminiClient();
    if (!ai) {
      throw new Error('未检测到服务端 GEMINI_API_KEY，无法执行选区 AI 编辑。');
    }
    const res = await ai.models.generateContent({
      model: resolved.modelName,
      contents: prompt,
    });
    return (res.text || '').trim();
  }

  // Fallback for OpenAI / Anthropic if selected
  let result = '';
  const dummyStore = null as unknown as WorkspaceStore;
  const turn = await runAgentTurn({
    store: dummyStore,
    runId: 'inline',
    modelRef: input.modelRef,
    systemInstruction: '你是精准的中文文本编辑助手，仅返回改写结果本身，不调用任何工具。',
    history: [{ role: 'user', content: prompt }],
    signal: new AbortController().signal,
    callbacks: {
      onDelta: (c) => {
        result += c;
      },
      onToolStart: () => {},
      onToolResult: () => {},
      onConfirmationRequired: () => {},
    },
  });
  return (turn.fullText || result).trim();
}
