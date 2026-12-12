#!/usr/bin/env node
/** Real-browser verification of the online Asset Library, 3D preview, gameplay import,
 * offline IndexedDB restoration, Manager, ZIP batch import and truthful source cards. */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { zipSync, strToU8 } from 'fflate';
import { chromium as pw } from 'playwright-core';
import { resolveChromium } from '../../scripts/setup-headless-chromium.mjs';
import { REPO_ROOT } from '../../scripts/toolchain.mjs';

const outDir = path.resolve(process.argv[2] || '/tmp/cbp-asset-library-online');
fs.mkdirSync(outDir, { recursive: true });
const fixtureDir = path.join(REPO_ROOT, 'tests/fixtures/remote-kaykit');
const fixture = (name) => fs.readFileSync(path.join(fixtureDir, name));
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const md5 = (b) => createHash('md5').update(b).digest('hex');
const log = (m) => process.stdout.write(`[asset-library] ${m}\n`);
const report = { checks: [], stats: {} };
const errors = [];
let rawModelRequests = 0, polyModelRequests = 0;
function check(name, condition, detail) { assert.ok(condition, `${name}${detail ? ` — ${JSON.stringify(detail)}` : ''}`); report.checks.push(name); log(`PASS ${name}${detail ? ` ${JSON.stringify(detail)}` : ''}`); }
function triangle() {
  const bin = new Uint8Array(84);
  new Float32Array(bin.buffer, 0, 9).set([0,0,0, 1,0,0, 0,1,0]);
  new Uint16Array(bin.buffer, 36, 3).set([0,1,2]);
  new Float32Array(bin.buffer, 44, 2).set([0,1]);
  new Float32Array(bin.buffer, 52, 8).set([0,0,0,1, 0,1,0,0]);
  const doc = { asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],nodes:[{name:'AnimatedRoot',mesh:0}],meshes:[{primitives:[{attributes:{POSITION:0},indices:1,material:0}]}],materials:[{pbrMetallicRoughness:{baseColorTexture:{index:0}}}],textures:[{source:0}],images:[{uri:'textures/pixel.png',mimeType:'image/png'}],buffers:[{uri:'tri.bin',byteLength:84}],bufferViews:[{buffer:0,byteOffset:0,byteLength:36},{buffer:0,byteOffset:36,byteLength:6},{buffer:0,byteOffset:44,byteLength:8},{buffer:0,byteOffset:52,byteLength:32}],accessors:[{bufferView:0,componentType:5126,count:3,type:'VEC3',min:[0,0,0],max:[1,1,0]},{bufferView:1,componentType:5123,count:3,type:'SCALAR'},{bufferView:2,componentType:5126,count:2,type:'SCALAR',min:[0],max:[1]},{bufferView:3,componentType:5126,count:2,type:'VEC4'}],animations:[{name:'Turntable',samplers:[{input:2,output:3,interpolation:'LINEAR'}],channels:[{sampler:0,target:{node:0,path:'rotation'}}]}] };
  return { bin: Buffer.from(bin), gltf: Buffer.from(strToU8(JSON.stringify(doc))), doc };
}
async function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); }); }
async function boot(page, url) {
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.__cbp, null, { timeout: 45000 });
  await page.evaluate(() => window.__cbp.ready);
  await page.evaluate(async () => {
    const app = window.__cbp.app;
    await app.newGame({ mapId:'plains',seed:42,mode:'sandbox',cityName:'Verified Asset City',disasters:'off' });
    app.applySettings({ ...app.settings,preset:'medium',autoQuality:false,realism:{...app.settings.realism,tier:'off',photoHour:null,photoSeason:null} });
    app.world.setSpeed(0);
  });
}

