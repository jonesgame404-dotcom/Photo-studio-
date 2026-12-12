import { describe, expect, it, vi, afterEach } from 'vitest';
import * as THREE from 'three';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { zipSync, strToU8 } from 'fflate';
import { ASSET_SOURCES, RemoteCatalog, assertVerifiedDownloadUrl, classifyAssetText, filterRemoteAssets, verifiedSketchfabPageUrl, type RemoteAsset } from '../src/assets3d/remote';
import { ASSET_CATEGORIES, assetGroup, type AssetCategory } from '../src/assets3d/catalog';
import { inspectGltf, packGltfToGlb } from '../src/assets3d/gltfBundle';
import { ModelArchive } from '../src/assets3d/archive';
import { md5Hex, sha256Hex } from '../src/assets3d/hash';
import { parseGlbHeader, optimizeImportedLods, toBuiltAsset } from '../src/assets3d/loaders';
import { AssetLibrary, migrateImportRecord } from '../src/assets3d/library';
import { obbOverlaps } from '../src/realism/customModels';
import { RemoteDownloadManager } from '../src/assets3d/downloads';

const PNG_1PX = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), (c) => c.charCodeAt(0));

function triangleFixture() {
  // 3 vec3 positions (36 bytes) + 3 uint16 indices + 2 padding = 44 bytes.
  const bin = new Uint8Array(44);
  const f = new Float32Array(bin.buffer, 0, 9);
  f.set([0,0,0, 1,0,0, 0,1,0]);
  new Uint16Array(bin.buffer, 36, 3).set([0,1,2]);
  const doc = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0.2 } }],
    textures: [{ source: 0 }], images: [{ uri: 'textures/pixel.png', mimeType: 'image/png' }],
    buffers: [{ uri: 'tri.bin', byteLength: 44 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 6 }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0,0,0], max: [1,1,0] },
      { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    animations: [{ name: 'Pulse', channels: [], samplers: [] }],
  };
  return { bin, doc, gltf: strToU8(JSON.stringify(doc)) };
}

