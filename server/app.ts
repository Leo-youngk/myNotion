import { supportsSymbolIcons, legacyIconMetadata } from './pageIconPresentation';
import { PAGE_ICON_FORMAT_HEADER } from '../src/lib/pageSymbols';
/**
 * Platform-neutral HTTP API (Hono). Mounted by the Node dev server (server.ts) and by the
 * Cloudflare Durable Object (worker/index.ts), so iPhone PWA and local dev share one codebase.
 */
import crypto from 'node:crypto';
import { applyUiAction } from './ai/uiActions';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type {
  AiAvatarId,
  AttachmentRecord,
  ReasoningEffort,
  BlockOperation,
  BootstrapPayload,
  ContextScope,
  ImportPreviewItem,
  MessageAttachment,
  ThemePreference,
  ToolReceipt,
  WebSearchMode,
  WebSearchProviderId,
} from '../src/types/workspace';
import { isReasoningEffort, supportsReasoningEffort } from '../src/lib/modelReasoning';
import { isAiAvatarId } from '../src/lib/aiAvatar';
import { buildImportPreview } from '../src/lib/workspaceLogic';
import { PageUnavailableError, RevisionConflictError, WorkspacePersistenceError, type WorkspaceStore } from './db/store';
import type { WorkspaceDatabase } from './db/seed';
import { createSeedDatabase } from './db/seed';
import { RevisionBoundResponseCache, buildInlineCacheKey } from './ai/responseCache';
import { stableHash } from './ai/contextLedger';
import { enrichUsageWithCost, computeCostBreakdown, estimateTokens } from './ai/telemetry';
import { getProvidersMetadata, listProviderModels, pickEffectiveModelRef, quickTestProvider, resolveModelRef, streamCompletionWithUsage, testProviderConnection, diagnoseGemini } from './ai/providers';
import { buildInlineMessages, buildInlineSystemPrompt, cleanInlineOutput, type InlineAiRequest } from './ai/inline';
import { resolveTimeZone } from './ai/clock';
import type { AgentOrchestrator } from './ai/orchestrator';
import type { ProviderSettings } from './ai/providerSettings';
import type { AttachmentService } from './files/attachments';
import { executeWorkspaceTool, CONFIRMATION_TTL_MS } from './ai/tools';
import { defaultYoutubeService, YoutubeError, type YoutubeService } from './youtube/service';
import { buildYoutubeAttachmentFileName } from '../src/lib/youtube';
import { VersionCache } from './cache';
import { SseTransport } from './sseTransport';
import { prepareConversationContext } from './ai/conversationContext';
import { AiRequestBudget, resolveContextLimits } from './ai/contextBudget';

import type { WebSearchService } from './web/service';

const isWebSearchMode = (v: unknown): v is WebSearchMode =>
  v === 'auto' || v === 'force' || v === 'deep_research' || v === 'off';

export interface BlobStorage {
  put(name: string, data: Uint8Array): Promise<void>;
  get(name: string): Promise<Uint8Array | null>;
  delete(name: string): Promise<void>;
}

export interface AppDeps {
  /** Capture a cloud recovery checkpoint immediately before replacing live data. */
  beforeBackupRestore?: () => Promise<void>;
  store: WorkspaceStore;
  orchestrator: AgentOrchestrator;
  blobs: BlobStorage;
  providers: ProviderSettings;
  attachments: AttachmentService;
  webSearch?: WebSearchService;
  youtube?: YoutubeService;
  scheduleWork: () => Promise<void>;
  /** Keeps background promises (e.g. resumable inline completions) alive after a client disconnects. */
  keepAlive?: (work: Promise<unknown>) => void;
  /** Shared access code; when set every /api call (except auth) requires a session cookie. */
  accessCode: () => string | undefined;
  requireAuthentication?: boolean;
}

const SESSION_COOKIE = 'mn_session';
const INLINE_SAFE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf']);

class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

