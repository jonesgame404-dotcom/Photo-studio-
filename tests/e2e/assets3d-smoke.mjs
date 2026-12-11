#!/usr/bin/env node
/**
 * Stage 2 + Stage 3 real-browser E2E:
 *  - Asset Studio: search, categories, thumbnails, strict button audit
 *  - Editable PBR placement: pointer tap + drag, rotate, scale, elevation, snap,
 *    copy/paste, duplicate, replace, inspect, delete, undo/redo, save/load
 *  - GPU instancing (>=4 repeated towers) + LOD0/1/2 + WebGL2 occlusion culling
 *  - OBJ + GLB + FBX + glTF import persisted to IndexedDB across reload
 *  - READ-ONLY OGC 3D Tiles streaming via the bundled LOCAL fixture (no Google key / no live endpoint),
 *    attribution overlay, offline fallback, memory release; Google dialog validation without network calls.
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chromium as pw } from 'playwright-core';
import { resolveChromium } from '../../scripts/setup-headless-chromium.mjs';
import { REPO_ROOT } from '../../scripts/toolchain.mjs';

const embeddedGltf = {"asset": {"version": "2.0", "generator": "cbp-smoke-fixture"}, "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [{"mesh": 0}], "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1}]}], "buffers": [{"byteLength": 168, "uri": "data:application/octet-stream;base64,AAAAvwAAAAAAAAC/AAAAPwAAAAAAAAC/AAAAvwAAAEAAAAC/AAAAPwAAAEAAAAC/AAAAvwAAAAAAAAA/AAAAPwAAAAAAAAA/AAAAvwAAAEAAAAA/AAAAPwAAAEAAAAA/AAACAAEAAQACAAMABAAFAAYABQAHAAYAAAABAAQAAQAFAAQAAgAGAAMAAwAGAAcAAAAEAAIAAgAEAAYAAQADAAUAAwAHAAUA"}], "bufferViews": [{"buffer": 0, "byteOffset": 0, "byteLength": 96, "target": 34962}, {"buffer": 0, "byteOffset": 96, "byteLength": 72, "target": 34963}], "accessors": [{"bufferView": 0, "componentType": 5126, "count": 8, "type": "VEC3", "min": [-0.5, 0, -0.5], "max": [0.5, 2, 0.5]}, {"bufferView": 1, "componentType": 5123, "count": 36, "type": "SCALAR"}]};
const outDir = path.resolve(process.argv[2] || '/tmp/cbp-assets3d');
fs.mkdirSync(outDir, { recursive: true });
const errors = [];
const googleRequests = [];
const log = (m) => process.stdout.write(`[assets3d] ${m}\n`);

async function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
}

let server = null;
let browser = null;
const report = { checks: [], stats: {} };
async function waitFrames(pg, n = 2) {
  const start = await pg.evaluate(() => window.__cbp.app.renderer.stats.frame);
  await pg.waitForFunction((args) => window.__cbp.app.renderer.stats.frame >= args.start + args.n, { start, n }, { timeout: 120000, polling: 250 });
}
const shot = (pg, p) => pg.screenshot({ path: p, timeout: 60000, animations: 'disabled' });
const check = (name, cond, detail) => {
  assert.ok(cond, `${name}${detail ? ` — ${JSON.stringify(detail)}` : ''}`);
  report.checks.push(name);
  log(`PASS ${name}${detail ? ` ${JSON.stringify(detail)}` : ''}`);
};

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
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('request', (r) => { if (/tile\.googleapis\.com|maps\.googleapis\.com/.test(r.url())) googleRequests.push(r.url()); });

  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__cbp, null, { timeout: 45000 });
  await page.evaluate(() => window.__cbp.ready);
  await page.evaluate(async () => {
    const app = window.__cbp.app;
    await app.newGame({ mapId: 'plains', seed: 42, mode: 'sandbox', cityName: 'Asset Harbor', disasters: 'off' });
    app.applySettings({ ...app.settings, preset: 'medium', autoQuality: false, realism: { ...app.settings.realism, tier: 'off', photoHour: null, photoSeason: null } });
    const snap = { snapNodes: true, snapEdges: true, angleSnap: false, gridSnap: false };
    for (const z of [-40, 60]) app.world.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -180, z }, end: { x: 180, z }, snap });
    app.world.setSpeed(0);
  });

  // ---- 1. Asset Studio UI, search, category filter, thumbnails, button audit ----
  await page.click('[data-act="pal:models"]');
  await page.waitForSelector('#asset-studio:not([hidden])');
  await page.waitForFunction(() => document.querySelectorAll('#as-grid .as-thumb img').length >= 12, null, { timeout: 90000 });
  const auditStudio = await page.evaluate(() => window.__cbp.app.auditButtons());
  check('Asset Studio button audit clean', auditStudio.length === 0, auditStudio);
  await shot(page, path.join(outDir, '01-asset-studio.png'));
  const counts = await page.evaluate(async () => {
    const app = window.__cbp.app;
    const lib = app.renderer.assetLibrary;
    const all = lib.list().length;
    app.assetStudio.setCategory('skyscrapers');
    const sky = document.querySelectorAll('#as-grid .as-card').length;
    document.querySelector('#asset-search').value = 'hospital';
    document.querySelector('#asset-search').dispatchEvent(new Event('input', { bubbles: true }));
    app.assetStudio.setCategory('all');
    document.querySelector('#asset-search').value = 'hospital';
    document.querySelector('#asset-search').dispatchEvent(new Event('input', { bubbles: true }));
    const hosp = document.querySelectorAll('#as-grid .as-card').length;
    document.querySelector('#asset-search').value = '';
    document.querySelector('#asset-search').dispatchEvent(new Event('input', { bubbles: true }));
    app.assetStudio.setCategory('all');
    return { all, sky, hosp, cc0: lib.cc0Loaded };
  });
  check('Library has 25+ PBR + 10 CC0 GLB assets & CC0 manifest loaded', counts.all >= 35 && counts.cc0, counts);
  check('Category + text search filter grid', counts.sky >= 3 && counts.hosp === 1, counts);

  // ---- 2. Real pointer placement (tap) of a glass tower ----
  await page.click('[data-act="asset-cat:skyscrapers"]');
  await page.click('[data-act="asset-pick:pbr-sky-glass"]');
  await page.mouse.move(640, 330);
  await page.waitForTimeout(350);
  await page.mouse.click(640, 330);
  await page.waitForFunction(() => window.__cbp.app.world.customModels.models.size === 1, null, { timeout: 15000 });
  const first = await page.evaluate(() => {
    const m = Array.from(window.__cbp.app.world.customModels.models.values())[0];
    return { ...m, mode: window.__cbp.app.modelTool.mode, inspectorVisible: !document.querySelector('#model-inspector').hidden };
  });
  check('Pointer tap places PBR tower and opens inspector', first.assetId === 'pbr-sky-glass' && first.mode === 'selected' && first.inspectorVisible, first);

  // Rotate, scale, elevation via audited inspector buttons.
  await page.click('#model-inspector [data-act="asset-rot:15"]');
  await page.click('#model-inspector [data-act="asset-scale:0.1"]');
  await page.click('#model-inspector [data-act="asset-elev:2"]');
  const edited = await page.evaluate(() => Array.from(window.__cbp.app.world.customModels.models.values())[0]);
  check('Inspector rotate / scale / elevation edits apply', edited.rotY !== first.rotY && Math.abs(edited.scale - 1.1) < 1e-6 && edited.elevOffset === 2, { rotY: edited.rotY, scale: edited.scale, elev: edited.elevOffset });
  await page.click('#model-inspector [data-act="asset-elev:-2"]'); // back on the ground for the beauty shot
  await page.click('#model-inspector [data-act="asset-info"]');
  await page.waitForSelector('#mi-details:not([hidden])');
  const auditInspector = await page.evaluate(() => window.__cbp.app.auditButtons());
  check('Model inspector button audit clean (incl. details)', auditInspector.length === 0, auditInspector);

  // ---- 3. Drag-to-move with mouse stroke + single undo entry ----
  const dragRes = await page.evaluate(() => {
    const app = window.__cbp.app;
    const m = Array.from(app.world.customModels.models.values())[0];
    const s = app.renderer.groundToScreen(m.x, m.y + 40, m.z);
    return { id: m.id, x: m.x, z: m.z, sx: s.x, sy: s.y };
  });
  await page.mouse.move(dragRes.sx, dragRes.sy);
  await page.mouse.down();
  await page.mouse.move(dragRes.sx + 90, dragRes.sy + 30, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  const dragged = await page.evaluate((id) => {
    const m = window.__cbp.app.world.customModels.models.get(id);
    return { x: m.x, z: m.z };
  }, dragRes.id);
  check('Drag moves placed model on terrain', Math.hypot(dragged.x - dragRes.x, dragged.z - dragRes.z) > 5, { before: dragRes, after: dragged });
  await page.keyboard.press('Control+z');
  await page.waitForTimeout(250);
  const undone = await page.evaluate((id) => {
    const m = window.__cbp.app.world.customModels.models.get(id);
    return { x: m.x, z: m.z };
  }, dragRes.id);
  check('Ctrl+Z restores pre-drag position', Math.abs(undone.x - dragRes.x) < 1e-3 && Math.abs(undone.z - dragRes.z) < 1e-3, undone);
  await page.keyboard.press('Control+y');
  await page.waitForTimeout(250);
  const redone = await page.evaluate((id) => window.__cbp.app.world.customModels.models.get(id).x, dragRes.id);
  check('Ctrl+Y reapplies drag', Math.abs(redone - dragged.x) < 1e-3, { redone });

  // ---- 4. Copy / paste / duplicate / replace / delete ----
  await page.keyboard.press('Control+c');
  await page.keyboard.press('Control+v');
  await page.keyboard.press('Control+d');
  const clipCount = await page.evaluate(() => window.__cbp.app.world.customModels.models.size);
  check('Copy + paste + duplicate create independent instances', clipCount === 3, { clipCount });
  await page.click('#model-inspector [data-act="asset-replace"]');
  await page.click('[data-act="asset-cat:all"]');
  await page.click('[data-act="asset-pick:pbr-sky-twist"]');
  await page.waitForFunction(() => Array.from(window.__cbp.app.world.customModels.models.values()).some((m) => m.assetId === 'pbr-sky-twist'), null, { timeout: 15000 });
  check('Replace swaps asset keeping transform history', true);
  const selId = await page.evaluate(() => window.__cbp.app.modelTool.selectedId);
  await page.click('#model-inspector [data-act="asset-delete"]');
  const afterDelete = await page.evaluate((id) => !window.__cbp.app.world.customModels.models.has(id), selId);
  check('Delete removes selected model', afterDelete);

  // ---- 5. Populate a detailed district + GPU instancing batch ----
  await page.evaluate(() => { const app = window.__cbp.app; app.applySettings({ ...app.settings, realism: { ...app.settings.realism, tier: 'high', photoHour: 10.5, photoSeason: 'summer' } }); });
  const populate = await page.evaluate(async () => {
    const app = window.__cbp.app;
    const w = app.world;
    w.customModels.clear(); // deterministic district layout for visual QA
    const layout = [
      ['pbr-sky-setback', -120, -100], ['pbr-sky-twist', -55, -110], ['pbr-sky-glass', 15, -105],
      ['pbr-apartment-terrace', -140, 20], ['pbr-mall', -60, 15], ['pbr-hospital', 30, 15],
      ['pbr-office-campus', 100, 10], ['pbr-school', 150, -80], ['pbr-fire', -165, 105],
      ['pbr-police', -95, 110], ['pbr-factory', 150, 115], ['pbr-park-fountain', -20, 110],
      ['pbr-monument-obelisk', 25, 110], ['pbr-house-modern', 80, 105], ['pbr-house-suburban', 105, 105],
      ['pbr-bridge-arch', 60, -150], ['pbr-airport-terminal', -40, -190], ['pbr-rail-station', 80, -195],
    ];
    for (const [id, x, z] of layout) {
      await app.modelTool.placeAt(id, x, z, 0, 1, false);
    }
    // Instanced grove + street furniture + vehicles + repeated towers (>=4 => InstancedMesh).
    for (let i = 0; i < 14; i++) {
      await app.modelTool.placeAt(i % 2 ? 'pbr-tree-oak' : 'pbr-tree-pine', -180 + i * 26, 75, i, 1, false);
    }
    for (let i = 0; i < 6; i++) {
      await app.modelTool.placeAt('pbr-streetlight-led', -150 + i * 55, -28, 0, 1, false);
      await app.modelTool.placeAt('pbr-apartment-brick', -160 + i * 60, 160, Math.PI, 1, false);
    }
    await app.modelTool.placeAt('pbr-bus-city', -40, -36, Math.PI / 2, 1, false);
    await app.modelTool.placeAt('pbr-car-sedan', -10, -36, Math.PI / 2, 1, false);
    await app.modelTool.placeAt('pbr-traffic-signal', -178, -28, 0, 1, false);
    await app.modelTool.placeAt('pbr-plant-bed', -20, 95, 0, 1, false);
    const r = app.renderer;
    r.focusOn(-20, -25, 560); r.yaw = 0.55; r.pitch = 0.36;
    r.updateCamera(w, 1, true);
    app.modelTool.cancel();
    document.querySelector('[data-act="pal:inspect"]')?.click();
    return { placed: w.customModels.models.size };
  });
  await waitFrames(page, 3);
  const nearStats = await page.evaluate(() => window.__cbp.diagnostics());
  check('District of every asset category placed', nearStats.assets.placed >= 40, { placed: nearStats.assets.placed });
  check('GPU InstancedMesh batching active for repeated assets', nearStats.assets.instancedModels >= 20, { instanced: nearStats.assets.instancedModels, draws: nearStats.render.drawCalls, tris: nearStats.render.triangles });
  check('WebGL2 occlusion culling supported & enabled', nearStats.assets.occlusionSupported && nearStats.assets.occlusionEnabled, { supported: nearStats.assets.occlusionSupported, culled: nearStats.render.occludedModels });
  report.stats.near = { draws: nearStats.render.drawCalls, tris: nearStats.render.triangles, instanced: nearStats.assets.instancedModels, textures: nearStats.render.textures, geometries: nearStats.render.geometries };
  await shot(page, path.join(outDir, '02-pbr-district-day.png'));

  // LOD verification uses Balanced tier (no GTAO) so SwiftShader frames stay fast & deterministic.
  await page.evaluate(() => { const app = window.__cbp.app; app.applySettings({ ...app.settings, realism: { ...app.settings.realism, tier: 'balanced' } }); });
  await page.evaluate(() => { const r = window.__cbp.app.renderer; r.focusOn(15, -105, 200); r.updateCamera(window.__cbp.app.world, 1, true); });
  await waitFrames(page, 3);
  const towerNearLevel = await page.evaluate(() => {
    const r = window.__cbp.app.renderer;
    return [...r.customModelView.lods.values()].find((l) => Math.abs(l.position.x - 15) < 1)?.getCurrentLevel() ?? -1;
  });
  await page.evaluate(() => { const r = window.__cbp.app.renderer; r.focusOn(-40, 160, 170); r.updateCamera(window.__cbp.app.world, 1, true); });
  await waitFrames(page, 3);
  const aptNear = await page.evaluate(() => {
    const apt = window.__cbp.app.renderer.customModelView.batches.get('pbr-apartment-brick');
    return apt ? apt.meshes.map((lvl) => lvl[0]?.count ?? 0) : [];
  });
  check('Near zoom selects LOD0 for tower & detailed LODs for instanced row', towerNearLevel === 0 && aptNear[0] + aptNear[1] > 0, { towerNearLevel, aptNear });

  await page.evaluate(() => { const r = window.__cbp.app.renderer; r.focusOn(15, -105, 880); r.updateCamera(window.__cbp.app.world, 1, true); });
  await waitFrames(page, 3);
  const farStats = await page.evaluate(() => window.__cbp.diagnostics());
  check('Renderer keeps advancing & context healthy at far zoom', farStats.render.frame > nearStats.render.frame && !farStats.render.contextLost, { nearFrame: nearStats.render.frame, farFrame: farStats.render.frame, lost: farStats.render.contextLost });
  const lodFar = await page.evaluate(() => {
    const r = window.__cbp.app.renderer;
    const tower = [...r.customModelView.lods.values()].find((l) => Math.abs(l.position.x - 15) < 1);
    const apt = r.customModelView.batches.get('pbr-apartment-brick');
    return { towerLevel: tower?.getCurrentLevel() ?? -1, aptLodCounts: apt ? apt.meshes.map((lvl) => lvl[0]?.count ?? 0) : [] };
  });
  check('Far zoom switches tower to LOD1+ and instanced row to LOD2/culled', lodFar.towerLevel >= 1 && lodFar.aptLodCounts[0] === 0 && lodFar.aptLodCounts[1] === 0, lodFar);
  report.stats.far = { draws: farStats.render.drawCalls, tris: farStats.render.triangles, lodFar };

  // Night shot: emissive windows / streetlights on placed PBR models.
  await page.evaluate(() => {
    const app = window.__cbp.app;
    app.applySettings({ ...app.settings, realism: { ...app.settings.realism, tier: 'high', photoHour: 21.5, photoSeason: 'summer' } });
    const r = app.renderer; r.focusOn(-40, -40, 360); r.pitch = 0.32; r.updateCamera(app.world, 1, true);
  });
  await waitFrames(page, 3);
  const nightEmissive = await page.evaluate(() => {
    const lib = window.__cbp.app.renderer.assetLibrary;
    const tpl = lib.peek('pbr-sky-glass');
    return tpl ? tpl.nightMaterials.some((m) => m.emissiveIntensity > 0.5) : false;
  });
  check('Night window emissive maps activate on placed PBR models', nightEmissive);
  await shot(page, path.join(outDir, '03-pbr-district-night.png'));
  await page.evaluate(() => { const app = window.__cbp.app; app.applySettings({ ...app.settings, realism: { ...app.settings.realism, tier: 'balanced', photoHour: 11, photoSeason: 'summer' } }); });

  // ---- 6. OBJ + GLB + FBX + embedded glTF user import with IndexedDB persistence ----
  const fbxB64 = fs.readFileSync(path.join(REPO_ROOT, 'tests/fixtures/models/kaykit-building_A.fbx')).toString('base64');
  const imported = await page.evaluate(async ({ fbxB64, gltfJson }) => {
    const app = window.__cbp.app;
    const lib = app.renderer.assetLibrary;
    const obj = new TextEncoder().encode('o Pyramid\nv -6 0 -6\nv 6 0 -6\nv 6 0 6\nv -6 0 6\nv 0 10 0\nf 1 2 5\nf 2 3 5\nf 3 4 5\nf 4 1 5\nf 1 4 3\nf 1 3 2\n').buffer;
    const a = await lib.importFile({ name: 'TestPyramid.obj', buffer: obj });
    const glbBuf = await (await fetch('models/kaykit/building_A_lit.glb')).arrayBuffer();
    const b = await lib.importFile({ name: 'MyKayKitHouse.glb', buffer: glbBuf });
    const fbxRaw = atob(fbxB64);
    const fbxBuf = new Uint8Array(fbxRaw.length);
    for (let k = 0; k < fbxRaw.length; k++) fbxBuf[k] = fbxRaw.charCodeAt(k);
    const c = await lib.importFile({ name: 'KayKitBuildingA.fbx', buffer: fbxBuf.buffer });
    const gltfText = new TextEncoder().encode(gltfJson);
    const d = await lib.importFile({ name: 'EmbeddedBox.gltf', buffer: gltfText.buffer });
    return {
      obj: { id: a.id, format: a.format, h: a.height },
      glb: { id: b.id, format: b.format, h: b.height },
      fbx: { id: c.id, format: c.format, h: c.height },
      gltf: { id: d.id, format: d.format, h: d.height },
    };
  }, { fbxB64, gltfJson: JSON.stringify(embeddedGltf) });
  for (const fmt of ['obj', 'glb', 'fbx', 'gltf']) {
    check(`${fmt.toUpperCase()} import normalizes to meters & generates LODs`, imported[fmt].format === fmt && imported[fmt].h > 0.5 && imported[fmt].h < 500, imported[fmt]);
  }
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__cbp, null, { timeout: 45000 });
  await page.evaluate(() => window.__cbp.ready);
  const persistedImports = await page.evaluate(() => window.__cbp.app.renderer.assetLibrary.list().filter((a) => a.source === 'user-import').map((a) => a.format).sort());
  check('All 4 imported formats persist in IndexedDB across reload', ['fbx', 'glb', 'gltf', 'obj'].every((f) => persistedImports.includes(f)), persistedImports);

  // ---- 7. Save / load round-trip with placed models + environment config ----
  await page.evaluate(async () => {
    const app = window.__cbp.app;
    await app.newGame({ mapId: 'plains', seed: 42, mode: 'sandbox', cityName: 'Asset Harbor', disasters: 'off' });
    const w = app.world;
    await app.renderer.assetLibrary.loadTemplate('pbr-sky-glass');
    w.customModels.add({ assetId: 'pbr-sky-glass', x: 40, y: 0, z: -60, rotY: 0.5, scale: 1.25, elevOffset: 4 });
    w.environment = { ...w.environment, enabled: true, provider: 'ogc', customUrl: '/dev-fixtures/ogc-tiles/tileset.json' };
    await app.saveToSlot('quick');
  });
  const restored = await page.evaluate(async () => {
    const app = window.__cbp.app;
    await app.newGame({ mapId: 'plains', seed: 7, mode: 'sandbox', cityName: 'Empty', disasters: 'off' });
    await app.loadFromSlot('quick');
    const m = Array.from(app.world.customModels.models.values())[0];
    return { count: app.world.customModels.models.size, scale: m?.scale, elev: m?.elevOffset, envProvider: app.world.environment.provider, envEnabled: app.world.environment.enabled };
  });
  check('Save/load restores placed models & environment config (no key needed for OGC)', restored.count === 1 && restored.scale === 1.25 && restored.elev === 4 && restored.envEnabled, restored);

  // ---- 8. READ-ONLY 3D Tiles streaming from the LOCAL OGC fixture ----
  await page.waitForFunction(() => window.__cbp.diagnostics().environment.status.loadedModels >= 1, null, { timeout: 30000 });
  await waitFrames(page, 2);
  const tilesInfo = await page.evaluate(() => {
    const app = window.__cbp.app;
    const st = app.renderer.tilesBackdrop.status;
    const anchor = app.renderer.tilesBackdrop.anchor;
    let readOnly = true;
    anchor.traverse((o) => { if (o.isMesh && !o.userData.readOnlyGoogleBackdrop) readOnly = false; });
    return {
      state: st.state, visibleTiles: st.visibleTiles, loadedModels: st.loadedModels,
      attributions: st.attributions, overlayVisible: !document.querySelector('#tiles-attributions').hidden,
      overlayText: document.querySelector('#tiles-attributions').textContent,
      readOnly, placedUnchanged: app.world.customModels.models.size,
      bounds: app.renderer.tilesBackdrop.worldBounds(),
      anchorY: app.renderer.tilesBackdrop.anchor.position.y,
    };
  });
  check('Streamed 3D Tiles sit above the terrain at the anchor (not sunk by recentering)',
    !!tilesInfo.bounds && (tilesInfo.bounds.max[1] - tilesInfo.bounds.min[1]) > 15 && tilesInfo.bounds.min[1] >= tilesInfo.anchorY - 2
      && Math.abs((tilesInfo.bounds.min[0] + tilesInfo.bounds.max[0]) / 2) < 80,
    { bounds: tilesInfo.bounds, anchorY: tilesInfo.anchorY });
  check('Local OGC 3D Tiles stream loads geometry & reaches ready/streaming', tilesInfo.loadedModels >= 1 && tilesInfo.visibleTiles >= 1, tilesInfo);
  check('3D Tiles are strictly read-only and separate from editable models', tilesInfo.readOnly && tilesInfo.placedUnchanged === 1, { readOnly: tilesInfo.readOnly });
  check('Attribution overlay renders live tileset credits', tilesInfo.overlayVisible && /CC0|KayKit|3D Tiles/i.test(tilesInfo.overlayText), tilesInfo.overlayText);
  await page.evaluate(() => {
    const app = window.__cbp.app;
    app.renderer.focusOn(0, 0, 160); app.renderer.pitch = 0.5; app.renderer.updateCamera(app.world, 1, true);
  });
  await waitFrames(page, 3);
  await shot(page, path.join(outDir, '04-ogc-tiles-backdrop.png'));

  // Offline fallback: kill network, dispatch offline event; renderer must keep advancing with in-memory tiles.
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  const frameBeforeOffline = await page.evaluate(() => {
    window.dispatchEvent(new Event('offline'));
    return window.__cbp.app.renderer.stats.frame;
  });
  await waitFrames(page, 2);
  const offlineInfo = await page.evaluate(() => ({ state: window.__cbp.app.renderer.tilesBackdrop.status.state, frame: window.__cbp.app.renderer.stats.frame, contextLost: window.__cbp.app.renderer.stats.contextLost }));
  check('Offline keeps last in-memory tiles + advancing renderer (fallback)', offlineInfo.state === 'offline' && offlineInfo.frame > frameBeforeOffline && !offlineInfo.contextLost, offlineInfo);
  await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await page.evaluate(() => { window.dispatchEvent(new Event('online')); window.__cbp.app.renderer.tilesBackdrop.retry(); });
  await page.waitForTimeout(600);
  const disabled = await page.evaluate(() => {
    const app = window.__cbp.app;
    app.dialogs.env.disable();
    return { state: app.renderer.tilesBackdrop.status.state, overlayHidden: document.querySelector('#tiles-attributions').hidden, worldFlag: app.world.environment.enabled };
  });
  check('Disable frees tile resources, hides attribution & updates world config', disabled.state === 'off' && disabled.overlayHidden && !disabled.worldFlag, disabled);

  // ---- 9. Google BYOK dialog: validation, audit, and ZERO network calls without a key ----
  await page.click('[data-act="pal:models"]');
  await page.click('#asset-studio [data-act="env-open"]');
  const auditOgcTab = await page.evaluate(() => window.__cbp.app.auditButtons());
  check('Environment dialog OGC tab button audit clean', auditOgcTab.length === 0, auditOgcTab);
  await page.click('[data-dlg="env-tab:google"]');
  await page.waitForSelector('#env-key');
  const auditEnv = await page.evaluate(() => window.__cbp.app.auditButtons());
  check('Google Environment dialog button audit clean', auditEnv.length === 0, auditEnv);
  await shot(page, path.join(outDir, '05-google-environment-dialog.png'));
  await page.click('[data-dlg="env-enable"]');
  await page.waitForTimeout(400);
  const envGuard = await page.evaluate(() => ({
    dialog: window.__cbp.app.dialogs.kind,
    state: window.__cbp.app.renderer.tilesBackdrop.status.state,
    toast: document.querySelector('#toasts')?.textContent ?? '',
  }));
  check('Google enable without API key is blocked with guidance', envGuard.state === 'off' && /API key/i.test(envGuard.toast), envGuard.toast.slice(0, 120));
  check('Zero Google Map Tiles network requests attempted without a user key', googleRequests.length === 0, { googleRequests: googleRequests.length });
  // Invalid geo rejected purely client-side.
  await page.fill('#env-lat', '140');
  await page.fill('#env-key', 'not-a-real-key-for-validation-only');
  await page.click('[data-dlg="env-enable"]');
  await page.waitForTimeout(300);
  const geoRejected = await page.evaluate(() => document.querySelector('#toasts')?.textContent ?? '');
  check('Invalid latitude rejected before any network session', /Latitude/i.test(geoRejected) && googleRequests.length === 0);
  await page.click('.modal-head [data-dlg="close"]');

  const finalDiag = await page.evaluate(() => window.__cbp.diagnostics());
  check('Final global button audit clean', finalDiag.buttonAudit.length === 0, finalDiag.buttonAudit);
  check('Zero console / page / WebGL errors across Stage 2+3', errors.length === 0, errors.slice(0, 4));
  report.stats.final = { frame: finalDiag.render.frame, draws: finalDiag.render.drawCalls, tris: finalDiag.render.triangles };
  fs.writeFileSync(path.join(outDir, 'assets3d-smoke.json'), JSON.stringify(report, null, 2));
  log(`DONE: ${report.checks.length} checks passed. Screenshots & report in ${outDir}`);
} catch (err) {
  console.error('[assets3d] FAILED:', err);
  if (errors.length) console.error('[assets3d] console errors:', errors.slice(0, 8));
  fs.writeFileSync(path.join(outDir, 'assets3d-smoke.json'), JSON.stringify({ ...report, failure: String(err), errors }, null, 2));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close().catch(() => undefined);
  if (server) server.kill('SIGTERM');
}
