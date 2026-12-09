/**
 * Static guards for the deployed shell: browser security headers (S1/S9), the precache (Finding 9), the chunk
 * split (Finding 10) and the single KaTeX copy (Finding 12). They read the real config files, so a change that
 * breaks one of these fails here instead of in production.
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

/** `_headers` rules: path pattern -> header name -> value. */
function parseHeaders(source: string) {
  const rules = new Map<string, Map<string, string>>();
  let current: Map<string, string> | null = null;
  for (const line of source.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!/^\s/.test(line)) { current = new Map(); rules.set(line.trim(), current); continue; }
    const colon = line.indexOf(':');
    assert.ok(current && colon > 0, 'malformed _headers line: ' + line);
    current.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return rules;
}
const rules = parseHeaders(read('public/_headers'));
const csp = new Map<string, string[]>();
for (const directive of (rules.get('/*')?.get('content-security-policy') ?? '').split(';')) {
  const [name, ...values] = directive.trim().split(/\s+/);
  if (name) csp.set(name, values);
}

test('S1/S9: every response carries a CSP that blocks inline script, plugins, foreign connections and framing', () => {
  assert.ok(csp.size > 0, 'a Content-Security-Policy applies to /*');
  assert.deepEqual(csp.get('default-src'), ["'self'"]);
  assert.deepEqual(csp.get('script-src'), ["'self'"], "no 'unsafe-inline' or 'unsafe-eval' scripts");
  assert.deepEqual(csp.get('connect-src'), ["'self'"], 'fetch and SSE stay same-origin, so injected code cannot POST data out');
  assert.deepEqual(csp.get('object-src'), ["'none'"]);
  assert.deepEqual(csp.get('base-uri'), ["'none'"]);
  assert.deepEqual(csp.get('frame-ancestors'), ["'none'"]);
  assert.deepEqual(csp.get('form-action'), ["'self'"]);
  assert.deepEqual(csp.get('worker-src'), ["'self'"]);
  assert.ok(csp.get('style-src')?.includes("'unsafe-inline'"), 'BlockNote/Mantine inject <style> tags');
  assert.ok(!csp.get('style-src')?.some((token) => /^https?:|\*/.test(token)));
  assert.ok(csp.get('font-src')?.includes("'self'"), 'KaTeX fonts are served from /assets');
  assert.deepEqual(csp.get('media-src')?.filter((token) => /^https?:|\*/.test(token)), [], 'media is a request channel too');
});

test('S9: framing, sniffing, referrer and transport headers are set, without the settings that would break the app', () => {
  const all = rules.get('/*')!;
  assert.equal(all.get('x-frame-options'), 'DENY');
  assert.equal(all.get('x-content-type-options'), 'nosniff');
  assert.match(all.get('strict-transport-security') ?? '', /max-age=\d{7,}/);
  assert.ok(!/includeSubDomains|preload/i.test(all.get('strict-transport-security') ?? ''), 'HSTS must not reach sibling subdomains');
  // `no-referrer` makes browsers send `Origin: null` on same-origin POSTs, which the API's CSRF check rejects.
  assert.equal(all.get('referrer-policy'), 'same-origin');
  assert.match(all.get('permissions-policy') ?? '', /camera=\(\)/);
});

test('the existing cache rules survive and the new boot script is never cached stale', () => {
  for (const route of ['/', '/index.html', '/sw.js', '/pwa-update-policy.js', '/theme-boot.js', '/manifest.webmanifest']) {
    assert.match(rules.get(route)?.get('cache-control') ?? '', /no-store/, route);
  }
  assert.match(rules.get('/assets/*')?.get('cache-control') ?? '', /immutable/);
});

test('index.html has no inline script or handler, so the CSP needs no script hash or nonce', () => {
  const html = read('index.html');
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length >= 2);
  for (const [, attributes, body] of scripts) {
    assert.match(attributes, /\bsrc="/, 'every script loads from a file');
    assert.equal(body.trim(), '');
  }
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'no inline event handler attributes');
  assert.ok(html.includes('<script src="/theme-boot.js"></script>'));
  assert.ok(existsSync(path.join(root, 'public/theme-boot.js')));
  assert.match(read('public/theme-boot.js'), /notion_pwa_theme/);
});

async function loadConfig() {
  const module = await import('../../vite.config');
  const factory = module.default as unknown as (env: { command: string; mode: string }) => Record<string, any>;
  return factory({ command: 'build', mode: 'production' });
}

