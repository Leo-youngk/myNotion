import { parseAttachment } from './server/files/parse';
import 'dotenv/config';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { getRequestListener } from '@hono/node-server';
import { fetch as undiciFetch, ProxyAgent } from 'undici';
import { createServer as createViteServer } from 'vite';
import { WorkspaceStore } from './server/db/store';
import { FileAttachmentBlobs, openWorkspaceDatabase } from './server/db/filePersistence';
import { AgentOrchestrator } from './server/ai/orchestrator';
import { setProxiedFetch } from './server/ai/providers';
import { createApiApp } from './server/app';
import { ProviderSettings } from './server/ai/providerSettings';
import { AttachmentService } from './server/files/attachments';
import { YoutubeService } from './server/youtube/service';
import { WebSearchService } from './server/web/service';
import { isPrivateAddress } from './server/web/safety';
import { lookup } from 'node:dns/promises';

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.cwd(), process.env.MYNOTION_DATA_DIR || '.data');

// Overseas AI providers (OpenCode Go, OpenRouter, …) go through the local HTTP proxy when one is configured.
const proxyUrl =
  process.env.MYNOTION_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
if (proxyUrl) {
  const agent = new ProxyAgent(proxyUrl);
  setProxiedFetch(
    (url, init) => undiciFetch(url, { ...(init as Parameters<typeof undiciFetch>[1]), dispatcher: agent }) as unknown as Promise<Response>
  );
}

const store = new WorkspaceStore(openWorkspaceDatabase(DATA_DIR));
const blobs = new FileAttachmentBlobs(path.join(DATA_DIR, 'attachments'));
const accessCode = () => process.env.ACCESS_CODE?.trim() || undefined;
const providers = new ProviderSettings(store, () => process.env.MYNOTION_CONFIG_KEY || accessCode());
const webSearch = new WebSearchService(store, () => process.env.MYNOTION_CONFIG_KEY || accessCode(), () => process.env, {
  // A public hostname can resolve to 127.0.0.1 or the LAN (e.g. *.nip.io); check the resolved addresses before each hop.
  hostGuard: async (hostname) => {
    const addresses = await lookup(hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some((entry) => isPrivateAddress(entry.address))) {
      throw new Error('出于安全限制，不允许访问解析到本机或内网的地址');
    }
  },
});
const attachments = new AttachmentService(store, blobs, parseAttachment);
const youtube = new YoutubeService({ videoReaderKey: () => process.env.APIFY_API_TOKEN?.trim(), cache: { get: (key) => store.getExternalCache(key), set: (key, value, ttl) => store.setExternalCache(key, value, ttl) } });
const orchestrator = new AgentOrchestrator(store, providers.read, blobs, attachments, youtube, { webSearch });
const scheduleWork = async () => {
  orchestrator.pumpQueued();
  setImmediate(() => {
    void Promise.all([attachments.process(), orchestrator.processQueue()]).catch((error) => console.error('Background task failed', error instanceof Error ? error.name : 'Error'));
  });
};
const api = createApiApp({ store, orchestrator, blobs, providers, attachments, webSearch, accessCode, scheduleWork, youtube });
void scheduleWork();
if ((accessCode()?.length ?? Infinity) < 10) console.warn('ACCESS_CODE is shorter than 10 characters; anyone who can reach this server can guess it faster. Use a long random code.');

/** Minimal reader for Cloudflare's `_headers` format: path patterns (`*` wildcard) followed by indented `Name: value`. */
function parseHeaderRules(file: string): { matches: (path: string) => boolean; headers: [string, string][] }[] {
  if (!fs.existsSync(file)) return [];
  const rules: { matches: (path: string) => boolean; headers: [string, string][] }[] = [];
  for (const line of fs.readFileSync(file, 'utf-8').split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      const pattern = new RegExp('^' + line.trim().split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
      rules.push({ matches: (value) => pattern.test(value), headers: [] });
    } else if (rules.length) {
      const index = line.indexOf(':');
      if (index > 0) rules[rules.length - 1].headers.push([line.slice(0, index).trim(), line.slice(index + 1).trim()]);
    }
  }
  return rules;
}

async function bootstrapServer() {
  const app = express();
  const httpServer = http.createServer(app);

  // All API routes are handled by the shared Hono app (same code runs on Cloudflare).
  const apiListener = getRequestListener(api.fetch);
  app.use((req, res, next) => {
    if (req.url.startsWith('/api/')) {
      res.socket?.setNoDelay(true);
      void apiListener(req, res);
      return;
    }
    next();
  });

  if (process.env.NODE_ENV !== 'production' && !process.argv.includes('--production')) {
    const disableHmr = process.env.DISABLE_HMR === 'true';
    // The dev server must never serve workspace data or secrets that live in the project directory.
    app.use((req, res, next) => {
      if (/^\/(\.data|\.env|\.git)(\/|$)/i.test(decodeURIComponent(req.path))) { res.status(404).end(); return; }
      next();
    });
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: !disableHmr,
        ws: { server: httpServer },
        watch: disableHmr ? null : {},
        // The dev server serves project files; the workspace database and attachments must never be among them.
        fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '.data/**', '**/.data/**',
          ...(path.relative(process.cwd(), DATA_DIR).startsWith('..') ? [] : [path.relative(process.cwd(), DATA_DIR) + '/**'])] },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    // Same browser hardening as Cloudflare (public/_headers is copied into dist/).
    const headerRules = parseHeaderRules(path.join(distDir, '_headers'));
    app.use((req, res, next) => {
      for (const rule of headerRules) if (rule.matches(req.path)) for (const [name, value] of rule.headers) res.setHeader(name, value);
      next();
    });
    app.use('/assets', express.static(path.join(distDir, 'assets'), { maxAge: '1y', immutable: true }));
    app.use(express.static(distDir, { etag: true, index: false }));
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // Without an access code the API (export, restore, saved provider keys) is open, so listen on loopback
  // unless the operator explicitly chooses an address.
  const host = process.env.HOST?.trim() || (accessCode() ? '0.0.0.0' : '127.0.0.1');
  if (!accessCode() && host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    console.warn('ACCESS_CODE is not set: the workspace API is reachable without authentication on ' + host);
  }
  httpServer.listen(PORT, host, () => {
    console.log(`myNotion listening on http://${host === '0.0.0.0' ? 'localhost' : host}:${PORT}`);
  });
}

bootstrapServer().catch((err) => {
  console.error('Server failed to start:', err instanceof Error ? err.message : err);
  process.exit(1);
});

// Every store write commits its own SQLite transaction, so there is nothing to flush on exit.