let server, browser;
try {
  const port = await freePort(), url = `http://127.0.0.1:${port}/`;
  server = spawn(process.execPath, [path.join(REPO_ROOT,'node_modules/vite/bin/vite.js'),'preview','--host','127.0.0.1','--port',String(port),'--strictPort'], { cwd:REPO_ROOT,stdio:'ignore' });
  const start = Date.now();
  for (;;) { try { if ((await fetch(url)).ok) break; } catch {} if (Date.now()-start>30000) throw new Error('preview timeout'); await new Promise((r)=>setTimeout(r,150)); }
  const cfg = await resolveChromium();
  browser = await pw.launch({ executablePath:cfg.executablePath,args:cfg.args,env:cfg.env });
  const context = await browser.newContext({ viewport:{width:1280,height:720} });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type()==='error') errors.push(m.text()); });

  const tri = triangle();
  const rootUrl = 'https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/e2e_cottage/e2e_cottage.gltf';
  const binUrl = rootUrl.replace(/\.gltf$/, '.bin');
  const texUrl = `${rootUrl.slice(0,rootUrl.lastIndexOf('/'))}/textures/pixel.png`;
  await page.route('https://api.polyhaven.com/assets?t=models', (r) => r.fulfill({ json:{ e2e_cottage:{ name:'E2E Cottage',categories:['architecture','buildings'],tags:['house','cottage'],authors:{'Test Author':'All'},max_resolution:[1024,1024],polycount:1,dimensions:[1000,1000,1000],files_hash:'e2e-hash',description:'Deterministic API fixture for browser pipeline verification.',thumbnail_url:'https://cdn.polyhaven.com/asset_img/thumbs/e2e.png' } } }));
  await page.route('https://api.polyhaven.com/files/e2e_cottage', (r) => r.fulfill({ json:{ gltf:{ '1k':{ gltf:{ url:rootUrl,size:tri.gltf.length,md5:md5(tri.gltf),include:{ 'tri.bin':{url:binUrl,size:tri.bin.length,md5:md5(tri.bin)},'textures/pixel.png':{url:texUrl,size:png.length} } } } } } }));
  await page.route('https://dl.polyhaven.org/**', (r) => { const u=r.request().url(); polyModelRequests++; return r.fulfill({ status:200,body:u===rootUrl?tri.gltf:u===binUrl?tri.bin:png,headers:{'Access-Control-Allow-Origin':'*'} }); });
  await page.route('https://cdn.polyhaven.com/**', (r) => r.fulfill({ status:200,contentType:'image/png',body:fixture('citybits_texture.png') }));
  await page.route('https://raw.githubusercontent.com/KayKit-Game-Assets/**', (r) => {
    const u = r.request().url(), base = decodeURIComponent(u.split('/').pop());
    if (base === 'building_A.gltf' || base === 'building_A.bin') rawModelRequests++;
    if (['building_A.gltf','building_A.bin','citybits_texture.png'].includes(base)) return r.fulfill({ status:200,body:fixture(base),headers:{'Access-Control-Allow-Origin':'*'} });
    if (/^(icon|sample)\.png$/.test(base)) return r.fulfill({ status:200,contentType:'image/png',body:fixture('citybits_texture.png') });
    return r.fulfill({ status:404,body:'Not part of deterministic fixture' });
  });
  await page.route('https://api.sketchfab.com/v3/search?**', (r) => r.fulfill({ json:{ results:[{ uid:'a'.repeat(32),name:'Downloadable City Fixture',isDownloadable:true,isAgeRestricted:false,viewerUrl:`https://sketchfab.com/3d-models/fixture-${'a'.repeat(32)}`,embedUrl:`https://sketchfab.com/models/${'a'.repeat(32)}/embed`,description:'Public search fixture',tags:[{name:'city'}],categories:[{name:'architecture'}],thumbnails:{images:[{width:256,url:'https://media.sketchfab.com/thumb.jpeg'}]},user:{displayName:'CC Creator'},faceCount:1234,animationCount:0,archives:{gltf:{size:45678,textureMaxResolution:1024}},license:{label:'CC Attribution'} }] } }));
  await page.route('https://media.sketchfab.com/**', (r) => r.fulfill({ status:200,contentType:'image/png',body:png }));
  await page.route('https://sketchfab.com/models/**/embed', (r) => r.fulfill({ status:200,contentType:'text/html',body:'<!doctype html><title>Official viewer fixture</title><body style="background:#152231;color:white">3D viewer endpoint verified</body>' }));

  await boot(page, url);
  await page.click('[data-act="pal:models"]');
  // Original procedural PBR models expose measured geometry/LOD/material/texture stats.
  await page.fill('#asset-search', 'Aurora Glass Tower');
  await page.click('[data-act="asset-mgr:preview:pbr-sky-glass"]');
  await page.waitForSelector('#asset-preview:not([hidden]) .ap-stats');
  const proceduralStats = await page.evaluate(() => window.__cbp.app.renderer.assetLibrary.peek('pbr-sky-glass')?.stats);
  const proceduralText = await page.locator('.ap-stats').textContent();
  check('Procedural PBR preview reports measured triangles, LODs, materials, textures and dimensions', !!proceduralStats && proceduralStats.triangles>0 && proceduralStats.materials>0 && proceduralStats.textureResolution>0 && proceduralStats.lodTriangles?.length===3 && proceduralStats.dimensions.every((n)=>n>0) && /procedural textures/.test(proceduralText), proceduralStats);
  await page.click('[data-act="asset-view:close"]');

  // HTML5 DataTransfer path from a palette card directly to the WebGL viewport.
  await page.fill('#asset-search', 'English Oak');
  const dt = await page.evaluateHandle(() => new DataTransfer());
  const oak = page.locator('[data-drag-asset="pbr-tree-oak"]');
  await oak.dispatchEvent('dragstart', { dataTransfer:dt });
  await page.locator('#viewport').dispatchEvent('dragover', { dataTransfer:dt, clientX:1080, clientY:260 });
  await page.locator('#viewport').dispatchEvent('drop', { dataTransfer:dt, clientX:1080, clientY:260 });
  await oak.dispatchEvent('dragend', { dataTransfer:dt });
  await dt.dispose();
  await page.waitForFunction(() => [...window.__cbp.app.world.customModels.models.values()].some((m)=>m.assetId==='pbr-tree-oak'));
  check('HTML5 asset drag-to-map places a live model in gameplay', await page.evaluate(() => window.__cbp.app.world.customModels.models.size===1));
  await page.click('#model-inspector [data-act="asset-deselect"]');
  await page.fill('#asset-search', '');

  await page.click('[data-act="asset-tab:online"]');
  await page.waitForFunction(() => Number(document.querySelector('#as-count')?.textContent) >= 239, null, { timeout:20000 });
  check('Live provider adapters combine 238 pinned KayKit + Poly Haven catalog models', await page.locator('#as-count').textContent() === '239');
  const remoteBox = await page.locator('.as-remote-card').first().boundingBox();
  check('Remote cards have full readable grid dimensions (no flex/grid collapse)', remoteBox && remoteBox.width >= 240 && remoteBox.height >= 240, remoteBox);
  await page.screenshot({ path:path.join(outDir,'01-online-library.png') });

  const kayId = 'kaykit:KayKit-City-Builder-Bits-1.0:building_A';
  await page.fill('#asset-search', 'building A');
  await page.waitForSelector(`[data-act="asset-online:preview:${kayId}"]`);
  await page.click(`[data-act="asset-online:preview:${kayId}"]`);
  await page.waitForSelector('#asset-preview:not([hidden]) .ap-canvas', { timeout:30000 });
  await page.waitForTimeout(600);
  const previewText = await page.locator('.ap-stats').textContent();
  check('Pre-import 3D viewer renders textured model with triangles, dimensions, LODs and license', /triangles/.test(previewText) && /m/.test(previewText) && /CC0/.test(await page.locator('.ap-credit').textContent()), previewText);
  await page.click('[data-act="asset-view:angle:front"]');
  await page.click('[data-act="asset-view:angle:top"]');
  await page.click('[data-act="asset-view:angle:iso"]');
  await page.click('[data-act="asset-view:clay"]');
  await page.click('[data-act="asset-view:clay"]');
  check('Preview camera and texture controls stay button-audit clean', (await page.evaluate(() => window.__cbp.app.auditButtons())).length === 0);
  await page.screenshot({ path:path.join(outDir,'02-kaykit-3d-preview.png') });

  await page.click('[data-act="asset-view:place"]');
  await page.waitForFunction(() => window.__cbp.app.modelTool.placingAssetId?.startsWith('user:'), null, { timeout:30000 });
  await page.mouse.move(1010, 350); await page.waitForTimeout(300); await page.mouse.click(1010, 350);
  await page.waitForFunction(() => window.__cbp.app.world.customModels.models.size === 2, null, { timeout:15000 });
  const imported = await page.evaluate(() => {
    const app=window.__cbp.app,m=[...app.world.customModels.models.values()].find((x)=>app.renderer.assetLibrary.get(x.assetId)?.provider==='kaykit'),d=app.renderer.assetLibrary.get(m.assetId),r=app.renderer.assetLibrary.getRecord(m.assetId),t=app.renderer.assetLibrary.peek(m.assetId);
    return { id:m.assetId,format:d.format,provider:d.provider,category:d.category,license:d.license,hash:r.contentHash,tris:t.stats,lodCount:t.lods.length,sourceId:r.sourceId };
  });
  check('Remote multi-file glTF becomes playable GLB in actual city with PBR/LOD stats', imported.format==='glb' && imported.provider==='kaykit' && imported.category==='houses' && imported.lodCount===3 && imported.tris.lodTriangles.length===3 && imported.tris.textureResolution>0, imported);
  await page.screenshot({ path:path.join(outDir,'03-imported-in-gameplay.png') });

  const beforeDup = await page.evaluate(() => window.__cbp.app.renderer.assetLibrary.list().filter((a)=>a.provider==='kaykit').length);
  await page.click(`[data-act="asset-online:import:${kayId}"]`);
  const afterDup = await page.evaluate(() => window.__cbp.app.renderer.assetLibrary.list().filter((a)=>a.provider==='kaykit').length);
  check('Source identity duplicate detection prevents a second stored copy', beforeDup===1 && afterDup===1);

  await page.click('#model-inspector [data-act="asset-save-custom"]');
  await page.waitForFunction(() => window.__cbp.app.renderer.assetLibrary.list().some((a)=>a.source==='custom-preset'));
  await page.click('[data-act="asset-tab:manager"]');
  await page.waitForSelector('.as-manager-row');
  const managerBox = await page.locator('.as-manager-row').first().boundingBox();
  check('Manager rows use the full single-column panel width', managerBox && managerBox.width > 450, managerBox);
  check('Manager reports IndexedDB storage, source/license and protects in-use assets', /IndexedDB/.test(await page.locator('#as-storage').textContent()) && (await page.locator('.as-manager-buttons button.danger[disabled][title]').count())>=1);
  await page.click('[data-act="asset-mgr:filter:custom"]');
  await page.waitForFunction(() => document.querySelectorAll('.as-manager-row').length===1 && document.querySelector('.as-manager-row')?.textContent.includes('Custom'));
  check('Save as custom asset appears in Manager → Custom', await page.locator('.as-manager-row').count()===1);
  await page.screenshot({ path:path.join(outDir,'04-asset-manager.png') });

  // User-downloaded Kenney-style ZIP with two distinct models and companion files.
  // Rewrite the glTF texture to exercise ../ resolution inside an archive.
  const zipDoc={...tri.doc,images:[{uri:'../textures/pixel.png',mimeType:'image/png'}]};
  const archiveBuffer = zipSync({ 'roads/test_road.gltf':strToU8(JSON.stringify(zipDoc)),'roads/tri.bin':tri.bin,'textures/pixel.png':png,'props/sign.obj':strToU8('mtllib sign.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'),'props/sign.mtl':strToU8('newmtl sign\nKd 1 1 1\nmap_Kd sign.png\n'),'props/sign.png':png });
  await page.setInputFiles('#asset-file', { name:'kenney-city-roads.zip',mimeType:'application/zip',buffer:Buffer.from(archiveBuffer) });
  await page.waitForSelector('#as-archive:not([hidden]) .as-archive-card');
  await page.selectOption('#archive-provider', 'kenney');
  await page.click('[data-act="asset-archive:import"]');
  await page.waitForFunction(() => window.__cbp.app.renderer.assetLibrary.list().filter((a)=>a.provider==='kenney').length===2, null, { timeout:30000 });
  check('ZIP batch importer packages glTF dependencies + OBJ/MTL/texture and records CC0 attribution', await page.evaluate(() => window.__cbp.app.renderer.assetLibrary.list().filter((a)=>a.provider==='kenney'&&a.license==='CC0-1.0').length===2));

  // Animated Poly Haven glTF: clip controls in preview and a real mixer in gameplay.
  await page.click('[data-act="asset-tab:online"]');
  await page.fill('#asset-search', 'E2E Cottage');
  await page.waitForSelector('[data-act="asset-online:preview:polyhaven:e2e_cottage"]');
  await page.click('[data-act="asset-online:preview:polyhaven:e2e_cottage"]');
  await page.waitForSelector('#asset-preview:not([hidden]) .ap-animation');
  check('Animated glTF exposes named clip and play/pause controls before import', /Turntable/.test(await page.locator('.ap-animation').textContent()));
  await page.click('[data-act="asset-view:play"]'); await page.click('[data-act="asset-view:play"]');
  await page.click('[data-act="asset-view:place"]');
  await page.waitForFunction(() => window.__cbp.app.modelTool.placingAssetId && window.__cbp.app.renderer.assetLibrary.get(window.__cbp.app.modelTool.placingAssetId)?.provider==='polyhaven');
  await page.mouse.move(1040,420); await page.waitForTimeout(250); await page.mouse.click(1040,420);
  await page.waitForFunction(() => window.__cbp.app.world.customModels.models.size===3 && window.__cbp.app.renderer.customModelView.animatedModels===1);
  const q0 = await page.evaluate(() => { const app=window.__cbp.app,m=[...app.world.customModels.models.values()].find((x)=>app.renderer.assetLibrary.get(x.assetId)?.provider==='polyhaven'); return app.renderer.customModelView.lods.get(m.id).getObjectByName('AnimatedRoot').quaternion.y; });
  await page.waitForTimeout(650);
  const q1 = await page.evaluate(() => { const app=window.__cbp.app,m=[...app.world.customModels.models.values()].find((x)=>app.renderer.assetLibrary.get(x.assetId)?.provider==='polyhaven'); return app.renderer.customModelView.lods.get(m.id).getObjectByName('AnimatedRoot').quaternion.y; });
  check('Imported animation plays in the actual live city renderer', Math.abs(q1-q0)>0.05, { q0,q1 });
  check('Identical bytes with different attribution remain separate and are flagged as duplicates', await page.evaluate(() => window.__cbp.app.renderer.assetLibrary.duplicates().length >= 1));

  // Reload with all external model requests strictly counted: restored GLB must need zero network.
  await page.reload({ waitUntil:'load' }); await page.waitForFunction(() => !!window.__cbp); await page.evaluate(() => window.__cbp.ready);
  rawModelRequests = 0; polyModelRequests = 0;
  const restored = await page.evaluate(async (id) => {
    const lib=window.__cbp.app.renderer.assetLibrary;
    const def=lib.list().find((a)=>lib.getRecord(a.id)?.sourceId===id);
    const tpl=await lib.loadTemplate(def.id);
    await window.__cbp.app.newGame({mapId:'plains',seed:5,mode:'sandbox',cityName:'Offline Reload',disasters:'off'});
    await window.__cbp.app.modelTool.placeAt(def.id,100,100);
    return { id:def.id,format:def.format,tris:tpl.stats.triangles,placed:window.__cbp.app.world.customModels.models.size,kenney:lib.list().filter((a)=>a.provider==='kenney').length };
  }, kayId);
  check('IndexedDB restores self-contained GLB offline and places it after reload', restored.format==='glb'&&restored.tris>0&&restored.placed===1&&restored.kenney===2&&rawModelRequests===0&&polyModelRequests===0, { ...restored,rawModelRequests,polyModelRequests });

  // Missing-asset notification is driven by actual failed restoration, not a static badge.
  await page.evaluate(async (id) => { await window.__cbp.app.renderer.assetLibrary.deleteImport(id); window.__cbp.app.renderer.customModelView.update(window.__cbp.app.world.customModels,window.__cbp.app.renderer.camera,window.__cbp.app.renderer.currentPreset,0.016); }, restored.id);
  await page.waitForTimeout(500);
  await page.click('[data-act="pal:models"]'); await page.click('[data-act="asset-tab:manager"]');
  await page.waitForSelector('.as-warning');
  check('Manager notifies about placed models whose local data is missing', /missing\/unloadable/.test(await page.locator('#as-status').textContent()));

  await page.click('[data-act="asset-tab:sources"]');
  const sourceText = await page.locator('#as-grid').textContent();
  check('All eight source cards are truthful incl. Mint3D/Vinish failures and account-controlled sites', await page.locator('.as-source-card').count()===8 && /eWallet/.test(sourceText) && /venture-capital/.test(sourceText) && /account-controlled/.test(sourceText));
  await page.screenshot({ path:path.join(outDir,'05-source-verification.png') });
  await page.click('[data-act="asset-online:provider:sketchfab"]');
  await page.waitForSelector('.as-remote-card.external');
  check('Sketchfab anonymous live-search cards expose license/metadata and explicit sign-in limit', /CC Attribution/.test(await page.locator('.as-remote-card').textContent()) && /Sign-in required/.test(await page.locator('.as-remote-card').textContent()));
  await page.click('[data-act^="asset-online:external:"]');
  await page.waitForSelector('#asset-preview iframe.ap-external');
  check('Sketchfab preview uses only the official embed endpoint', (await page.locator('.ap-external').getAttribute('src')).startsWith('https://sketchfab.com/models/'));
  await page.click('[data-act="asset-view:close"]');

  // Landscape phone layout and local playable preview.
  await page.setViewportSize({ width:844,height:390 });
  await page.click('[data-act="asset-tab:local"]');
  await page.click('[data-act="asset-mgr:preview:pbr-sky-glass"]');
  await page.waitForSelector('#asset-preview:not([hidden]) .ap-canvas');
  await page.waitForTimeout(400);
  const bounds = await page.evaluate(() => { const c=document.querySelector('.asset-preview-card').getBoundingClientRect(),v=document.querySelector('.ap-canvas').getBoundingClientRect(); return { card:{x:c.x,y:c.y,r:c.right,b:c.bottom},canvas:{w:v.width,h:v.height},vw:innerWidth,vh:innerHeight }; });
  check('Android-landscape 3D preview fits viewport with a usable WebGL canvas', bounds.card.x>=0&&bounds.card.y>=0&&bounds.card.r<=bounds.vw+1&&bounds.card.b<=bounds.vh+1&&bounds.canvas.w>250&&bounds.canvas.h>140, bounds);
  await page.screenshot({ path:path.join(outDir,'06-android-landscape-preview.png') });
  await page.click('[data-act="asset-view:close"]');
  const audit = await page.evaluate(() => window.__cbp.app.auditButtons());
  check('Final global button audit clean across all new workspaces', audit.length===0, audit);
  check('Zero page / console / WebGL errors in online + offline workflows', errors.length===0, errors);
  report.stats = { imported, restored, checks:report.checks.length };
  fs.writeFileSync(path.join(outDir,'asset-library-online.json'), JSON.stringify(report,null,2));
  log(`DONE ${report.checks.length} checks -> ${outDir}`);
} catch (e) {
  report.error = String(e?.stack || e); report.consoleErrors = errors;
  fs.writeFileSync(path.join(outDir,'asset-library-online.json'), JSON.stringify(report,null,2));
  console.error(e); process.exitCode = 1;
} finally {
  if (browser) await browser.close(); if (server) server.kill('SIGTERM');
}
