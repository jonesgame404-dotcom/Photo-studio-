#!/usr/bin/env node
/**
 * Resolves (and optionally smoke-checks) a headless Chromium capable of WebGL2.
 *
 * Resolution order:
 *   1. CBP_CHROMIUM env var
 *   2. @sparticuz/chromium executablePath (extracts its brotli-packed binary on demand, e.g. /tmp/chromium)
 *   3. System chromium / chromium-browser / google-chrome (PATH & standard macOS/Windows locations)
 *
 * In minimal sandboxes lacking system libnss3, a locally built NSS under
 * .cache/nss-build/src/dist-modern/Release/lib is added to LD_LIBRARY_PATH automatically.
 *
 * Usage:
 *   node scripts/setup-headless-chromium.mjs --json    # print launch config JSON
 *   node scripts/setup-headless-chromium.mjs --check   # launch & verify WebGL2, exit non-zero on failure
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, isFile, which } from './toolchain.mjs';

export async function resolveChromium() {
  const sparticuz = (await import('@sparticuz/chromium')).default;
  const notes = [];
  let executablePath = null;
  let source = '';

  if (process.env.CBP_CHROMIUM) {
    executablePath = path.resolve(process.env.CBP_CHROMIUM);
    source = 'CBP_CHROMIUM';
    if (!isFile(executablePath)) throw new Error(`CBP_CHROMIUM does not exist: ${executablePath}`);
  } else {
    try {
      const p = await sparticuz.executablePath();
      if (p && isFile(p)) { executablePath = p; source = '@sparticuz/chromium'; }
    } catch (err) {
      notes.push(`@sparticuz/chromium executablePath failed: ${String(err.message).slice(0, 140)}`);
    }
    if (!executablePath) {
      const candidates = [
        '/tmp/chromium',
        which('chromium'),
        which('chromium-browser'),
        which('google-chrome'),
        which('google-chrome-stable'),
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      ].filter(Boolean);
      executablePath = candidates.find((p) => isFile(p)) || null;
      source = executablePath ? 'system' : '';
    }
  }
  if (!executablePath) {
    throw new Error('No Chromium binary found. Set CBP_CHROMIUM=/path/to/chrome or install @sparticuz/chromium deps (`npm ci`).');
  }

  const useHardware = process.env.CBP_GPU === '1';
  const baseArgs = sparticuz.args.filter((a) => !a.includes('single-process') && !a.startsWith('--headless'));
  const glArgs = useHardware
    ? ['--ignore-gpu-blocklist', '--enable-webgl']
    : ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'];
  const args = [...new Set([...baseArgs, '--no-sandbox', '--disable-dev-shm-usage', ...glArgs])];

  const env = { ...process.env };
  const nssBase = path.join(REPO_ROOT, '.cache', 'nss-build', 'src');
  const nssLibs = [path.join(nssBase, 'dist-modern', 'Release', 'lib'), path.join(nssBase, 'dist', 'Release', 'lib')]
    .filter((d) => isFile(path.join(d, 'libnss3.so')) || fs.existsSync(d));
  const looksSparticuz = executablePath.includes('/tmp/chromium') || source === '@sparticuz/chromium';
  if (process.platform === 'linux' && looksSparticuz && nssLibs.some((d) => isFile(path.join(d, 'libnss3.so')))) {
    env.LD_LIBRARY_PATH = [...nssLibs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':');
    notes.push('Using local .cache/nss-build libraries via LD_LIBRARY_PATH');
  }

  return { executablePath, source, args, env, headless: true, gpuMode: useHardware ? 'hardware/ANGLE-default' : 'ANGLE-SwiftShader', notes };
}

async function checkWebGL2(cfg) {
  const { chromium: pw } = await import('playwright-core');
  const browser = await pw.launch({ executablePath: cfg.executablePath, args: cfg.args, env: cfg.env, headless: true });
  try {
    const page = await browser.newPage();
    const info = await page.evaluate(() => {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2');
      if (!gl) return { webgl2: false };
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      return {
        webgl2: true,
        version: gl.getParameter(gl.VERSION),
        renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
        maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE),
      };
    });
    return info;
  } finally {
    await browser.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const cfg = await resolveChromium();
    if (process.argv.includes('--check')) {
      const gl = await checkWebGL2(cfg);
      process.stdout.write(`${JSON.stringify({ ...cfg, env: undefined, webgl: gl }, null, 2)}\n`);
      if (!gl.webgl2) process.exitCode = 1;
    } else {
      process.stdout.write(`${JSON.stringify({ ...cfg, env: undefined }, null, 2)}\n`);
    }
  } catch (err) {
    process.stderr.write(`[chromium] ERROR: ${err.message}\n`);
    process.exitCode = 1;
  }
}
