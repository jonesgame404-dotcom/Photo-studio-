import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GameWorld } from '../src/sim/world/world';
import { CustomModelStore, resolveModelSnap, groundY, DEFAULT_MODEL_SNAP } from '../src/realism/customModels';
import { PROCEDURAL_ASSETS, missingCategories, searchAssets } from '../src/assets3d/catalog';
import { computeNormalization, detectFormat, parseGlbHeader } from '../src/assets3d/loaders';
import { CoherenceVisibility, frustumBoxVisible } from '../src/realism/occlusion';
import { sanitizeEnvironmentConfig, validateGeoSelection, DEFAULT_ENVIRONMENT } from '../src/tiles/environmentConfig';
import { readFileSync } from 'node:fs';

function worldWithRoad(): GameWorld {
  const w = new GameWorld({ mapId: 'plains', seed: 42, mode: 'creative' });
  const r = w.commitRoad({
    mode: 'straight', roadClass: 'two_lane', elevation: 0,
    start: { x: -130, z: 0 }, end: { x: 130, z: 0 },
    snap: { snapNodes: true, snapEdges: true, angleSnap: false, gridSnap: false },
  });
  expect(r.committed).toBe(true);
  return w;
}

describe('3D asset catalog (spec section B)', () => {
  it('covers every requested category with original editable PBR assets', () => {
    expect(missingCategories(PROCEDURAL_ASSETS)).toEqual([]);
    expect(PROCEDURAL_ASSETS.length).toBeGreaterThanOrEqual(25);
  });

  it('multi-token search filters across names, tags, formats and categories', () => {
    expect(searchAssets(PROCEDURAL_ASSETS, 'glass tower').some((a) => a.id === 'pbr-sky-glass')).toBe(true);
    expect(searchAssets(PROCEDURAL_ASSETS, '', 'hospitals').map((a) => a.id)).toContain('pbr-hospital');
    expect(searchAssets(PROCEDURAL_ASSETS, 'bus', 'buses')).toHaveLength(1);
    expect(searchAssets(PROCEDURAL_ASSETS, 'zzzz-nothing')).toHaveLength(0);
    expect(searchAssets(PROCEDURAL_ASSETS, '', 'imported')).toHaveLength(0);
  });
});

describe('placed model snapping & placement', () => {
  it('grid snaps position and 15° angle snaps rotation', () => {
    const w = worldWithRoad();
    const r = resolveModelSnap(w, 213, 179, 0.4, [10, 10], 1, { gridSnap: true, gridSize: 8, roadSnap: false, angleSnap: true });
    expect(r.x % 8).toBe(0);
    expect(r.z % 8).toBe(0);
    expect(Math.abs((r.rotY / (Math.PI / 12)) - Math.round(r.rotY / (Math.PI / 12)))).toBeLessThan(1e-9);
    expect(r.roadEdgeId).toBeNull();
  });

  it('road snapping aligns frontage setback and faces the carriageway', () => {
    const w = worldWithRoad();
    const r = resolveModelSnap(w, 10, 22, 0, [12, 10], 1, { ...DEFAULT_MODEL_SNAP, roadSnap: true });
    expect(r.roadEdgeId).not.toBeNull();
    // Setback = 9 + depth/2 = 14 m north of the road centerline.
    expect(r.z).toBeCloseTo(14, 5);
    expect(Math.abs(r.x - 10)).toBeLessThan(1e-6);
  });

  it('clamps to city bounds and computes elevated ground height', () => {
    const w = worldWithRoad();
    const r = resolveModelSnap(w, 9999, -9999, 0, [8, 8], 1, { ...DEFAULT_MODEL_SNAP, roadSnap: false });
    expect(Math.abs(r.x)).toBeLessThanOrEqual(576);
    expect(Math.abs(r.z)).toBeLessThanOrEqual(576);
    expect(groundY(w, 0, 0, 25)).toBeCloseTo(groundY(w, 0, 0, 0) + 25, 5);
  });
});

