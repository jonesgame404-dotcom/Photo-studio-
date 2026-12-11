import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const LOCK_PATH = path.join(REPO_ROOT, 'scripts', 'toolchain-lock.json');

export function readLock() {
  return JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
}

export function cacheDir() {
  return path.resolve(process.env.CBP_TOOLCHAIN_DIR || path.join(REPO_ROOT, '.cache', 'android-toolchain'));
}

export function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

export function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

export function sha256File(p) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(p));
  return h.digest('hex');
}

export function which(bin) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const first = r.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
  return first || null;
}

function versionSortDesc(a, b) {
  const pa = a.split(/[._-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : -1));
  const pb = b.split(/[._-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : -1));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d !== 0) return d;
  }
  return b.localeCompare(a);
}

function sdkRoots() {
  return [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT].filter(Boolean);
}

function findSdkFile(subdir, relFile) {
  const candidates = [];
  for (const sdk of sdkRoots()) {
    const dir = path.join(sdk, subdir);
    if (!isDir(dir)) continue;
    const versions = fs.readdirSync(dir).sort(versionSortDesc);
    for (const v of versions) {
      const p = path.join(dir, v, relFile);
      if (isFile(p)) candidates.push({ path: p, source: `${subdir}/${v}` });
    }
  }
  return candidates[0] || null;
}

function findPlatformAndroidJar(minApi = 34) {
  const hits = [];
  for (const sdk of sdkRoots()) {
    const dir = path.join(sdk, 'platforms');
    if (!isDir(dir)) continue;
    const entries = fs.readdirSync(dir)
      .filter((n) => /^android-(\d+)$/.test(n))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const e of entries) {
      const api = Number(e.split('-')[1]);
      const p = path.join(dir, e, 'android.jar');
      if (api >= minApi && isFile(p)) return { path: p, source: `platforms/${e}`, api };
      if (isFile(p)) hits.push({ path: p, source: `platforms/${e} (below compileSdk ${minApi})`, api });
    }
  }
  return hits[0] || null;
}

export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd || REPO_ROOT,
    env: opts.env || process.env,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: opts.stdio || 'pipe',
    ...opts,
  });
  if (r.error) throw new Error(`${cmd}: ${r.error.message}`);
  if (r.status !== 0) {
    const tail = `${r.stdout || ''}\n${r.stderr || ''}`.trim().split('\n').slice(-30).join('\n');
    throw new Error(`Command failed (${r.status}): ${cmd} ${args.join(' ')}\n${tail}`);
  }
  return r;
}

function verifyCached(filePath, expected, label) {
  if (!isFile(filePath)) return { ok: false, reason: 'missing' };
  const st = fs.statSync(filePath);
  if (expected?.size && st.size !== expected.size) {
    return { ok: false, reason: `size ${st.size} != ${expected.size}` };
  }
  if (expected?.sha256) {
    const digest = sha256File(filePath);
    if (digest !== expected.sha256) {
      return { ok: false, reason: `sha256 ${digest} != ${expected.sha256}` };
    }
  }
  return { ok: true, size: st.size, label };
}

export function verifyEcjJar(javaBin, jarPath) {
  if (!isFile(jarPath)) return { ok: false, reason: 'missing' };
  try {
    const r = run(javaBin, ['-cp', jarPath, 'org.eclipse.jdt.internal.compiler.batch.Main', '-version']);
    const out = `${r.stdout}${r.stderr}`.trim();
    return { ok: true, version: out.split('\n')[0], size: fs.statSync(jarPath).size, sha256: sha256File(jarPath) };
  } catch (err) {
    return { ok: false, reason: String(err.message).slice(0, 200) };
  }
}

/**
 * Resolution order for every tool:
 *   1. Explicit CBP_* environment override
 *   2. Standard JAVA_HOME / ANDROID_HOME / ANDROID_SDK_ROOT / PATH
 *   3. Checksum-verified .cache/android-toolchain (populated by fetch-android-toolchain.mjs)
 */