test('Finding 9: icons that can never be served from the precache are not precached; icons that can, are', async () => {
  const config = await loadConfig();
  const pwa = config.plugins.flat().find((plugin: { name?: string }) => plugin?.name === 'vite-plugin-pwa');
  assert.ok(pwa, 'the PWA plugin is configured');
  const source = read('vite.config.ts');
  const ignored = [...(/globIgnores:\s*\[([\s\S]*?)\]/.exec(source)?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const files = readdirSync(path.join(root, 'public')).filter((name) => /\.(png|svg|ico)$/.test(name));
  assert.ok(files.length > 0);
  const referenced = (name: string) => {
    // Workbox ignores only utm_*/fbclid parameters, so a `?v=` request never matches the precache entry.
    const plain = new RegExp(`['"\`(]/${name.replace('.', '\\.')}(?!\\?)['"\`)]`);
    const sources = ['index.html', 'vite.config.ts', ...walk(path.join(root, 'src')).map((file) => path.relative(root, file))];
    return sources.some((file) => file !== 'vite.config.ts' && plain.test(read(file)));
  };
  for (const name of files) {
    if (referenced(name)) assert.ok(!ignored.includes(name), `${name} is requested without ?v= and must stay precached`);
    else assert.ok(ignored.includes(name), `${name} is never requested without ?v= and only wastes install bytes`);
  }
  assert.ok(files.includes('pwa-192x192.png') && referenced('pwa-192x192.png'));
});

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : /\.(tsx?|css)$/.test(name) ? [full] : [];
  });
}

test('Finding 10: vendor code gets its own chunks, and the helper every dynamic import needs cannot drag the editor into first paint', async () => {
  const config = await loadConfig();
  const groups = config.build.rolldownOptions.output.codeSplitting.groups as { name: string; test: RegExp }[];
  const owner = (id: string) => groups.find((group) => group.test.test(id))?.name;
  assert.equal(owner('\0vite/preload-helper.js'), 'vendor-react', 'was placed in the 1 MB editor chunk, which the entry then loaded eagerly');
  assert.equal(owner('C:/app/node_modules/react-dom/cjs/react-dom-client.production.js'), 'vendor-react');
  assert.equal(owner('C:/app/node_modules/motion-dom/dist/es/index.mjs'), 'vendor-motion');
  assert.equal(owner('C:/app/node_modules/react-markdown/lib/index.js'), 'vendor-markdown');
  assert.equal(owner('C:/app/node_modules/katex/dist/katex.mjs'), 'vendor-katex');
  assert.equal(owner('C:/app/node_modules/highlight.js/lib/core.js'), 'vendor-hljs');
  assert.equal(owner('C:/app/node_modules/@mantine/core/esm/index.mjs'), 'vendor-editor');
  assert.equal(owner('C:/app/node_modules/@blocknote/core/dist/blocks-BUX9dXi9.js'), 'vendor-editor');
  for (const locale of ['ar', 'de', 'zh', 'zh-hant', 'en']) {
    assert.equal(owner(`C:/app/node_modules/@blocknote/core/dist/${locale}-DPJDxCQI.js`), undefined, `${locale} locale stays a lazy chunk the precache can skip`);
  }
  assert.equal(owner('C:/app/node_modules/@blocknote/core/dist/emoji-data.js'), undefined);
  assert.equal(owner('C:/app/src/App.tsx'), undefined);
});

test('Finding 12: every katex import resolves to the one root copy whose CSS the page loads', async () => {
  const config = await loadConfig();
  const aliases = config.resolve.alias as { find: RegExp | string; replacement: string }[];
  const resolve = (specifier: string) => {
    const alias = aliases.find((entry) => (entry.find instanceof RegExp ? entry.find.test(specifier) : specifier === entry.find || specifier.startsWith(entry.find + '/')));
    return alias && (alias.find instanceof RegExp ? specifier.replace(alias.find, alias.replacement) : specifier.replace(alias.find, alias.replacement));
  };
  const js = resolve('katex')!;
  const css = resolve('katex/dist/katex.min.css')!;
  assert.ok(existsSync(js), js);
  assert.ok(existsSync(css), css);
  assert.ok(js.startsWith(path.join(root, 'node_modules', 'katex')));
  assert.equal(resolve('@/src/App'), root + '/src/App', 'the "@" alias still points at the project root');
  assert.equal(resolve('react'), undefined);
});