describe('CustomModelStore history, clipboard & persistence', () => {
  it('supports place / move / rotate / scale / elevate / replace / duplicate / copy-paste / delete with undo-redo', () => {
    const w = worldWithRoad();
    const st = new CustomModelStore();
    const a = st.add({ assetId: 'pbr-sky-glass', x: 0, y: 5, z: 0, rotY: 0, scale: 1, elevOffset: 0 });
    st.update(a.id, { rotY: Math.PI / 2 }, 'Rotate model');
    st.update(a.id, { scale: 1.5 }, 'Scale model');
    st.update(a.id, { elevOffset: 12, y: 17 }, 'Adjust elevation');
    st.replaceAsset(a.id, 'pbr-sky-twist');
    expect(st.models.get(a.id)!.assetId).toBe('pbr-sky-twist');
    const dup = st.duplicate(a.id)!;
    expect(st.models.size).toBe(2);
    expect(dup.x).toBe(a.x + 8);
    expect(st.copy(a.id)).toBe(true);
    const pasted = st.paste(40, -30, w)!;
    expect(pasted.scale).toBe(1.5);
    expect(st.models.size).toBe(3);
    st.remove(dup.id);
    expect(st.models.size).toBe(2);
    // Undo all the way back to empty, then redo everything.
    let guard = 0;
    while (st.canUndo && guard++ < 30) st.undo();
    expect(st.models.size).toBe(0);
    guard = 0;
    while (st.canRedo && guard++ < 30) st.redo();
    expect(st.models.size).toBe(2);
  });

  it('previewTransform does not spam history; commitTransform records one undo entry', () => {
    const st = new CustomModelStore();
    const a = st.add({ assetId: 'pbr-house-modern', x: 0, y: 0, z: 0, rotY: 0, scale: 1, elevOffset: 0 });
    const before = { ...a };
    for (let i = 1; i <= 40; i++) st.previewTransform(a.id, { x: i });
    st.commitTransform(a.id, before);
    st.undo();
    expect(st.models.get(a.id)!.x).toBe(0);
    st.undo();
    expect(st.models.size).toBe(0);
  });

  it('round-trips through world snapshots and restores older saves without customModels', () => {
    const w = worldWithRoad();
    const m = w.customModels.add({ assetId: 'pbr-tree-oak', x: 12, y: 3, z: -8, rotY: 1.1, scale: 1.2, elevOffset: 2 });
    w.environment = { ...DEFAULT_ENVIRONMENT, enabled: true, provider: 'ogc', customUrl: '/dev-fixtures/ogc-tiles/tileset.json' };
    const snap = w.createSnapshot();
    const json = JSON.parse(JSON.stringify(snap));
    // Scan structured keys/values (not random base64 terrain blobs, which match any short base64 pattern by chance).
    const leakScan = (v: unknown): boolean => {
      if (!v || typeof v !== 'object') return typeof v === 'string' && /^(AIza[0-9A-Za-z_-]{30,}|ya29\.)/.test(v);
      return Object.entries(v as Record<string, unknown>).some(([k, val]) => /apiKey|apiToken|sessionToken|accessToken/i.test(k) || leakScan(val));
    };
    expect(leakScan(json)).toBe(false);
    expect(JSON.stringify(json.environment)).not.toContain('key=');
    expect(Object.keys(json.environment).sort()).toEqual(['anchorX', 'anchorZ', 'customUrl', 'enabled', 'geo', 'provider']);
    const w2 = worldWithRoad();
    w2.restoreSnapshot(json);
    expect(w2.customModels.models.get(m.id)?.assetId).toBe('pbr-tree-oak');
    expect(w2.customModels.models.get(m.id)?.scale).toBeCloseTo(1.2);
    expect(w2.environment.provider).toBe('ogc');
    // Backward compatibility: pre-18 snapshots lack both fields.
    delete json.customModels;
    delete json.environment;
    const w3 = worldWithRoad();
    expect(() => w3.restoreSnapshot(json)).not.toThrow();
    expect(w3.customModels.models.size).toBe(0);
    expect(w3.environment.enabled).toBe(false);
  });

  it('sanitizes corrupted placed-model payloads', () => {
    const st = new CustomModelStore();
    st.restore([null, { assetId: 'x', x: NaN }, { assetId: 'ok', x: 5000, z: 0, scale: 999, elevOffset: -999 }]);
    expect(st.models.size).toBe(1);
    const m = Array.from(st.models.values())[0];
    expect(m.x).toBe(576);
    expect(m.scale).toBeLessThanOrEqual(20);
    expect(m.elevOffset).toBeGreaterThanOrEqual(-100);
  });

  it('interleaves model edits chronologically with world build undo/redo', () => {
    const w = worldWithRoad();
    const m = w.customModels.add({ assetId: 'pbr-house-modern', x: 300, y: 0, z: 300, rotY: 0, scale: 1, elevOffset: 0 });
    const r = w.undo();
    expect(r.ok).toBe(true);
    expect(w.customModels.models.has(m.id)).toBe(false);
    const rr = w.redo();
    expect(rr.ok).toBe(true);
    expect(w.customModels.models.has(m.id)).toBe(true);
  });
});