export function resolveToolchain({ requireAll = true } = {}) {
  const lock = readLock();
  const art = lock.artifacts;
  const cache = cacheDir();
  const problems = [];
  const notes = [];
  const t = { cacheDir: cache, lock, provenance: {} };

  // Java runtime
  const cachedJava = path.join(cache, art.jre17.javaRelative);
  const javaCandidates = [
    process.env.CBP_JAVA && { path: process.env.CBP_JAVA, source: 'CBP_JAVA' },
    process.env.JAVA_HOME && { path: path.join(process.env.JAVA_HOME, 'bin', 'java'), source: 'JAVA_HOME' },
    isFile(cachedJava) && { path: cachedJava, source: 'cache:jdk4py-17.0.9.2' },
    which('java') && { path: which('java'), source: 'PATH' },
  ].filter(Boolean);
  for (const c of javaCandidates) {
    try {
      const r = spawnSync(c.path, ['-version'], { encoding: 'utf8' });
      if (r.status === 0) {
        t.java = c.path;
        t.javaVersion = `${r.stderr || ''}${r.stdout || ''}`.split('\n')[0].trim();
        t.provenance.java = c.source;
        break;
      }
    } catch { /* try next */ }
  }
  if (!t.java) problems.push('Java runtime not found (set JAVA_HOME / CBP_JAVA or run fetch-android-toolchain.mjs)');

  // keytool (optional if PEM key/cert supplied directly)
  const keytoolCandidates = [
    process.env.CBP_KEYTOOL,
    t.java ? path.join(path.dirname(t.java), 'keytool') : null,
    process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'keytool') : null,
    path.join(cache, art.jre17.keytoolRelative),
    which('keytool'),
  ].filter(Boolean);
  t.keytool = keytoolCandidates.find((p) => isFile(p)) || null;

  // android.jar (compileSdk 34+)
  const cachedAndroid = path.join(cache, art.androidJar.path);
  if (process.env.CBP_ANDROID_JAR) {
    t.androidJar = process.env.CBP_ANDROID_JAR;
    t.provenance.androidJar = 'CBP_ANDROID_JAR';
  } else {
    const sdkJar = findPlatformAndroidJar(lock.android.compileSdk);
    const cachedCheck = verifyCached(cachedAndroid, art.androidJar, 'cached android-34');
    if (sdkJar && !sdkJar.source.includes('below')) {
      t.androidJar = sdkJar.path;
      t.provenance.androidJar = sdkJar.source;
    } else if (cachedCheck.ok) {
      t.androidJar = cachedAndroid;
      t.provenance.androidJar = 'cache:Sable/android-platforms@b439048 (sha256 verified)';
    } else if (sdkJar) {
      t.androidJar = sdkJar.path;
      t.provenance.androidJar = sdkJar.source;
      notes.push(`Using ${sdkJar.source} because cached android-34 is ${cachedCheck.reason}`);
    } else if (isFile(cachedAndroid)) {
      problems.push(`Cached android.jar failed integrity check (${cachedCheck.reason}); re-run fetch-android-toolchain.mjs --force`);
    }
  }
  if (!t.androidJar) problems.push('android.jar (API 34) not found');

  // aapt2
  const aaptExe = process.platform === 'win32' ? 'aapt2.exe' : 'aapt2';
  const cachedAapt = path.join(cache, art.aapt2.relative);
  if (process.env.CBP_AAPT2) {
    t.aapt2 = process.env.CBP_AAPT2;
    t.provenance.aapt2 = 'CBP_AAPT2';
  } else {
    const sdkAapt = findSdkFile('build-tools', aaptExe);
    const check = process.platform === 'linux' && process.arch === 'x64'
      ? verifyCached(cachedAapt, art.aapt2, 'cached aapt2')
      : { ok: false, reason: 'non linux-x64' };
    if (sdkAapt) {
      t.aapt2 = sdkAapt.path;
      t.provenance.aapt2 = sdkAapt.source;
    } else if (check.ok) {
      t.aapt2 = cachedAapt;
      t.provenance.aapt2 = 'cache:aaptjs3@2.0.2 (sha256 verified)';
    } else if (isFile(cachedAapt) && check.reason.startsWith('sha256')) {
      problems.push(`Cached aapt2 failed sha256 (${check.reason}); re-run fetch-android-toolchain.mjs --force`);
    }
  }
  if (!t.aapt2) problems.push('aapt2 not found (build-tools or cache)');

  // Official Google apksigner (Build-Tools 34.0.0 jar preferred; CLI wrapper also accepted).
  if (art.apksignerJar) {
    const cachedSigner = path.join(cache, art.apksignerJar.path);
    const sdkSigner = findSdkFile('build-tools', path.join('lib', 'apksigner.jar'));
    if (process.env.CBP_APKSIGNER_JAR) {
      t.apksignerJar = path.resolve(process.env.CBP_APKSIGNER_JAR);
      t.provenance.apksigner = 'CBP_APKSIGNER_JAR';
    } else if (sdkSigner) {
      t.apksignerJar = sdkSigner.path;
      t.provenance.apksigner = `${sdkSigner.source}/lib/apksigner.jar`;
    } else {
      const chk = verifyCached(cachedSigner, art.apksignerJar, 'cached apksigner.jar');
      if (chk.ok) {
        t.apksignerJar = cachedSigner;
        t.provenance.apksigner = 'cache:google/apksigner.jar (Build-Tools 34.0.0, sha256 verified)';
      } else {
        notes.push(`Official apksigner.jar not cached (${chk.reason}); using built-in apk_sign_ts signer`);
      }
    }
  }
  t.apksigner = which('apksigner') || null;

  // DEXer: prefer build-tools d8, fall back to legacy dx + DxRunner.
  const d8Exe = process.platform === 'win32' ? 'd8.bat' : 'd8';
  const sdkD8 = findSdkFile('build-tools', d8Exe);
  const sdkD8Jar = findSdkFile('build-tools', path.join('lib', 'd8.jar'));
  const cachedDx = path.join(cache, art.dxJar.path);
  const dxCheck = verifyCached(cachedDx, art.dxJar, 'cached dx');
  if (process.env.CBP_DX_JAR) {
    t.dexer = { kind: 'dx', jar: process.env.CBP_DX_JAR };
    t.provenance.dexer = 'CBP_DX_JAR';
  } else if (sdkD8Jar && t.java) {
    t.dexer = { kind: 'd8-jar', jar: sdkD8Jar.path };
    t.provenance.dexer = `${sdkD8Jar.source}/lib/d8.jar`;
  } else if (sdkD8) {
    t.dexer = { kind: 'd8-bin', bin: sdkD8.path };
    t.provenance.dexer = sdkD8.source;
  } else if (dxCheck.ok) {
    t.dexer = { kind: 'dx', jar: cachedDx };
    t.provenance.dexer = 'cache:dx_ta.jar (sha256 verified)';
  } else {
    problems.push(`No DEX compiler: install Android build-tools (d8) or fetch dx_ta.jar (${dxCheck.reason})`);
  }

  // Java compiler: javac (JDK) or ECJ batch compiler.
  const javacCandidates = [
    process.env.CBP_JAVAC,
    process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'javac') : null,
    t.java ? path.join(path.dirname(t.java), 'javac') : null,
    which('javac'),
  ].filter(Boolean);
  t.javac = javacCandidates.find((p) => isFile(p) && p !== t.java) || null;
  if (t.javac) t.provenance.compiler = t.javac;

  const ecjCandidates = [
    process.env.CBP_ECJ_JAR && path.resolve(process.env.CBP_ECJ_JAR),
    path.join(cache, 'ecj.jar'),
    path.join(cache, art.ecjFallback.path),
  ].filter(Boolean);
  t.ecj = null;
  if (t.java) {
    const knownHashes = new Set([art.ecjFallback.sha256, '78510251c3583ee6faeea2f267332a39d5a874631a160d857dde26e169eb0a08']);
    for (const jar of [...new Set(ecjCandidates)]) {
      const v = verifyEcjJar(t.java, jar);
      if (v.ok) {
        t.ecj = { jar, version: v.version, sha256: v.sha256, pinned: knownHashes.has(v.sha256) };
        if (!t.javac) t.provenance.compiler = `ECJ (${v.version.match(/[\d.]+,\s*[\d.]+/)?.[0] || 'batch'})`;
        break;
      }
    }
  }
  if (!t.javac && !t.ecj) problems.push('No Java compiler: install a JDK (javac) or fetch ECJ');

  // Optional external verifiers.
  t.apksigner = process.env.CBP_APKSIGNER || findSdkFile('build-tools', process.platform === 'win32' ? 'apksigner.bat' : 'apksigner')?.path || which('apksigner');
  t.zipalign = process.env.CBP_ZIPALIGN || findSdkFile('build-tools', process.platform === 'win32' ? 'zipalign.exe' : 'zipalign')?.path || which('zipalign');
  t.openssl = process.env.CBP_OPENSSL || which('openssl');
  t.python3 = process.env.CBP_PYTHON || which('python3') || which('python');

  t.problems = problems;
  t.notes = notes;
  if (requireAll && problems.length > 0) {
    throw new Error(
      `Android toolchain incomplete:\n  - ${problems.join('\n  - ')}\n\n` +
      `Run: node scripts/fetch-android-toolchain.mjs\n` +
      `Or set JAVA_HOME and ANDROID_HOME (API ${lock.android.compileSdk} + build-tools).`,
    );
  }
  return t;
}

export function describeToolchain(t) {
  return {
    java: t.java ? `${t.javaVersion} [${t.provenance.java}]` : null,
    androidJar: t.androidJar ? `${t.androidJar} [${t.provenance.androidJar}]` : null,
    aapt2: t.aapt2 ? `${t.aapt2} [${t.provenance.aapt2}]` : null,
    compiler: t.javac || (t.ecj ? `${t.ecj.jar} (${t.ecj.version})` : null),
    dexer: t.dexer ? `${t.dexer.kind} [${t.provenance.dexer}]` : null,
    apksigner: t.apksignerJar ? `${t.apksignerJar} [${t.provenance.apksigner}]` : (t.apksigner || null),
    zipalign: t.zipalign || null,
    problems: t.problems,
    notes: t.notes,
  };
}
