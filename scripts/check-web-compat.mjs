#!/usr/bin/env node
/**
 * Fails the production build if dist/ cannot boot in an older Android System WebView.
 * - Every emitted JS chunk must PARSE as ECMAScript 2017 modules (Chrome/WebView 61+ syntax).
 * - No post-2017 runtime builtins that we have not polyfilled may be referenced.
 * - index.html must retain the ES5 boot guard (visible diagnostics instead of a dead splash).
 */
import fs from 'node:fs';
import path from 'node:path';
import * as acorn from 'acorn';
import { REPO_ROOT } from './toolchain.mjs';

const dist = path.join(REPO_ROOT, 'dist');
const htmlPath = path.join(dist, 'index.html');
if (!fs.existsSync(htmlPath)) {
  process.stderr.write('[compat] dist/index.html missing — run vite build first.\n');
  process.exit(1);
}
const html = fs.readFileSync(htmlPath, 'utf8');
const errors = [];
for (const marker of ['__cbpBootError', '__cbpBootDone', 'noModule']) {
  if (!html.includes(marker)) errors.push(`index.html lost its ES5 boot guard marker: ${marker}`);
}

const jsFiles = fs.readdirSync(path.join(dist, 'assets')).filter((f) => f.endsWith('.js')).sort();
if (jsFiles.length === 0) errors.push('No JS chunks found in dist/assets');

// Runtime builtins missing from older WebViews (Three's Ray.at/Box3.at are methods, not Array.at,
// so Array.prototype.at is detected via our own source rather than a blanket `.at(` ban).
const banned = [
  [/\bstructuredClone\s*\(/, 'structuredClone() (Chrome 98+)'],
  [/\bObject\.hasOwn\s*\(/, 'Object.hasOwn() (Chrome 93+)'],
  [/\bPromise\.withResolvers\b/, 'Promise.withResolvers (Chrome 119+)'],
  [/\bAbortSignal\.timeout\b/, 'AbortSignal.timeout (Chrome 103+)'],
  [/\.findLast\s*\(/, 'Array.findLast (Chrome 97+)'],
  [/\.toSorted\s*\(/, 'Array.toSorted (Chrome 110+)'],
];

for (const f of jsFiles) {
  const code = fs.readFileSync(path.join(dist, 'assets', f), 'utf8');
  try {
    acorn.parse(code, { ecmaVersion: 2017, sourceType: 'module', allowHashBang: true });
  } catch (e) {
    errors.push(`${f}: not ES2017-parseable -> ${e.message}`);
  }
  for (const [re, label] of banned) {
    if (re.test(code)) errors.push(`${f}: uses unsupported runtime builtin ${label}`);
  }
}

// Shim-gated globals: allowed only when the ES5 prelude in index.html installs them.
const shimmed = [
  [/\bglobalThis\b/, 'globalThis', 'window.globalThis = window'],
  [/\bObject\.fromEntries\s*\(/, 'Object.fromEntries()', 'Object.fromEntries = function'],
];
for (const [re, label, marker] of shimmed) {
  if (!html.includes(marker)) {
    for (const f of jsFiles) {
      const code = fs.readFileSync(path.join(dist, 'assets', f), 'utf8');
      if (re.test(code)) errors.push(`${f}: uses ${label} but index.html is missing its ES5 shim (${marker})`);
    }
  }
}

if (errors.length) {
  process.stderr.write(`[compat] FAIL\n${errors.map((e) => `  - ${e}`).join('\n')}\n`);
  process.exit(1);
}
process.stdout.write(`[compat] PASS: ${jsFiles.length} chunk(s) parse as ES2017 modules (Android WebView 61+) and boot guard is present.\n`);