async function readJsonWithLimit<T>(c: Context, maxBytes: number, tooLargeMessage: string): Promise<T> {
  const declared = Number(c.req.header('Content-Length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new PayloadTooLargeError(tooLargeMessage);
  }
  const body = c.req.raw.body;
  if (!body) {
    return (await c.req.json()) as T;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLargeError(tooLargeMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(merged)) as T;
}

function mergeReceipts(msgReceipts: ToolReceipt[] | undefined, runReceipts: ToolReceipt[] | undefined): ToolReceipt[] | undefined {
  if (!msgReceipts?.length && !runReceipts?.length) return msgReceipts ?? runReceipts;
  const confirmedOriginals = new Set<string>();
  for (const r of [...(msgReceipts || []), ...(runReceipts || [])]) {
    const m = /^confirm-(.+):confirmed$/.exec(r.opId);
    if (m) confirmedOriginals.add(m[1]);
  }
  const byOp = new Map<string, ToolReceipt>();
  const order: string[] = [];
  const put = (r: ToolReceipt) => {
    if (r.status === 'pending_confirmation' && confirmedOriginals.has(r.opId)) return;
    const existing = byOp.get(r.opId);
    if (!existing) {
      order.push(r.opId);
      byOp.set(r.opId, r);
      return;
    }
    if (existing.status !== 'pending_confirmation' && r.status === 'pending_confirmation') return;
    byOp.set(r.opId, r);
  };
  for (const r of runReceipts || []) put(r);
  for (const r of msgReceipts || []) put(r);
  return order.map((id) => byOp.get(id)!);
}

/** The pre-v2 cookie: an HMAC of the access code, the same on every device. Only accepted during the transition. */
function legacySessionToken(code: string): string {
  return crypto.createHmac('sha256', code).update('mynotion-session-v1').digest('hex');
}

// High enough that the owner mistyping never locks themselves out; with rotating addresses an attacker still gets
// at most ~2,900 guesses a day, which a long access code makes useless.
const LOGIN_FAILURE_LIMIT = 30;
const LOGIN_WINDOW_MS = 15 * 60_000;

/**
 * If-None-Match uses weak comparison (RFC 9110 §13.1.2). Cloudflare turns a strong ETag into `W/"…"` whenever it
 * compresses the response, so clients send the weak form back; an exact string comparison never matched in production.
 */
function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const opaque = etag.replace(/^W\//, '');
  return header.split(',').some((candidate) => {
    const value = candidate.trim();
    return value === '*' || value.replace(/^W\//, '') === opaque;
  });
}

function isLoopbackOrAllowedHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost')) return true;
  const allowed = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.MYNOTION_ALLOWED_HOSTS;
  return Boolean(allowed && allowed.split(',').map((item) => item.trim().toLowerCase()).includes(host));
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function clientIp(c: Context): string {
  // On Node the forwarding headers are client-controlled (a random cf-connecting-ip per request would get
  // unlimited login attempts); trust them only behind a proxy that sets them. Workers set cf-connecting-ip.
  const socket = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket;
  if (socket && process.env.MYNOTION_TRUST_PROXY !== '1') return socket.remoteAddress || 'local';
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
  const { store, orchestrator, blobs, providers, attachments } = deps;
  const app = new Hono();
  let restoringBackup = false;
  const loginAttempts = new Map<string, number[]>();
  const providerTestTimestamps = new Map<string, number[]>();
  const confirmingOps = new Set<string>();
  const compactingThreads = new Set<string>();
  const jsonCache = new VersionCache<string>(24, (value) => value.length <= 256_000);
  const cachedJson = (c: Context, key: string, version: string, build: () => unknown) =>
    c.body(jsonCache.get(key, version, () => JSON.stringify(build())), 200, { 'Content-Type': 'application/json; charset=UTF-8' });

  const rateLimited = (bucket: Map<string, number[]>, key: string, max: number): boolean => {
    const now = Date.now();
    if (bucket.size > 64) {
      for (const [k, list] of bucket) {
        const fresh = list.filter((ts) => now - ts < 60_000);
        if (fresh.length === 0) bucket.delete(k);
        else bucket.set(k, fresh);
      }
    }
    const recent = (bucket.get(key) || []).filter((ts) => now - ts < 60_000);
    if (recent.length >= max) {
      bucket.set(key, recent);
      return true;
    }
    recent.push(now);
    bucket.set(key, recent);
    return false;
  };

  // Already-installed clients may still print icon IDs as text. Negotiate display on the wire.
  app.use('/api/*', async (c,next) => {
    await next();
    c.header('Vary',PAGE_ICON_FORMAT_HEADER);
    if (supportsSymbolIcons(c) || c.res.status === 304 || !c.res.headers.get('Content-Type')?.includes('application/json')
      || c.res.headers.has('Content-Disposition')) return;
    const payload = legacyIconMetadata(await c.res.json());
    const headers = new Headers(c.res.headers); headers.delete('Content-Length');
    c.res = new Response(JSON.stringify(payload),{status:c.res.status,headers});
  });

  const isSameOriginRequest = (c: { req: { url: string; header: (name: string) => string | undefined } }, origin: string): boolean => {
    let originHost: string;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return false;
    }
    const allowedHosts = new Set<string>([new URL(c.req.url).host.toLowerCase()]);
    const hostHeader = c.req.header('Host')?.trim().toLowerCase();
    if (hostHeader) allowedHosts.add(hostHeader);
    const forwardedHost = c.req.header('X-Forwarded-Host')?.split(',')[0]?.trim().toLowerCase();
    if (forwardedHost) allowedHosts.add(forwardedHost);
    return allowedHosts.has(originHost);
  };

  const isHttpsRequest = (c: { req: { url: string; header: (name: string) => string | undefined } }): boolean => {
    const forwardedProto = c.req.header('X-Forwarded-Proto')?.split(',')[0]?.trim().toLowerCase();
    return new URL(c.req.url).protocol === 'https:' || forwardedProto === 'https';
  };

  app.use('/api/*', async (c, next) => {
    const started = performance.now();
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-MyNotion-Release', '2.5.0');
    c.header('X-MyNotion-Backend', '20261208.3');
    const origin = c.req.header('Origin');
    if (origin && !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && !isSameOriginRequest(c, origin)) {
      return c.json({ error: '请求来源无效' }, 403);
    }
    if (c.req.path !== '/api/health' && deps.requireAuthentication && !deps.accessCode()) {
      return c.json({ error: '工作区尚未配置访问认证', authRequired: true }, 503);
    }
    // Without an access code (local Node use) only loopback hosts may call the API, so a DNS-rebinding page
    // cannot read or change the workspace through the user's browser.
    if (!deps.accessCode() && !isLoopbackOrAllowedHost(new URL(c.req.url).hostname)) return c.json({ error: '仅允许本机访问；请设置 ACCESS_CODE 后再从其他地址访问' }, 403);
    await next();
    c.header('Server-Timing', `app;dur=${Math.max(0, performance.now() - started).toFixed(1)}`);
  });

  app.onError((error, c) => {
    if (error instanceof WorkspacePersistenceError) return c.json({ error: error.message }, 503);
    console.error('Workspace request failed', error.name);
    return c.json({ error: '工作区请求失败' }, 500);
  });

  app.get('/api/health', (c) => c.json({ ok: true, status: 'healthy' }));

  // ---- Auth ----
  // Each login gets a random session token (stored hashed, revocable, tied to the current access code).
  const codeFingerprint = (code: string) => crypto.createHmac('sha256', code).update('mynotion-code-fingerprint-v1').digest('hex').slice(0, 32);
  const issueSession = (c: Context, code: string, label: string) => {
    const secure = isHttpsRequest(c);
    const secureProxyPreview = secure && new URL(c.req.url).protocol === 'http:' && Boolean(c.req.header('X-Forwarded-Host'));
    setCookie(c, SESSION_COOKIE, store.createSession(codeFingerprint(code), label), {
      httpOnly: true,
      secure,
      sameSite: secureProxyPreview ? 'None' : 'Lax',
      path: '/',
      maxAge: 60 * 60 * 24 * 365,
    });
  };
  /** True when the request carries a valid session; an accepted pre-v2 cookie is exchanged for a random session. */
  const authenticated = (c: Context, code: string): boolean => {
    const cookie = getCookie(c, SESSION_COOKIE) || '';
    if (store.useSession(cookie, codeFingerprint(code))) return true;
    if (cookie && safeEqual(cookie, legacySessionToken(code)) && store.acceptsLegacySession()) {
      issueSession(c, code, 'upgraded');
      return true;
    }
    return false;
  };

  app.get('/api/auth/status', (c) => {
    const code = deps.accessCode();
    return c.json({ required: Boolean(code), authenticated: !code || authenticated(c, code) });
  });

  app.post('/api/auth/login', async (c) => {
    const code = deps.accessCode();
    if (!code) return c.json({ ok: true });
    // Two limits: per address, and one for the whole workspace that survives restarts (addresses are cheap to rotate).
    const now = Date.now();
    const guard = store.loginGuard();
    if (guard.lockedUntil > now) return c.json({ error: `尝试次数过多，请 ${Math.ceil((guard.lockedUntil - now) / 60_000)} 分钟后再试` }, 429);
    if (rateLimited(loginAttempts, clientIp(c), 8)) {
      return c.json({ error: '尝试次数过多，请一分钟后再试' }, 429);
    }
    const body = (await c.req.json().catch(() => ({}))) as { code?: string };
    if (typeof body.code !== 'string' || !safeEqual(body.code.trim(), code)) {
      const failures = now - guard.since > LOGIN_WINDOW_MS ? 1 : guard.failures + 1;
      store.setLoginGuard({ failures, since: failures === 1 ? now : guard.since, lockedUntil: failures >= LOGIN_FAILURE_LIMIT ? now + LOGIN_WINDOW_MS : 0 });
      return c.json({ error: '访问码不正确' }, 401);
    }
    if (guard.failures) store.setLoginGuard({ failures: 0, since: 0, lockedUntil: 0 });
    issueSession(c, code, (c.req.header('User-Agent') || 'device').slice(0, 120));
    return c.json({ ok: true });
  });

  app.post('/api/auth/logout', (c) => {
    store.revokeSession(getCookie(c, SESSION_COOKIE) || '');
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  app.post('/api/auth/logout-all', (c) => {
    const code = deps.accessCode();
    if (code && !authenticated(c, code)) return c.json({ error: '需要访问码', authRequired: true }, 401);
    store.revokeAllSessions();
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  app.use('/api/*', async (c, next) => {
    const code = deps.accessCode();
    if (!code || c.req.path === '/api/health' || c.req.path.startsWith('/api/auth/')) return next();
    if (!authenticated(c, code)) {
      return c.json({ error: '需要访问码', authRequired: true }, 401);
    }
    return next();
  });

  app.use('/api/*', async (c, next) => {
    if (restoringBackup && !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return c.json({ error: '正在恢复云端备份，请稍后重试' }, 409);
    return next();
  });

  // ---- Bootstrap & settings ----
  app.get('/api/bootstrap', (c) => {
    const overrides = providers.read();
    const metadata = getProvidersMetadata(overrides);
    const version = store.cacheVersion('pages', 'threads', 'recent', 'agents', 'projects', 'rulePresets', 'outputStyles', 'theme', 'globalRules', 'defaultModelRef', 'fastModelRef', 'aiAvatar', 'providerVault')
      + ':' + store.eventCursor() + ':' + JSON.stringify(metadata);
    return cachedJson(c, 'bootstrap', version, (): BootstrapPayload => ({
      user: { initial: 'L', name: '个人工作区' },
      theme: store.getTheme(),
      globalRules: store.getGlobalRules(),
      pages: store.listActivePages(),
      trashedPages: store.listTrashedPages(),
      threads: store.listThreads(),
      recent: store.getRecent(),
      agents: store.listAgents(),
      projects: store.listProjects(),
      rulePresets: store.listRulePresets(),
      outputStyles: store.listOutputStyles(),
      providers: metadata,
      webSearch: deps.webSearch?.getSettingsSummary(),
      defaultModelRef: pickEffectiveModelRef(store.getDefaultModelRef(), overrides),
      fastModelRef: store.getFastModelRef(),
      aiAvatar: store.getAiAvatar(),
      eventCursor: store.eventCursor(),
      workspaceEpoch: store.workspaceEpoch(),
    }));
  });

  app.get('/api/workspace/events', (c) => {
    const after = Number(c.req.query('after') || 0);
    return c.json(store.eventsSince(Number.isSafeInteger(after) && after >= 0 ? after : 0));
  });

  app.patch('/api/settings', async (c) => {
    const { theme, defaultModelRef, fastModelRef, aiAvatar, globalRules } = (await c.req.json().catch(() => ({}))) as {
      theme?: ThemePreference;
      defaultModelRef?: string;
      fastModelRef?: string;
      aiAvatar?: AiAvatarId;
      globalRules?: string;
    };
    if (theme && ['system', 'dark', 'light'].includes(theme)) store.setTheme(theme);
    if (typeof defaultModelRef === 'string' && (defaultModelRef === '' || resolveModelRef(defaultModelRef))) store.setDefaultModelRef(defaultModelRef);
    if (typeof fastModelRef === 'string' && (fastModelRef === '' || resolveModelRef(fastModelRef))) store.setFastModelRef(fastModelRef);
    if (isAiAvatarId(aiAvatar)) store.setAiAvatar(aiAvatar);
    if (typeof globalRules === 'string') store.setGlobalRules(globalRules);
    return c.json({
      theme: store.getTheme(),
      globalRules: store.getGlobalRules(),
      defaultModelRef: pickEffectiveModelRef(store.getDefaultModelRef(), providers.read()),
      fastModelRef: store.getFastModelRef(),
      aiAvatar: store.getAiAvatar(),
    });
  });

  app.post('/api/recent', async (c) => {
    const { kind, targetId } = (await c.req.json().catch(() => ({}))) as { kind?: 'page' | 'thread'; targetId?: string };
    if ((kind !== 'page' && kind !== 'thread') || !targetId) return c.json({ error: '参数无效' }, 400);
    return c.json({ recent: store.touchRecent(kind, targetId) });
  });

  // ---- Pages ----
  app.get('/api/pages/:id', (c) => {
    const page = store.getPageMeta(c.req.param('id'));
    if (!page) return c.json({ error: '页面不存在' }, 404);
    // The validator is a digest of the response itself, so it survives restarts and can never vouch for
    // stale children or backlinks (in-memory counters did both).
    const body = jsonCache.get('page:' + page.id, store.cacheVersion('pages', 'blocks'), () => JSON.stringify(store.getPage(page.id)));
    const etag = `"page-${crypto.createHash('sha256').update(body).digest('base64url').slice(0, 27)}-${supportsSymbolIcons(c) ? 'symbol-v1' : 'legacy'}"`;
    c.header('ETag', etag);
    if (etagMatches(c.req.header('If-None-Match'), etag)) {
      return c.body(null, 304);
    }
    return c.body(body, 200, { 'Content-Type': 'application/json; charset=UTF-8' });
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
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '创建页面失败') }, 400);
    }
  });

  app.post('/api/pages/:id/duplicate', async (c) => {
    try {
      const { title, opId } = await c.req.json<{ title?: string; opId?: string }>().catch((): { title?: string; opId?: string } => ({}));
      return c.json(store.duplicatePage(c.req.param('id'), title, 'user', opId), 201);
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      if (err instanceof PageUnavailableError) return c.json({ error: err.message }, 404);
      return c.json({ error: errMessage(err, '复制页面失败') }, 400);
    }
  });

  app.delete('/api/trash', (c) => c.json({ deleted: store.emptyTrash() }));

  app.patch('/api/pages/:id', async (c) => {
    try {
      const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return c.json({ error: '请求体格式无效' }, 400);
      const patch: Parameters<typeof store.updatePageMetadata>[1] = { actor: 'user' };
      if (raw.title !== undefined) {
        if (typeof raw.title !== 'string') return c.json({ error: 'title 必须为字符串' }, 400);
        patch.title = raw.title;
      }
      if (raw.icon !== undefined) {
        if (raw.icon !== null && typeof raw.icon !== 'string') return c.json({ error: 'icon 参数无效' }, 400);
        patch.icon = raw.icon;
      }
      if (raw.coverKey !== undefined) {
        if (raw.coverKey !== null && typeof raw.coverKey !== 'string') return c.json({ error: 'coverKey 参数无效' }, 400);
        patch.coverKey = raw.coverKey;
      }
      if (raw.parentId !== undefined) {
        if (raw.parentId !== null && typeof raw.parentId !== 'string') return c.json({ error: 'parentId 参数无效' }, 400);
        patch.parentId = raw.parentId;
      }
      if (raw.favorite !== undefined) {
        if (typeof raw.favorite !== 'boolean') return c.json({ error: 'favorite 必须为布尔值' }, 400);
        patch.favorite = raw.favorite;
      }
      if (raw.baseRevision !== undefined) {
        if (!Number.isSafeInteger(raw.baseRevision)) return c.json({ error: 'baseRevision 必须为整数' }, 400);
        patch.baseRevision = raw.baseRevision as number;
      }
      const page = store.updatePageMetadata(c.req.param('id'), patch);
      return c.json(page);
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      if (err instanceof PageUnavailableError) return c.json({ error: err.message }, 404);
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
      if (err instanceof WorkspacePersistenceError) throw err;
      if (err instanceof PageUnavailableError) return c.json({ error: err.message }, 404);
      if (err instanceof RevisionConflictError) return c.json({ error: err.message, currentPage: err.currentPage }, 409);
      return c.json({ error: errMessage(err, '保存失败') }, 400);
    }
  });

  app.get('/api/pages/:id/revisions', (c) => c.json({ revisions: store.listPageRevisions(c.req.param('id')) }));

  app.post('/api/pages/:id/restore-revision', async (c) => {
    try {
      const { revision, baseRevision } = (await c.req.json()) as { revision?: number; baseRevision?: number };
      if (typeof revision !== 'number') return c.json({ error: '缺少 revision 参数' }, 400);
      return c.json(store.restorePageRevision(c.req.param('id'), revision, baseRevision));
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      if (err instanceof PageUnavailableError) return c.json({ error: err.message }, 404);
      if (err instanceof RevisionConflictError) return c.json({ error: err.message, currentPage: err.currentPage }, 409);
      return c.json({ error: errMessage(err, '恢复版本失败') }, 400);
    }
  });

  app.post('/api/pages/:id/trash', (c) => {
    try {
      const page = store.trashPage(c.req.param('id'));
      return c.json({ page, pages: store.listActivePages(), trashedPages: store.listTrashedPages() });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      if (err instanceof PageUnavailableError) return c.json({ error: err.message }, 404);
      if (err instanceof RevisionConflictError) return c.json({ error: err.message, currentPage: err.currentPage }, 409);
      return c.json({ error: errMessage(err, '移入回收站失败') }, 400);
    }
  });

  app.post('/api/pages/:id/restore', (c) => {
    try {
      const page = store.restorePage(c.req.param('id'));
      return c.json({ page, pages: store.listActivePages(), trashedPages: store.listTrashedPages() });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      if (err instanceof PageUnavailableError) return c.json({ error: err.message }, 404);
      return c.json({ error: errMessage(err, '恢复失败') }, 400);
    }
  });

  app.delete('/api/pages/:id', (c) => {
    try {
      store.permanentlyDeletePage(c.req.param('id'));
      return c.json({ ok: true, trashedPages: store.listTrashedPages() });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '永久删除失败') }, 400);
    }
  });

  // ---- Search ----
  app.get('/api/search', (c) => {
    const q = c.req.query('q') || '';
    const kindParam = c.req.query('kind') || 'all';
    const kinds: ('page' | 'thread')[] = kindParam === 'page' ? ['page'] : kindParam === 'thread' ? ['thread'] : ['page', 'thread'];
    return cachedJson(c, 'search:' + JSON.stringify([q, kinds]), store.cacheVersion('pages', 'blocks', 'threads', 'messages'), () => store.searchWorkspace(q, kinds, 30));
  });

  // ---- Threads & agents ----
  app.get('/api/threads/:id', (c) => {
    const threadId = c.req.param('id');
    const thread = store.getThread(threadId);
    if (!thread) return c.json({ error: '对话不存在' }, 404);
    const latestRun = orchestrator.latestRun(threadId) ?? null;
    if (latestRun) {
      const inProgress = latestRun.state === 'queued' || latestRun.state === 'running';
      const status = inProgress
        ? 'streaming'
        : latestRun.state === 'completed'
          ? 'complete'
          : latestRun.state === 'error'
            ? 'error'
            : 'interrupted';
      const hasTarget = thread.messages.some((m) => m.id === latestRun.assistantMessageId);
      const messages = hasTarget
        ? thread.messages.map((m) =>
            m.id === latestRun.assistantMessageId
              ? {
                  ...m,
                  content: latestRun.text.length >= m.content.length ? latestRun.text : m.content,
                  status,
                  error: latestRun.error ?? m.error,
                  toolReceipts: mergeReceipts(m.toolReceipts, latestRun.receipts),
                  citations: latestRun.citations?.length ? latestRun.citations : m.citations,
                  usage: latestRun.usage ?? m.usage,
                }
              : m,
          )
        : [
            ...thread.messages,
            {
              id: latestRun.assistantMessageId,
              threadId,
              role: 'assistant' as const,
              content: latestRun.text,
              status,
              error: latestRun.error,
              modelRef: latestRun.modelRef,
              toolReceipts: latestRun.receipts,
              citations: latestRun.citations,
              usage: latestRun.usage,
              createdAt: latestRun.startedAt,
            },
          ];
      return c.json({ ...thread, messages, latestRun });
    }
    return c.json({ ...thread, latestRun: null });
  });

  app.patch('/api/threads/:id', async (c) => {
    try {
      const raw = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return c.json({ error: '请求体格式无效' }, 400);
      const patch: Parameters<typeof store.updateThread>[1] = {};
      if (raw.title !== undefined) {
        if (typeof raw.title !== 'string') return c.json({ error: 'title 必须为字符串' }, 400);
        patch.title = raw.title;
      }
      if (raw.modelRef !== undefined) {
        if (typeof raw.modelRef !== 'string' || (raw.modelRef !== '' && !resolveModelRef(raw.modelRef))) {
          return c.json({ error: 'modelRef 参数无效' }, 400);
        }
        patch.modelRef = raw.modelRef;
      }
      if (raw.reasoningEffort !== undefined) {
        const resolved = resolveModelRef(patch.modelRef ?? store.getThread(c.req.param('id'))?.modelRef ?? '');
        if (!isReasoningEffort(raw.reasoningEffort) || !resolved || !supportsReasoningEffort(resolved.modelName, resolved.protocol, raw.reasoningEffort)) return c.json({ error: '当前模型不支持所选思考强度' }, 400);
        patch.reasoningEffort = raw.reasoningEffort;
      }
      if (raw.agentId !== undefined) {
        if (typeof raw.agentId !== 'string') return c.json({ error: 'agentId 必须为字符串' }, 400);
        patch.agentId = raw.agentId;
      }
      if (raw.scope !== undefined) {
        if (!raw.scope || typeof raw.scope !== 'object' || Array.isArray(raw.scope)) return c.json({ error: 'scope 参数无效' }, 400);
        const s = raw.scope as Record<string, unknown>;
        patch.scope = {
          mode: s.mode === 'page' ? 'page' : 'workspace',
          pageIds: Array.isArray(s.pageIds) ? s.pageIds.filter((id): id is string => typeof id === 'string') : [],
          selection: s.selection && typeof s.selection === 'object' ? (s.selection as ContextScope['selection']) : undefined,
        };
      }
      if (raw.pinned !== undefined) {
        if (typeof raw.pinned !== 'boolean') return c.json({ error: 'pinned 必须为布尔值' }, 400);
        patch.pinned = raw.pinned;
      }
      if (raw.draft !== undefined) {
        if (typeof raw.draft !== 'string') return c.json({ error: 'draft 必须为字符串' }, 400);
        patch.draft = raw.draft;
      }
      if (raw.linkedPageId !== undefined) {
        if (raw.linkedPageId !== null && typeof raw.linkedPageId !== 'string') return c.json({ error: 'linkedPageId 参数无效' }, 400);
        patch.linkedPageId = raw.linkedPageId;
      }
      if (raw.projectId !== undefined) {
        if (raw.projectId !== null && typeof raw.projectId !== 'string') return c.json({ error: 'projectId 参数无效' }, 400);
        patch.projectId = raw.projectId;
      }
      if (raw.styleId !== undefined) {
        if (raw.styleId !== null && typeof raw.styleId !== 'string') return c.json({ error: 'styleId 参数无效' }, 400);
        patch.styleId = raw.styleId;
      }
      if (raw.activePresetId !== undefined) {
        if (raw.activePresetId !== null && typeof raw.activePresetId !== 'string') return c.json({ error: 'activePresetId 参数无效' }, 400);
        patch.activePresetId = raw.activePresetId;
      }
      if (raw.webSearchMode !== undefined) {
        if (raw.webSearchMode !== null && !isWebSearchMode(raw.webSearchMode)) return c.json({ error: 'webSearchMode 参数无效' }, 400);
        patch.webSearchMode = raw.webSearchMode;
      }
      return c.json(store.updateThread(c.req.param('id'), patch));
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '更新对话失败') }, 400);
    }
  });

  app.delete('/api/threads/:id', (c) => {
    orchestrator.cancelThread(c.req.param('id'));
    store.deleteThread(c.req.param('id'));
    return c.json({ ok: true, threads: store.listThreads() });
  });

  app.post('/api/threads/:id/compact', async (c) => {
    const id = c.req.param('id');
    if (compactingThreads.has(id)) return c.json({ error: '该对话正在整理上下文' }, 409);
    compactingThreads.add(id);
    try {
      const existing = store.getThread(c.req.param('id'));
      if (!existing) return c.json({ error: '对话不存在' }, 404);
      if (existing.state === 'streaming') return c.json({ error: '请等待当前生成结束再整理上下文' }, 409);
      if (existing.messages.length <= 2) return c.json(existing);
      const overrides = providers.read();
      const modelRef = pickEffectiveModelRef([existing.modelRef, store.getDefaultModelRef()], overrides);
      const model = getProvidersMetadata(overrides).flatMap(provider => provider.models).find(option => option.id === modelRef);
      const limits = resolveContextLimits(model?.capabilities.contextWindow);
      await prepareConversationContext({ store, threadId: existing.id, modelRef, overrides,
        budget: new AiRequestBudget(limits.inputLimit, limits.runTokenLimit), target: limits.target, overheadTokens: 0,
        signal: AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(120_000)]), force: true });
      return c.json(store.getThread(existing.id));
    } catch (error) {
      if (error instanceof WorkspacePersistenceError) throw error;
      return c.json({ error: errMessage(error, '压缩上下文失败') }, 400);
    } finally {
      compactingThreads.delete(id);
    }
  });

  app.post('/api/agents', async (c) => {
    try {
      const agent = store.upsertAgent(await c.req.json());
      return c.json({ agent, agents: store.listAgents() });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '保存代理失败') }, 400);
    }
  });

  app.delete('/api/agents/:id', (c) => {
    try {
      store.deleteAgent(c.req.param('id'));
      return c.json({ ok: true, agents: store.listAgents() });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '删除代理失败') }, 400);
    }
  });

  // ---- Projects, Rule Presets & Output Styles ----
  app.post('/api/projects', async (c) => {
    try {
      const project = store.upsertProject(await c.req.json());
      return c.json({ project, projects: store.listProjects() });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '保存项目空间失败') }, 400);
    }
  });

  app.post('/api/projects/:id/knowledge', async (c) => {
    try {
      const { opId } = await c.req.json<{ opId?: unknown }>();
      if (typeof opId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(opId)) return c.json({ error: '新建参考笔记参数无效' }, 400);
      const { page } = store.createProjectKnowledgePage(c.req.param('id'), { title: '', opId: `project-note:${c.req.param('id')}:${opId}` });
      return c.json(page, 201);
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '新建参考笔记失败') }, 400);
    }
  });

  app.put('/api/projects/:id/knowledge', async (c) => {
    try {
      const body = await c.req.json<{ pageId?: unknown; selected?: unknown }>();
      if (!body || typeof body.pageId !== 'string' || !body.pageId || typeof body.selected !== 'boolean') {
        return c.json({ error: '参考笔记参数无效' }, 400);
      }
      const { pageId, selected } = body;
      const project = store.atomic(() => store.setProjectKnowledgePage(c.req.param('id'), pageId, selected));
      return c.json({ project });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '更新参考笔记失败') }, 400);
    }
  });

  app.delete('/api/projects/:id', (c) => {
    try {
      store.deleteProject(c.req.param('id'));
      return c.json({ ok: true, projects: store.listProjects() });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '删除项目空间失败') }, 400);
    }
  });

  app.post('/api/presets', async (c) => {
    try {
      const preset = store.upsertRulePreset(await c.req.json());
      return c.json({ preset, rulePresets: store.listRulePresets() });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '保存规则预设失败') }, 400);
    }
  });

  app.delete('/api/presets/:id', (c) => {
    try {
      store.deleteRulePreset(c.req.param('id'));
      return c.json({ ok: true, rulePresets: store.listRulePresets() });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '删除规则预设失败') }, 400);
    }
  });

  app.post('/api/styles', async (c) => {
    try {
      const style = store.upsertOutputStyle(await c.req.json());
      return c.json({ style, outputStyles: store.listOutputStyles() });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '保存输出风格失败') }, 400);
    }
  });

  app.delete('/api/styles/:id', (c) => {
    try {
      store.deleteOutputStyle(c.req.param('id'));
      return c.json({ ok: true, outputStyles: store.listOutputStyles() });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '删除输出风格失败') }, 400);
    }
  });

  // ---- Agent runs (SSE) ----
  app.post('/api/ai/runs', async (c) => {
    try {
      const body = await c.req.json<{
        requestId?: string; threadId?: string | null; prompt: string; modelRef?: string; agentId?: string;
        scope?: ContextScope; attachments?: MessageAttachment[]; continuationOf?: string; timeZone?: string;
        regenerateOf?: string; origin?: string; reasoningEffort?: ReasoningEffort;
        projectId?: string | null; styleId?: string | null; presetId?: string | null;
        webSearchMode?: WebSearchMode | null;
      }>();
      // A retry of an accepted request must reach the requestId dedupe: rejecting it here (rate limit,
      // compaction in progress) would make the client discard a run that is already executing.
      const accepted = typeof body.requestId === 'string'
        ? orchestrator.acceptedRequest({ requestId: body.requestId, threadId: body.threadId, prompt: body.prompt, regenerateOf: body.regenerateOf })
        : undefined;
      if (accepted) return c.json(accepted, 201);
      if (rateLimited(providerTestTimestamps, 'run:' + clientIp(c), 35)) return c.json({ error: '新任务发起过于频繁' }, 429);
      if (body.reasoningEffort !== undefined && !isReasoningEffort(body.reasoningEffort)) return c.json({ error: '思考强度参数无效' }, 400);
      if (body.webSearchMode !== undefined && body.webSearchMode !== null && !isWebSearchMode(body.webSearchMode)) {
        return c.json({ error: '联网模式参数无效' }, 400);
      }
      if (body.threadId && compactingThreads.has(body.threadId)) return c.json({ error: '该对话正在整理上下文，请稍后发送' }, 409);
      const overrides = providers.read();
      const requested = typeof body.modelRef === 'string' ? body.modelRef.trim() : '';
      const origin = body.origin === 'choice' || body.origin === 'continue' || body.origin === 'regenerate' || body.origin === 'composer' ? body.origin : undefined;
      const started = orchestrator.startRun({
        requestId: body.requestId || crypto.randomUUID(),
        threadId: body.threadId, prompt: typeof body.prompt === 'string' ? body.prompt : '',
        modelRef: requested || pickEffectiveModelRef(store.getDefaultModelRef(), overrides),
        reasoningEffort: body.reasoningEffort,
        agentId: body.agentId || 'agent-personal', scope: body.scope || { mode: 'workspace', pageIds: [] },
        projectId: body.projectId === null || typeof body.projectId === 'string' ? body.projectId : undefined,
        styleId: body.styleId === null || typeof body.styleId === 'string' ? body.styleId : undefined,
        presetId: body.presetId === null || typeof body.presetId === 'string' ? body.presetId : undefined,
        webSearchMode: body.webSearchMode ?? undefined,
        attachments: body.attachments, continuationOf: body.continuationOf, timeZone: typeof body.timeZone === 'string' ? body.timeZone.slice(0, 80) : undefined,
        regenerateOf: typeof body.regenerateOf === 'string' ? body.regenerateOf : undefined, origin,
      });
      console.info('ai_schedule', JSON.stringify({ phase: 'persisted', runId: started.runId, modelRef: requested || null }));
      await deps.scheduleWork();
      console.info('ai_schedule', JSON.stringify({ phase: 'scheduled', runId: started.runId }));
      return c.json(started, 201);
    } catch (error) {
      if (error instanceof WorkspacePersistenceError) throw error;
      return c.json({ error: errMessage(error, '启动 AI 运行失败') }, 400);
    }
  });

  app.get('/api/threads/:id/run', (c) => c.json({ run: orchestrator.latestRun(c.req.param('id')) ?? null }));
  app.get('/api/ai/runs/:id', (c) => {
    const run = orchestrator.getRun(c.req.param('id'));
    return run ? c.json({ run }) : c.json({ error: '运行记录不存在' }, 404);
  });
  app.get('/api/ai/runs/:id/events', (c) => {
    const runId = c.req.param('id');
    const afterSeq = Math.max(0, Number(c.req.query('afterSeq')) || 0);
    if (!orchestrator.getRun(runId)) return c.json({ error: '运行记录不存在' }, 404);
    const transport = new SseTransport(c.req.raw.signal);
    let firstDelta = true;
    const unsubscribe = orchestrator.subscribe(runId, afterSeq, (event) => {
      transport.send('id: ' + event.seq + '\ndata: ' + JSON.stringify(supportsSymbolIcons(c) ? event : legacyIconMetadata(event)) + '\n\n', event.type !== 'delta' || firstDelta);
      if (event.type === 'delta') firstDelta = false;
      if (event.run && event.run.state !== 'queued' && event.run.state !== 'running') transport.close();
    });
    transport.onClose(unsubscribe);
    const heartbeat = setInterval(() => transport.send('event: ping\ndata: {}\n\n', true), 12_000);
    transport.onClose(() => clearInterval(heartbeat));
    return new Response(transport.stream, { headers: sseHeaders() });
  });

  app.post('/api/ai/runs/:id/cancel', (c) => c.json({ ok: orchestrator.cancelRun(c.req.param('id')) }));
  app.post('/api/ai/operations/undo', async (c) => {
    const body = await c.req.json<{ operationId?: string; requestId?: string }>().catch(() => null);
    if (!body?.operationId) return c.json({ error: '缺少操作 ID' }, 400);
    const result = await executeWorkspaceTool(store, 'undo_operation', { operation_id: body.operationId }, {
      runId: 'manual-undo', toolCallId: body.requestId || crypto.randomUUID(), userInstruction: '撤销指定操作', source: 'user',
    });
    return result.receipt.status === 'success' ? c.json({ receipt: result.receipt }) : c.json({ error: result.receipt.summary }, 409);
  });
  app.post('/api/ai/ui-action', async (c) => {
    try { return c.json({ receipt: await applyUiAction(store, await readJsonWithLimit(c, 120000, '交互内容过大')) }); }
    catch (error) { if (error instanceof WorkspacePersistenceError) throw error; return c.json({ error: errMessage(error, '保存失败') }, 400); }
  });

  app.post('/api/ai/confirm', async (c) => {
    const body = await c.req.json<{ messageId?: string; opId?: string; approve?: boolean }>().catch(() => null);
    if (!body?.messageId || !body?.opId) return c.json({ error: '缺少确认参数' }, 400);
    const { messageId, opId, approve } = body;
    const lockKey = messageId + ':' + opId;
    if (confirmingOps.has(lockKey)) return c.json({ error: '确认操作正在执行中' }, 409);
    confirmingOps.add(lockKey);
    try {
      const msg = store.getMessage(messageId);
      const pending = msg?.toolReceipts?.find((r) => r.opId === opId && r.status === 'pending_confirmation');
      if (!msg || !pending) return c.json({ error: '该确认请求已处理或已过期' }, 404);

      // Cards expire after 30 minutes, or once the user has started a newer run in this thread.
      const proposedAt = pending.proposedAt || msg.createdAt;
      const newerRun = orchestrator.latestRun(msg.threadId);
      const expired = Date.now() - Date.parse(proposedAt) > CONFIRMATION_TTL_MS
        || Boolean(newerRun && newerRun.assistantMessageId !== messageId && newerRun.startedAt > proposedAt);
      if (approve && expired) {
        const stale = { ...pending, status: 'cancelled' as const, summary: '确认已过期，未执行。如仍需要，请重新发起。', pendingArgs: undefined };
        store.atomic(() => {
          store.updateMessage(messageId, {
            toolReceipts: (msg.toolReceipts || []).map((r) => (r.opId === opId ? stale : r)),
          });
          orchestrator.updateReceipt(messageId, opId, stale);
          orchestrator.explainToolOutcome(messageId, stale);
        }, { source: 'user' });
        return c.json({ receipt: stale, expired: true, message: store.getMessage(messageId) });
      }

      if (!approve) {
        const cancelled = { ...pending, status: 'cancelled' as const, summary: '已取消操作', pendingArgs: undefined };
        store.atomic(() => {
          store.updateMessage(messageId, {
            toolReceipts: (msg.toolReceipts || []).map((r) => (r.opId === opId ? cancelled : r)),
          });
          orchestrator.updateReceipt(messageId, opId, cancelled);
          orchestrator.explainToolOutcome(messageId, cancelled);
        }, { source: 'user' });
        return c.json({ receipt: cancelled, message: store.getMessage(messageId) });
      }

      const result = await executeWorkspaceTool(store, pending.toolName, pending.pendingArgs || {}, {
        runId: 'confirm-' + opId,
        toolCallId: 'confirmed',
        userInstruction: '用户确认执行',
        threadId: msg.threadId,
        attachments,
        source: 'user',
        confirmed: true,
        cancelThread: (id) => orchestrator.cancelThread(id),
      });
      const finalReceipt = result.receipt;
      store.atomic(() => {
        const latestMsg = store.getMessage(messageId);
        if (latestMsg) {
          store.updateMessage(messageId, {
            toolReceipts: (latestMsg.toolReceipts || []).map((r) => (r.opId === opId ? finalReceipt : r)),
          });
        }
        orchestrator.updateReceipt(messageId, opId, finalReceipt);
        orchestrator.explainToolOutcome(messageId, finalReceipt);
      }, { source: 'user' });
      if (store.pendingBlobDeletes().length > 0) await deps.scheduleWork();
      return c.json({
        receipt: finalReceipt,
        message: store.getMessage(messageId),
        pages: store.listActivePages(),
        trashedPages: store.listTrashedPages(),
      });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '执行确认操作失败') }, 400);
    } finally {
      confirmingOps.delete(lockKey);
    }
  });

  // ---- In-editor AI (streaming) ----
  const resolveInlineModel = (requested?: string) =>
    pickEffectiveModelRef([requested, store.getFastModelRef(), store.getDefaultModelRef()], providers.read());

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
      timeZone: resolveTimeZone(body.timeZone),
    };
  };

  interface InlineJob {
    id: string;
    requestId?: string;
    requestFingerprint?: string;
    modelRef: string;
    text: string;
    finalText?: string;
    cached?: boolean;
    error?: string;
    elapsedMs: number;
    startedAt: number;
    finishedAt?: number;
    state: 'running' | 'done' | 'error' | 'cancelled';
    abort: AbortController;
    listeners: Set<(payload: Record<string, unknown>) => void>;
  }
  const inlineCache = new RevisionBoundResponseCache();
  const inlineJobs = new Map<string, InlineJob>();
  const INLINE_JOB_TTL_MS = 5 * 60_000;
  const pruneInlineJobs = () => {
    const now = Date.now();
    for (const [id, job] of inlineJobs) {
      if (job.state !== 'running' && job.finishedAt && now - job.finishedAt > INLINE_JOB_TTL_MS) {
        inlineJobs.delete(id);
      }
    }
    while (inlineJobs.size > 32) {
      const oldest = [...inlineJobs.values()].find((job) => job.state !== 'running');
      if (!oldest) break;
      inlineJobs.delete(oldest.id);
    }
  };

  const attachInlineTransport = (job: InlineJob, signal: AbortSignal, afterOffset: number) => {
    const transport = new SseTransport(signal);
    let firstDelta = true;
    const send = (payload: Record<string, unknown>) => {
      transport.send(`data: ${JSON.stringify(payload)}\n\n`, payload.type !== 'delta' || firstDelta);
      if (payload.type === 'delta') firstDelta = false;
    };
    send({ type: 'start', modelRef: job.modelRef, jobId: job.id });
    const safeOffset = Math.max(0, Math.min(afterOffset, job.text.length));
    if (safeOffset < job.text.length) {
      send({ type: 'delta', delta: job.text.slice(safeOffset) });
    }
    if (job.state === 'done') {
      send({ type: 'done', text: job.finalText ?? job.text, elapsedMs: job.elapsedMs, cached: job.cached });
      transport.close();
      return new Response(transport.stream, { headers: sseHeaders() });
    }
    if (job.state === 'error' || job.state === 'cancelled') {
      send({ type: 'error', error: job.error || (job.state === 'cancelled' ? '已停止生成' : 'AI 生成失败') });
      transport.close();
      return new Response(transport.stream, { headers: sseHeaders() });
    }
    const listener = (payload: Record<string, unknown>) => {
      send(payload);
      if (payload.type === 'done' || payload.type === 'error') transport.close();
    };
    job.listeners.add(listener);
    transport.onClose(() => job.listeners.delete(listener));
    const heartbeat = setInterval(() => transport.send('event: ping\ndata: {}\n\n', true), 12_000);
    transport.onClose(() => clearInterval(heartbeat));
    return new Response(transport.stream, { headers: sseHeaders() });
  };

  app.post('/api/ai/complete', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = parseInlineRequest(body);
    if (!parsed) return c.json({ error: '缺少 AI 指令或选中文本' }, 400);
    pruneInlineJobs();
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.slice(0, 80) : undefined;
    const requestId = typeof body.requestId === 'string' ? body.requestId : undefined;
    if (body.requestId !== undefined && (!requestId || !/^[A-Za-z0-9_-]{8,100}$/.test(requestId))) return c.json({ error: '需要有效的 requestId' }, 400);
    const requestedModel = typeof body.modelRef === 'string' ? body.modelRef : undefined;
    const requestFingerprint = crypto.createHash('sha256').update(JSON.stringify([parsed, requestedModel, sessionId])).digest('hex');
    const previous = requestId ? [...inlineJobs.values()].find(job => job.requestId === requestId) : undefined;
    if (previous) {
      if (previous.requestFingerprint !== requestFingerprint) return c.json({ error: 'requestId 已用于不同的 AI 指令' }, 409);
      return attachInlineTransport(previous, c.req.raw.signal, 0);
    }
    const modelRef = resolveInlineModel(requestedModel);
    const job: InlineJob = {
      id: 'inl-' + crypto.randomUUID(),
      requestId,
      requestFingerprint,
      modelRef,
      text: '',
      elapsedMs: 0,
      startedAt: Date.now(),
      state: 'running',
      abort: new AbortController(),
      listeners: new Set(),
    };
    inlineJobs.set(job.id, job);
    const emit = (payload: Record<string, unknown>) => {
      for (const listener of job.listeners) {
        try { listener(payload); } catch { job.listeners.delete(listener); }
      }
    };
    const response = attachInlineTransport(job, c.req.raw.signal, 0);
    const signal = AbortSignal.any([job.abort.signal, AbortSignal.timeout(3 * 60_000)]);
    const work = (async () => {
      const overrides = providers.read();
      // Global rules apply to the editor AI as they do to chat; they are part of the cache key, so editing them invalidates cached edits.
      const system = buildInlineSystemPrompt(parsed, store.getGlobalRules());
      const cacheable = !requestId && parsed.mode === 'edit' && !parsed.history?.length && body.regenerate !== true
        && !/现在|今天|最新|随机|重新|today|now|random|latest/i.test(parsed.instruction);
      const key = buildInlineCacheKey({modelRef,action:parsed.mode,text:parsed.selection || '',instruction:parsed.instruction,
        requestFingerprint:stableHash(JSON.stringify([parsed,system,overrides]))});
      const hit = cacheable ? inlineCache.getInline(key) : null;
      let usage: import('../src/types/workspace').AiUsage | undefined;
      try {
        const completion = hit ? {text:hit.text,usage:enrichUsageWithCost(modelRef,{inputTokens:0,outputTokens:0,modelCalls:0,
          toolCalls:0,callsAvoided:1,responseCacheHit:true,usageSource:'local'})} : await streamCompletionWithUsage({
          modelRef,
          overrides,
          system,
          messages: buildInlineMessages(parsed),
          signal,
          fast: true,
          sessionId,
          temperature: parsed.mode === 'edit' ? 0.4 : 0.7,
          maxTokens: 4096,
          onDelta: (delta) => {
            job.text += delta;
            emit({ type: 'delta', delta });
          },
        });
        usage = completion.usage;
        const full = completion.text;
        if (hit) { job.text = full; emit({type:'delta',delta:full}); }
        if (cacheable && !hit) inlineCache.setInline(key,full);
        job.cached = Boolean(hit);
        job.finalText = cleanInlineOutput(full, Boolean(parsed.inlineOnly));
        job.elapsedMs = Date.now() - job.startedAt;
        job.state = 'done';
        job.finishedAt = Date.now();
        emit({ type: 'done', text: job.finalText, elapsedMs: job.elapsedMs, cached:job.cached });
      } catch (err) {
        job.elapsedMs = Date.now() - job.startedAt;
        job.finishedAt = Date.now();
        if (job.abort.signal.aborted) {
          job.state = 'cancelled';
          job.error = '已停止生成';
          emit({ type: 'error', error: job.error });
        } else {
          job.state = 'error';
          job.error = errMessage(err, 'AI 生成失败');
          emit({ type: 'error', error: job.error });
        }
      } finally {
        if (job.state === 'done') {
          const u = usage || enrichUsageWithCost(modelRef,{inputTokens:estimateTokens(system+JSON.stringify(buildInlineMessages(parsed))),
            outputTokens:estimateTokens(job.text),modelCalls:1,toolCalls:0,usageSource:'estimated'});
          store.recordAiTelemetry({id:job.id,timestamp:new Date().toISOString(),kind:'inline',modelRef,
            inputTokens:u.inputTokens || 0,outputTokens:u.outputTokens || 0,cachedTokens:u.cachedTokens || 0,cacheWriteTokens:u.cacheWriteTokens || 0,
            reasoningTokens:u.reasoningTokens || 0,modelCalls:u.modelCalls ?? 1,toolCalls:0,callsAvoided:u.callsAvoided || 0,
            fastPath:false,responseCacheHit:Boolean(hit),costUsd:u.costUsd || 0,estimatedBaselineCostUsd:computeCostBreakdown(modelRef,{
              inputTokens:estimateTokens(system+JSON.stringify(buildInlineMessages(parsed))),outputTokens:estimateTokens(job.text)}).totalCostUsd,
            usageSource:u.usageSource || 'estimated'});
        }
        job.listeners.clear();
      }
    })();
    deps.keepAlive?.(work);
    void work;
    return response;
  });

  app.get('/api/ai/telemetry', c => c.json(store.getAiTelemetry()));
  app.post('/api/ai/telemetry/reset', c => c.json(store.resetAiTelemetry()));

  app.get('/api/ai/complete/:id/events', (c) => {
    const job = inlineJobs.get(c.req.param('id'));
    if (!job) return c.json({ error: '生成任务不存在或已过期' }, 404);
    const afterOffset = Math.max(0, Number(c.req.query('afterOffset')) || 0);
    return attachInlineTransport(job, c.req.raw.signal, afterOffset);
  });

  app.post('/api/ai/complete/:id/cancel', (c) => {
    const job = inlineJobs.get(c.req.param('id'));
    if (!job || job.state !== 'running') return c.json({ ok: false });
    job.abort.abort();
    return c.json({ ok: true });
  });

  app.post('/api/ai/draft-instructions', async (c) => {
    try {
      const body = await readJsonWithLimit<{ name?: string; description?: string; currentInstructions?: string }>(
        c,
        32_000,
        '请求内容过大',
      );
      const name = typeof body?.name === 'string' ? body.name.trim().slice(0, 120) : '';
      const description = typeof body?.description === 'string' ? body.description.trim().slice(0, 600) : '';
      const current = typeof body?.currentInstructions === 'string' ? body.currentInstructions.trim().slice(0, 3000) : '';
      if (!name && !description && !current) {
        return c.json({ error: '请先填写项目名称、目标或草稿想法' }, 400);
      }
      const overrides = providers.read();
      const modelRef = resolveInlineModel();
      if (!modelRef) {
        return c.json({ error: '请先在设置中连接一个 AI 服务' }, 400);
      }
      const system =
        '你是擅长设计个人工作流规则的助手。请把用户对项目助理的简短描述，改写成一份简洁、清晰、可直接执行的「项目指令」。\n' +
        '要求：\n' +
        '1. 用简体中文，总字数控制在 120-260 字以内，不要写废话、不要加开场白或总结语。\n' +
        '2. 用 3-5 条短小明确的编号规则，覆盖：输出结构/固定章节、语言风格、整理或保存成笔记的习惯，以及避免的误区。\n' +
        '3. 规则写给 AI 执行，用第二人称或祈使句，直接输出规则正文。';
      const userPrompt = [
        name ? `项目名称：${name}` : '',
        description ? `项目目标：${description}` : '',
        current ? `我目前的零散想法：\n${current}` : '',
      ]
        .filter(Boolean)
        .join('\n');

      let drafted = '';
      await streamCompletionWithUsage({
        modelRef,
        overrides,
        system,
        messages: [{ role: 'user', content: userPrompt }],
        signal: c.req.raw.signal,
        fast: true,
        maxTokens: 600,
        onDelta: (delta) => {
          drafted += delta;
        },
      });
      const cleaned = drafted.trim();
      if (!cleaned) return c.json({ error: '未能生成有效指令，请重试' }, 500);
      return c.json({ instructions: cleaned });
    } catch (error) {
      return c.json({ error: errMessage(error, '生成项目指令失败') }, 400);
    }
  });

  // ---- Providers and attachments ----
  app.put('/api/providers/:id', async (c) => {
    try {
      const id = c.req.param('id');
      const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      providers.save(id, body);
      const metadata = getProvidersMetadata(providers.read());
      // A newly saved key gets a short live check so the UI can show "已连接 · 0.8 秒" or "Key 无效".
      const wantsTest = body.test === true || (body.test !== false && typeof body.apiKey === 'string' && body.apiKey.trim().length > 0);
      const configured = metadata.find((provider) => provider.id === id)?.configured;
      const test = wantsTest && configured ? await quickTestProvider(id, providers.read()) : undefined;
      return c.json(test ? { providers: metadata, test } : { providers: metadata });
    } catch (error) {
      if (error instanceof WorkspacePersistenceError) throw error;
      return c.json({ error: errMessage(error, '无法保存服务商') }, 400);
    }
  });
  app.delete('/api/providers/:id', (c) => {
    try {
      providers.remove(c.req.param('id'));
      return c.json({ providers: getProvidersMetadata(providers.read()) });
    } catch (error) {
      if (error instanceof WorkspacePersistenceError) throw error;
      const message = errMessage(error, '删除服务商失败');
      return c.json({ error: message }, /未知|不存在/.test(message) ? 404 : 400);
    }
  });
  app.get('/api/providers/:id/models', async (c) => {
    if (rateLimited(providerTestTimestamps, 'discovery:' + clientIp(c), 12)) return c.json({ error: '获取模型频率过高' }, 429);
    try { return c.json({ models: await listProviderModels(c.req.param('id'), providers.read()) }); }
    catch (error) { return c.json({ error: errMessage(error, '无法获取模型列表') }, 400); }
  });
  app.post('/api/providers/test', async (c) => {
    if (rateLimited(providerTestTimestamps, clientIp(c), 12)) return c.json({ error: '测试频率过高，请一分钟后重试' }, 429);
    const body = await c.req.json<{ providerId?: string; protocol?: string; modelRef?: string }>().catch(() => null);
    if (!body) return c.json({ error: '请求体格式无效' }, 400);
    const id = body.providerId || body.protocol;
    if (!id) return c.json({ error: '缺少服务商参数' }, 400);
    return c.json(await testProviderConnection(id, providers.read(), body.modelRef));
  });

  app.post('/api/providers/diagnostics', async (c) => {
    if (rateLimited(providerTestTimestamps, 'diagnostics:' + clientIp(c), 3)) return c.json({ error: '诊断频率过高，请稍后重试' }, 429);
    const body = await c.req.json<{ modelRef?: string; thinkingLevel?: 'low' | 'medium' | 'high'; transport?: 'stream' | 'json' }>().catch(() => null);
    if (!body?.modelRef || resolveModelRef(body.modelRef)?.providerId !== 'gemini') return c.json({ error: '请指定 Gemini 原生模型' }, 400);
    if ((body.thinkingLevel !== undefined && !['low', 'medium', 'high'].includes(body.thinkingLevel))
      || (body.transport !== undefined && !['stream', 'json'].includes(body.transport))) return c.json({ error: '诊断参数无效' }, 400);
    return c.json(await diagnoseGemini(body.modelRef, providers.read(), c.req.raw.signal, body));
  });

  // ---- Web Search settings & diagnostics ----
  app.get('/api/web-search/settings', (c) => {
    if (!deps.webSearch) return c.json({ error: '联网搜索服务未启用' }, 503);
    return c.json(deps.webSearch.getSettingsSummary());
  });

  app.put('/api/web-search/settings', async (c) => {
    if (!deps.webSearch) return c.json({ error: '联网搜索服务未启用' }, 503);
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        provider?: WebSearchProviderId;
        apiKey?: string;
        defaultMode?: WebSearchMode;
        dailySearchBudget?: number;
        monthlyBudgetUsd?: number;
      };
      const summary = deps.webSearch.saveSettings({
        provider: typeof body.provider === 'string' ? body.provider : undefined,
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
        defaultMode: isWebSearchMode(body.defaultMode) ? body.defaultMode : undefined,
        dailySearchBudget: typeof body.dailySearchBudget === 'number' ? body.dailySearchBudget : undefined,
        monthlyBudgetUsd: typeof body.monthlyBudgetUsd === 'number' ? body.monthlyBudgetUsd : undefined,
      });
      return c.json(summary);
    } catch (error) {
      if (error instanceof WorkspacePersistenceError) throw error;
      return c.json({ error: errMessage(error, '保存联网搜索配置失败') }, 400);
    }
  });

  app.delete('/api/web-search/settings', (c) => {
    if (!deps.webSearch) return c.json({ error: '联网搜索服务未启用' }, 503);
    try {
      const provider = c.req.query('provider') as WebSearchProviderId | undefined;
      return c.json(deps.webSearch.removeApiKey(provider));
    } catch (error) {
      if (error instanceof WorkspacePersistenceError) throw error;
      return c.json({ error: errMessage(error, '清除搜索 API Key 失败') }, 400);
    }
  });

  app.post('/api/web-search/test', async (c) => {
    if (!deps.webSearch) return c.json({ error: '联网搜索服务未启用' }, 503);
    if (rateLimited(providerTestTimestamps, 'websearch:' + clientIp(c), 12)) {
      return c.json({ error: '测试频率过高，请一分钟后重试' }, 429);
    }
    try {
      const body = (await c.req.json().catch(() => ({}))) as {
        provider?: WebSearchProviderId;
        apiKey?: string;
      };
      const result = await deps.webSearch.testConnection({
        provider: typeof body.provider === 'string' ? body.provider : undefined,
        apiKey: typeof body.apiKey === 'string' ? body.apiKey : undefined,
        signal: c.req.raw.signal,
      });
      return c.json(result);
    } catch (error) {
      return c.json({ error: errMessage(error, '联网搜索连接测试失败') }, 400);
    }
  });

  app.post('/api/attachments', async (c) => {
    try {
      const { fileName, mimeType, base64Data } = await readJsonWithLimit<{ fileName: string; mimeType: string; base64Data: string }>(
        c,
        14_100_000,
        '附件超过 10 MB',
      );
      const record = await attachments.upload(fileName, mimeType, base64Data);
      if (record.parseStatus === 'uploaded') await deps.scheduleWork();
      const { storagePath, extractedText, ...publicRecord } = record;
      return c.json(publicRecord, 201);
    } catch (error) {
      if (error instanceof WorkspacePersistenceError) throw error;
      if (error instanceof PayloadTooLargeError) return c.json({ error: error.message }, 413);
      return c.json({ error: errMessage(error, '附件上传失败') }, 400);
    }
  });

  app.get('/api/attachments/:id/status', (c) => {
    const record = store.getAttachment(c.req.param('id'));
    if (!record) return c.json({ error: '附件不存在' }, 404);
    const { storagePath, extractedText, ...publicRecord } = record;
    return c.json(publicRecord);
  });
  app.post('/api/attachments/:id/retry', async (c) => {
    try {
      const record = attachments.retry(c.req.param('id'));
      await deps.scheduleWork();
      return c.json({ id: record.id, status: record.parseStatus });
    } catch (error) {
      if (error instanceof WorkspacePersistenceError) throw error;
      return c.json({ error: errMessage(error, '重试解析失败') }, 400);
    }
  });
  app.delete('/api/attachments/:id', async (c) => {
    try {
      store.queueAttachmentDeletion(c.req.param('id'));
      await deps.scheduleWork();
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof WorkspacePersistenceError) throw error;
      const message = errMessage(error, '删除附件失败');
      return c.json({ error: message }, message.includes('引用') ? 409 : 400);
    }
  });

  app.get('/api/attachments/:id', async (c) => {
    const att = store.getAttachment(c.req.param('id'));
    if (!att) return c.json({ error: '附件不存在' }, 404);
    const data = await blobs.get(att.storagePath);
    if (!data) return c.json({ error: '附件文件丢失' }, 404);
    const baseMime = att.mimeType.split(';')[0].trim().toLowerCase();
    const inlineSafe = INLINE_SAFE_MIMES.has(baseMime);
    return new Response(data as unknown as BodyInit, {
      headers: {
        'Content-Type': att.mimeType,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'private, no-store',
        ...(!inlineSafe ? { 'Content-Disposition': 'attachment' } : {}),
      },
    });
  });

  // ---- YouTube search & transcript import (used by YouTube-enabled agents like 深度解读) ----
  const youtube = deps.youtube ?? defaultYoutubeService;

  app.get('/api/youtube/reader', (c) => c.json({ configured: youtube.isVideoReaderConfigured() }));

  app.get('/api/youtube/search', async (c) => {
    if (rateLimited(providerTestTimestamps, 'yt-search:' + clientIp(c), 30)) {
      return c.json({ error: 'YouTube 搜索过于频繁，请稍后再试' }, 429);
    }
    const q = (c.req.query('q') || '').trim();
    const rawLimit = Number(c.req.query('limit') || 8);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(12, Math.trunc(rawLimit))) : 8;
    if (!q) return c.json({ error: '请输入搜索关键词' }, 400);
    try {
      const result = await youtube.searchVideos(q, { limit, signal: c.req.raw.signal });
      return c.json(result);
    } catch (error) {
      if (error instanceof YoutubeError) {
        const status = error.code === 'INVALID_INPUT' ? 400 : error.code === 'RATE_LIMITED' ? 429 : 502;
        console.warn('youtube_error', JSON.stringify({ operation: 'search', code: error.code }));
        if (error.retryAfterSeconds) c.header('Retry-After', String(error.retryAfterSeconds));
        return c.json({ error: error.message, source: 'youtube', code: error.code, retryAfterSeconds: error.retryAfterSeconds }, status);
      }
      return c.json({ error: errMessage(error, 'YouTube 搜索失败') }, 502);
    }
  });

  app.post('/api/youtube/transcript', async (c) => {
    if (rateLimited(providerTestTimestamps, 'yt-transcript:' + clientIp(c), 20)) {
      return c.json({ error: '提取 YouTube 原文过于频繁，请稍后再试' }, 429);
    }
    try {
      const body = await c.req.json<{ videoIdOrUrl?: string; lang?: string }>().catch(() => null);
      const target = typeof body?.videoIdOrUrl === 'string' ? body.videoIdOrUrl.trim() : '';
      const lang = typeof body?.lang === 'string' && body.lang.trim() ? body.lang.trim() : undefined;
      if (!target) return c.json({ error: '请输入 YouTube 链接或视频 ID' }, 400);
      const result = await youtube.fetchTranscript(target, { lang, signal: c.req.raw.signal });
      const fileName = buildYoutubeAttachmentFileName(result.video.title, result.video.videoId);
      const saved = await attachments.createTextAttachment(fileName, result.formattedText);
      const attachment: MessageAttachment = {
        id: saved.id,
        name: saved.fileName,
        mimeType: saved.mimeType,
        size: saved.size,
        url: saved.url,
        parseStatus: saved.parseStatus,
      };
      return c.json({
        video: result.video,
        attachment,
        language: result.language,
        availableLanguages: result.availableLanguages,
        totalChars: result.formattedText.length,
        segmentCount: result.segments.length,
        elapsedMs: result.elapsedMs,
        cached: result.cached,
        source: result.source ?? 'youtube_captions',
        warning: result.warning,
      });
    } catch (error) {
      if (error instanceof WorkspacePersistenceError) throw error;
      if (error instanceof YoutubeError) {
        const status =
          error.code === 'INVALID_INPUT'
            ? 400
            : error.code === 'RATE_LIMITED' || error.code === 'READER_QUOTA'
              ? 429
              : error.code === 'UNAVAILABLE' || error.code === 'NO_CAPTIONS'
                ? 422
                : 502;
        console.warn('youtube_error', JSON.stringify({ operation: 'transcript', code: error.code }));
        if (error.retryAfterSeconds) c.header('Retry-After', String(error.retryAfterSeconds));
        return c.json({ error: error.message, source: error.source, code: error.code, retryAfterSeconds: error.retryAfterSeconds }, status);
      }
      return c.json({ error: errMessage(error, '提取 YouTube 原文失败') }, 502);
    }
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
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '导入失败') }, 400);
    }
  });

  /** Full backup restore (the JSON produced by /api/export). Replaces the whole workspace. */
  app.post('/api/restore-uploads', (c) => c.json({ id: store.backupUploads.start() }, 201));
  app.post('/api/restore-uploads/:id/parts', async (c) => {
    try {
      const { parts } = await readJsonWithLimit<{ parts: import('../src/lib/backupStream').BackupPart[] }>(c, 2_000_000, '备份分块超过上传上限');
      if (!Array.isArray(parts) || !parts.length || parts.length > 40 || parts.some((p) => typeof p.text !== 'string' || typeof p.final !== 'boolean')) throw new Error('备份分块参数无效');
      store.atomic(() => { for (const p of parts) store.backupUploads.put(c.req.param('id'), p.n, p.part, p.field, p.text, p.final); });
      return c.json({ ok: true });
    } catch (error) {
      if (error instanceof WorkspacePersistenceError) throw error;
      return c.json({ error: errMessage(error, '备份分块上传失败') }, error instanceof PayloadTooLargeError ? 413 : 400);
    }
  });
  app.delete('/api/restore-uploads/:id', (c) => { store.backupUploads.remove(c.req.param('id')); return c.json({ ok: true }); });
  app.post('/api/restore-uploads/:id/commit', async (c) => {
    const id = c.req.param('id');
    const written: string[] = [];
    let ownsRestoreLock = false;
    try {
      const { count } = await c.req.json<{ count: number }>();
      if (restoringBackup) return c.json({ error: '正在恢复云端备份，请稍后重试' }, 409);
      const completed = store.backupUploads.completed(id, count);
      if (completed) return c.json({ ok: true, workspaceEpoch: completed, deduplicated: true });
      if (store.listRuns().some((run) => run.state === 'running' || run.state === 'queued') || attachments.isBusy() || attachments.hasPending()) return c.json({ error: '请等待当前 AI 任务及附件解析完成后恢复备份' }, 409);
      const source = store.backupUploads.source(id, count);
      restoringBackup = true;
      ownsRestoreLock = true;
      await deps.beforeBackupRestore?.();
      for (const { n, value: record } of store.backupUploads.records<AttachmentRecord>(id, 'attachments')) {
        const original = store.getAttachment(record.id);
        const blob = store.backupUploads.get<{ id: string; data: string }>(id, 'blobs', record.id);
        const prepared = await attachments.prepareRestore({ data: { ...createSeedDatabase(), pages: [], blocks: [], attachments: [record] }, blobs: blob ? [blob] : [] });
        const next = prepared.attachments[0];
        if (next.storagePath !== original?.storagePath) written.push(next.storagePath);
        store.backupUploads.replace(id, n, next);
      }
      store.atomic(() => {
        store.replaceDatabaseFromBackup(source);
        store.backupUploads.complete(id, count, store.workspaceEpoch());
      });
      written.length = 0; // Ownership of these originals has transferred to the committed cloud workspace.
      await deps.scheduleWork();
      return c.json({ ok: true, pages: store.listActivePages().length, workspaceEpoch: store.workspaceEpoch() });
    } catch (error) {
      await Promise.allSettled(written.map((path) => blobs.delete(path)));
      if (error instanceof WorkspacePersistenceError) throw error;
      return c.json({ error: errMessage(error, '恢复备份失败') }, 400);
    } finally { if (ownsRestoreLock) restoringBackup = false; }
  });

  app.post('/api/restore-backup', async (c) => {
    let ownsRestoreLock = false;
    try {
      const body = await readJsonWithLimit<{ data?: WorkspaceDatabase; blobs?: { id: string; data: string }[] }>(
        c,
        35_000_000,
        '单次备份恢复上限为 35 MB',
      );
      if (restoringBackup) return c.json({ error: '正在恢复云端备份，请稍后重试' }, 409);
      if (store.listRuns().some((run) => run.state === 'running' || run.state === 'queued')) return c.json({ error: '请在当前 AI 任务完成后恢复工作区备份' }, 409);
      if (attachments.isBusy() || attachments.hasPending()) return c.json({ error: '请等待附件解析完成后恢复工作区备份' }, 409);
      restoringBackup = true;
      ownsRestoreLock = true;
      await deps.beforeBackupRestore?.();
      const prepared = await attachments.prepareRestore(body);
      store.replaceDatabase(prepared);
      await deps.scheduleWork();
      return c.json({ ok: true, pages: store.listActivePages().length });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      if (err instanceof PayloadTooLargeError) return c.json({ error: err.message }, 413);
      return c.json({ error: errMessage(err, '恢复备份失败') }, 400);
    } finally { if (ownsRestoreLock) restoringBackup = false; }
  });

  app.get('/api/export', async (c) => {
    try {
      await attachments.verifyExportBlobs();
      return new Response(attachments.exportWorkspace(), {
        headers: {
          'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Disposition': 'attachment; filename="mynotion-workspace-' + new Date().toISOString().slice(0, 10) + '.json"',
        },
      });
    } catch (err) {
      if (err instanceof WorkspacePersistenceError) throw err;
      return c.json({ error: errMessage(err, '导出工作区备份失败') }, 500);
    }
  });

  app.all('/api/*', (c) => c.json({ error: '接口不存在' }, 404));

  return app;
}
