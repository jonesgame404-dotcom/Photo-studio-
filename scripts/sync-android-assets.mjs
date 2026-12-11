#!/usr/bin/env node
/**
 * Stages the production Vite build (dist/) into android/app/build/assets/www/ for APK packaging.
 *
 * - Refuses dev/unbuilt HTML (Vite client, /src/main.ts, localhost, absolute /assets URLs).
 * - Verifies every local src/href in index.html resolves to a real file.
 * - Replaces stale staging atomically and writes a SHA-256 asset manifest next to www/.
 *
 * Usage: node scripts/sync-android-assets.mjs [--dist dist] [--gradle]
 */
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT, sha256File } from './toolchain.mjs';

function walk(dir, base = dir) {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) out.push(...walk(full, base));
    else if (st.isFile()) out.push({ abs: full, rel: path.relative(base, full).split(path.sep).join('/'), bytes: st.size });
  }
  return out;
}

export function syncAndroidAssets({ distDir = path.join(REPO_ROOT, 'dist'), gradle = false, includeSourcemaps = false } = {}) {
  const indexPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexPath)) {
    throw new Error(`Missing ${indexPath}. Run "npm run build" first (or "npm run android:assets").`);
  }
  const html = fs.readFileSync(indexPath, 'utf8');
  if (/(@vite\/client|\/src\/main\.ts|https?:\/\/(localhost|127\.0\.0\.1))/i.test(html)) {
    throw new Error('dist/index.html looks like a dev-server page; run `npx vite build` to produce production assets.');
  }
  const refs = [...html.matchAll(/(?:src|href)=["']([^"']+)["']/g)]
    .map((m) => m[1])
    .filter((u) => !u.startsWith('data:') && !u.startsWith('#'));
  for (const ref of refs) {
    if (ref.startsWith('/') || /^https?:/i.test(ref)) {
      throw new Error(`Non-relative asset URL in index.html: ${ref} (vite base must be './')`);
    }
    const rel = ref.replace(/^\.\//, '').split(/[?#]/)[0];
    if (!fs.existsSync(path.join(distDir, rel))) throw new Error(`index.html references missing file: ${rel}`);
  }
  if (!refs.some((r) => r.endsWith('.js')) || !refs.some((r) => r.endsWith('.css'))) {
    throw new Error('dist/index.html does not reference both a JS bundle and a CSS bundle');
  }

  const srcFiles = walk(distDir).filter((f) => includeSourcemaps || !f.rel.endsWith('.map'));
  const stageRoot = path.join(REPO_ROOT, 'android', 'app', 'build', 'assets');
  const wwwTmp = path.join(stageRoot, `.www.tmp-${process.pid}`);
  const www = path.join(stageRoot, 'www');
  fs.rmSync(wwwTmp, { recursive: true, force: true });
  fs.mkdirSync(wwwTmp, { recursive: true });

  const files = srcFiles.map((f) => {
    const dst = path.join(wwwTmp, f.rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(f.abs, dst);
    const srcHash = sha256File(f.abs);
    const dstHash = sha256File(dst);
    if (srcHash !== dstHash) throw new Error(`Copy hash mismatch for ${f.rel}`);
    return { path: f.rel, bytes: f.bytes, sha256: srcHash };
  });

  fs.rmSync(www, { recursive: true, force: true });
  fs.renameSync(wwwTmp, www);

  const manifest = {
    source: path.relative(REPO_ROOT, distDir).split(path.sep).join('/'),
    stagedAt: new Date().toISOString(),
    fileCount: files.length,
    totalBytes: files.reduce((a, f) => a + f.bytes, 0),
    indexSha256: files.find((f) => f.path === 'index.html')?.sha256,
    files,
  };
  fs.writeFileSync(path.join(path.dirname(stageRoot), 'asset-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  if (gradle) {
    const gradleWww = path.join(REPO_ROOT, 'android', 'app', 'src', 'main', 'assets', 'www');
    fs.rmSync(gradleWww, { recursive: true, force: true });
    fs.cpSync(www, gradleWww, { recursive: true });
  }
  return { www, manifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  try {
    const args = process.argv.slice(2);
    const dIdx = args.indexOf('--dist');
    const { www, manifest } = syncAndroidAssets({
      distDir: dIdx >= 0 ? path.resolve(args[dIdx + 1]) : undefined,
      gradle: args.includes('--gradle'),
    });
    process.stdout.write(
      `[android-assets] staged ${manifest.fileCount} files (${(manifest.totalBytes / 1048576).toFixed(2)} MiB) -> ${path.relative(REPO_ROOT, www)}\n` +
      `[android-assets] index.html sha256=${manifest.indexSha256}\n`,
    );
  } catch (err) {
    process.stderr.write(`[android-assets] ERROR: ${err.message}\n`);
    process.exitCode = 1;
  }
}
