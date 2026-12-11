#!/usr/bin/env node
/**
 * Provisions the pinned headless Android CLI toolchain into .cache/android-toolchain/.
 *
 * Nothing is committed to Git. Every downloaded artifact is checked against byte size AND
 * SHA-256 in scripts/toolchain-lock.json before atomic rename. Standard JAVA_HOME / ANDROID_HOME
 * installations are detected too; --verify checks what is already installed without downloading.
 *
 * Usage:
 *   node scripts/fetch-android-toolchain.mjs [--force] [--verify] [--offline]
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import {
  cacheDir, describeToolchain, isFile, readLock, REPO_ROOT, resolveToolchain, run, sha256File, verifyEcjJar, which,
} from './toolchain.mjs';

const args = new Set(process.argv.slice(2));
const force = args.has('--force');
const verifyOnly = args.has('--verify');
const offline = args.has('--offline') || process.env.CBP_OFFLINE === '1';
const lock = readLock();
const art = lock.artifacts;
const cache = cacheDir();
const dlDir = path.join(cache, 'downloads');

fs.mkdirSync(dlDir, { recursive: true });

function log(msg) { process.stdout.write(`[toolchain] ${msg}\n`); }

async function downloadVerified(url, dest, expected, { headers = {} } = {}) {
  if (!force && isFile(dest)) {
    const st = fs.statSync(dest);
    if ((!expected.size || st.size === expected.size) && sha256File(dest) === expected.sha256) {
      log(`verified existing ${path.basename(dest)} (${st.size.toLocaleString()} B)`);
      return dest;
    }
  }
  if (offline) throw new Error(`Offline mode: ${dest} missing or hash mismatch`);
  log(`downloading ${url}`);
  const res = await fetch(url, { headers: { 'User-Agent': 'city-builder-pro-toolchain/0.1', ...headers }, redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} fetching ${url} — set ANDROID_HOME/JAVA_HOME or pre-seed CBP_TOOLCHAIN_DIR`);
  }
  const tmp = `${dest}.part-${process.pid}`;
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  // Hash while streaming to disk.
  await new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp);
    Readable.fromWeb(res.body)
      .on('data', (chunk) => { bytes += chunk.length; hash.update(chunk); })
      .on('error', reject)
      .pipe(out)
      .on('error', reject)
      .on('finish', resolve);
  });
  const digest = hash.digest('hex');
  if (expected.size && bytes !== expected.size) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`Size mismatch for ${path.basename(dest)}: got ${bytes}, expected ${expected.size}`);
  }
  if (digest !== expected.sha256) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`SHA-256 mismatch for ${path.basename(dest)}: got ${digest}, expected ${expected.sha256}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(tmp, dest);
  log(`verified ${path.basename(dest)} (${bytes.toLocaleString()} B, sha256 ${digest.slice(0, 16)}…)`);
  return dest;
}

async function ensureJre() {
  if (verifyOnly) return;
  const existingJava = process.env.CBP_JAVA || (process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, 'bin', 'java')) || which('java');
  const cachedJava = path.join(cache, art.jre17.javaRelative);
  if (!force && isFile(cachedJava)) {
    log(`JRE already extracted: ${cachedJava}`);
    return;
  }
  if (!force && existingJava && process.env.CBP_FETCH_JRE !== '1') {
    log(`Using system Java (${existingJava}); set CBP_FETCH_JRE=1 to also fetch pinned JRE 17`);
    return;
  }
  if (process.platform !== art.jre17.platform.split('-')[0] || process.arch !== 'x64') {
    log(`Pinned wheel is linux-x64 only; on ${process.platform}-${process.arch} install JDK 17+ and set JAVA_HOME`);
    return;
  }
  const wheelPath = path.join(dlDir, art.jre17.filename);
  await downloadVerified(art.jre17.wheel, wheelPath, art.jre17);
  const py = which('python3') || which('python');
  if (!py) throw new Error('python3 is required to unpack the jdk4py wheel');
  const extractDir = path.join(cache, 'py');
  const tmpExtract = `${extractDir}.tmp-${process.pid}`;
  fs.rmSync(tmpExtract, { recursive: true, force: true });
  fs.mkdirSync(tmpExtract, { recursive: true });
  run(py, ['-m', 'zipfile', '-e', wheelPath, tmpExtract]);
  const javaBin = path.join(tmpExtract, 'jdk4py', 'java-runtime', 'bin');
  for (const f of fs.readdirSync(javaBin)) {
    const p = path.join(javaBin, f);
    if (fs.statSync(p).isFile()) fs.chmodSync(p, 0o755);
  }
  run(path.join(javaBin, 'java'), ['-version']);
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.renameSync(tmpExtract, extractDir);
  log(`JRE ready: ${path.join(extractDir, 'jdk4py', 'java-runtime')}`);
}

async function ensureJarsAndAapt() {
  if (verifyOnly) return;
  const androidDest = path.join(cache, art.androidJar.path);
  await downloadVerified(art.androidJar.githubApi, androidDest, art.androidJar, {
    Accept: 'application/vnd.github.raw',
  });

  const dxDest = path.join(cache, art.dxJar.path);
  await downloadVerified(art.dxJar.githubApi, dxDest, art.dxJar, { Accept: 'application/vnd.github.raw' });

  // ECJ: keep an already-working ecj.jar (e.g. 3.8.2), otherwise fetch pinned 3.6.2 fallback.
  const javaBin = isFile(path.join(cache, art.jre17.javaRelative))
    ? path.join(cache, art.jre17.javaRelative)
    : (which('java') || (process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'java') : null));
  if (!javaBin) throw new Error('No Java runtime available to validate ECJ');
  const primaryEcj = path.join(cache, 'ecj.jar');
  if (!force && verifyEcjJar(javaBin, primaryEcj).ok) {
    log(`ECJ already working: ${primaryEcj}`);
  } else {
    const fallbackDest = path.join(cache, art.ecjFallback.path);
    await downloadVerified(art.ecjFallback.githubApi, fallbackDest, art.ecjFallback, {
      Accept: 'application/vnd.github.raw',
    });
    const v = verifyEcjJar(javaBin, fallbackDest);
    if (!v.ok) throw new Error(`ECJ validation failed: ${v.reason}`);
    log(`ECJ ready: ${v.version}`);
  }

  if (process.platform === 'linux' && process.arch === 'x64') {
    const tgz = path.join(dlDir, 'aaptjs3-2.0.2.tgz');
    await downloadVerified(art.aapt2.tarball, tgz, { size: null, sha256: art.aapt2.tgzSha256 });
    const aaptRoot = path.join(cache, 'npm', 'aapt');
    const aaptBin = path.join(aaptRoot, art.aapt2.entry);
    const aaptOk = isFile(aaptBin)
      && fs.statSync(aaptBin).size === art.aapt2.size
      && sha256File(aaptBin) === art.aapt2.sha256;
    if (force || !aaptOk) {
      const tmpRoot = `${aaptRoot}.tmp-${process.pid}`;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      fs.mkdirSync(tmpRoot, { recursive: true });
      run('tar', ['-xzf', tgz, '-C', tmpRoot, art.aapt2.entry]);
      const extracted = path.join(tmpRoot, art.aapt2.entry);
      fs.chmodSync(extracted, 0o755);
      const digest = sha256File(extracted);
      if (fs.statSync(extracted).size !== art.aapt2.size || digest !== art.aapt2.sha256) {
        throw new Error(`Extracted aapt2 failed size/sha256 verification (${digest})`);
      }
      fs.rmSync(aaptRoot, { recursive: true, force: true });
      fs.renameSync(tmpRoot, aaptRoot);
    }
    log(`aapt2 verified: ${aaptBin}`);
  } else {
    log(`Install Android build-tools aapt2 for ${process.platform}-${process.arch} or set CBP_AAPT2`);
  }

  if (art.apksignerJar) {
    const tgz = path.join(dlDir, 'apktool-node-0.3.4.tgz');
    await downloadVerified(art.apksignerJar.tarball, tgz, { size: null, sha256: art.apksignerJar.tgzSha256 });
    const dest = path.join(cache, art.apksignerJar.path);
    const ok = isFile(dest) && fs.statSync(dest).size === art.apksignerJar.size && sha256File(dest) === art.apksignerJar.sha256;
    if (force || !ok) {
      const tmpRoot = fs.mkdtempSync(path.join(dlDir, 'apksigner-'));
      run('tar', ['-xzf', tgz, '-C', tmpRoot, art.apksignerJar.entry]);
      const extracted = path.join(tmpRoot, art.apksignerJar.entry);
      const digest = sha256File(extracted);
      if (fs.statSync(extracted).size !== art.apksignerJar.size || digest !== art.apksignerJar.sha256) {
        throw new Error(`Extracted apksigner.jar failed size/sha256 verification (${digest})`);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(extracted, dest);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
    log(`Official apksigner.jar verified: ${dest}`);
  }
}

async function main() {
  if (!verifyOnly) {
    await ensureJre();
    await ensureJarsAndAapt();
  }
  const t = resolveToolchain({ requireAll: true });
  const summary = describeToolchain(t);
  if (!verifyOnly) {
    fs.writeFileSync(
      path.join(cache, 'toolchain-state.json'),
      `${JSON.stringify({ verifiedAt: new Date().toISOString(), lock: path.relative(REPO_ROOT, path.join(REPO_ROOT, 'scripts/toolchain-lock.json')), ...summary }, null, 2)}\n`,
    );
  }
  log('Resolved toolchain:');
  for (const [k, v] of Object.entries(summary)) {
    if (v && (!Array.isArray(v) || v.length > 0)) log(`  ${k}: ${Array.isArray(v) ? v.join('; ') : v}`);
  }
}

main().catch((err) => {
  process.stderr.write(`[toolchain] ERROR: ${err.message}\n`);
  process.exitCode = 1;
});
