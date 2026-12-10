/**
 * Enforces docs/VIEWPORT.md. These are the mechanisms that kept regressing with UI rewrites; a violation
 * fails with the file and line, so a new component can't quietly reintroduce one.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const root = join(import.meta.dirname, '..', '..');
const sourceFiles = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return sourceFiles(path);
  // Tests and their DOM shims (editorTestDom.ts, chatTestDom.ts) stub the window; they are not UI.
  return /\.(tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name) && !/TestDom\.ts$/.test(name) ? [path] : [];
});
// Paths are compared with '/' on every OS (the allow-lists below are written that way).
const files = sourceFiles(join(root, 'src')).map((path) => ({ path: relative(root, path).split(sep).join('/'), lines: readFileSync(path, 'utf8').split('\n') }));
const OWNERS = new Set(['src/lib/viewport.ts', 'src/index.css']);
const DIAGNOSTICS = new Set(['src/lib/uiDiagnostics.ts', 'src/lib/performanceDiagnostics.ts']);

function violations(pattern: RegExp, allow: (path: string, line: string) => boolean) {
  const found: string[] = [];
  for (const file of files) {
    file.lines.forEach((line, index) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (pattern.test(line) && !allow(file.path, line)) found.push(`${file.path}:${index + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
  return found;
}

test('V1: only the token layer reads env(safe-area-inset-*)', () => {
  assert.deepEqual(violations(/env\(safe-area-inset/, (path) => OWNERS.has(path)), []);
});

test('V2: components size by --app-height / --viewport-height, never by viewport-height units', () => {
  assert.deepEqual(violations(/\b\d+(\.\d+)?(vh|dvh|svh|lvh)\b/, (path) => OWNERS.has(path)), []);
});

test('V3: only viewport.ts reads the visual viewport or the window height', () => {
  assert.deepEqual(violations(/visualViewport|innerHeight/, (path) => OWNERS.has(path) || DIAGNOSTICS.has(path)), []);
});

test('V4: fixed positioning in components is explicit and justified', () => {
  const unmarked: string[] = [];
  for (const file of files.filter((f) => f.path.endsWith('.tsx'))) {
    file.lines.forEach((line, index) => {
      const fixed = /className=["`{][^"`}]*\bfixed\b/.test(line) || /position:\s*['"]fixed['"]/.test(line);
      if (!fixed) return;
      const context = file.lines.slice(Math.max(0, index - 4), index + 1).join('\n');
      if (!/data-layout-fixed=/.test(context)) unmarked.push(`${file.path}:${index + 1}`);
    });
  }
  assert.deepEqual(unmarked, []);
});

test('N1: only App.tsx writes browser history', () => {
  assert.deepEqual(violations(/history\.(pushState|replaceState|back|go)\(/, (path) => path === 'src/App.tsx'), []);
});

test('the keyboard hides the tab bar in CSS, not by unmounting it in React', () => {
  const app = readFileSync(join(root, 'src/App.tsx'), 'utf8');
  const css = readFileSync(join(root, 'src/index.css'), 'utf8');
  assert.doesNotMatch(app, /isKeyboardOpen\s*&&|!isKeyboardOpen/);
  assert.match(css, /:root\[data-keyboard-open\] \.claude-tabbar\s*\{\s*display:\s*none/);
});