describe('model import helpers (GLB / glTF / FBX / OBJ)', () => {
  it('detects supported extensions and rejects others', () => {
    expect(detectFormat('Tower.GLB')).toBe('glb');
    expect(detectFormat('scene.gltf')).toBe('gltf');
    expect(detectFormat('mesh.fbx')).toBe('fbx');
    expect(detectFormat('mesh.obj')).toBe('obj');
    expect(detectFormat('materials.mtl')).toBe('obj');
    expect(detectFormat('evil.exe')).toBeNull();
  });

  it('validates every bundled CC0 GLB header & JSON chunk', () => {
    const manifest = JSON.parse(readFileSync('public/models/manifest.json', 'utf8'));
    expect(manifest.models.length).toBeGreaterThanOrEqual(10);
    for (const m of manifest.models) {
      const buf = readFileSync(`public/${m.url.replace(/^\//, '')}`);
      const h = parseGlbHeader(new Uint8Array(buf));
      expect(h.version).toBe(2);
      expect(h.length).toBe(buf.byteLength);
      expect((h.json as { asset: { version: string } }).asset.version).toBe('2.0');
    }
  });

  it('rejects non-GLB binaries', () => {
    expect(() => parseGlbHeader(new Uint8Array(64))).toThrow(/magic/);
  });

  it('normalizes arbitrary model scale to metric ground-pivot footprint', () => {
    const size = new THREE.Vector3(2, 3.3, 2);
    const center = new THREE.Vector3(0, 1.65, 0);
    const n = computeNormalization(size, center, 0, [24, 24]);
    expect(n.scale).toBeCloseTo(12);
    expect(n.offset.y).toBeCloseTo(0);
    // Tiny/large unlabeled imports auto-fit to a sane 16 m footprint.
    const auto = computeNormalization(new THREE.Vector3(5000, 10, 5000), new THREE.Vector3(0, 5, 0), 0, null);
    expect(auto.scale).toBeLessThan(0.01);
  });

  it('verifies the local OGC 3D Tiles fixture is well-formed and licensed', () => {
    const ts = JSON.parse(readFileSync('public/dev-fixtures/ogc-tiles/tileset.json', 'utf8'));
    expect(ts.asset.version).toBe('1.1');
    expect(ts.asset.copyright).toContain('CC0');
    expect(ts.root.content.uri).toBe('tile-coarse.glb');
    expect(ts.root.children[0].geometricError).toBe(0);
    for (const f of ['tile-coarse.glb', 'tile-fine.glb']) {
      expect(parseGlbHeader(new Uint8Array(readFileSync(`public/dev-fixtures/ogc-tiles/${f}`))).version).toBe(2);
    }
  });
});

describe('WebGL2 occlusion coherence & frustum culling', () => {
  it('never stalls on queries and applies hysteresis against single-frame pop-in', () => {
    const c = new CoherenceVisibility(2);
    expect(c.shouldSubmit(1)).toBe(true);
    c.markSubmitted(1, {});
    expect(c.shouldSubmit(1)).toBe(false); // awaiting GPU result next frame
    expect(c.resolve(1, false)).toBe(true); // 1st occluded frame: still visible (hysteresis)
    expect(c.resolve(1, false)).toBe(false); // sustained occlusion hides it
    expect(c.visible(1)).toBe(false);
    expect(c.resolve(1, true)).toBe(true); // immediately visible again
    expect(c.visible(1)).toBe(true);
  });

  it('frustum-culls out-of-view model bounds', () => {
    const cam = new THREE.PerspectiveCamera(50, 1.6, 0.5, 1000);
    cam.position.set(0, 50, 100);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld();
    const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    expect(frustumBoxVisible(frustum, new THREE.Box3(new THREE.Vector3(-5, 0, -5), new THREE.Vector3(5, 30, 5)))).toBe(true);
    expect(frustumBoxVisible(frustum, new THREE.Box3(new THREE.Vector3(0, 0, 400), new THREE.Vector3(10, 30, 410)))).toBe(false);
  });
});

describe('Google environment config compliance', () => {
  it('validates geographic selections', () => {
    expect(validateGeoSelection({ latDeg: 91, lonDeg: 0, radiusKm: 2, quality: 'balanced' })).toMatch(/Latitude/);
    expect(validateGeoSelection({ latDeg: 10, lonDeg: 200, radiusKm: 2, quality: 'balanced' })).toMatch(/Longitude/);
    expect(validateGeoSelection({ latDeg: 10, lonDeg: 20, radiusKm: 99, quality: 'balanced' })).toMatch(/radius/);
    expect(validateGeoSelection(DEFAULT_ENVIRONMENT.geo)).toBeNull();
  });

  it('strips embedded credentials from URLs and clamps hostile values', () => {
    const cfg = sanitizeEnvironmentConfig({
      enabled: true, provider: 'ogc', customUrl: 'https://example.com/tileset.json?key=SECRET',
      geo: { latDeg: 999, lonDeg: -999, radiusKm: 0, quality: 'ultra-x' }, anchorX: 99999,
    });
    expect(cfg.customUrl).toBeUndefined();
    expect(cfg.geo.latDeg).toBe(85);
    expect(cfg.geo.lonDeg).toBe(-180);
    expect(cfg.geo.radiusKm).toBe(0.25);
    expect(cfg.geo.quality).toBe('balanced');
    expect(cfg.anchorX).toBe(576);
  });
});
