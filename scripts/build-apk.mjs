#!/usr/bin/env node
/**
 * Gradle-free, verified APK builder for City Builder Pro.
 *
 * Pipeline:
 *   1. Production web build (tsc + vite build) & asset staging (unless --skip-web-build)
 *   2. Compile MainActivity.java (ECJ -1.6 against android.jar, or javac + d8)
 *   3. DEX (legacy dx via DxRunner, or build-tools d8)
 *   4. aapt2 compile + link (API 34, minSdk 24, targetSdk 34)
 *   5. Deterministic STORED-aligned APK packing (scripts/apk-pack.py)
 *   6. v1 + v2 + v3 signing (apk_sign_ts) with debug key (persistent in .cache, never committed)
 *      or release PEM/PKCS#12 credentials supplied via environment
 *   7. Full verification (scripts/verify-apk.mjs): CRC/alignment/DEX/AXML/web parity/v1 digests/
 *      OpenSSL PKCS#7/AOSP v2+v3 RSA & content digests/aapt2 badging & permissions/(optional apksigner & androguard)
 *
 * Usage:
 *   npm run android:apk                       # debug APK + verify report in dist-apk/
 *   node scripts/build-apk.mjs --release      # requires CBP_PRIVATE_KEY_PEM + CBP_CERT_PEM (or CBP_PKCS12 + CBP_STORE_PASSWORD)
 *   node scripts/build-apk.mjs --skip-web-build --deep --out dist-apk/custom.apk
 *
 * Release signing environment (never write secrets into files or argv):
 *   CBP_PRIVATE_KEY_PEM   path to PKCS#8/PKCS#1 PEM private key (or inline PEM)
 *   CBP_CERT_PEM          path to X.509 PEM signer certificate (or inline PEM)
 *   — or —
 *   CBP_PKCS12            path to .p12/.pfx keystore
 *   CBP_STORE_PASSWORD    PKCS#12 password (passed to openssl via env:CBP_STORE_PASSWORD, never argv)
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { signApkAligned } from './sign-apk.mjs';
import { describeToolchain, REPO_ROOT, resolveToolchain, run, sha256File } from './toolchain.mjs';
import { syncAndroidAssets } from './sync-android-assets.mjs';
import { verifyApk } from './verify-apk.mjs';

function log(msg) { process.stdout.write(`[apk] ${msg}\n`); }

function parseArgs(argv) {
  const out = { mode: 'debug', skipWebBuild: false, deep: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--release') out.mode = 'release';
    else if (a === '--debug') out.mode = 'debug';
    else if (a === '--skip-web-build') out.skipWebBuild = true;
    else if (a === '--deep') out.deep = true;
    else if (a === '--out') out.out = path.resolve(argv[++i]);
    else if (a === '--help' || a === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}

function listJavaSources(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (name.endsWith('.java')) out.push(p);
    }
  };
  walk(dir);
  return out;
}

function listClassFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (name.endsWith('.class')) out.push(p);
    }
  };
  walk(dir);
  return out;
}

function readPemEnv(value, label) {
  if (!value) return null;
  if (value.includes('-----BEGIN')) return value;
  const p = path.resolve(value);
  if (!fs.existsSync(p)) throw new Error(`${label} file not found: ${p}`);
  return fs.readFileSync(p, 'utf8');
}

function ensureKeyAndCert(t, mode, workDir) {
  if (mode === 'release') {
    let keyPem = readPemEnv(process.env.CBP_PRIVATE_KEY_PEM, 'CBP_PRIVATE_KEY_PEM');
    let certPem = readPemEnv(process.env.CBP_CERT_PEM, 'CBP_CERT_PEM');
    if ((!keyPem || !certPem) && process.env.CBP_PKCS12) {
      if (!t.openssl) throw new Error('openssl is required to extract CBP_PKCS12');
      if (!process.env.CBP_STORE_PASSWORD) throw new Error('CBP_STORE_PASSWORD is required with CBP_PKCS12');
      const p12 = path.resolve(process.env.CBP_PKCS12);
      if (!fs.existsSync(p12)) throw new Error(`CBP_PKCS12 not found: ${p12}`);
      const tmpDir = fs.mkdtempSync(path.join(workDir, 'p12-'));
      fs.chmodSync(tmpDir, 0o700);
      const bundle = path.join(tmpDir, 'bundle.pem');
      run(t.openssl, [
        'pkcs12', '-in', p12, '-nodes', '-passin', 'env:CBP_STORE_PASSWORD', '-out', bundle,
      ]);
      const text = fs.readFileSync(bundle, 'utf8');
      const keyMatch = text.match(/-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA )?PRIVATE KEY-----/);
      const certMatch = text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
      if (!keyMatch || !certMatch) throw new Error('Could not extract private key + certificate from CBP_PKCS12');
      keyPem = keyPem || `${keyMatch[0]}\n`;
      certPem = certPem || `${certMatch[0]}\n`;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    if (!keyPem || !certPem) {
      throw new Error(
        'Release build requires CBP_PRIVATE_KEY_PEM + CBP_CERT_PEM (or CBP_PKCS12 + CBP_STORE_PASSWORD). ' +
        'Refusing to sign a --release APK with a debug key.',
      );
    }
    return { keyPem, certPem, kind: 'release', keyDir: null };
  }

  // Debug key: persists across builds in .cache so Android updates keep the same debug signer.
  const keyDir = path.join(t.cacheDir, 'keys');
  fs.mkdirSync(keyDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(keyDir, 'debug-key.pem');
  const certPath = path.join(keyDir, 'debug-cert.pem');
  if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
    // Preserve Turn-2 bootstrap debug identity if already generated at cache root.
    const legacyKey = path.join(t.cacheDir, 'debug-key.pem');
    const legacyCert = path.join(t.cacheDir, 'debug-cert.pem');
    if (fs.existsSync(legacyKey) && fs.existsSync(legacyCert)) {
      fs.copyFileSync(legacyKey, keyPath);
      fs.copyFileSync(legacyCert, certPath);
      fs.chmodSync(keyPath, 0o600);
      log('Reusing existing sandbox debug certificate');
    } else {
      if (!t.openssl) throw new Error('openssl is required to generate a local debug key (or set CBP_PRIVATE_KEY_PEM/CBP_CERT_PEM)');
      log('Generating persistent local debug RSA-2048 key (30-year self-signed cert, stored only in ignored .cache/)');
      run(t.openssl, [
        'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes',
        '-keyout', keyPath, '-out', certPath, '-days', '10950',
        '-subj', '/C=IN/O=CityBuilderPro/CN=City Builder Pro Debug',
      ], { stdio: 'pipe' });
      fs.chmodSync(keyPath, 0o600);
    }
  }
  return {
    keyPem: fs.readFileSync(keyPath, 'utf8'),
    certPem: fs.readFileSync(certPath, 'utf8'),
    kind: 'debug',
    keyDir: path.relative(REPO_ROOT, keyDir),
  };
}

function validateKeyPair(keyPem, certPem) {
  const priv = crypto.createPrivateKey(keyPem);
  if (priv.asymmetricKeyType !== 'rsa') throw new Error(`Unsupported key type ${priv.asymmetricKeyType}; RSA-2048+ required`);
  const bits = priv.asymmetricKeyDetails?.modulusLength || 0;
  if (bits < 2048) throw new Error(`RSA key too small: ${bits} bits (minimum 2048)`);
  const cert = new crypto.X509Certificate(certPem);
  if (!cert.checkPrivateKey(priv)) throw new Error('Private key does NOT match signer certificate');
  if (Date.parse(cert.validTo) <= Date.now() + 86400_000) throw new Error(`Signer certificate expired or expires <24h: ${cert.validTo}`);
  return { bits, certSha256: cert.fingerprint256.toLowerCase().replace(/:/g, ''), subject: cert.subject.replace(/\n/g, ' '), validTo: cert.validTo };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write('Usage: node scripts/build-apk.mjs [--debug|--release] [--skip-web-build] [--deep] [--out file.apk]\n');
    return;
  }

  const t = resolveToolchain({ requireAll: true });
  log(`Toolchain: java=${t.provenance.java}; android.jar=${t.provenance.androidJar}; aapt2=${t.provenance.aapt2}; dexer=${t.provenance.dexer}`);
  for (const n of t.notes) log(`note: ${n}`);

  if (!opts.skipWebBuild) {
    log('Building production web bundle (tsc --noEmit && vite build)…');
    run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], { stdio: 'inherit' });
  }
  const { www, manifest: assetManifest } = syncAndroidAssets();
  log(`Staged ${assetManifest.fileCount} web files (${(assetManifest.totalBytes / 1048576).toFixed(2)} MiB)`);

  const androidApp = path.join(REPO_ROOT, 'android', 'app');
  const workDir = path.join(androidApp, 'build', 'cli', opts.mode);
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.mkdirSync(workDir, { recursive: true });

  // 1. Compile Java sources against android.jar.
  const classesDir = path.join(workDir, 'classes');
  const runnerDir = path.join(workDir, 'runner-cls');
  fs.mkdirSync(classesDir, { recursive: true });
  const javaSources = listJavaSources(path.join(androidApp, 'src', 'main', 'java'));
  if (javaSources.length === 0) throw new Error('No Java sources under android/app/src/main/java');
  const sourcesArg = path.join(workDir, 'sources.txt');
  fs.writeFileSync(sourcesArg, javaSources.map((p) => `"${p}"`).join('\n') + '\n');

  let compilerInfo;
  if (t.ecj) {
    fs.mkdirSync(runnerDir, { recursive: true });
    const ecjArgs = (outDir, sources) => run(t.java, [
      '-cp', t.ecj.jar, 'org.eclipse.jdt.internal.compiler.batch.Main',
      '-1.6', '-nowarn', '-proc:none', '-encoding', 'UTF-8',
      '-bootclasspath', t.androidJar, '-d', outDir, ...sources,
    ]);
    ecjArgs(classesDir, [`@${sourcesArg}`]);
    if (t.dexer.kind === 'dx') {
      ecjArgs(runnerDir, [path.join(REPO_ROOT, 'scripts', 'DxRunner.java')]);
    }
    compilerInfo = `ECJ -1.6 (${t.ecj.version})`;
  } else if (t.javac && t.dexer.kind !== 'dx') {
    // d8 accepts Java 8 bytecode (v52); legacy dx does not.
    run(t.javac, [
      '-source', '8', '-target', '8', '-Xlint:-options', '-encoding', 'UTF-8',
      '-classpath', t.androidJar, '-d', classesDir, ...javaSources,
    ]);
    compilerInfo = `javac -source 8 -target 8 (${path.basename(t.javac)})`;
  } else {
    throw new Error('Legacy dx requires ECJ (Java 6/7 bytecode) or JDK <=11 javac; install d8 or run fetch-android-toolchain.mjs');
  }
  const classCount = listClassFiles(classesDir).length;
  log(`Compiled ${classCount} .class files with ${compilerInfo}`);

  // 2. DEX.
  const dexPath = path.join(workDir, 'classes.dex');
  if (t.dexer.kind === 'dx') {
    run(t.java, [
      '-cp', `${t.dexer.jar}${path.delimiter}${runnerDir}`,
      'DxRunner', `--output=${dexPath}`, classesDir,
    ]);
  } else {
    const dexOut = path.join(workDir, 'dex-out');
    fs.mkdirSync(dexOut, { recursive: true });
    const classFiles = listClassFiles(classesDir);
    const d8Args = ['--release', '--min-api', String(t.lock.android.minSdk), '--lib', t.androidJar, '--output', dexOut, ...classFiles];
    if (t.dexer.kind === 'd8-jar') run(t.java, ['-cp', t.dexer.jar, 'com.android.tools.r8.D8', ...d8Args]);
    else run(t.dexer.bin, d8Args);
    fs.copyFileSync(path.join(dexOut, 'classes.dex'), dexPath);
  }
  log(`DEX: ${fs.statSync(dexPath).size.toLocaleString()} B`);

  // 3. aapt2 compile + link.
  const resZip = path.join(workDir, 'res.zip');
  const linkedApk = path.join(workDir, 'linked.apk');
  run(t.aapt2, ['compile', '--dir', path.join(androidApp, 'src', 'main', 'res'), '-o', resZip]);
  run(t.aapt2, [
    'link',
    '-I', t.androidJar,
    '--manifest', path.join(androidApp, 'src', 'main', 'AndroidManifest.xml'),
    '--min-sdk-version', String(t.lock.android.minSdk),
    '--target-sdk-version', String(t.lock.android.targetSdk),
    '--version-code', String(t.lock.android.versionCode),
    '--version-name', t.lock.android.versionName,
    '-o', linkedApk,
    resZip,
  ]);
  log(`Linked resources + binary manifest (${fs.statSync(linkedApk).size.toLocaleString()} B)`);

  // 4. Deterministic aligned pack.
  if (!t.python3) throw new Error('python3 is required for scripts/apk-pack.py');
  const unsignedApk = path.join(workDir, 'unsigned.apk');
  run(t.python3, [path.join(REPO_ROOT, 'scripts', 'apk-pack.py'), linkedApk, unsignedApk, dexPath, path.dirname(www)], { stdio: 'inherit' });

  // 5. Sign v1 + v2 + v3.
  const signer = ensureKeyAndCert(t, opts.mode, workDir);
  const keyInfo = validateKeyPair(signer.keyPem, signer.certPem);
  log(`Signing (${signer.kind}) with RSA-${keyInfo.bits} cert sha256=${keyInfo.certSha256.slice(0, 16)}… subject="${keyInfo.subject}"`);
  let signedApk;
  let signatureSize;
  const digestAlgorithm = 'SHA-256';
  if (t.apksignerJar && t.java) {
    const signDir = fs.mkdtempSync(path.join(workDir, 'apksigner-'));
    fs.chmodSync(signDir, 0o700);
    const keyFile = path.join(signDir, 'signer-key.der');
    const certFile = path.join(signDir, 'signer-cert.pem');
    // apksigner reliably consumes unencrypted PKCS#8 DER for --key (PEM parsing is finicky).
    const keyDer = crypto.createPrivateKey(signer.keyPem).export({ type: 'pkcs8', format: 'der' });
    fs.writeFileSync(keyFile, keyDer, { mode: 0o600 });
    fs.writeFileSync(certFile, signer.certPem, { mode: 0o600 });
    const officialOut = path.join(workDir, 'signed-official.apk');
    run(t.java, [
      '-jar', t.apksignerJar, 'sign',
      '--key', keyFile, '--cert', certFile,
      '--v1-signing-enabled', 'true', '--v2-signing-enabled', 'true', '--v3-signing-enabled', 'true',
      '--min-sdk-version', String(t.lock.android.minSdk),
      '--out', officialOut, unsignedApk,
    ]);
    signedApk = fs.readFileSync(officialOut);
    signatureSize = signedApk.length - fs.statSync(unsignedApk).size;
    fs.rmSync(signDir, { recursive: true, force: true });
    log('Signed with official Google apksigner (v1 + v2 + v3, SHA-256)');
  } else {
    const r = await signApkAligned(fs.readFileSync(unsignedApk), signer.keyPem, signer.certPem, { digestAlgorithm });
    signedApk = r.signedApk;
    signatureSize = r.signatureSize;
    log('Signed with built-in apk_sign_ts signer (v1 + v2 + v3, SHA-256)');
  }

  const outDir = path.join(REPO_ROOT, 'dist-apk');
  fs.mkdirSync(outDir, { recursive: true });
  const outApk = opts.out || path.join(outDir, `city-builder-pro-${t.lock.android.versionName}-${opts.mode}.apk`);
  fs.mkdirSync(path.dirname(outApk), { recursive: true });
  fs.writeFileSync(outApk, signedApk);
  log(`Wrote ${path.relative(REPO_ROOT, outApk)} (${(signedApk.length / 1048576).toFixed(2)} MiB, signature block + META-INF ${signatureSize.toLocaleString()} B)`);

  // 6. Verify.
  const verification = verifyApk(outApk, {
    deep: opts.deep,
    expectedCertSha256: keyInfo.certSha256,
    aapt2: t.aapt2,
    openssl: t.openssl,
  });
  const verifyJson = outApk.replace(/\.apk$/i, '.verify.json');
  fs.writeFileSync(verifyJson, `${JSON.stringify(verification, null, 2)}\n`);

  const report = {
    builtAt: new Date().toISOString(),
    mode: opts.mode,
    package: t.lock.android.package,
    versionName: t.lock.android.versionName,
    versionCode: t.lock.android.versionCode,
    minSdk: t.lock.android.minSdk,
    targetSdk: t.lock.android.targetSdk,
    apk: path.relative(REPO_ROOT, outApk),
    verifyReport: path.relative(REPO_ROOT, verifyJson),
    apkBytes: signedApk.length,
    apkSha256: verification.apkSha256,
    unsignedSha256: sha256File(unsignedApk),
    dexSha256: sha256File(dexPath),
    compiler: compilerInfo,
    signer: { kind: signer.kind, rsaBits: keyInfo.bits, certSha256: keyInfo.certSha256, subject: keyInfo.subject, validTo: keyInfo.validTo },
    web: { fileCount: assetManifest.fileCount, totalBytes: assetManifest.totalBytes, indexSha256: assetManifest.indexSha256 },
    toolchain: describeToolchain(t),
    verification: { ok: verification.ok, checks: verification.checks.length, signatures: verification.signatures, badging: verification.badging, permissions: verification.permissions, external: verification.external },
    physicalDeviceTested: false,
  };
  fs.writeFileSync(path.join(path.dirname(outApk), `build-report-${opts.mode}.json`), `${JSON.stringify(report, null, 2)}\n`);
  log(`PASS: ${verification.checks.length} checks; v1+v2+v3 verified; badging=${JSON.stringify(verification.badging)}`);
  log(`External checks: ${JSON.stringify(verification.external)}`);
  log(`Report: ${path.relative(REPO_ROOT, path.join(path.dirname(outApk), `build-report-${opts.mode}.json`))}`);
}

main().catch((err) => {
  process.stderr.write(`[apk] ERROR: ${err.stack || err.message}\n`);
  process.exitCode = 1;
});
