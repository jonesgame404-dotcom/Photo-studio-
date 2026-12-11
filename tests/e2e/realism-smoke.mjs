#!/usr/bin/env node
/**
 * Focused GPU/shader smoke test for the PBR realism pipeline (Stage 1).
 * Forces High & Ultra tiers even on software WebGL2, cycles photo-mode hour & season,
 * verifies post-processing is active and that ZERO shader / GL / console errors occur.
 * Saves screenshots for visual inspection.
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chromium as pw } from 'playwright-core';
import { resolveChromium } from '../../scripts/setup-headless-chromium.mjs';
import { REPO_ROOT } from '../../scripts/toolchain.mjs';

const outDir = path.resolve(process.argv[2] || '/tmp/cbp-realism');
fs.mkdirSync(outDir, { recursive: true });
const errors = [];
const log = (m) => process.stdout.write(`[realism] ${m}\n`);

async function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
}

let server = null;
let browser = null;
try {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}/`;
  server = spawn(process.execPath, [path.join(REPO_ROOT, 'node_modules/vite/bin/vite.js'), 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { cwd: REPO_ROOT, stdio: 'ignore' });
  const t0 = Date.now();
  for (;;) {
    try { const r = await fetch(url); if (r.ok) break; } catch { /* wait */ }
    if (Date.now() - t0 > 30000) throw new Error('preview server timeout');
    await new Promise((r) => setTimeout(r, 200));
  }
  const cfg = await resolveChromium();
  browser = await pw.launch({ executablePath: cfg.executablePath, args: cfg.args, env: cfg.env });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__cbp, null, { timeout: 45000 });
  await page.evaluate(() => window.__cbp.ready);
  await page.evaluate(async () => {
    await window.__cbp.newGame({ mapId: 'plains', seed: 42, mode: 'sandbox', cityName: 'Realism Bay', disasters: 'off' });
    const app = window.__cbp.app;
    const rc = app.tools.state.roadClass;
    const snap = { snapNodes: true, snapEdges: true, angleSnap: false, gridSnap: false };
    const roads = [];
    for (const z of [0, 72]) {
      const r = app.world.commitRoad({ mode: 'straight', roadClass: rc, elevation: 0, start: { x: -130, z }, end: { x: 130, z }, snap });
      roads.push(r.committed);
    }
    const defs = ['off_skyscraper', 'landmark_tower', 'res_sky_residences', 'com_mall', 'hospital', 'res_tower', 'off_skyscraper', 'res_sky_residences'];
    const placed = [];
    defs.forEach((id, i) => {
      const x = -105 + (i % 4) * 62;
      const z = i < 4 ? -26 : 30;
      const res = app.world.placeBuilding({ defId: id, x, z, angle: 0, snapToRoad: true });
      placed.push({ id, committed: res.committed, errors: res.errors?.map((e) => e.code ?? e.message) });
    });
    app.world.step(900);
    app.world.setSpeed(1);
    const r = app.renderer;
    r.yaw = 0.5; r.pitch = 0.36; r.distance = 470;
    r.focusOn(-10, 6, 470);
    r.updateCamera(app.world, 1, true);
    window.__roads = roads;
    window.__placed = placed;
  });
  await page.waitForTimeout(600);
  log(`placed=${JSON.stringify(await page.evaluate(() => window.__placed))}`);

  const shots = [
    { name: 'high-day', realism: { tier: 'high', photoHour: 10.5, photoSeason: 'summer' } },
    { name: 'ultra-goldenhour', realism: { tier: 'ultra', photoHour: 17.3, photoSeason: 'summer' } },
    { name: 'ultra-night-winter', realism: { tier: 'ultra', photoHour: 22, photoSeason: 'winter' } },
    { name: 'high-clouds-rain', realism: { tier: 'high', photoHour: 14, photoSeason: 'spring' } },
  ];
  const stats = [];
  let lastFrame = 0;
  for (const s of shots) {
    await page.evaluate((r) => {
      const app = window.__cbp.app;
      app.applySettings({ ...app.settings, preset: 'medium', autoQuality: false, realism: { ...app.settings.realism, ...r } });
      if (r.photoSeason === 'spring') {
        app.world.weather.cloud01 = 0.85;
        app.world.weather.precipitation01 = 0.5;
        app.world.weather.wetness01 = 0.8;
      } else {
        app.world.weather.cloud01 = 0.3;
        app.world.weather.precipitation01 = 0;
        app.world.weather.wetness01 = 0;
      }
    }, s.realism);
    await page.waitForTimeout(1800);
    const d = await page.evaluate(() => window.__cbp.diagnostics());
    stats.push({ name: s.name, tier: d.render.realismTier, contextLost: d.render.contextLost, postPasses: d.render.postPasses, drawCalls: d.render.drawCalls, triangles: d.render.triangles, frame: d.render.frame });
    assert.equal(d.realism.tier, s.realism.tier, 'tier applied');
    assert.equal(d.render.contextLost, false, `context lost in ${s.name}: ${errors.slice(-2).join(' | ')}`);
    assert.ok(d.render.frame > lastFrame, `renderer stalled in ${s.name}`);
    lastFrame = d.render.frame;
    assert.ok(d.render.postPasses >= 5, `composer active for ${s.name} (got ${d.render.postPasses})`);
    assert.ok(d.render.triangles > 1000, 'scene still renders geometry');
    await page.screenshot({ path: path.join(outDir, `${s.name}.png`) });
    log(`${s.name}: passes=${d.render.postPasses} draws=${d.render.drawCalls} tris=${d.render.triangles} frame=${d.render.frame}`);
  }
  await page.evaluate(() => { window.__cbp.app.world.activeOverlay = 'landValue'; });
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(outDir, 'overlay-datamode.png') });
  await page.evaluate(() => {
    const app = window.__cbp.app;
    app.world.activeOverlay = 'none';
    app.applySettings({ ...app.settings, realism: { ...app.settings.realism, tier: 'off', photoHour: null, photoSeason: null } });
  });
  await page.waitForTimeout(600);
  // Controlled comparison at a fixed clear summer day, same camera: OFF vs ON(no AO) vs ON(AO).
  await page.evaluate(() => {
    const app = window.__cbp.app;
    app.world.setSpeed(0);
    Object.assign(app.world.weather, { season: 'summer', night01: 0, daylight01: 1, sunElevation: 0.95, sunAzimuth: 2.0, snowCover01: 0, cloud01: 0.25, fog01: 0, precipitation01: 0, wetness01: 0 });
    app.applySettings({ ...app.settings, realism: { ...app.settings.realism, tier: 'off', photoHour: null, photoSeason: null } });
  });
  await page.waitForTimeout(900);
  await page.screenshot({ path: path.join(outDir, 'cmp-off.png') });
  await page.evaluate(() => { const a = window.__cbp.app; a.applySettings({ ...a.settings, realism: { ...a.settings.realism, tier: 'high', ambientOcclusion: false } }); });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: path.join(outDir, 'cmp-on-noao.png') });
  await page.evaluate(() => { const a = window.__cbp.app; a.applySettings({ ...a.settings, realism: { ...a.settings.realism, tier: 'high', ambientOcclusion: true } }); });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: path.join(outDir, 'cmp-on-ao.png') });
  log('comparison shots saved');
  fs.writeFileSync(path.join(outDir, 'realism-smoke.json'), JSON.stringify({ stats, errors }, null, 2));
  const shaderErrors = errors.filter((e) => !/favicon|net::ERR/i.test(e));
  log(`errors=${shaderErrors.length}`);
  for (const e of shaderErrors.slice(0, 8)) log(`ERR: ${e.slice(0, 400)}`);
  assert.equal(shaderErrors.length, 0, 'no shader/GL/console errors in realism modes');
  log('REALISM SMOKE PASS');
} catch (e) {
  for (const er of errors.slice(0, 10)) log(`PAGE-ERR: ${er.slice(0, 500)}`);
  throw e;
} finally {
  await browser?.close();
  server?.kill('SIGTERM');
}
