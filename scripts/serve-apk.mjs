#!/usr/bin/env node
/**
 * Serves dist-apk/ over HTTP with correct Android package headers.
 * Usage: node scripts/serve-apk.mjs [--port 4180] [--dir dist-apk]
 * Binds 0.0.0.0 so it works on LAN (phone install) and behind preview proxies.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { REPO_ROOT } from './toolchain.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const port = Number(opt('--port', process.env.PORT || '4180'));
const dir = path.resolve(REPO_ROOT, opt('--dir', 'dist-apk'));

const MIME = {
  '.apk': 'application/vnd.android.package-archive',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.sha256': 'text/plain; charset=utf-8',
};

const server = http.createServer((req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname === '/' || url.pathname === '/index.html') {
    const apks = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.apk')).sort() : [];
    const rows = apks.map((f) => {
      const buf = fs.readFileSync(path.join(dir, f));
      const sha = crypto.createHash('sha256').update(buf).digest('hex');
      const report = f.replace(/\.apk$/, '.verify.json');
      const reportLink = fs.existsSync(path.join(dir, report)) ? ` · <a href="/${encodeURIComponent(report)}">verification report</a>` : '';
      return `<section class="card">
        <h2>${f}</h2>
        <p>${(buf.length / 1048576).toFixed(2)} MiB · Android 7.0+ (minSdk 24, targetSdk 34) · offline core + optional online Asset Studio (INTERNET), no broad storage permission</p>
        <p><a class="btn" href="/${encodeURIComponent(f)}" download>Download APK</a>${reportLink}</p>
        <code>SHA-256 ${sha}</code>
        <p class="note">Debug-signed build: Android will ask you to allow installs from your browser/file manager and Play Protect may warn about an unrecognized developer.</p>
      </section>`;
    }).join('');
    const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>CITY BUILDER PRO — APK download</title>
<style>body{font:15px/1.5 system-ui,sans-serif;background:#0b1220;color:#e5eefb;max-width:720px;margin:40px auto;padding:0 18px}
.card{background:#111c2e;border:1px solid #26374f;border-radius:14px;padding:20px 22px;margin:16px 0}
a{color:#7cc4ff}.btn{display:inline-block;background:#1f6feb;color:#fff;text-decoration:none;padding:10px 18px;border-radius:9px;font-weight:600}
code{display:block;margin-top:12px;font-size:12px;word-break:break-all;color:#9fb3c8}.note{font-size:12.5px;color:#9fb3c8}</style>
<h1>CITY BUILDER PRO</h1><p>Android package downloads</p>${rows || '<p>No APK found in <code>dist-apk/</code>. Run <code>npm run android:apk</code> first.</p>'}</html>`;
    res.writeHead(200, { 'Content-Type': MIME['.html'] });
    res.end(html);
    return;
  }

  const name = path.basename(decodeURIComponent(url.pathname));
  const file = path.join(dir, name);
  if (!file.startsWith(dir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const stat = fs.statSync(file);
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(name)] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${name.replace(/"/g, '')}"`,
  });
  if (req.method === 'HEAD') res.end();
  else fs.createReadStream(file).pipe(res);
});

server.listen(port, '0.0.0.0', () => {
  process.stdout.write(`[apk-server] Serving ${dir} at http://0.0.0.0:${port}/\n`);
});
