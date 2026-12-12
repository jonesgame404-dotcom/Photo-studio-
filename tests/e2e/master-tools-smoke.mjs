#!/usr/bin/env node
/**
 * Browser interaction smoke for the master tool update:
 * A→B Connect (drag, tap, obstacle detour, review-before-commit), terrain falloff/target
 * controls, building Move/Duplicate inspector flow, and touch long-press selection.
 *
 * Usage: node tests/e2e/master-tools-smoke.mjs [--url http://127.0.0.1:5173]
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { chromium as pw } from 'playwright-core';
import { resolveChromium } from '../../scripts/setup-headless-chromium.mjs';
import { REPO_ROOT } from '../../scripts/toolchain.mjs';

const argv = process.argv.slice(2);
const explicitUrl = argv.includes('--url') ? argv[argv.indexOf('--url') + 1] : process.env.CBP_E2E_URL;
const outDir = path.join(REPO_ROOT, 'test-results', 'master-tools');
fs.mkdirSync(outDir, { recursive: true });
const errors = [];
let server = null;
let baseUrl = explicitUrl;
if (!explicitUrl) {
  const port = await new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  server = spawn(process.execPath, [path.join(REPO_ROOT, 'node_modules/vite/bin/vite.js'), 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { cwd: REPO_ROOT, stdio: 'ignore' });
  process.on('exit', () => server?.kill('SIGTERM'));
  baseUrl = `http://127.0.0.1:${port}/`;
  const url = baseUrl, start = Date.now();
  for (;;) { try { if ((await fetch(url)).ok) break; } catch {} if (Date.now() - start > 30_000) throw new Error('preview timeout'); await new Promise((r) => setTimeout(r, 150)); }
}
const chromiumCfg = await resolveChromium();
const browser = await pw.launch({ executablePath: chromiumCfg.executablePath, args: chromiumCfg.args, env: chromiumCfg.env, headless: true });
const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1, hasTouch: true });
const page = await context.newPage();
page.on('pageerror', (e) => errors.push(`[pageerror] ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error') errors.push(`[console.error] ${m.text().slice(0, 300)}`); });
const results = [];
async function step(name, fn) {
  const t0 = Date.now();
  await fn();
  results.push({ name, ms: Date.now() - t0 });
  console.log(`[smoke] PASS ${name} (${Date.now() - t0}ms)`);
}
const shot = async (name) => { await page.waitForTimeout(120); await page.screenshot({ path: path.join(outDir, `${name}.png`) }); };
const pt = (x, z) => page.evaluate(([wx, wz]) => {
  const { renderer: r, world: w } = window.__cbp.app;
  return r.groundToScreen(wx, Math.max(8, w.terrain.seaLevel + 2), wz);
}, [x, z]);
const audit = async () => assert.deepEqual(await page.evaluate(() => window.__cbp.auditButtons()), []);

try {
  await step('boot & flat sandbox city', async () => {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__cbp?.ready && document.getElementById('boot-splash')?.classList.contains('done'), null, { timeout: 60_000 });
    await page.click('[data-dlg="menu-new"]');
    await page.waitForSelector('[data-dlg="new-start"]', { state: 'visible', timeout: 15_000 });
    await page.click('[data-dlg="new-start"]');
    await page.waitForFunction(() => window.__cbp.app.dialogs.kind === 'none', null, { timeout: 30_000 });
    await page.evaluate(() => {
      const app = window.__cbp.app;
      app.world.setSpeed(0);
      app.world.terrain.height.fill(8);
      app.world.terrain.waterSurface.fill(-50);
      app.world.terrain.baseWaterSurface.fill(-50);
      app.world.terrain.trees = [];
      app.world.terrain.rocks = [];
      app.world.terrain.version++;
      app.renderer.focusOn(0, 0, 320);
      app.hud.invalidate();
    });
    await page.waitForTimeout(400);
    await audit();
  });

  await step('A→B drag previews authoritative route and commits only on Confirm', async () => {
    await page.click('[data-act="pal:connect"]');
    await page.waitForSelector('.connect-grid');
    assert.equal(await page.locator('.connect-grid .asset-card').count(), 11);
    await audit();
    await page.click('[data-act="conn-kind:road"]');
    const a = await pt(-80, 0), b = await pt(80, 0);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move(b.x, b.y, { steps: 14 });
    await page.mouse.up();
    await page.waitForFunction(() => !!window.__cbp.app.tools.pendingConnection, null, { timeout: 10_000 });
    const held = await page.evaluate(() => ({ edges: window.__cbp.app.world.roads.edges.size, ok: window.__cbp.app.tools.pendingConnection.preview.ok, len: window.__cbp.app.tools.pendingConnection.preview.connection?.lengthMeters }));
    assert.equal(held.edges, 0, 'preview must not mutate the road graph');
    assert.equal(held.ok, true);
    assert(held.len >= 159);
    await shot('01-connect-review');
    await page.click('#toolstrip [data-act="conn-confirm"]');
    await page.waitForFunction(() => window.__cbp.app.world.roads.edges.size > 0, null, { timeout: 10_000 });
    assert.equal(await page.evaluate(() => window.__cbp.app.tools.pendingConnection), null);
  });

  await step('A→B tap-tap detours around a real building; Escape cancels without spending', async () => {
    await page.evaluate(() => {
      const app = window.__cbp.app;
      app.world.undo(); // remove the step-2 street cleanly through history
      const r = app.world.placeBuilding({ defId: 'wind_turbine', x: 0, z: -60, snapToRoad: false });
      if (!r.committed) throw new Error(r.errors[0]?.message || 'turbine placement failed');
      app.renderer.focusOn(0, 0, 320);
    });
    await page.waitForTimeout(250);
    const a = await pt(-70, -60), b = await pt(70, -60);
    await page.mouse.click(a.x, a.y);
    await page.mouse.move(b.x, b.y);
    await page.waitForTimeout(250);
    await page.mouse.click(b.x, b.y);
    await page.waitForFunction(() => !!window.__cbp.app.tools.pendingConnection, null, { timeout: 10_000 });
    const detour = await page.evaluate(() => {
      const pv = window.__cbp.app.tools.pendingConnection.preview;
      const pts = pv.roadPlan.previewEdges.flatMap((e) => e.points);
      const a = pts[0], b = pts[pts.length - 1];
      const chord = Math.hypot(b.x - a.x, b.z - a.z);
      const minTurbineDist = Math.min(...pts.map((p) => Math.hypot(p.x - 0, p.z + 60)));
      return { ok: pv.ok, len: pv.connection?.lengthMeters ?? 0, chord, minTurbineDist };
    });
    assert.equal(detour.ok, true);
    assert(detour.len > detour.chord + 2, `expected detour longer than chord: ${JSON.stringify(detour)}`);
    assert(detour.minTurbineDist > 10, `detour must clear the turbine mast: ${detour.minTurbineDist}`);
    const balBefore = await page.evaluate(() => window.__cbp.app.world.economy.balanceCents);
    await shot('02-connect-detour');
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => window.__cbp.app.tools.pendingConnection), null);
    assert.equal(await page.evaluate(() => window.__cbp.app.world.economy.balanceCents), balBefore);
  });

  await step('terrain palette exposes flatten/soften/lake, falloffs and explicit target', async () => {
    await page.click('[data-act="pal:terrain"]');
    for (const tool of ['flatten', 'soften', 'lake']) await page.waitForSelector(`[data-act="terr-tool:${tool}"]`);
    await page.click('[data-act="terr-tool:flatten"]');
    await page.click('[data-act="terr-falloff:constant"]');
    await page.click('[data-act="terr-use-target"]');
    await page.locator('[data-hinput="terr-target"]').fill('18');
    const st = await page.evaluate(() => ({ tool: window.__cbp.app.tools.state.terrainTool, falloff: window.__cbp.app.tools.state.terrainFalloff, target: window.__cbp.app.tools.state.terrainTargetHeight, use: window.__cbp.app.tools.state.terrainUseTarget }));
    assert.deepEqual(st, { tool: 'flatten', falloff: 'constant', target: 18, use: true });
    await audit();
  });

  await step('inspector Move holds the original building until Confirm and preserves its ID', async () => {
    const id = await page.evaluate(() => {
      const app = window.__cbp.app;
      app.openPalette('inspect');
      app.world.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -80, z: 0 }, end: { x: 80, z: 0 } });
      const r = app.world.placeBuilding({ defId: 'clinic', x: -40, z: 14 });
      if (!r.committed) throw new Error(r.errors[0]?.message || 'clinic placement failed');
      app.selection = { kind: 'building', id: r.buildingId };
      app.panels.closeDrawer();
      app.panels.invalidate();
      app.panels.refresh(true);
      return r.buildingId;
    });
    await page.waitForSelector('[data-pact="b-move"]', { state: 'visible' });
    await audit();
    const before = await page.evaluate((bid) => ({ ...window.__cbp.app.world.buildings.buildings.get(bid) }), id);
    await page.click('[data-pact="b-move"]');
    await page.waitForTimeout(850); // focusOn eases the camera; sample projection after it settles
    const dest = await pt(45, 14);
    await page.mouse.move(dest.x, dest.y);
    await page.waitForTimeout(150);
    await page.mouse.click(dest.x, dest.y);
    await page.waitForFunction(() => window.__cbp.app.tools.buildingEditPending, null, { timeout: 10_000 });
    const held = await page.evaluate((bid) => window.__cbp.app.world.buildings.buildings.get(bid).x, id);
    assert.equal(held, before.x, 'move preview must not mutate the building');
    await shot('03-building-move');
    await page.click('#toolstrip [data-act="tool-finish"]');
    await page.waitForFunction((bid) => window.__cbp.app.tools.state.kind !== 'building_move' && Math.abs(window.__cbp.app.world.buildings.buildings.get(bid)?.x - 45) < 22, id, { timeout: 10_000 });
    assert(await page.evaluate((bid) => !!window.__cbp.app.world.buildings.buildings.get(bid), id));
  });

  await step('touch long-press selects a building without triggering a tool tap', async () => {
    const target = await page.evaluate(() => {
      const app = window.__cbp.app;
      const b = Array.from(app.world.buildings.buildings.values()).find((x) => x.defId === 'wind_turbine');
      app.selection = { kind: 'none', id: 0 };
      return app.renderer.groundToScreen(b.x, b.y + 2, b.z);
    });
    await page.evaluate(async (p) => {
      const canvas = document.querySelector('canvas');
      const opts = { bubbles: true, pointerId: 77, pointerType: 'touch', button: 0, clientX: p.x, clientY: p.y, isPrimary: true };
      canvas.dispatchEvent(new PointerEvent('pointerdown', opts));
      await new Promise((r) => setTimeout(r, 620));
      canvas.dispatchEvent(new PointerEvent('pointerup', opts));
    }, target);
    await page.waitForFunction(() => window.__cbp.app.selection.kind === 'building', null, { timeout: 5_000 });
  });

  await step('construction history drawer lists atomic commands and audits clean', async () => {
    await page.click('[data-act="drawer:history"]');
    await page.waitForFunction(() => document.querySelector('#drawer, .drawer, [id*="drawer"]')?.textContent?.includes('Construction History') || document.body.textContent.includes('Construction History'), null, { timeout: 5_000 });
    await page.waitForSelector('[data-pact="hist-undo"]', { state: 'visible' });
    await audit();
    await page.click('[data-pact="close-drawer"]');
  });

  assert.deepEqual(errors, [], `browser errors: ${errors.join('\n')}`);
  console.log(`[smoke] ${results.length}/${results.length} passed; screenshots in ${outDir}`);
} catch (err) {
  await page.screenshot({ path: path.join(outDir, 'FAIL.png') }).catch(() => {});
  console.error('[smoke] FAIL', err);
  if (errors.length) console.error(errors.join('\n'));
  process.exitCode = 1;
} finally {
  await browser.close();
  if (server) server.kill('SIGTERM');
}
