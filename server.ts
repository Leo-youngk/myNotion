import { parseAttachment } from './server/files/parse';
import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { getRequestListener } from '@hono/node-server';
import { fetch as undiciFetch, ProxyAgent } from 'undici';
import { createServer as createViteServer } from 'vite';
import { WorkspaceStore } from './server/db/store';
import { FileAttachmentBlobs, FilePersistence } from './server/db/filePersistence';
import { AgentOrchestrator } from './server/ai/orchestrator';
import { setProxiedFetch } from './server/ai/providers';
import { createApiApp } from './server/app';
import { ProviderSettings } from './server/ai/providerSettings';
import { AttachmentService } from './server/files/attachments';
import { WebSearchService } from './server/web/service';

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

const store = new WorkspaceStore(new FilePersistence(path.join(DATA_DIR, 'workspace.json')));
const blobs = new FileAttachmentBlobs(path.join(DATA_DIR, 'attachments'));
const accessCode = () => process.env.ACCESS_CODE?.trim() || undefined;
const providers = new ProviderSettings(store, () => process.env.MYNOTION_CONFIG_KEY || accessCode());
const webSearch = new WebSearchService(store, () => process.env.MYNOTION_CONFIG_KEY || accessCode(), () => process.env);
const attachments = new AttachmentService(store, blobs, parseAttachment);
const orchestrator = new AgentOrchestrator(store, providers.read, blobs, attachments, { webSearch });
const scheduleWork = async () => {
  orchestrator.pumpQueued();
  setImmediate(() => {
    void Promise.all([attachments.process(), orchestrator.processQueue()]).catch((error) => console.error('Background task failed', error instanceof Error ? error.name : 'Error'));
  });
};
const api = createApiApp({ store, orchestrator, blobs, providers, attachments, webSearch, accessCode, scheduleWork });
void scheduleWork();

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

  if (process.env.NODE_ENV !== 'production') {
    const disableHmr = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: !disableHmr,
        ws: { server: httpServer },
        watch: disableHmr ? null : {},
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use('/assets', express.static(path.join(distDir, 'assets'), { maxAge: '1y', immutable: true }));
    app.use(express.static(distDir, { etag: true, index: false }));
    app.get('*', (_req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const host = process.env.HOST?.trim() || '0.0.0.0';
  httpServer.listen(PORT, host, () => {
    console.log(`myNotion listening on http://${host === '0.0.0.0' ? 'localhost' : host}:${PORT}`);
  });
}

bootstrapServer().catch((err) => {
  console.error('Server failed to start:', err instanceof Error ? err.message : err);
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason instanceof Error ? reason.name : typeof reason);
});

// Persist any debounced writes before the process goes away.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    store.flush();
    process.exit(0);
  });
}
process.on('beforeExit', () => store.flush());
