import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { createServer as createViteServer } from 'vite';
import type {
  BootstrapPayload,
  BlockOperation,
  ContextScope,
  ImportPreviewItem,
  ProviderProtocol,
  ThemePreference,
} from './src/types/workspace';
import { buildImportPreview } from './src/lib/workspaceLogic';
import { RevisionConflictError, WorkspaceStore } from './server/db/store';
import { getProvidersMetadata, pickEffectiveModelRef, streamCompletion, testProviderConnection } from './server/ai/providers';
import { buildInlineMessages, buildInlineSystemPrompt, cleanInlineOutput, type InlineAiRequest } from './server/ai/inline';
import { AgentOrchestrator } from './server/ai/orchestrator';
import { executeWorkspaceTool } from './server/ai/tools';

const PORT = Number(process.env.PORT || 3000);
const ATTACHMENTS_DIR = path.resolve(process.cwd(), '.data', 'attachments');
const ALLOWED_UPLOAD_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'application/json',
]);
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10MB

const store = new WorkspaceStore();
const orchestrator = new AgentOrchestrator(store);

async function bootstrapServer() {
  const app = express();
  const httpServer = http.createServer(app);
  app.use(express.json({ limit: '15mb' }));

  // Simple per-IP rate limit for provider test endpoint
  const providerTestTimestamps = new Map<string, number[]>();

  // ---- Bootstrap ----
  app.get('/api/bootstrap', (_req, res) => {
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
    res.json(payload);
  });

  // ---- Settings ----
  app.patch('/api/settings', (req, res) => {
    const { theme, defaultModelRef, fastModelRef } = req.body as {
      theme?: ThemePreference;
      defaultModelRef?: string;
      fastModelRef?: string;
    };
    if (theme && ['system', 'dark', 'light'].includes(theme)) {
      store.setTheme(theme);
    }
    if (typeof defaultModelRef === 'string' && defaultModelRef.includes(':')) {
      store.setDefaultModelRef(defaultModelRef);
    }
    if (typeof fastModelRef === 'string' && (fastModelRef === '' || fastModelRef.includes(':'))) {
      store.setFastModelRef(fastModelRef);
    }
    res.json({
      theme: store.getTheme(),
      defaultModelRef: pickEffectiveModelRef(store.getDefaultModelRef()),
      fastModelRef: store.getFastModelRef(),
    });
  });

  // ---- Recent Tracking ----
  app.post('/api/recent', (req, res) => {
    const { kind, targetId } = req.body as { kind?: 'page' | 'thread'; targetId?: string };
    if ((kind !== 'page' && kind !== 'thread') || !targetId) {
      res.status(400).json({ error: '参数无效' });
      return;
    }
    const recent = store.touchRecent(kind, targetId);
    res.json({ recent });
  });

  // ---- Pages & Blocks ----
  app.get('/api/pages/:id', (req, res) => {
    const page = store.getPage(req.params.id);
    if (!page) {
      res.status(404).json({ error: '页面不存在' });
      return;
    }
    res.setHeader('ETag', `"page-${page.id}-r${page.revision}"`);
    res.json(page);
  });

  app.post('/api/pages', (req, res) => {
    try {
      const { parentId, title, icon, coverKey, blocks, opId } = req.body as {
        parentId?: string | null;
        title?: string;
        icon?: string | null;
        coverKey?: string | null;
        blocks?: Parameters<typeof store.createPage>[0]['blocks'];
        opId?: string;
      };
      const page = store.createPage({
        parentId: parentId ?? null,
        title,
        icon,
        coverKey,
        blocks,
        opId,
        actor: 'user',
      });
      res.status(201).json(page);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '创建页面失败' });
    }
  });

  app.patch('/api/pages/:id', (req, res) => {
    try {
      const page = store.updatePageMetadata(req.params.id, {
        ...req.body,
        actor: 'user',
      });
      res.json(page);
    } catch (err) {
      if (err instanceof RevisionConflictError) {
        res.status(409).json({ error: err.message, currentPage: err.currentPage });
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : '更新页面失败' });
    }
  });

  app.post('/api/pages/:id/ops', (req, res) => {
    try {
      const { baseRevision, operations, title, opId, summary } = req.body as {
        baseRevision?: number;
        operations: BlockOperation[];
        title?: string;
        opId?: string;
        summary?: string;
      };
      if (!Array.isArray(operations)) {
        res.status(400).json({ error: 'operations 必须为数组' });
        return;
      }
      const result = store.applyPageOps(req.params.id, {
        baseRevision,
        operations,
        title,
        opId,
        actor: 'user',
        summary,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof RevisionConflictError) {
        res.status(409).json({ error: err.message, currentPage: err.currentPage });
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : '保存失败' });
    }
  });

  app.get('/api/pages/:id/revisions', (req, res) => {
    const revisions = store.listPageRevisions(req.params.id);
    res.json({ revisions });
  });

  app.post('/api/pages/:id/restore-revision', (req, res) => {
    try {
      const { revision } = req.body as { revision?: number };
      if (typeof revision !== 'number') {
        res.status(400).json({ error: '缺少 revision 参数' });
        return;
      }
      const page = store.restorePageRevision(req.params.id, revision);
      res.json(page);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '恢复版本失败' });
    }
  });

  app.post('/api/pages/:id/trash', (req, res) => {
    try {
      const page = store.trashPage(req.params.id);
      res.json({ page, pages: store.listActivePages(), trashedPages: store.listTrashedPages() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '移入回收站失败' });
    }
  });

  app.post('/api/pages/:id/restore', (req, res) => {
    try {
      const page = store.restorePage(req.params.id);
      res.json({ page, pages: store.listActivePages(), trashedPages: store.listTrashedPages() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '恢复失败' });
    }
  });

  app.delete('/api/pages/:id', (req, res) => {
    try {
      store.permanentlyDeletePage(req.params.id);
      res.json({ ok: true, trashedPages: store.listTrashedPages() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '永久删除失败' });
    }
  });

  // ---- Search ----
  app.get('/api/search', (req, res) => {
    const q = String(req.query.q || '');
    const kindParam = String(req.query.kind || 'all');
    const kinds: ('page' | 'thread')[] =
      kindParam === 'page' ? ['page'] : kindParam === 'thread' ? ['thread'] : ['page', 'thread'];
    const result = store.searchWorkspace(q, kinds, 30);
    res.json(result);
  });

  // ---- Threads & Personal Agents ----
  app.get('/api/threads/:id', (req, res) => {
    const thread = store.getThread(req.params.id);
    if (!thread) {
      res.status(404).json({ error: '对话不存在' });
      return;
    }
    res.json(thread);
  });

  app.patch('/api/threads/:id', (req, res) => {
    try {
      const thread = store.updateThread(req.params.id, req.body);
      res.json(thread);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '更新对话失败' });
    }
  });

  app.delete('/api/threads/:id', (req, res) => {
    store.deleteThread(req.params.id);
    res.json({ ok: true, threads: store.listThreads() });
  });

  app.post('/api/threads/:id/compact', (req, res) => {
    try {
      const existing = store.getThread(req.params.id);
      if (!existing) {
        res.status(404).json({ error: '对话不存在' });
        return;
      }
      const msgCount = existing.messages.length;
      const summary = `已手动压缩 ${msgCount} 条历史消息（可随时展开查看完整原始记录）。核心主题：${existing.title}`;
      const compacted = store.compactThread(req.params.id, summary);
      res.json(compacted);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '压缩上下文失败' });
    }
  });

  app.post('/api/agents', (req, res) => {
    try {
      const agent = store.upsertAgent(req.body);
      res.json({ agent, agents: store.listAgents() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '保存代理失败' });
    }
  });

  app.delete('/api/agents/:id', (req, res) => {
    try {
      store.deleteAgent(req.params.id);
      res.json({ ok: true, agents: store.listAgents() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '删除代理失败' });
    }
  });

  // ---- AI Agent Runs & SSE Streaming ----
  app.post('/api/ai/runs', (req, res) => {
    try {
      const { threadId, prompt, modelRef, agentId, scope, attachments } = req.body as {
        threadId?: string | null;
        prompt: string;
        modelRef: string;
        agentId: string;
        scope: ContextScope;
        attachments?: {
          id: string;
          name: string;
          mimeType: string;
          size: number;
          url: string;
          extractedText?: string;
        }[];
      };
      const started = orchestrator.startRun({
        threadId,
        prompt,
        modelRef: modelRef || pickEffectiveModelRef(store.getDefaultModelRef()),
        agentId: agentId || 'agent-personal',
        scope: scope || { mode: 'workspace', pageIds: [] },
        attachments,
      });
      res.status(201).json(started);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '启动 AI 运行失败' });
    }
  });

  app.get('/api/ai/runs/:id/events', (req, res) => {
    const runId = req.params.id;
    const afterSeq = Number(req.query.afterSeq || 0);
    const status = orchestrator.getRunStatus(runId);
    if (!status) {
      res.status(404).json({ error: '运行记录不存在' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    let closed = false;
    const unsubscribe = orchestrator.subscribe(runId, afterSeq, (ev) => {
      if (closed) return;
      res.write(`id: ${ev.seq}\n`);
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
      if (ev.type === 'finish' || ev.type === 'error') {
        closed = true;
        unsubscribe();
        res.end();
      }
    });

    // If already terminal after replay, close cleanly
    if (status !== 'running' && !closed) {
      closed = true;
      unsubscribe();
      res.end();
    }

    req.on('close', () => {
      closed = true;
      unsubscribe();
    });
  });

  app.post('/api/ai/runs/:id/cancel', (req, res) => {
    const ok = orchestrator.cancelRun(req.params.id);
    res.json({ ok });
  });

  // Confirm or reject destructive AI tool action (e.g. trash_page)
  app.post('/api/ai/confirm', (req, res) => {
    const { messageId, opId, approve, toolName, args } = req.body as {
      messageId: string;
      opId: string;
      approve: boolean;
      toolName: string;
      args: Record<string, unknown>;
    };
    if (!approve) {
      res.json({
        receipt: {
          opId,
          toolName,
          status: 'cancelled',
          summary: '已取消该操作',
        },
      });
      return;
    }
    const exec = executeWorkspaceTool(store, toolName, args || {}, {
      runId: opId,
      confirmed: true,
    });
    if (messageId) {
      // Update receipt inside stored message
      const threads = store.listThreads();
      for (const t of threads) {
        const full = store.getThread(t.id);
        const msg = full?.messages.find((m) => m.id === messageId);
        if (msg && msg.toolReceipts) {
          const nextReceipts = msg.toolReceipts.map((r) => (r.opId === opId ? exec.receipt : r));
          store.updateMessage(messageId, { toolReceipts: nextReceipts });
          break;
        }
      }
    }
    res.json({ receipt: exec.receipt, pages: store.listActivePages(), trashedPages: store.listTrashedPages() });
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

  app.post('/api/ai/complete', async (req, res) => {
    const parsed = parseInlineRequest((req.body || {}) as Record<string, unknown>);
    if (!parsed) {
      res.status(400).json({ error: '缺少 AI 指令或选中文本' });
      return;
    }
    const modelRef = resolveInlineModel(typeof req.body.modelRef === 'string' ? req.body.modelRef : undefined);

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.socket?.setNoDelay(true);
    res.flushHeaders?.();

    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const send = (payload: Record<string, unknown>) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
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
        sessionId: typeof req.body.sessionId === 'string' ? req.body.sessionId.slice(0, 80) : undefined,
        temperature: parsed.mode === 'edit' ? 0.4 : 0.7,
        maxTokens: 4096,
        onDelta: (delta) => send({ type: 'delta', delta }),
      });
      send({ type: 'done', text: cleanInlineOutput(full, Boolean(parsed.inlineOnly)), elapsedMs: Date.now() - started });
    } catch (err) {
      if (!controller.signal.aborted) {
        send({ type: 'error', error: err instanceof Error ? err.message : 'AI 生成失败' });
      }
    } finally {
      res.end();
    }
  });

  // Non-streaming variant kept for compatibility with older clients.
  app.post('/api/ai/inline', async (req, res) => {
    try {
      const { modelRef, selectedText, instruction, pageTitle } = req.body as {
        modelRef?: string;
        selectedText: string;
        instruction: string;
        pageTitle?: string;
      };
      const parsed = parseInlineRequest({ mode: 'edit', selection: selectedText, instruction, pageTitle });
      if (!parsed) {
        res.status(400).json({ error: '缺少选中文本或编辑指令' });
        return;
      }
      const controller = new AbortController();
      const full = await streamCompletion({
        modelRef: resolveInlineModel(modelRef),
        system: buildInlineSystemPrompt(parsed),
        messages: buildInlineMessages(parsed),
        signal: controller.signal,
        onDelta: () => {},
      });
      res.json({ previewText: cleanInlineOutput(full, false) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '选区 AI 处理失败' });
    }
  });

  // ---- Provider Test (rate-limited, no secrets exposed) ----
  app.post('/api/providers/test', async (req, res) => {
    const ip = req.ip || 'local';
    const now = Date.now();
    const recent = (providerTestTimestamps.get(ip) || []).filter((ts) => now - ts < 60_000);
    if (recent.length >= 12) {
      res.status(429).json({ error: '测试频率过高，请一分钟后重试' });
      return;
    }
    recent.push(now);
    providerTestTimestamps.set(ip, recent);

    const { providerId, protocol } = req.body as { providerId?: string; protocol?: string };
    const id = providerId || protocol;
    if (!id) {
      res.status(400).json({ error: '缺少服务商参数' });
      return;
    }
    const result = await testProviderConnection(id);
    res.json(result);
  });

  // ---- Attachments Upload & Download (MIME + size + path confinement) ----
  app.post('/api/attachments', (req, res) => {
    try {
      const { fileName, mimeType, base64Data } = req.body as {
        fileName: string;
        mimeType: string;
        base64Data: string;
      };
      if (!fileName || !mimeType || !base64Data) {
        res.status(400).json({ error: '缺少附件数据' });
        return;
      }
      if (!ALLOWED_UPLOAD_MIMES.has(mimeType)) {
        res.status(400).json({ error: `不支持的文件类型：${mimeType}` });
        return;
      }
      const cleanBase64 = base64Data.includes(',') ? base64Data.split(',')[1] : base64Data;
      const buf = Buffer.from(cleanBase64, 'base64');
      if (buf.length > MAX_UPLOAD_BYTES) {
        res.status(413).json({ error: '单文件大小不能超过 10MB' });
        return;
      }

      fs.mkdirSync(ATTACHMENTS_DIR, { recursive: true });
      const id = `att-${crypto.randomUUID().slice(0, 10)}`;
      const ext = path.extname(fileName).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 10) || '.bin';
      const safeFileName = `${id}${ext}`;
      const resolvedPath = path.resolve(ATTACHMENTS_DIR, safeFileName);
      if (!resolvedPath.startsWith(ATTACHMENTS_DIR + path.sep)) {
        res.status(400).json({ error: '非法文件路径' });
        return;
      }
      fs.writeFileSync(resolvedPath, buf);

      let extractedText: string | undefined;
      if (mimeType.startsWith('text/') || mimeType === 'application/json') {
        extractedText = buf.toString('utf-8').slice(0, 20000);
      }

      const hash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
      const record = store.saveAttachmentRecord({
        id,
        fileName: path.basename(fileName).slice(0, 120),
        mimeType,
        size: buf.length,
        hash,
        storagePath: safeFileName,
        url: `/api/attachments/${id}`,
        extractedText,
        createdAt: new Date().toISOString(),
      });
      res.status(201).json(record);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '附件上传失败' });
    }
  });

  app.get('/api/attachments/:id', (req, res) => {
    const att = store.getAttachment(req.params.id);
    if (!att) {
      res.status(404).json({ error: '附件不存在' });
      return;
    }
    const resolvedPath = path.resolve(ATTACHMENTS_DIR, att.storagePath);
    if (!resolvedPath.startsWith(ATTACHMENTS_DIR + path.sep) || !fs.existsSync(resolvedPath)) {
      res.status(404).json({ error: '附件文件丢失' });
      return;
    }
    res.setHeader('Content-Type', att.mimeType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(resolvedPath);
  });

  // ---- Import Preview / Commit & Full Export ----
  app.post('/api/import/preview', (req, res) => {
    const { files } = req.body as { files?: { name: string; content: string }[] };
    if (!Array.isArray(files) || files.length === 0) {
      res.status(400).json({ error: '请先选择至少一个 Markdown / 文本文件' });
      return;
    }
    const preview = buildImportPreview(files.slice(0, 30), () => `imp-${crypto.randomUUID().slice(0, 8)}`);
    res.json({ items: preview });
  });

  app.post('/api/import', (req, res) => {
    try {
      const { items, parentId } = req.body as { items?: ImportPreviewItem[]; parentId?: string | null };
      if (!Array.isArray(items) || items.length === 0) {
        res.status(400).json({ error: '没有可导入的内容' });
        return;
      }
      const created = store.importPages(items, parentId ?? null);
      res.status(201).json({ created, pages: store.listActivePages() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : '导入失败' });
    }
  });

  app.get('/api/export', (_req, res) => {
    const bundle = store.exportWorkspace();
    res.setHeader('Content-Disposition', `attachment; filename="notion-workspace-backup-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json(bundle);
  });

  // ---- Frontend Serving (Vite Dev Middleware or Built Dist) ----
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        ws: { server: httpServer },
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Notion Personal AI Workspace listening on http://localhost:${PORT}`);
  });
}

bootstrapServer().catch((err) => {
  console.error('Server failed to start:', err);
  process.exit(1);
});

// Persist any debounced writes before the process goes away.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    store.flush();
    process.exit(0);
  });
}
process.on('beforeExit', () => store.flush());