function remoteTriangle(provider: 'kaykit' | 'polyhaven' = 'kaykit'): RemoteAsset {
  const { doc } = triangleFixture();
  return {
    id: `${provider}:test_triangle`, provider, kind: 'model', name: 'Test Triangle', description: 'fixture',
    category: 'houses', group: 'buildings', topics: ['modern houses'], tags: [], formats: ['gltf'], license: 'CC0-1.0',
    attribution: 'Fixture CC0', sourceUrl: 'https://example.test', pageUrl: 'https://example.test',
    size: JSON.stringify(doc).length + 44 + PNG_1PX.length,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('verified source registry, URL policy and complete city taxonomy', () => {
  it('represents all requested sources truthfully and never marks account sites direct', () => {
    expect(ASSET_SOURCES.map((s) => s.id)).toEqual(expect.arrayContaining(['mint3d','vinish','polyhaven','kenney','quaternius','cgtrader','sketchfab','kaykit']));
    expect(ASSET_SOURCES.filter((s) => s.mode === 'direct').map((s) => s.id)).toEqual(['polyhaven','kaykit']);
    expect(ASSET_SOURCES.find((s) => s.id === 'mint3d')!.mode).toBe('unavailable');
    expect(ASSET_SOURCES.find((s) => s.id === 'vinish')!.mode).toBe('unavailable');
    expect(ASSET_SOURCES.find((s) => s.id === 'sketchfab')!.limitation).toMatch(/account|OAuth/i);
  });

  it('allows only HTTPS official provider file hosts and pinned KayKit commits', () => {
    expect(assertVerifiedDownloadUrl('https://dl.polyhaven.org/file/ph-assets/a.gltf', 'polyhaven').hostname).toBe('dl.polyhaven.org');
    expect(assertVerifiedDownloadUrl(`https://raw.githubusercontent.com/KayKit-Game-Assets/Repo/${'a'.repeat(40)}/a.gltf`, 'kaykit').protocol).toBe('https:');
    for (const bad of [
      'http://dl.polyhaven.org/a.gltf', 'https://user:pw@dl.polyhaven.org/a.gltf', 'https://evil.example/a.gltf',
    ]) expect(() => assertVerifiedDownloadUrl(bad, 'polyhaven')).toThrow();
    expect(() => assertVerifiedDownloadUrl('https://raw.githubusercontent.com/KayKit-Game-Assets/Repo/main/a.gltf', 'kaykit')).toThrow(/pinned/);
    expect(() => assertVerifiedDownloadUrl('https://raw.githubusercontent.com/someone/fork/a.gltf', 'kaykit')).toThrow();
    const uid = 'a'.repeat(32), official = `https://sketchfab.com/3d-models/city-${uid}`;
    expect(verifiedSketchfabPageUrl(official, uid)).toBe(official);
    expect(verifiedSketchfabPageUrl(`https://sketchfab.com/models/${uid}/`, uid)).toBe(`https://sketchfab.com/models/${uid}/`);
    for (const bad of ['javascript:alert(1)', official.replace('https:', 'http:'), official.replace('sketchfab.com', 'evil.example'), official.replace(uid, 'b'.repeat(32)), official.replace('sketchfab.com', 'user:pw@sketchfab.com')]) {
      expect(verifiedSketchfabPageUrl(bad, uid)).toBeUndefined();
    }
  });

  it('covers every requested building, infrastructure, vehicle and environment category', () => {
    const ids = new Set(ASSET_CATEGORIES.map((c) => c.id));
    const required = ['houses','apartments','skyscrapers','commercial','malls','factories','warehouses','offices','schools','hospitals','hotels','airports','railway-stations','roads','highways','bridges','tunnels','roundabouts','streetlights','traffic-signals','signs','parking','bus-stops','metro-stations','vehicles','buses','trucks','motorcycles','police-vehicles','fire-vehicles','ambulances','trains','airplanes','ships','trees','grass','forests','rocks','mountains','rivers','lakes','waterfalls','beaches','parks','street-decorations'];
    expect(required.filter((id) => !ids.has(id as any))).toEqual([]);
  });

  it('classifies and filters remote models by real metadata', () => {
    expect(classifyAssetText('Red Fire Engine').category).toBe('fire-vehicles');
    expect(classifyAssetText('Waterfall Cliff').category).toBe('waterfalls');
    const a = { ...remoteTriangle(), name: 'Modular City House', topics: ['modern houses'] };
    expect(filterRemoteAssets([a], 'city house', 'houses', 'buildings')).toHaveLength(1);
    expect(filterRemoteAssets([a], 'city house', 'roads', 'all')).toHaveLength(0);
    const chair = { ...a, id: 'chair', name: 'Armchair', group: 'props' as const, category: 'street-decorations' as const, topics: ['furniture'] };
    const infraChair = { ...chair, id: 'bench', name: 'Street Bench', group: 'infrastructure' as const };
    expect(filterRemoteAssets([chair, a], '', 'all', 'all').map((x) => x.id)).toEqual(['kaykit:test_triangle', 'chair']);
    expect(filterRemoteAssets([infraChair], '', 'all', 'props')).toHaveLength(1);
  });

  it('preserves all 49 city categories through import, grouping, filtering and collision policy', async () => {
    const lib = new AssetLibrary(); await lib.init();
    const categories = ASSET_CATEGORIES.map((c) => c.id).filter((id): id is AssetCategory => id !== 'all' && id !== 'imported');
    expect(categories).toHaveLength(49);
    for (const [index, category] of categories.entries()) {
      const groups = [new THREE.Group(), new THREE.Group(), new THREE.Group()] as [THREE.Group, THREE.Group, THREE.Group];
      const built = { lods: groups, footprint: [2, 2] as [number, number], height: 2, nightMaterials: [], dispose: () => undefined };
      const { def, duplicate } = await lib.importFileDetailed({ name: `${category}.glb`, buffer: new Uint8Array([index + 1]).buffer }, { category, displayName: `Coverage ${category}`, allowDuplicate: true }, built);
      expect(duplicate).toBe(false);
      expect(def.group).toBe(assetGroup(category));
      expect(def.collision).toMatch(/^(solid|ground|overpass|none)$/);
      expect(lib.search(`Coverage ${category}`, category).map((d) => d.id)).toContain(def.id);
    }
  });

  it('ships a pinned KayKit manifest whose declared dependencies are complete', () => {
    const manifest = JSON.parse(readFileSync('public/models/kaykit-remote.json', 'utf8'));
    expect(manifest.models.length).toBeGreaterThanOrEqual(230);
    for (const m of manifest.models) {
      expect(m.provider).toBe('kaykit');
      expect(m.thumbnail, 'pack artwork is not a per-model thumbnail').toBeUndefined();
      expect(() => assertVerifiedDownloadUrl(m.url, 'kaykit')).not.toThrow();
      expect(m.size).toBeGreaterThan(0);
      expect(m.resources.length).toBeGreaterThanOrEqual(1);
      for (const r of m.resources) expect(() => assertVerifiedDownloadUrl(r.url, 'kaykit')).not.toThrow();
    }
  });
});

describe('checksums, self-contained glTF/GLB packing and safe ZIP batches', () => {
  it('matches reference MD5 and SHA-256 implementations', async () => {
    for (const text of ['', 'abc', 'CITY BUILDER PRO verified downloads']) {
      const bytes = strToU8(text);
      expect(md5Hex(bytes)).toBe(createHash('md5').update(bytes).digest('hex'));
      const expected = createHash('sha256').update(new Uint8Array([0,0,0,bytes.length, ...bytes])).digest('hex');
      expect(await sha256Hex(bytes)).toBe(expected);
      vi.stubGlobal('crypto', undefined);
      expect(await sha256Hex(bytes), 'pure SHA-256 fallback on non-secure LAN origins').toBe(expected);
      vi.unstubAllGlobals();
    }
  });

  it('embeds external geometry and textures into a valid GLB while retaining PBR/animation metadata', () => {
    const { gltf, bin } = triangleFixture();
    const packed = packGltfToGlb(gltf, new Map([['tri.bin', bin], ['textures/pixel.png', PNG_1PX]]));
    const header = parseGlbHeader(packed.glb);
    expect(header.version).toBe(2); expect(header.length).toBe(packed.glb.byteLength);
    const doc = header.json as any;
    expect(doc.buffers).toHaveLength(1); expect(doc.buffers[0].uri).toBeUndefined();
    expect(doc.images[0].uri).toBeUndefined(); expect(Number.isInteger(doc.images[0].bufferView)).toBe(true);
    expect(packed.inspection).toMatchObject({ triangles: 1, materials: 1, textures: 1, animations: ['Pulse'], hasPbr: true });
  });

  it('rejects missing dependencies, traversal, decoder-dependent models and corrupt buffer ranges', () => {
    const { gltf, bin } = triangleFixture();
    expect(() => packGltfToGlb(gltf, new Map([['tri.bin', bin]]))).toThrow(/Missing texture/);
    expect(() => packGltfToGlb(gltf, new Map([['tri.bin', bin.subarray(0, 10)], ['textures/pixel.png', PNG_1PX]]))).toThrow(/Truncated/);
    const draco = JSON.parse(new TextDecoder().decode(gltf)); draco.extensionsRequired = ['KHR_draco_mesh_compression'];
    expect(() => packGltfToGlb(strToU8(JSON.stringify(draco)))).toThrow(/decoder/);
    expect(inspectGltf(draco).triangles).toBe(1);
  });

  it('resolves ZIP-relative ../ textures, blocks zip-slip entries and imports OBJ companions', () => {
    const { doc, bin } = triangleFixture();
    const zipDoc = { ...doc, images: [{ uri: '../textures/pixel.png', mimeType: 'image/png' }] };
    const zipped = zipSync({
      'pack/model.gltf': strToU8(JSON.stringify(zipDoc)), 'pack/tri.bin': bin, 'textures/pixel.png': PNG_1PX,
      'props/sign.obj': strToU8('mtllib sign.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n'),
      'props/sign.mtl': strToU8('newmtl sign\nKd 1 1 1\nmap_Kd sign.png\n'), 'props/sign.png': PNG_1PX,
      '../../outside.txt': strToU8('must not escape'),
    });
    const archive = ModelArchive.fromZip(zipped.buffer as ArrayBuffer);
    expect(archive.files.has('outside.txt')).toBe(false);
    expect(archive.candidates()).toHaveLength(2);
    const glb = archive.toImportedFile('pack/model.gltf');
    expect(glb.name).toBe('model.glb'); expect(parseGlbHeader(glb.buffer).version).toBe(2);
    const obj = archive.toImportedFile('props/sign.obj');
    expect(obj.mtlBuffer?.byteLength).toBeGreaterThan(0); expect(obj.resources?.[0].path).toBe('props/sign.png');
  });

  it('migrates v1 records without inventing a license and reduces real LOD triangle counts', async () => {
    const migrated = migrateImportRecord({ id: 'user:old', name: 'Community Hospital.obj', format: 'obj', buffer: new ArrayBuffer(8), footprint: [10,10], height: 8, createdAt: 1 });
    expect(migrated.schema).toBe(2); expect(migrated.category).toBe('hospitals'); expect(migrated.license).toMatch(/Unverified/);
    const asset = toBuiltAsset(new THREE.Mesh(new THREE.PlaneGeometry(4, 4, 20, 20), new THREE.MeshStandardMaterial()), null);
    await optimizeImportedLods(asset);
    expect(asset.stats!.triangles).toBe(800);
    expect(asset.stats!.lodTriangles![1]).toBeLessThan(800);
    expect(asset.stats!.lodTriangles![2]).toBeLessThan(asset.stats!.lodTriangles![1]);
    asset.dispose();
  });

  it('uses exact rotated OBB collision checks', () => {
    expect(obbOverlaps({ x:0,z:0,width:10,depth:4,rotY:Math.PI/4 }, { x:4,z:0,width:4,depth:4,rotY:0 })).toBe(true);
    expect(obbOverlaps({ x:0,z:0,width:10,depth:4,rotY:0 }, { x:12,z:0,width:4,depth:4,rotY:0 })).toBe(false);
  });
});

describe('Poly Haven file plans and resumable verified downloader', () => {
  it('uses live file-manifest include maps, exact sizes and physical dimensions', async () => {
    const { gltf, bin } = triangleFixture();
    const rootUrl = 'https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/test/test.gltf';
    const binUrl = 'https://dl.polyhaven.org/file/ph-assets/Models/gltf/1k/test/test.bin';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ gltf: { '1k': { gltf: {
      url: rootUrl, size: gltf.length, md5: md5Hex(gltf), include: { 'tri.bin': { url: binUrl, size: bin.length, md5: md5Hex(bin) } },
    } } } }), { status: 200 })));
    const asset = { ...remoteTriangle('polyhaven'), dimensions: [0.85, 0.76, 1.06] as [number, number, number] };
    const plan = await new RemoteCatalog().plan(asset, '2k'); // falls back to available 1K
    expect(plan.root.url).toBe(rootUrl); expect(plan.resources[0].uri).toBe('tri.bin');
    expect(plan.totalBytes).toBe(gltf.length + bin.length); expect(plan.targetFootprint).toEqual([0.85, 0.76]);
  });

  it('pauses a real stream and resumes with an exact Range request before packing a valid GLB', async () => {
    const { gltf, bin } = triangleFixture();
    const asset = remoteTriangle();
    const rootUrl = `https://raw.githubusercontent.com/KayKit-Game-Assets/Test/${'a'.repeat(40)}/tri.gltf`;
    const binUrl = rootUrl.replace(/tri\.gltf$/, 'tri.bin');
    const texUrl = rootUrl.replace(/tri\.gltf$/, 'textures/pixel.png');
    const plan = {
      name: 'tri.gltf', format: 'gltf' as const,
      root: { uri: 'tri.gltf', url: rootUrl, size: gltf.length, md5: md5Hex(gltf) },
      resources: [
        { uri: 'tri.bin', url: binUrl, size: bin.length, md5: md5Hex(bin) },
        { uri: 'textures/pixel.png', url: texUrl, size: PNG_1PX.length },
      ], totalBytes: gltf.length + bin.length + PNG_1PX.length,
    };
    const ranges: string[] = [];
    let abortedFirst = false;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u === rootUrl) return new Response(gltf, { status: 200 });
      if (u === texUrl) return new Response(PNG_1PX, { status: 200 });
      const range = new Headers(init?.headers).get('Range') ?? '';
      ranges.push(range);
      if (!range) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bin.subarray(0, 12));
            init?.signal?.addEventListener('abort', () => { abortedFirst = true; controller.error(new DOMException('Aborted', 'AbortError')); });
          },
        }), { status: 200 });
      }
      expect(range).toBe('bytes=12-');
      return new Response(bin.subarray(12), { status: 206, headers: { 'Content-Range': `bytes 12-${bin.length - 1}/${bin.length}` } });
    });
    vi.stubGlobal('fetch', fetchMock as typeof fetch);
    const manager = new RemoteDownloadManager({ plan: async () => plan } as unknown as RemoteCatalog);
    const pending = manager.download(asset);
    await vi.waitFor(() => { if (manager.list()[0]?.loaded < gltf.length + 12) throw new Error('waiting for partial bytes'); });
    manager.pause(`1k:${asset.id}`);
    await vi.waitFor(() => { if (manager.list()[0]?.state !== 'paused') throw new Error('not paused'); });
    expect(abortedFirst).toBe(true);
    manager.resume(`1k:${asset.id}`);
    const result = await pending;
    expect(ranges).toEqual(['', 'bytes=12-']);
    expect(parseGlbHeader(result.buffer).version).toBe(2);
    expect(result.inspection.triangles).toBe(1);
    expect(manager.list()[0]).toMatchObject({ state: 'complete', rangeSupported: true });
  });

  it('rejects checksum mismatches instead of yielding a broken model', async () => {
    const { gltf } = triangleFixture();
    const asset = remoteTriangle();
    const plan = { name: 'bad.gltf', format: 'gltf' as const, root: { uri: 'bad.gltf', url: 'https://dl.polyhaven.org/bad.gltf', size: gltf.length, md5: '0'.repeat(32) }, resources: [], totalBytes: gltf.length };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(gltf)));
    const manager = new RemoteDownloadManager({ plan: async () => plan } as unknown as RemoteCatalog);
    await expect(manager.download({ ...asset, provider: 'polyhaven', id: 'polyhaven:bad' })).rejects.toThrow(/MD5/);
    expect(manager.list()[0].state).toBe('error');
  });
});
