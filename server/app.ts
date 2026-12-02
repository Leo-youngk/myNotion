/**
 * Platform-neutral HTTP API (Hono). Mounted by the Node dev server (server.ts) and by the
 * Cloudflare Durable Object (worker/index.ts), so iPhone PWA and local dev share one codebase.
 */
import crypto from 'node:crypto';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type {
  BlockOperation,
  BootstrapPayload,
  ContextScope,
  ImportPreviewItem,
  MessageAttachment,
  ThemePreference,
} from '../src/types/workspace';
import { buildImportPreview } from '../src/lib/workspaceLogic';
import { RevisionConflictError, type WorkspaceStore } from './db/store';
import type { WorkspaceDatabase } from './db/seed';
import { getProvidersMetadata, pickEffectiveModelRef, streamCompletion, testProviderConnection } from './ai/providers';
import { buildInlineMessages, buildInlineSystemPrompt, cleanInlineOutput, type InlineAiRequest } from './ai/inline';
import type { AgentOrchestrator } from './ai/orchestrator';
import { executeWorkspaceTool } from './ai/tools';

export interface BlobStorage {
  put(name: string, data: Uint8Array): Promise<void>;
  get(name: string): Promise<Uint8Array | null>;
}

export interface AppDeps {
  store: WorkspaceStore;
  orchestrator: AgentOrchestrator;
  blobs: BlobStorage;
  /** Shared access code; when set every /api call (except auth) requires a session cookie. */
  accessCode: () => string | undefined;
}

const ALLOWED_UPLOAD_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/heic',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'application/json',
]);
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const SESSION_COOKIE = 'mn_session';

