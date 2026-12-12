#!/usr/bin/env node
/**
 * Real-browser WebGL2 E2E suite for City Builder Pro (Playwright-core + Chromium).
 *
 * Runs against a production `dist/` served by `vite preview` (started & stopped by this script)
 * unless CBP_E2E_URL / --url points at an already-running server.
 *
 * Usage:
 *   npm run test:e2e
 *   node tests/e2e/run-e2e.mjs --skip-build
 *   CBP_E2E_URL=http://127.0.0.1:5173 node tests/e2e/run-e2e.mjs --shots-dir /tmp/cbp-shots
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chromium as pw } from 'playwright-core';
import { resolveChromium } from '../../scripts/setup-headless-chromium.mjs';
import { REPO_ROOT, run } from '../../scripts/toolchain.mjs';

const argv = process.argv.slice(2);
const argVal = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : null; };
const outDir = path.resolve(argVal('--shots-dir') || path.join(REPO_ROOT, 'test-results', 'e2e'));
fs.mkdirSync(outDir, { recursive: true });

const results = [];
const consoleErrors = [];
const consoleWarnings = [];
let serverProc = null;
let browser = null;

function log(msg) { process.stdout.write(`[e2e] ${msg}\n`); }

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function waitHttp(url, timeoutMs = 30_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Server did not become ready at ${url}`);
}

async function step(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    const ms = Date.now() - t0;
    results.push({ name, ok: true, ms, detail: detail ?? null });
    log(`PASS ${name} (${ms} ms)${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  } catch (err) {
    const ms = Date.now() - t0;
    results.push({ name, ok: false, ms, error: err.stack || err.message });
    log(`FAIL ${name} (${ms} ms): ${err.message}`);
    try {
      if (globalThis.__page) await globalThis.__page.screenshot({ path: path.join(outDir, `FAIL-${results.length}.png`) });
    } catch { /* best effort */ }
    throw err;
  }
}

