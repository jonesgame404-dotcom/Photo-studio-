import * as THREE from 'three';
import { ASSET_CATEGORIES, PROCEDURAL_ASSETS, cc0ToAsset, searchAssets, type AssetCategory, type AssetDef } from './catalog';
import { buildProceduralAsset, type BuiltAsset } from './pbrModels';
import { importUserModel, loadBundledGlb, detectFormat, type ImportedFile } from './loaders';

interface ImportRecord {
  id: string;
  name: string;
  format: string;
  buffer: ArrayBuffer;
  mtlBuffer?: ArrayBuffer;
  footprint: [number, number];
  height: number;
  createdAt: number;
}

/** Tiny IndexedDB store for user-imported models (falls back to in-memory when unavailable). */
class ImportStore {
  private db: Promise<IDBDatabase | null> | null = null;
  private mem = new Map<string, ImportRecord>();

  private open(): Promise<IDBDatabase | null> {
    if (this.db) return this.db;
    this.db = new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') return resolve(null);
      try {
        const req = indexedDB.open('cbp-3d-assets', 1);
        req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains('models')) req.result.createObjectStore('models', { keyPath: 'id' }); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        setTimeout(() => resolve(null), 2500);
      } catch { resolve(null); }
    });
    return this.db;
  }

  async all(): Promise<ImportRecord[]> {
    const d = await this.open();
    if (!d) return Array.from(this.mem.values());
    return new Promise((resolve) => {
      const tx = d.transaction('models', 'readonly');
      const req = tx.objectStore('models').getAll();
      req.onsuccess = () => resolve((req.result as ImportRecord[]) ?? []);
      req.onerror = () => resolve([]);
    });
  }

  async get(id: string): Promise<ImportRecord | null> {
    const d = await this.open();
    if (!d) return this.mem.get(id) ?? null;
    return new Promise((resolve) => {
      const req = d.transaction('models', 'readonly').objectStore('models').get(id);
      req.onsuccess = () => resolve((req.result as ImportRecord) ?? null);
      req.onerror = () => resolve(null);
    });
  }

  async put(rec: ImportRecord): Promise<void> {
    const d = await this.open();
    if (!d) { this.mem.set(rec.id, rec); return; }
    await new Promise<void>((resolve, reject) => {
      const tx = d.transaction('models', 'readwrite');
      tx.objectStore('models').put(rec);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new Error('Could not persist imported model (storage full?)'));
    });
  }

  async delete(id: string): Promise<void> {
    const d = await this.open();
    if (!d) { this.mem.delete(id); return; }
    await new Promise<void>((resolve) => {
      const tx = d.transaction('models', 'readwrite');
      tx.objectStore('models').delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  }
}

export class AssetLibrary {
  private defs = new Map<string, AssetDef>();
  private cache = new Map<string, BuiltAsset>();
  private pending = new Map<string, Promise<BuiltAsset>>();
  private lru: string[] = [];
  private thumbs = new Map<string, string>();
  private imports = new ImportStore();
  private thumbRenderer: THREE.WebGLRenderer | null = null;
  private maxCached = 28;
  private maxTexSize = 1024;
  private night01 = 0;
  ready = false;
  cc0Loaded = false;

  async init(): Promise<void> {
    for (const a of PROCEDURAL_ASSETS) this.defs.set(a.id, a);
    // Bundled CC0 manifest (optional in bare dev servers).
    try {
      const res = await fetch('models/manifest.json');
      if (res.ok) {
        const manifest = await res.json();
        for (const m of manifest.models ?? []) this.defs.set(m.id, cc0ToAsset(m));
        this.cc0Loaded = true;
      }
    } catch { /* offline / missing pack: procedural assets still available */ }
    // Restore user imports.
    try {
      for (const rec of await this.imports.all()) {
        this.defs.set(rec.id, this.recordToDef(rec));
      }
    } catch { /* ignore corrupt import store */ }
    this.ready = true;
  }

  private recordToDef(rec: ImportRecord): AssetDef {
    return {
      id: rec.id, name: rec.name.replace(/\.[^.]+$/, ''), category: 'monuments',
      tags: ['imported', rec.format, 'custom', 'user'], source: 'user-import', format: rec.format as AssetDef['format'],
      license: 'User supplied', attribution: `Imported by player (${rec.format.toUpperCase()}) — ensure you have redistribution rights.`,
      footprint: rec.footprint, height: rec.height, scalable: true, roadOriented: false,
    };
  }

  list(): AssetDef[] { return Array.from(this.defs.values()); }
  categories(): typeof ASSET_CATEGORIES { return ASSET_CATEGORIES; }
  get(id: string): AssetDef | undefined { return this.defs.get(id); }
  search(q: string, cat: AssetCategory | 'all' | 'imported' = 'all'): AssetDef[] { return searchAssets(this.list(), q, cat); }

  private touchLru(id: string): void {
    const i = this.lru.indexOf(id);
    if (i >= 0) this.lru.splice(i, 1);
    this.lru.push(id);
    while (this.lru.length > this.maxCached) {
      const evict = this.lru.shift()!;
      const tpl = this.cache.get(evict);
      tpl?.dispose();
      this.cache.delete(evict);
    }
  }

  async loadTemplate(id: string): Promise<BuiltAsset> {
    const hit = this.cache.get(id);
    if (hit) { this.touchLru(id); return hit; }
    const pend = this.pending.get(id);
    if (pend) return pend;
    const def = this.defs.get(id);
    if (!def) throw new Error(`Unknown asset ${id}`);
    const p = (async () => {
      let tpl: BuiltAsset;
      if (def.source === 'procedural-pbr') tpl = buildProceduralAsset(id);
      else if (def.source === 'glb-cc0' && def.url) tpl = await loadBundledGlb(def.url, def.footprint, this.maxTexSize);
      else {
        const rec = await this.imports.get(id);
        if (!rec) throw new Error('Imported model data is missing from local storage.');
        const r = await importUserModel({ name: rec.name, buffer: rec.buffer, mtlBuffer: rec.mtlBuffer }, this.maxTexSize);
        tpl = r.asset;
      }
      this.cache.set(id, tpl);
      this.touchLru(id);
      this.applyNightTo(tpl);
      return tpl;
    })();
    this.pending.set(id, p);
    try { return await p; } finally { this.pending.delete(id); }
  }

  isLoaded(id: string): boolean { return this.cache.has(id); }
  peek(id: string): BuiltAsset | undefined { return this.cache.get(id); }

  async importFile(file: ImportedFile): Promise<AssetDef> {
    const format = detectFormat(file.name);
    if (!format) throw new Error('Use a .glb, .gltf, .fbx or .obj file.');
    const { asset } = await importUserModel(file, this.maxTexSize);
    const id = `user:${Date.now().toString(36)}:${Math.floor(Math.random() * 1e6).toString(36)}`;
    const rec: ImportRecord = {
      id, name: file.name, format, buffer: file.buffer, mtlBuffer: file.mtlBuffer,
      footprint: asset.footprint, height: asset.height, createdAt: Date.now(),
    };
    await this.imports.put(rec);
    const def = this.recordToDef(rec);
    this.defs.set(id, def);
    this.cache.set(id, asset);
    this.touchLru(id);
    this.applyNightTo(asset);
    return def;
  }

  async deleteImport(id: string): Promise<void> {
    const def = this.defs.get(id);
    if (!def || def.source !== 'user-import') return;
    await this.imports.delete(id);
    this.defs.delete(id);
    this.cache.get(id)?.dispose();
    this.cache.delete(id);
    this.thumbs.delete(id);
  }

  setNight(night01: number): void {
    if (Math.abs(night01 - this.night01) < 0.02) return;
    this.night01 = night01;
    for (const tpl of this.cache.values()) this.applyNightTo(tpl);
  }

  private applyNightTo(tpl: BuiltAsset): void {
    for (const m of tpl.nightMaterials) {
      const base = (m.userData.cbpBaseEmissive as number | undefined) ?? 0.8;
      m.emissiveIntensity = this.night01 * base;
    }
  }

  setTextureBudget(px: number): void { this.maxTexSize = px; }

  /** Android onTrimMemory / low-memory: evict cached templates & thumbnails. */
  /** Releases the secondary offscreen WebGL context (cached data-URL thumbnails remain). */
  releaseThumbnailRenderer(): void {
    if (!this.thumbRenderer) return;
    this.thumbRenderer.dispose();
    this.thumbRenderer.forceContextLoss();
    this.thumbRenderer = null;
  }

  trimMemory(aggressive = false): void {
    const keep = aggressive ? 4 : Math.floor(this.maxCached / 2);
    while (this.lru.length > keep) {
      const id = this.lru.shift()!;
      this.cache.get(id)?.dispose();
      this.cache.delete(id);
    }
    if (aggressive) { this.thumbs.clear(); this.releaseThumbnailRenderer(); }
  }

  async thumbnail(id: string): Promise<string> {
    const hit = this.thumbs.get(id);
    if (hit) return hit;
    const tpl = await this.loadTemplate(id);
    if (!this.thumbRenderer) {
      const cv = document.createElement('canvas');
      cv.width = 192; cv.height = 144;
      this.thumbRenderer = new THREE.WebGLRenderer({ canvas: cv, antialias: true, alpha: true, preserveDrawingBuffer: true });
      this.thumbRenderer.setSize(192, 144, false);
      this.thumbRenderer.toneMapping = THREE.ACESFilmicToneMapping;
      this.thumbRenderer.outputColorSpace = THREE.SRGBColorSpace;
    }
    const r = this.thumbRenderer;
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera(38, 192 / 144, 0.1, 5000);
    scene.add(new THREE.HemisphereLight('#dfeaff', '#5a6058', 1.4));
    const sun = new THREE.DirectionalLight('#fff3df', 2.4);
    sun.position.set(1, 1.6, 1.1);
    scene.add(sun);
    const obj = tpl.lods[0].clone(true);
    obj.traverse((o) => { o.layers.set(0); });
    scene.add(obj);
    const box = new THREE.Box3().setFromObject(obj);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(size.x, size.y, size.z, 1);
    cam.position.set(center.x + radius * 1.25, center.y + radius * 0.85, center.z + radius * 1.35);
    cam.lookAt(center);
    r.render(scene, cam);
    const url = r.domElement.toDataURL('image/png');
    this.thumbs.set(id, url);
    return url;
  }

  dispose(): void {
    for (const t of this.cache.values()) t.dispose();
    this.cache.clear();
    this.thumbRenderer?.dispose();
    this.thumbRenderer = null;
  }
}