function sessionToken(code: string): string {
  return crypto.createHmac('sha256', code).update('mynotion-session-v1').digest('hex');
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function clientIp(c: Context): string {
  return c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || 'local';
}

function errMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function sseHeaders(): HeadersInit {
  return {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  };
}

export function createApiApp(deps: AppDeps): Hono {
  const { store, orchestrator, blobs } = deps;
  const app = new Hono();
  const loginAttempts = new Map<string, number[]>();
  const providerTestTimestamps = new Map<string, number[]>();

  const rateLimited = (bucket: Map<string, number[]>, key: string, max: number): boolean => {
    const now = Date.now();
    const recent = (bucket.get(key) || []).filter((ts) => now - ts < 60_000);
    if (recent.length >= max) return true;
    recent.push(now);
    bucket.set(key, recent);
    return false;
  };

  // ---- Auth ----
  app.get('/api/auth/status', (c) => {
    const code = deps.accessCode();
    const cookie = getCookie(c, SESSION_COOKIE) || '';
    return c.json({ required: Boolean(code), authenticated: !code || safeEqual(cookie, sessionToken(code)) });
  });

  app.post('/api/auth/login', async (c) => {
    const code = deps.accessCode();
    if (!code) return c.json({ ok: true });
    if (rateLimited(loginAttempts, clientIp(c), 8)) {
      return c.json({ error: '尝试次数过多，请一分钟后再试' }, 429);
    }
    const body = (await c.req.json().catch(() => ({}))) as { code?: string };
    if (typeof body.code !== 'string' || !safeEqual(body.code.trim(), code)) {
      return c.json({ error: '访问码不正确' }, 401);
    }
    setCookie(c, SESSION_COOKIE, sessionToken(code), {
      httpOnly: true,
      secure: new URL(c.req.url).protocol === 'https:',
      sameSite: 'Lax',
      path: '/',
      maxAge: 60 * 60 * 24 * 365,
    });
    return c.json({ ok: true });
  });

  app.post('/api/auth/logout', (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  app.use('/api/*', async (c, next) => {
    const code = deps.accessCode();
    if (!code || c.req.path.startsWith('/api/auth/')) return next();
    const cookie = getCookie(c, SESSION_COOKIE) || '';
    if (!safeEqual(cookie, sessionToken(code))) {
      return c.json({ error: '需要访问码', authRequired: true }, 401);
    }
    return next();
  });

  // ---- Bootstrap & settings ----
  app.get('/api/bootstrap', (c) => {
    const payload: BootstrapPayload = {
      user: { initial: 'L', name: '个人工作区' },
      theme: store.getTheme(),
      pages: store.listActivePages(),
      trashedPages: store.listTrashedPages(),
      threads: store.listThreads(),
      recent: store.getRecent(),
      agents: store.listAgents(),
      providers: getProvidersMetadata(),
      defaultModelRef: pickEffectiveModelRef(store.getDefaultModelRef()),
      fastModelRef: store.getFastModelRef(),
    };
    return c.json(payload);
  });

  app.patch('/api/settings', async (c) => {
    const { theme, defaultModelRef, fastModelRef } = (await c.req.json().catch(() => ({}))) as {
      theme?: ThemePreference;
      defaultModelRef?: string;
      fastModelRef?: string;
    };
    if (theme && ['system', 'dark', 'light'].includes(theme)) store.setTheme(theme);
    if (typeof defaultModelRef === 'string' && defaultModelRef.includes(':')) store.setDefaultModelRef(defaultModelRef);
    if (typeof fastModelRef === 'string' && (fastModelRef === '' || fastModelRef.includes(':'))) store.setFastModelRef(fastModelRef);
    return c.json({
      theme: store.getTheme(),
      defaultModelRef: pickEffectiveModelRef(store.getDefaultModelRef()),
      fastModelRef: store.getFastModelRef(),
    });
  });

  app.post('/api/recent', async (c) => {
    const { kind, targetId } = (await c.req.json().catch(() => ({}))) as { kind?: 'page' | 'thread'; targetId?: string };
    if ((kind !== 'page' && kind !== 'thread') || !targetId) return c.json({ error: '参数无效' }, 400);
    return c.json({ recent: store.touchRecent(kind, targetId) });
  });

  // ---- Pages ----
  app.get('/api/pages/:id', (c) => {
    const page = store.getPage(c.req.param('id'));
    if (!page) return c.json({ error: '页面不存在' }, 404);
    c.header('ETag', `"page-${page.id}-r${page.revision}"`);
    return c.json(page);
  });

  app.post('/api/pages', async (c) => {
    try {
      const body = (await c.req.json()) as Parameters<typeof store.createPage>[0];
      const page = store.createPage({
        parentId: body.parentId ?? null,
        title: body.title,
        icon: body.icon,
        coverKey: body.coverKey,
        blocks: body.blocks,
        opId: body.opId,
        actor: 'user',
      });
      return c.json(page, 201);
    } catch (err) {
      return c.json({ error: errMessage(err, '创建页面失败') }, 400);
    }
  });

  app.patch('/api/pages/:id', async (c) => {
    try {
      const body = (await c.req.json()) as Record<string, unknown>;
      const page = store.updatePageMetadata(c.req.param('id'), { ...body, actor: 'user' });
      return c.json(page);
    } catch (err) {
      if (err instanceof RevisionConflictError) return c.json({ error: err.message, currentPage: err.currentPage }, 409);
      return c.json({ error: errMessage(err, '更新页面失败') }, 400);
    }
  });

  app.post('/api/pages/:id/ops', async (c) => {
    try {
      const { baseRevision, operations, title, opId, summary } = (await c.req.json()) as {
        baseRevision?: number;
        operations: BlockOperation[];
        title?: string;
        opId?: string;
        summary?: string;
      };
      if (!Array.isArray(operations)) return c.json({ error: 'operations 必须为数组' }, 400);
      const result = store.applyPageOps(c.req.param('id'), { baseRevision, operations, title, opId, actor: 'user', summary });
      return c.json(result);
    } catch (err) {
      if (err instanceof RevisionConflictError) return c.json({ error: err.message, currentPage: err.currentPage }, 409);
      return c.json({ error: errMessage(err, '保存失败') }, 400);
    }
  });

  app.get('/api/pages/:id/revisions', (c) => c.json({ revisions: store.listPageRevisions(c.req.param('id')) }));

  app.post('/api/pages/:id/restore-revision', async (c) => {
    try {
      const { revision } = (await c.req.json()) as { revision?: number };
      if (typeof revision !== 'number') return c.json({ error: '缺少 revision 参数' }, 400);
      return c.json(store.restorePageRevision(c.req.param('id'), revision));
    } catch (err) {
      return c.json({ error: errMessage(err, '恢复版本失败') }, 400);
    }
  });

  app.post('/api/pages/:id/trash', (c) => {
    try {
      const page = store.trashPage(c.req.param('id'));
      return c.json({ page, pages: store.listActivePages(), trashedPages: store.listTrashedPages() });
    } catch (err) {
      return c.json({ error: errMessage(err, '移入回收站失败') }, 400);
    }
  });

  app.post('/api/pages/:id/restore', (c) => {
    try {
      const page = store.restorePage(c.req.param('id'));
      return c.json({ page, pages: store.listActivePages(), trashedPages: store.listTrashedPages() });
    } catch (err) {
      return c.json({ error: errMessage(err, '恢复失败') }, 400);
    }
  });

  app.delete('/api/pages/:id', (c) => {
    try {
      store.permanentlyDeletePage(c.req.param('id'));
      return c.json({ ok: true, trashedPages: store.listTrashedPages() });
    } catch (err) {
      return c.json({ error: errMessage(err, '永久删除失败') }, 400);
    }
  });

  // ---- Search ----
  app.get('/api/search', (c) => {
    const q = c.req.query('q') || '';
    const kindParam = c.req.query('kind') || 'all';
    const kinds: ('page' | 'thread')[] = kindParam === 'page' ? ['page'] : kindParam === 'thread' ? ['thread'] : ['page', 'thread'];
    return c.json(store.searchWorkspace(q, kinds, 30));
  });

  // ---- Threads & agents ----
  app.get('/api/threads/:id', (c) => {
    const thread = store.getThread(c.req.param('id'));
    if (!thread) return c.json({ error: '对话不存在' }, 404);
    return c.json(thread);
  });

  app.patch('/api/threads/:id', async (c) => {
    try {
      return c.json(store.updateThread(c.req.param('id'), await c.req.json()));
    } catch (err) {
      return c.json({ error: errMessage(err, '更新对话失败') }, 400);
    }
  });

  app.delete('/api/threads/:id', (c) => {
    store.deleteThread(c.req.param('id'));
    return c.json({ ok: true, threads: store.listThreads() });
  });

  app.post('/api/threads/:id/compact', (c) => {
    try {
      const existing = store.getThread(c.req.param('id'));
      if (!existing) return c.json({ error: '对话不存在' }, 404);
      const summary = `已手动压缩 ${existing.messages.length} 条历史消息（可随时展开查看完整原始记录）。核心主题：${existing.title}`;
      return c.json(store.compactThread(existing.id, summary));
    } catch (err) {
      return c.json({ error: errMessage(err, '压缩上下文失败') }, 400);
    }
  });

  app.post('/api/agents', async (c) => {
    try {
      const agent = store.upsertAgent(await c.req.json());
      return c.json({ agent, agents: store.listAgents() });
    } catch (err) {
      return c.json({ error: errMessage(err, '保存代理失败') }, 400);
    }
  });

  app.delete('/api/agents/:id', (c) => {
    try {
      store.deleteAgent(c.req.param('id'));
      return c.json({ ok: true, agents: store.listAgents() });
    } catch (err) {
      return c.json({ error: errMessage(err, '删除代理失败') }, 400);
    }
  });

  // ---- Agent runs (SSE) ----
  app.post('/api/ai/runs', async (c) => {
    try {
      const body = (await c.req.json()) as {
        threadId?: string | null;
        prompt: string;
        modelRef?: string;
        agentId?: string;
        scope?: ContextScope;
        attachments?: MessageAttachment[];
      };
      const started = orchestrator.startRun({
        threadId: body.threadId,
        prompt: body.prompt,
        modelRef: body.modelRef || pickEffectiveModelRef(store.getDefaultModelRef()),
        agentId: body.agentId || 'agent-personal',
        scope: body.scope || { mode: 'workspace', pageIds: [] },
        attachments: body.attachments,
      });
      return c.json(started, 201);
    } catch (err) {
      return c.json({ error: errMessage(err, '启动 AI 运行失败') }, 400);
    }
  });

  app.get('/api/ai/runs/:id/events', (c) => {
    const runId = c.req.param('id');
    const afterSeq = Number(c.req.query('afterSeq') || 0);
    if (!orchestrator.getRunStatus(runId)) return c.json({ error: '运行记录不存在' }, 404);
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        const close = () => {
          if (closed) return;
          closed = true;
          unsubscribe?.();
          try {
            controller.close();
          } catch {
            // already closed
          }
        };
        unsubscribe = orchestrator.subscribe(runId, afterSeq, (ev) => {
          if (closed) return;
          controller.enqueue(encoder.encode(`id: ${ev.seq}\ndata: ${JSON.stringify(ev)}\n\n`));
          if (ev.type === 'finish' || ev.type === 'error') close();
        });
        if (orchestrator.getRunStatus(runId) !== 'running') close();
        c.req.raw.signal?.addEventListener('abort', close, { once: true });
      },
      cancel() {
        unsubscribe?.();
      },
    });
    return new Response(stream, { headers: sseHeaders() });
  });

  app.post('/api/ai/runs/:id/cancel', (c) => c.json({ ok: orchestrator.cancelRun(c.req.param('id')) }));

  app.post('/api/ai/confirm', async (c) => {
    const { messageId, opId, approve, toolName, args } = (await c.req.json()) as {
      messageId: string;
      opId: string;
      approve: boolean;
      toolName: string;
      args: Record<string, unknown>;
    };
    if (!approve) {
      return c.json({ receipt: { opId, toolName, status: 'cancelled', summary: '已取消该操作' } });
    }
    const exec = executeWorkspaceTool(store, toolName, args || {}, { runId: opId, confirmed: true });
    if (messageId) {
      for (const t of store.listThreads()) {
        const msg = store.getThread(t.id)?.messages.find((m) => m.id === messageId);
        if (msg && msg.toolReceipts) {
          store.updateMessage(messageId, { toolReceipts: msg.toolReceipts.map((r) => (r.opId === opId ? exec.receipt : r)) });
          break;
        }
      }
    }
    return c.json({ receipt: exec.receipt, pages: store.listActivePages(), trashedPages: store.listTrashedPages() });
  });

  // ---- In-editor AI (streaming) ----
  const resolveInlineModel = (requested?: string) =>
    pickEffectiveModelRef(requested || store.getFastModelRef() || store.getDefaultModelRef());

  const parseInlineRequest = (body: Record<string, unknown>): InlineAiRequest | null => {
    const mode = body.mode === 'write' ? 'write' : 'edit';
    const instruction = typeof body.instruction === 'string' ? body.instruction.slice(0, 4000) : '';
    const selection = typeof body.selection === 'string' ? body.selection.slice(0, 40000) : undefined;
    if (!instruction.trim()) return null;
    if (mode === 'edit' && !selection?.trim()) return null;
    const history = Array.isArray(body.history)
      ? (body.history as { role?: string; content?: unknown }[])
          .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
          .map((m) => ({ role: m.role as 'user' | 'assistant', content: (m.content as string).slice(0, 20000) }))
      : undefined;
    return {
      mode,
      instruction,
      selection,
      inlineOnly: Boolean(body.inlineOnly),
      pageTitle: typeof body.pageTitle === 'string' ? body.pageTitle.slice(0, 200) : undefined,
      before: typeof body.before === 'string' ? body.before.slice(-20000) : undefined,
      after: typeof body.after === 'string' ? body.after.slice(0, 8000) : undefined,
      history,
    };
  };

  app.post('/api/ai/complete', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = parseInlineRequest(body);
    if (!parsed) return c.json({ error: '缺少 AI 指令或选中文本' }, 400);
    const modelRef = resolveInlineModel(typeof body.modelRef === 'string' ? body.modelRef : undefined);
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.slice(0, 80) : undefined;
    const encoder = new TextEncoder();
    const controller = new AbortController();
    c.req.raw.signal?.addEventListener('abort', () => controller.abort(), { once: true });

    const stream = new ReadableStream<Uint8Array>({
      async start(out) {
        const send = (payload: Record<string, unknown>) => {
          try {
            out.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          } catch {
            controller.abort();
          }
        };
        send({ type: 'start', modelRef });
        const started = Date.now();
        try {
          const full = await streamCompletion({
            modelRef,
            system: buildInlineSystemPrompt(parsed),
            messages: buildInlineMessages(parsed),
            signal: controller.signal,
            fast: true,
            sessionId,
            temperature: parsed.mode === 'edit' ? 0.4 : 0.7,
            maxTokens: 4096,
            onDelta: (delta) => send({ type: 'delta', delta }),
          });
          send({ type: 'done', text: cleanInlineOutput(full, Boolean(parsed.inlineOnly)), elapsedMs: Date.now() - started });
        } catch (err) {
          if (!controller.signal.aborted) send({ type: 'error', error: errMessage(err, 'AI 生成失败') });
        } finally {
          try {
            out.close();
          } catch {
            // closed by client
          }
        }
      },
      cancel() {
        controller.abort();
      },
    });
    return new Response(stream, { headers: sseHeaders() });
  });

  // ---- Providers ----
  app.post('/api/providers/test', async (c) => {
    if (rateLimited(providerTestTimestamps, clientIp(c), 12)) return c.json({ error: '测试频率过高，请一分钟后重试' }, 429);
    const { providerId, protocol } = (await c.req.json().catch(() => ({}))) as { providerId?: string; protocol?: string };
    const id = providerId || protocol;
    if (!id) return c.json({ error: '缺少服务商参数' }, 400);
    return c.json(await testProviderConnection(id));
  });

  // ---- Attachments ----
  app.post('/api/attachments', async (c) => {
    try {
      const { fileName, mimeType, base64Data } = (await c.req.json()) as { fileName: string; mimeType: string; base64Data: string };
      if (!fileName || !mimeType || !base64Data) return c.json({ error: '缺少附件数据' }, 400);
      if (!ALLOWED_UPLOAD_MIMES.has(mimeType)) return c.json({ error: `不支持的文件类型：${mimeType}` }, 400);
      const clean = base64Data.includes(',') ? base64Data.split(',')[1] : base64Data;
      const buf = Buffer.from(clean, 'base64');
      if (buf.length > MAX_UPLOAD_BYTES) return c.json({ error: '单文件大小不能超过 10MB' }, 413);

      const id = `att-${crypto.randomUUID().slice(0, 10)}`;
      const extMatch = /\.[a-zA-Z0-9]{1,8}$/.exec(fileName);
      const storageName = `${id}${extMatch ? extMatch[0].toLowerCase() : '.bin'}`;
      await blobs.put(storageName, new Uint8Array(buf));
      const extractedText =
        mimeType.startsWith('text/') || mimeType === 'application/json' ? buf.toString('utf-8').slice(0, 20000) : undefined;
      const record = store.saveAttachmentRecord({
        id,
        fileName: fileName.split(/[\\/]/).pop()!.slice(0, 120),
        mimeType,
        size: buf.length,
        hash: crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16),
        storagePath: storageName,
        url: `/api/attachments/${id}`,
        extractedText,
        createdAt: new Date().toISOString(),
      });
      return c.json(record, 201);
    } catch (err) {
      return c.json({ error: errMessage(err, '附件上传失败') }, 400);
    }
  });

  app.get('/api/attachments/:id', async (c) => {
    const att = store.getAttachment(c.req.param('id'));
    if (!att) return c.json({ error: '附件不存在' }, 404);
    const data = await blobs.get(att.storagePath);
    if (!data) return c.json({ error: '附件文件丢失' }, 404);
    return new Response(data as unknown as BodyInit, {
      headers: {
        'Content-Type': att.mimeType,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=31536000, immutable',
      },
    });
  });

  // ---- Import / export ----
  app.post('/api/import/preview', async (c) => {
    const { files } = (await c.req.json().catch(() => ({}))) as { files?: { name: string; content: string }[] };
    if (!Array.isArray(files) || files.length === 0) return c.json({ error: '请先选择至少一个 Markdown / 文本文件' }, 400);
    return c.json({ items: buildImportPreview(files.slice(0, 30), () => `imp-${crypto.randomUUID().slice(0, 8)}`) });
  });

  app.post('/api/import', async (c) => {
    try {
      const { items, parentId } = (await c.req.json()) as { items?: ImportPreviewItem[]; parentId?: string | null };
      if (!Array.isArray(items) || items.length === 0) return c.json({ error: '没有可导入的内容' }, 400);
      const created = store.importPages(items, parentId ?? null);
      return c.json({ created, pages: store.listActivePages() }, 201);
    } catch (err) {
      return c.json({ error: errMessage(err, '导入失败') }, 400);
    }
  });

  /** Full backup restore (the JSON produced by /api/export). Replaces the whole workspace. */
  app.post('/api/restore-backup', async (c) => {
    try {
      const body = (await c.req.json()) as { data?: WorkspaceDatabase };
      store.replaceDatabase(body.data as WorkspaceDatabase);
      return c.json({ ok: true, pages: store.listActivePages().length });
    } catch (err) {
      return c.json({ error: errMessage(err, '恢复备份失败') }, 400);
    }
  });

  app.get('/api/export', (c) => {
    c.header('Content-Disposition', `attachment; filename="notion-workspace-backup-${new Date().toISOString().slice(0, 10)}.json"`);
    return c.json(store.exportWorkspace());
  });

  app.all('/api/*', (c) => c.json({ error: '接口不存在' }, 404));

  return app;
}
