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
const orchestrator = new AgentOrchestrator(store);
const api = createApiApp({
  store,
  orchestrator,
  blobs: new FileAttachmentBlobs(path.join(DATA_DIR, 'attachments')),
  accessCode: () => process.env.ACCESS_CODE?.trim() || undefined,
});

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
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: process.env.DISABLE_HMR === 'true' ? false : { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => res.sendFile(path.join(distDir, 'index.html')));
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`myNotion listening on http://localhost:${PORT}`);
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