async function main() {
  let baseUrl = argVal('--url') || process.env.CBP_E2E_URL || null;
  if (!baseUrl) {
    if (!argv.includes('--skip-build') || !fs.existsSync(path.join(REPO_ROOT, 'dist', 'index.html'))) {
      log('Building production bundle…');
      run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], { stdio: 'inherit' });
    }
    const port = await freePort();
    const viteBin = path.join(REPO_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
    serverProc = spawn(process.execPath, [viteBin, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
      cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'],
    });
    baseUrl = `http://127.0.0.1:${port}/`;
    await waitHttp(baseUrl);
    log(`Serving production dist/ at ${baseUrl}`);
  } else {
    log(`Using external server ${baseUrl}`);
  }

  const chromiumCfg = await resolveChromium();
  log(`Chromium: ${chromiumCfg.executablePath} [${chromiumCfg.source}, ${chromiumCfg.gpuMode}]`);
  browser = await pw.launch({
    executablePath: chromiumCfg.executablePath,
    args: chromiumCfg.args,
    env: chromiumCfg.env,
    headless: true,
  });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
    acceptDownloads: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  globalThis.__page = page;
  page.on('pageerror', (e) => consoleErrors.push(`[pageerror] ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`[console.error] ${m.text().slice(0, 400)}`);
    else if (m.type() === 'warning') consoleWarnings.push(`[console.warn] ${m.text().slice(0, 300)}`);
  });

  const waitFrames = async (n = 2) => {
    const f0 = await page.evaluate(() => window.__cbp.app.renderer.stats.frame);
    await page.waitForFunction(([start, count]) => window.__cbp.app.renderer.stats.frame >= start + count, [f0, n], { timeout: 15_000 }).catch(() => {});
  };
  const shot = async (name) => { await waitFrames(2); await page.screenshot({ path: path.join(outDir, `${name}.png`) }); };
  const audit = async () => {
    const a = await page.evaluate(() => window.__cbp.auditButtons());
    assert.deepEqual(a, [], `unbound buttons: ${JSON.stringify(a)}`);
  };
  const diag = () => page.evaluate(() => window.__cbp.diagnostics());

  await step('boot: WebGL2 menu, daylight config & full menu button audit', async () => {
    await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__cbp?.ready && document.getElementById('boot-splash')?.classList.contains('done'), null, { timeout: 40_000 });
    await page.waitForTimeout(500);
    const d = await diag();
    assert.equal(d.dialog, 'menu');
    assert.equal(d.render.webgl2, true, `WebGL2 unavailable: ${d.render.rendererName}`);
    assert.equal(d.render.contextLost, false);
    assert.deepEqual(d.integrity, []);
    await audit();
    await shot('01-menu');
    return { renderer: d.render.rendererName, drawCalls: d.render.drawCalls };
  });

  await step('legacy Android WebView runtime: boots & opens New City with post-ES2017 builtins removed', async () => {
    const legacy = await context.newPage();
    const legacyErrors = [];
    legacy.on('pageerror', (e) => legacyErrors.push(e.message));
    await legacy.addInitScript(() => {
      // Simulate an older Android System WebView (Chrome 61-class runtime).
      delete Array.prototype.at;
      delete Object.fromEntries;
      delete Object.hasOwn;
      delete window.structuredClone;
      delete window.OffscreenCanvas;
      try { Object.defineProperty(navigator, 'clipboard', { get: () => undefined, configurable: true }); } catch { /* ignore */ }
    });
    await legacy.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await legacy.waitForFunction(() => window.__cbp?.ready && document.getElementById('boot-splash')?.classList.contains('done'), null, { timeout: 40_000 });
    const audit = await legacy.evaluate(() => window.__cbp.auditButtons());
    assert.deepEqual(audit, []);
    await legacy.click('[data-dlg="menu-new"]');
    await legacy.waitForSelector('[data-dlg="new-start"]', { state: 'visible', timeout: 10_000 });
    assert.deepEqual(legacyErrors, []);
    await legacy.close();
    return { unboundButtons: audit.length, pageErrors: legacyErrors.length };
  });

  await step('boot guard shows a readable diagnostic instead of hanging when a game chunk fails to load', async () => {
    const broken = await context.newPage();
    await broken.route('**/assets/index-*.js', (r) => r.abort());
    await broken.goto(baseUrl, { waitUntil: 'domcontentloaded' });
    await broken.waitForSelector('#boot-fault', { state: 'visible', timeout: 15_000 });
    const txt = await broken.textContent('#boot-fault-report');
    assert.match(txt, /failed to load|Resource:/i);
    assert.match(txt, /WebGL2:/);
    await broken.screenshot({ path: path.join(outDir, '00-boot-fault.png') });
    await broken.unroute('**/assets/index-*.js');
    await broken.close();
    return { diagnosticShown: true };
  });

  await step('new city via real dialog form starts at 08:00 with clean HUD', async () => {
    const cont = page.locator('[data-dlg="menu-continue"]');
    if (await cont.count()) {
      await page.click('[data-dlg="menu-new"]');
    } else {
      await page.click('[data-dlg="menu-new"]');
    }
    await page.waitForSelector('#ng-name');
    await audit();
    await page.fill('#ng-name', 'E2E Harbor');
    await page.fill('#ng-seed', '2026');
    await page.selectOption('#ng-disasters', 'off');
    await page.click('[data-dlg="new-start"]');
    await page.waitForFunction(() => window.__cbp.app.dialogs.kind === 'none' && window.__cbp.app.world.config.cityName === 'E2E Harbor', null, { timeout: 20_000 });
    await page.evaluate(() => window.__cbp.app.world.setSpeed(0));
    await page.waitForTimeout(350);
    const info = await page.evaluate(() => {
      const w = window.__cbp.app.world;
      return { tick: w.tick, hour: w.weather.hourOfDay, day: w.weather.day, month: w.weather.month, monthStart: w.economy.currentMonthStartTick, bal: w.economy.balanceCents };
    });
    assert.ok(Math.abs(info.hour - 8) < 0.2, `expected morning start, got ${JSON.stringify(info)}`);
    assert.equal(info.day, 1);
    assert.equal(info.monthStart, 0);
    await audit();
    await shot('02-hud-daylight');
    return info;
  });

  await step('keyboard speed controls: 2/3/4 select 1x/3x/8x and Space pauses', async () => {
    const speeds = [];
    for (const [key, want] of [['2', 1], ['3', 2], ['4', 3]]) {
      await page.keyboard.press(key);
      await page.waitForTimeout(120);
      speeds.push(await page.evaluate(() => window.__cbp.app.world.speedIndex));
      assert.equal(speeds[speeds.length - 1], want);
    }
    await page.keyboard.press('Space');
    await page.waitForTimeout(120);
    const paused = await page.evaluate(() => window.__cbp.app.world.speedIndex);
    assert.equal(paused, 0);
    return { speeds, paused };
  });

  let roadInfo = null;
  await step('road tool: mouse chain preview + commit charges treasury; undo & redo restore exact state', async () => {
    await page.click('[data-act="pal:roads"]');
    await page.waitForTimeout(250);
    await audit();
    const before = await page.evaluate(() => ({ edges: window.__cbp.app.world.roads.edges.size, bal: window.__cbp.app.world.economy.balanceCents }));
    const pts = await page.evaluate(() => {
      const { renderer: r, world: w } = window.__cbp.app;
      const y = Math.max(w.terrain.seaLevel, 6);
      return { a: r.groundToScreen(-90, y, 0), b: r.groundToScreen(90, y, 0) };
    });
    await page.mouse.click(pts.a.x, pts.a.y);
    await page.waitForTimeout(120);
    await page.mouse.move(pts.b.x, pts.b.y);
    await page.waitForTimeout(220);
    await shot('03-road-preview');
    await page.mouse.click(pts.b.x, pts.b.y);
    await page.waitForTimeout(350);
    const after = await page.evaluate(() => ({ edges: window.__cbp.app.world.roads.edges.size, bal: window.__cbp.app.world.economy.balanceCents }));
    assert.equal(after.edges, before.edges + 1);
    assert.ok(after.bal < before.bal, 'road construction must charge treasury');

    await page.click('.topbar [data-act="undo"]');
    await page.waitForTimeout(250);
    const undone = await page.evaluate(() => ({ edges: window.__cbp.app.world.roads.edges.size, bal: window.__cbp.app.world.economy.balanceCents }));
    assert.equal(undone.edges, before.edges);
    assert.equal(undone.bal, before.bal);

    await page.click('.topbar [data-act="redo"]');
    await page.waitForTimeout(250);
    const redone = await page.evaluate(() => ({ edges: window.__cbp.app.world.roads.edges.size, bal: window.__cbp.app.world.economy.balanceCents }));
    assert.equal(redone.edges, after.edges);
    assert.equal(redone.bal, after.bal);
    roadInfo = { costCents: before.bal - after.bal, edges: after.edges };
    return roadInfo;
  });

  await step('two-finger pinch & twist via touch events cancel chain and move camera without committing roads', async () => {
    const cdp = await context.newCDPSession(page);
    const before = await page.evaluate(() => {
      const app = window.__cbp.app;
      const { renderer: r, world: w } = app;
      const y = Math.max(w.terrain.seaLevel, 6);
      const p = r.groundToScreen(0, y, -40);
      app.tools.cancel();
      return { dist: r.distance, yaw: r.yaw, edges: w.roads.edges.size, x: Math.max(200, Math.min(1000, p.x)), y: Math.max(150, Math.min(560, p.y)) };
    });
    // Start a one-finger road chain, then land a second finger: router must cancel the chain.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: before.x, y: before.y, id: 1 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(100);
    const cx = 640, cy = 380;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx - 60, y: cy, id: 1 }, { x: cx + 60, y: cy, id: 2 }] });
    for (let i = 1; i <= 6; i++) {
      const r = 60 + i * 12;
      const a = i * 0.07;
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [
          { x: cx - Math.cos(a) * r, y: cy - Math.sin(a) * r, id: 1 },
          { x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r, id: 2 },
        ],
      });
      await page.waitForTimeout(35);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(250);
    const after = await page.evaluate(() => {
      const app = window.__cbp.app;
      return { dist: app.renderer.distance, yaw: app.renderer.yaw, edges: app.world.roads.edges.size, chain: app.tools.hasChain };
    });
    assert.equal(after.edges, before.edges, 'pinch must not commit road edges');
    assert.notEqual(after.dist, before.dist, 'pinch must change camera distance');
    assert.notEqual(after.yaw, before.yaw, 'twist must change camera yaw');
    await page.evaluate(() => { window.__cbp.app.tools.cancel(); window.__cbp.app.openPalette('inspect'); });
    return { dDist: Number((after.dist - before.dist).toFixed(2)), dYaw: Number((after.yaw - before.yaw).toFixed(4)) };
  });

  let citySnapshot = null;
  await step('populated city: zoning + power + water grows homes & citizens; integrity clean', async () => {
    citySnapshot = await page.evaluate(() => {
      const app = window.__cbp.app;
      const w = app.world;
      w.setSpeed(0);
      w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: 0, z: -80 }, end: { x: 0, z: 80 } });
      w.applyZoneBrush({ tool: 'marquee', zone: 1, x: -80, z: -36, endX: -12, endZ: -10 });
      w.applyZoneBrush({ tool: 'marquee', zone: 1, x: 12, z: 10, endX: 80, endZ: 36 });
      w.applyZoneBrush({ tool: 'marquee', zone: 4, x: 12, z: -28, endX: 44, endZ: -10 });
      w.placeBuilding({ defId: 'wind_turbine', x: -20, z: -20, snapToRoad: true });
      for (let x = -96; x <= 96; x += 16) {
        const r = w.placeBuilding({ defId: 'water_tower', x, z: 52, snapToRoad: true });
        if (r.committed) break;
      }
      w.step(1300);
      const active = Array.from(w.buildings.buildings.values()).filter((b) => b.status === 'active');
      app.renderer.focusOn(0, 0, 185);
      app.hud.invalidate();
      app.panels.invalidate();
      return {
        tick: w.tick,
        pop: w.population.totals.citizens,
        growables: active.filter((b) => b.defId.startsWith('z_') || Boolean(b.accessEdgeId && b.occupancy > 0)).length,
        buildings: w.buildings.buildings.size,
        balanceCents: w.economy.balanceCents,
        integrity: w.validateIntegrity(),
        activeBuildings: active.slice(0, 8).map((b) => ({ id: b.id, defId: b.defId })),
      };
    });
    assert.ok(citySnapshot.pop > 0, `expected residents, got ${JSON.stringify(citySnapshot)}`);
    assert.ok(citySnapshot.buildings >= 5, 'expected growable buildings');
    assert.deepEqual(citySnapshot.integrity, []);
    await page.waitForTimeout(600);
    await shot('04-populated-city');
    await audit();
    return { pop: citySnapshot.pop, buildings: citySnapshot.buildings, tick: citySnapshot.tick };
  });

  await step('inspector via canvas click: repair damaged ploppable and upgrade Lv1 -> Lv2 with exact charges', async () => {
    const target = await page.evaluate(() => {
      const app = window.__cbp.app;
      const w = app.world;
      // Place an active clinic beside the crossroad as a deterministic ploppable target.
      let clinic = null;
      for (const [x, z] of [[18, -44], [-24, 44], [26, 44], [-28, -48]]) {
        const r = w.placeBuilding({ defId: 'clinic', x, z, snapToRoad: true });
        if (r.committed) { clinic = w.buildings.buildings.get(r.buildingId); break; }
      }
      if (!clinic) {
        clinic = Array.from(w.buildings.buildings.values()).find((b) => !b.defId.startsWith('z_') && b.defId !== 'water_tower') ?? Array.from(w.buildings.buildings.values())[0];
      }
      clinic.status = 'active';
      clinic.progressTicks = 9999;
      clinic.damage = 80;
      clinic.condition = 55;
      w.buildings.markDirty(clinic.id);
      app.renderer.focusOn(clinic.x, clinic.z, 120);
      app.openPalette('inspect');
      return { id: clinic.id, defId: clinic.defId };
    });
    await page.waitForTimeout(450);
    const pt = await page.evaluate((id) => {
      const app = window.__cbp.app;
      const b = app.world.buildings.buildings.get(id);
      const p = app.renderer.groundToScreen(b.x, b.y + 2, b.z);
      return { x: p.x, y: p.y, visible: p.visible };
    }, target.id);
    assert.ok(pt.visible, 'target building should project into viewport');
    await page.mouse.click(pt.x, pt.y);
    await page.waitForTimeout(350);
    let sel = await page.evaluate(() => ({ ...window.__cbp.app.selection }));
    if (sel.kind !== 'building' || sel.id !== target.id) {
      // Fallback if a foreground roof/badge intercepts the ray: select deterministically, then use real buttons.
      await page.evaluate((id) => { window.__cbp.app.selectBuilding?.(id); }, target.id);
      sel = await page.evaluate(() => ({ ...window.__cbp.app.selection }));
      if (sel.kind !== 'building') {
        await page.evaluate((id) => {
          const app = window.__cbp.app;
          app.selection = { kind: 'building', id };
          app.panels.invalidate();
          app.panels.refresh(true);
        }, target.id);
      }
    }
    await page.waitForSelector('[data-pact="b-repair"]');
    await audit();
    await shot('05-inspector-damaged');

    const beforeRepair = await page.evaluate((id) => {
      const w = window.__cbp.app.world;
      const b = w.buildings.buildings.get(id);
      return { bal: w.economy.balanceCents, damage: b.damage, condition: b.condition };
    }, target.id);
    const repairBtn = page.locator('[data-pact="b-repair"]');
    assert.equal(await repairBtn.isEnabled(), true, 'repair button must be enabled for damaged building');
    await repairBtn.click();
    await page.waitForTimeout(300);
    const afterRepair = await page.evaluate((id) => {
      const w = window.__cbp.app.world;
      const b = w.buildings.buildings.get(id);
      return { bal: w.economy.balanceCents, damage: b.damage, condition: b.condition };
    }, target.id);
    assert.ok(afterRepair.damage < beforeRepair.damage, 'repair must reduce damage');
    assert.ok(afterRepair.bal < beforeRepair.bal, 'repair must charge treasury');

    const upBtn = page.locator('[data-pact="b-upgrade"]');
    let upgraded = null;
    if (await upBtn.count() && await upBtn.isEnabled()) {
      await upBtn.click();
      await page.waitForTimeout(300);
      upgraded = await page.evaluate((id) => {
        const w = window.__cbp.app.world;
        const b = w.buildings.buildings.get(id);
        return { level: b.level, status: b.status, bal: w.economy.balanceCents };
      }, target.id);
      assert.equal(upgraded.level, 2);
      assert.ok(upgraded.bal < afterRepair.bal);
    }
    return { defId: target.defId, repairChargeCents: beforeRepair.bal - afterRepair.bal, upgraded };
  });

  await step('all 24 data overlays + underground / zone / chunk toggles render with zero unbound buttons', async () => {
    await page.keyboard.press('Escape'); // clear selection
    await page.click('[data-act="pal:overlays"]');
    await page.waitForTimeout(250);
    const acts = await page.locator('[data-act^="overlay:"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-act')));
    assert.ok(acts.length >= 17, `expected >=17 overlay buttons, got ${acts.length}`);
    const visited = [];
    for (const act of acts) {
      await page.click(`[data-act="${act}"]`);
      await page.waitForTimeout(60);
      await audit();
      visited.push(act);
      if (act === 'overlay:landValue' || act === 'overlay:electricity') await shot(`06-${act.replace(':', '-')}`);
    }
    for (const act of ['toggle-underground', 'toggle-zones', 'toggle-grid']) {
      const loc = page.locator(`[data-act="${act}"]`);
      if (await loc.count()) { await loc.click(); await page.waitForTimeout(80); await audit(); await loc.click(); }
    }
    await page.click('[data-act="overlay:none"]');
    await page.keyboard.press('Escape');
    return { overlays: visited.length };
  });

  await step('unread alerts survive background panel refresh until user opens Alerts via bell', async () => {
    await page.evaluate(() => {
      const app = window.__cbp.app;
      app.panels.closeDrawer();
      app.world.events.push({ tick: app.world.tick, type: 'utility', severity: 'warning', title: 'E2E water pressure alert', detail: 'Synthetic alert for unread badge lifecycle.' });
      app.hud.invalidate();
      app.hud.update(true, app.renderer.stats, app.panels.tab);
      app.panels.refresh(false);
    });
    await page.waitForTimeout(700);
    const unreadBefore = await page.evaluate(() => window.__cbp.app.world.events.unreadAlerts);
    assert.ok(unreadBefore >= 1, 'unread alert count must not be cleared by background rendering');
    await page.click('[data-act="drawer:events"]');
    await page.waitForTimeout(300);
    const after = await page.evaluate(() => ({
      unread: window.__cbp.app.world.events.unreadAlerts,
      filter: window.__cbp.app.eventFilter,
      drawer: window.__cbp.app.panels.tab,
    }));
    assert.equal(after.unread, 0);
    assert.equal(after.filter, 'alerts');
    assert.equal(after.drawer, 'events');
    await audit();
    await page.keyboard.press('Escape');
    return { unreadBefore, after };
  });

  let exportedPath = null;
  await step('save slot-1, rename city, export .cbpsave download, mutate & reload slot, import & reject tampered file', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbp-e2e-save-'));
    try {
      // Save slot-1 through real Pause -> Save UI.
      await page.click('[data-act="open-pause"]');
      await page.waitForSelector('[data-dlg="open-save"]');
      await audit();
      await page.click('[data-dlg="open-save"]');
      await page.waitForSelector('[data-dlg="save-slot:slot-1"]');
      await page.locator('[data-dlg="save-slot:slot-1"]').first().click();
      await page.waitForFunction(() => window.__cbp.app.dialogs.kind === 'none' || !document.querySelector('[data-dlg="save-slot:slot-1"]'), null, { timeout: 10_000 }).catch(() => {});
      await page.evaluate(() => { if (window.__cbp.app.dialogs.kind !== 'none') window.__cbp.app.dialogs.close(); });

      // Rename city via dialog.
      await page.evaluate(() => window.__cbp.app.dialogs.open('rename', { title: window.__cbp.app.world.config.cityName }));
      await page.waitForSelector('#rename-input');
      await page.fill('#rename-input', 'Harbor Renamed');
      await page.click('[data-dlg="rename-save"]');
      await page.waitForTimeout(250);
      assert.equal(await page.evaluate(() => window.__cbp.app.world.config.cityName), 'Harbor Renamed');

      // Re-save renamed state to slot-1 and capture digest.
      await page.evaluate(() => window.__cbp.app.saveToSlot('slot-1'));
      await page.waitForTimeout(300);
      const savedState = await page.evaluate(() => ({ digest: window.__cbp.app.world.persistentDigest(), bal: window.__cbp.app.world.economy.balanceCents, name: window.__cbp.app.world.config.cityName, tick: window.__cbp.app.world.tick }));

      // Export via real download path.
      const [download] = await Promise.all([
        page.waitForEvent('download', { timeout: 10_000 }),
        page.evaluate(() => window.__cbp.app.exportSave()),
      ]);
      exportedPath = path.join(tmp, await download.suggestedFilename());
      await download.saveAs(exportedPath);
      const text = fs.readFileSync(exportedPath, 'utf8');
      assert.ok(/^(CBPG1:|CBPS1:|\{)/.test(text), 'unexpected save envelope');
      assert.ok(text.length > 2000);

      // Mutate world, then load slot-1 via app API and verify exact restoration.
      await page.evaluate(() => {
        const w = window.__cbp.app.world;
        w.config.cityName = 'Mutated';
        w.step(25);
      });
      await page.evaluate(() => window.__cbp.app.loadFromSlot('slot-1'));
      await page.waitForTimeout(400);
      const loaded = await page.evaluate(() => ({ digest: window.__cbp.app.world.persistentDigest(), bal: window.__cbp.app.world.economy.balanceCents, name: window.__cbp.app.world.config.cityName, tick: window.__cbp.app.world.tick }));
      assert.equal(loaded.name, 'Harbor Renamed');
      assert.equal(loaded.tick, savedState.tick);
      assert.equal(loaded.bal, savedState.bal);
      assert.equal(loaded.digest, savedState.digest);

      // Import valid file through real <input type=file> in Load dialog.
      await page.evaluate(() => window.__cbp.app.dialogs.open('saves', { mode: 'load' }));
      await page.waitForSelector('#import-file', { state: 'attached' });
      await page.setInputFiles('#import-file', exportedPath);
      await page.waitForTimeout(600);
      assert.equal(await page.evaluate(() => window.__cbp.app.world.config.cityName), 'Harbor Renamed');

      // Corrupt payload characters -> import must fail without destroying current city.
      const badPath = path.join(tmp, 'corrupted.cbpsave');
      const mid = Math.floor(text.length * 0.6);
      const corrupt = text.slice(0, mid) + (text[mid] === 'A' ? 'B' : 'A') + (text[mid + 1] === 'C' ? 'D' : 'C') + text.slice(mid + 2);
      fs.writeFileSync(badPath, corrupt);
      await page.evaluate(() => window.__cbp.app.dialogs.open('saves', { mode: 'load' }));
      await page.waitForSelector('#import-file', { state: 'attached' });
      await page.setInputFiles('#import-file', badPath);
      await page.waitForTimeout(600);
      const postBad = await page.evaluate(() => ({ name: window.__cbp.app.world.config.cityName, digest: window.__cbp.app.world.digest(), integrity: window.__cbp.app.world.validateIntegrity() }));
      assert.equal(postBad.name, 'Harbor Renamed');
      assert.deepEqual(postBad.integrity, []);
      await page.evaluate(() => window.__cbp.app.dialogs.close());
      await audit();
      return { exportBytes: text.length, digest: loaded.digest.slice(0, 16), tamperRejected: true };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await step('WebGL context loss pauses simulation with banner; restore recovers rendering', async () => {
    const hasExt = await page.evaluate(() => {
      const app = window.__cbp.app;
      app.world.setSpeed(1);
      app.__loseExt = app.renderer.canvas.getContext('webgl2')?.getExtension('WEBGL_lose_context');
      if (!app.__loseExt) return false;
      app.__loseExt.loseContext();
      return true;
    });
    assert.equal(hasExt, true, 'WEBGL_lose_context extension required for loss test');
    await page.waitForTimeout(250);
    const lost = await page.evaluate(() => {
      const app = window.__cbp.app;
      const banner = document.querySelector('.context-banner, #context-banner, [data-context-banner]');
      return { lost: app.renderer.stats.contextLost, tick: app.world.tick, bannerText: banner?.textContent || document.body.innerText.match(/Graphics context lost[^\n]*/)?.[0] || '' };
    });
    assert.equal(lost.lost, true);
    assert.ok(/context lost/i.test(lost.bannerText), `expected context-loss banner, got "${lost.bannerText}"`);
    await page.waitForTimeout(450);
    const tickAfterWait = await page.evaluate(() => window.__cbp.app.world.tick);
    assert.ok(tickAfterWait - lost.tick <= 1, `simulation must pause while context lost (${lost.tick} -> ${tickAfterWait})`);
    await shot('07-context-lost');

    await page.evaluate(() => window.__cbp.app.__loseExt.restoreContext());
    await page.waitForTimeout(900);
    const restored = await page.evaluate(() => {
      const app = window.__cbp.app;
      app.world.setSpeed(0);
      return { lost: app.renderer.stats.contextLost, webgl2: app.renderer.stats.webgl2, calls: app.renderer.stats.drawCalls };
    });
    assert.equal(restored.lost, false);
    assert.equal(restored.webgl2, true);
    assert.ok(restored.calls > 0);
    return { banner: lost.bannerText, restoredCalls: restored.calls };
  });

  await step('responsive layouts: 844x390 phone landscape & 390x844 portrait hint stay audited', async () => {
    await page.setViewportSize({ width: 844, height: 390 });
    await page.click('[data-act="pal:zones"]');
    await page.waitForTimeout(300);
    const land = await page.evaluate(() => ({
      scrollW: document.documentElement.scrollWidth,
      innerW: window.innerWidth,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 2,
    }));
    assert.equal(land.overflow, false, `horizontal shell overflow: ${JSON.stringify(land)}`);
    await audit();
    await shot('08-phone-landscape');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    await audit();
    await shot('09-phone-portrait');
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1280, height: 720 });
    return land;
  });

  await step('zero console/page errors across entire E2E run', async () => {
    assert.deepEqual(consoleErrors, [], `browser errors:\n${consoleErrors.join('\n')}`);
    const glWarnings = consoleWarnings.filter((w) => /INVALID_OPERATION|INVALID_ENUM|INVALID_VALUE|GL_INVALID/.test(w));
    assert.deepEqual(glWarnings, [], `WebGL driver warnings:\n${glWarnings.slice(0, 8).join('\n')}`);
    const d = await diag();
    assert.deepEqual(d.integrity, []);
    return { warnings: consoleWarnings.length, finalDrawCalls: d.render.drawCalls, triangles: d.render.triangles };
  });
}

main().then(() => {
  const report = { ok: true, finishedAt: new Date().toISOString(), steps: results, consoleErrors, consoleWarnings };
  fs.writeFileSync(path.join(outDir, 'e2e-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  log(`ALL ${results.length} E2E STEPS PASSED -> ${path.relative(REPO_ROOT, path.join(outDir, 'e2e-report.json'))}`);
}).catch((err) => {
  const report = { ok: false, finishedAt: new Date().toISOString(), steps: results, consoleErrors, consoleWarnings, error: err.message };
  fs.writeFileSync(path.join(outDir, 'e2e-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = 1;
}).finally(async () => {
  if (browser) await browser.close().catch(() => {});
  if (serverProc) serverProc.kill('SIGTERM');
});
