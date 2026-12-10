import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'path';
import { defineConfig } from 'vite';

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'pwa-build-marker',
        // Include backend-only releases in Service Worker update detection.
        transformIndexHtml: () => [{ tag: 'meta', attrs: { name: 'app-build', content: new Date().toISOString() }, injectTo: 'head' }],
      },
      VitePWA({
        registerType: 'prompt',
        injectRegister: false,
        includeManifestIcons: false,
        manifest: {
          id: '/',
          name: 'myNotion',
          short_name: 'myNotion',
          description: '个人 AI 知识工作台 — 无限层级块编辑与可执行页面读写工具的个人 AI Agent',
          theme_color: '#F9F9F8',
          background_color: '#F9F9F8',
          display: 'standalone',
          start_url: '/',
          scope: '/',
          icons: [
            {
              src: '/pwa-192x192.png?v=20261203',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-512x512.png?v=20261203',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-maskable-512x512.png?v=20261203',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          globPatterns: ['**/*.{js,css,html,ico,png,svg}'],
          // BlockNote ships ~20 locale chunks (~3.5 MB) that this zh-only app never loads; keep the iPhone install light.
          // Icons: the manifest and <head> request them with `?v=`, which never matches a precache entry (only
          // utm_/fbclid parameters are ignored), so those copies were 390 KB of dead weight. LoginScreen and
          // Settings use /pwa-192x192.png without `?v=`, so that one stays; icon.svg is unreferenced.
          globIgnores: [
            '**/assets/{ar,de,es,fa,fr,he,hr,is,it,ja,ko,nb,nl,pl,pt,ru,sk,tr,uk,uz,vi,zh-hant}-*.js',
            'icon.svg',
            'pwa-512x512.png',
            'pwa-maskable-512x512.png',
            'apple-touch-icon.png',
            'favicon.png',
          ],
          maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
          skipWaiting: false,
          importScripts: ['/pwa-update-policy.js'],
          clientsClaim: true,
          cleanupOutdatedCaches: true,
          navigateFallbackDenylist: [/^\/api\//],
          runtimeCaching: [
            {
              urlPattern: ({ url }) => url.pathname.startsWith('/api/'),
              handler: 'NetworkOnly',
            },
            {
              urlPattern: ({ url }) => /^\/assets\/KaTeX_.*\.(?:woff2?|ttf)$/.test(url.pathname),
              handler: 'CacheFirst',
              options: {
                cacheName: 'katex-fonts',
                expiration: {
                  maxEntries: 64,
                  maxAgeSeconds: 60 * 60 * 24 * 365,
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: false,
          type: 'module',
        },
      }),
    ],
    resolve: {
      alias: [
        // rehype-katex ships its own katex@0.16 whose HTML uses class names (`base`, `strut`) the root katex@0.19
        // stylesheet no longer styles (`katex-base`, `katex-strut`). Resolve every katex import to the root copy.
        { find: /^katex$/, replacement: path.resolve(import.meta.dirname, 'node_modules/katex/dist/katex.mjs') },
        { find: /^katex\//, replacement: path.resolve(import.meta.dirname, 'node_modules/katex') + '/' },
        { find: '@', replacement: path.resolve(import.meta.dirname, '.') },
      ],
    },
    build: {
      rolldownOptions: {
        output: {
          // Stable vendor chunks: a deploy that only touches app code no longer changes (or re-downloads) them.
          codeSplitting: {
            groups: [
              // The preload helper is used by every dynamic import; left alone it lands in whichever group chunk is largest.
              { name: 'vendor-react', test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]|vite[\\/]preload-helper|vite[\\/]modulepreload-polyfill/, priority: 40 },
              { name: 'vendor-motion', test: /node_modules[\\/](?:motion|motion-dom|motion-utils|framer-motion)[\\/]/, priority: 40 },
              { name: 'vendor-katex', test: /node_modules[\\/](?:katex|rehype-katex|remark-math)[\\/]/, priority: 35 },
              { name: 'vendor-hljs', test: /node_modules[\\/](?:highlight\.js|lowlight|rehype-highlight)[\\/]/, priority: 35 },
              {
                name: 'vendor-markdown',
                test: /node_modules[\\/](?:react-markdown|remark-[^\\/]+|rehype-[^\\/]+|unified|micromark[^\\/]*|mdast-[^\\/]+|hast-[^\\/]+|unist-[^\\/]+|vfile[^\\/]*|decode-named-character-reference|character-entities[^\\/]*|property-information|space-separated-tokens|comma-separated-tokens|trim-lines|trough|bail|devlop|html-url-attributes|is-plain-obj|estree-util-[^\\/]+|ccount|markdown-table|longest-streak|zwitch|stringify-entities|parse-entities)[\\/]/,
                priority: 30,
              },
              {
                name: 'vendor-editor',
                test: /node_modules[\\/](?:@blocknote[\\/](?:core[\\/]dist[\\/](?![a-z]{2}(?:-hant)?-[\w-]+\.js|emoji-data|locales)|react[\\/]|mantine[\\/])|@mantine|@tiptap|@floating-ui|prosemirror-[^\\/]+|orderedmap|rope-sequence|w3c-keyname|frimousse|linkifyjs)/,
                priority: 30,
              },
            ],
          },
        },
      },
    },
    server: {
      hmr: process.env.DISABLE_HMR === 'true' ? false : undefined,
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
