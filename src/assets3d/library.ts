import * as THREE from 'three';
import { ASSET_CATEGORIES, PROCEDURAL_ASSETS, assetGroup, cc0ToAsset, searchAssets, type AssetCategory, type AssetDef, type CategoryFilter } from './catalog';
import { buildProceduralAsset, type BuiltAsset } from './pbrModels';
import { importUserModel, loadBundledGlb, detectFormat, type ImportedFile, type ModelResource } from './loaders';
import { sha256Hex } from './hash';
import { classifyAssetText } from './remote';
import type { PlacedModel } from '../realism/customModels';

export interface ImportRecord {
  schema: 2;
  id: string;
  name: string;
  title?: string;
  format: string;
  buffer: ArrayBuffer;
  mtlBuffer?: ArrayBuffer;
  resources?: ModelResource[];
  footprint: [number, number];
  height: number;
  createdAt: number;
  category: AssetCategory;
  tags: string[];
  license: string;
  attribution: string;
  provider?: string;
  sourceId?: string;
  sourceRevision?: string;
  sourceUrl?: string;
  contentHash: string;
  byteSize: number;
  favorite?: boolean;
  lastUsedAt?: number;
  triangles?: number;
  lodTriangles?: [number, number, number];
  dimensions?: [number, number, number];
  textureResolution?: number;
  animations?: string[];
  thumbnail?: string;
}
interface LegacyImportRecord extends Partial<ImportRecord> {
  id: string; name: string; format: string; buffer: ArrayBuffer; mtlBuffer?: ArrayBuffer;
  footprint: [number, number]; height: number; createdAt: number;
}
export interface CustomPresetRecord {
  id: string; name: string; baseAssetId: string; category: AssetCategory;
  scale: number; rotY: number; elev: number; createdAt: number; favorite?: boolean; lastUsedAt?: number;
}
interface AssetPref { id: string; favorite?: boolean; lastUsedAt?: number; name?: string }
export interface ImportMetadata {
  displayName?: string;
  category?: AssetCategory;
  topics?: string[];
  license?: string;
  attribution?: string;
  provider?: string;
  sourceId?: string;
  sourceRevision?: string;
  sourceUrl?: string;
  allowDuplicate?: boolean;
}
export interface StorageUsage {
  persistent: boolean;
  models: number;
  presets: number;
  modelBytes: number;
  thumbnailBytes: number;
  quota?: number;
  usage?: number;
}

/** Pure v1 -> v2 migration; old imports are honestly marked unverified, never relicensed. */
export function migrateImportRecord(old: LegacyImportRecord): ImportRecord {
  const mapped = classifyAssetText(old.name);
  return {
    ...old, schema: 2, category: old.category ?? mapped.category,
    tags: old.tags ?? Array.from(new Set(['imported', old.format, ...mapped.topics])),
    license: old.license ?? 'Unverified — user supplied',
    attribution: old.attribution ?? `Imported by player (${old.format.toUpperCase()}); redistribution/usage rights not verified.`,
    contentHash: old.contentHash ?? '', byteSize: old.byteSize ?? old.buffer?.byteLength ?? 0,
  };
}

function collisionFor(category: AssetCategory): AssetDef['collision'] {
  if (['bridges', 'roads', 'highways'].includes(category)) return 'overpass';
  if (['vehicles','buses','trucks','motorcycles','police-vehicles','fire-vehicles','ambulances','trains','airplanes','ships','trees','plants','grass','forests','rocks','rivers','lakes','waterfalls','beaches','street-decorations','signs'].includes(category)) return 'none';
  if (assetGroup(category) === 'environment') return 'ground';
  return 'solid';
}

/** IndexedDB v2 (models + presets + preferences), with a memory fallback for private browsing. */
class ImportStore {
  private db: Promise<IDBDatabase | null> | null = null;
  private mem = { models: new Map<string, ImportRecord>(), presets: new Map<string, CustomPresetRecord>(), prefs: new Map<string, AssetPref>() };
  persistent = true;

  private open(): Promise<IDBDatabase | null> {
    if (this.db) return this.db;
    this.db = new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') { this.persistent = false; return resolve(null); }
      let settled = false;
      const done = (d: IDBDatabase | null) => { if (!settled) { settled = true; if (!d) this.persistent = false; resolve(d); } };
      try {
        const req = indexedDB.open('cbp-3d-assets', 2);
        req.onupgradeneeded = (event) => {
          const d = req.result;
          if (!d.objectStoreNames.contains('models')) d.createObjectStore('models', { keyPath: 'id' });
          if (!d.objectStoreNames.contains('presets')) d.createObjectStore('presets', { keyPath: 'id' });
          if (!d.objectStoreNames.contains('prefs')) d.createObjectStore('prefs', { keyPath: 'id' });
          if (req.transaction && event.oldVersion < 2) {
            const cursorReq = req.transaction.objectStore('models').openCursor();
            cursorReq.onsuccess = () => {
              const cursor = cursorReq.result;
              if (!cursor) return;
              if ((cursor.value as Partial<ImportRecord>).schema !== 2) cursor.update(migrateImportRecord(cursor.value as LegacyImportRecord));
              cursor.continue();
            };
          }
        };
        req.onsuccess = () => done(req.result);
        req.onerror = () => done(null); req.onblocked = () => done(null);
        setTimeout(() => done(null), 2500);
      } catch { done(null); }
    });
    return this.db;
  }

  async all(store: 'models'): Promise<ImportRecord[]>;
  async all(store: 'presets'): Promise<CustomPresetRecord[]>;
  async all(store: 'prefs'): Promise<AssetPref[]>;
  async all(store: 'models' | 'presets' | 'prefs'): Promise<any[]> {
    const d = await this.open();
    if (!d) return Array.from(this.mem[store].values());
    return new Promise((resolve) => {
      const req = d.transaction(store, 'readonly').objectStore(store).getAll();
      req.onsuccess = () => resolve(req.result ?? []); req.onerror = () => resolve([]);
    });
  }
  async get(store: 'models', id: string): Promise<ImportRecord | null> {
    const d = await this.open();
    if (!d) return this.mem.models.get(id) ?? null;
    return new Promise((resolve) => {
      const req = d.transaction(store, 'readonly').objectStore(store).get(id);
      req.onsuccess = () => resolve(req.result ?? null); req.onerror = () => resolve(null);
    });
  }
  async put(store: 'models', value: ImportRecord): Promise<void>;
  async put(store: 'presets', value: CustomPresetRecord): Promise<void>;
  async put(store: 'prefs', value: AssetPref): Promise<void>;
  async put(store: 'models' | 'presets' | 'prefs', value: any): Promise<void> {
    const d = await this.open();
    if (!d) { (this.mem[store] as Map<string, any>).set(value.id, value); return; }
    await new Promise<void>((resolve, reject) => {
      const tx = d.transaction(store, 'readwrite'); tx.objectStore(store).put(value);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(new Error('Could not persist asset (device storage full or unavailable).'));
      tx.onabort = () => reject(new Error('Asset storage transaction was aborted.'));
    });
  }
  async delete(store: 'models' | 'presets' | 'prefs', id: string): Promise<void> {
    const d = await this.open();
    if (!d) { this.mem[store].delete(id); return; }
    await new Promise<void>((resolve) => {
      const tx = d.transaction(store, 'readwrite'); tx.objectStore(store).delete(id);
      tx.oncomplete = () => resolve(); tx.onerror = () => resolve();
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
  private records = new Map<string, ImportRecord>();
  private presets = new Map<string, CustomPresetRecord>();
  private thumbRenderer: THREE.WebGLRenderer | null = null;
  private maxCached = 28;
  private maxTexSize = 1024;
  private night01 = 0;
  readonly loadErrors = new Map<string, string>();
  ready = false;
  cc0Loaded = false;

  async init(): Promise<void> {
    for (const a of PROCEDURAL_ASSETS) this.defs.set(a.id, { group: assetGroup(a.category), collision: collisionFor(a.category), ...a });
    try {
      const res = await fetch('models/manifest.json');
      if (res.ok) {
        const manifest = await res.json();
        for (const m of manifest.models ?? []) { const a = cc0ToAsset(m); this.defs.set(m.id, { group: assetGroup(a.category), collision: collisionFor(a.category), ...a }); }
        this.cc0Loaded = true;
      }
    } catch { /* procedural catalog remains available offline */ }
    try {
      const [models, presets, prefs] = await Promise.all([this.imports.all('models'), this.imports.all('presets'), this.imports.all('prefs')]);
      for (const raw of models) {
        const rec = raw.schema === 2 ? raw : migrateImportRecord(raw);
        if (!rec.contentHash && rec.buffer?.byteLength) {
          try {
            rec.contentHash = await sha256Hex([rec.buffer, ...(rec.mtlBuffer ? [rec.mtlBuffer] : []), ...(rec.resources ?? []).map((r) => r.buffer)]);
            await this.imports.put('models', rec);
          } catch { /* hashing/storage failure must never block the local library */ }
        }
        this.records.set(rec.id, rec); this.defs.set(rec.id, this.recordToDef(rec));
        if (rec.thumbnail) this.thumbs.set(rec.id, rec.thumbnail);
      }
      for (const p of presets) { this.presets.set(p.id, p); this.defs.set(p.id, this.presetToDef(p)); }
      for (const pref of prefs) {
        const d = this.defs.get(pref.id);
        if (d) this.defs.set(pref.id, { ...d, favorite: !!pref.favorite, lastUsedAt: pref.lastUsedAt, name: pref.name || d.name });
      }
    } catch { /* corrupt store does not prevent procedural play */ }
    this.ready = true;
  }

  private recordToDef(rec: ImportRecord): AssetDef {
    return {
      id: rec.id, name: rec.title ?? rec.name.replace(/\.[^.]+$/, '').replace(/_/g, ' '), category: rec.category, group: assetGroup(rec.category),
      tags: Array.from(new Set(['imported', rec.format, ...(rec.provider ? ['downloaded', rec.provider] : ['custom', 'user']), ...rec.tags])),
      topics: rec.tags, source: 'user-import', format: rec.format as AssetDef['format'],
      license: rec.license, attribution: rec.attribution, footprint: rec.footprint, height: rec.height,
      scalable: true, roadOriented: ['houses','apartments','skyscrapers','commercial','malls','offices','factories','warehouses','schools','hospitals','hotels','police','fire'].includes(rec.category),
      provider: rec.provider, sourceUrl: rec.sourceUrl, downloadSize: rec.byteSize, contentHash: rec.contentHash,
      triangles: rec.triangles, dimensions: rec.dimensions, textureResolution: rec.textureResolution, animations: rec.animations,
      favorite: !!rec.favorite, lastUsedAt: rec.lastUsedAt, createdAt: rec.createdAt, collision: collisionFor(rec.category),
    };
  }

  private presetToDef(p: CustomPresetRecord): AssetDef {
    const base = this.defs.get(p.baseAssetId);
    const fp: [number, number] = [base?.footprint[0] ?? 8, base?.footprint[1] ?? 8];
    return {
      id: p.id, name: p.name, category: p.category, group: assetGroup(p.category), tags: ['custom', 'preset', 'favorite-template'],
      source: 'custom-preset', format: base?.format ?? 'procedural', license: base?.license ?? 'Unknown',
      attribution: base?.attribution ?? 'Custom player preset', footprint: fp, height: base?.height ?? 8,
      scalable: true, roadOriented: base?.roadOriented ?? false, baseAssetId: p.baseAssetId,
      defaultScale: p.scale, defaultRotY: p.rotY, defaultElev: p.elev, favorite: !!p.favorite,
      lastUsedAt: p.lastUsedAt, createdAt: p.createdAt, collision: base?.collision ?? collisionFor(p.category),
    };
  }

  list(): AssetDef[] { return Array.from(this.defs.values()); }
  categories(): typeof ASSET_CATEGORIES { return ASSET_CATEGORIES; }
  get(id: string): AssetDef | undefined { return this.defs.get(id); }
  getRecord(id: string): ImportRecord | undefined { return this.records.get(id); }
  search(q: string, cat: CategoryFilter = 'all'): AssetDef[] { return searchAssets(this.list(), q, cat); }

  private touchLru(id: string): void {
    const i = this.lru.indexOf(id); if (i >= 0) this.lru.splice(i, 1); this.lru.push(id);
    while (this.lru.length > this.maxCached) {
      const evict = this.lru.shift()!;
      if (!this.defs.has(evict) || Array.from(this.defs.values()).some((d) => d.baseAssetId === evict && this.lru.includes(d.id))) continue;
      const tpl = this.cache.get(evict);
      if (tpl && !Array.from(this.cache.entries()).some(([k, v]) => k !== evict && v === tpl)) tpl.dispose();
      this.cache.delete(evict);
    }
  }

  async loadTemplate(id: string): Promise<BuiltAsset> {
    const hit = this.cache.get(id); if (hit) { this.touchLru(id); return hit; }
    const pend = this.pending.get(id); if (pend) return pend;
    const def = this.defs.get(id); if (!def) throw new Error(`Unknown or deleted asset: ${id}`);
    const p = (async () => {
      let tpl: BuiltAsset;
      if (def.source === 'custom-preset' && def.baseAssetId) {
        tpl = await this.loadTemplate(def.baseAssetId);
      } else if (def.source === 'procedural-pbr') tpl = buildProceduralAsset(id);
      else if (def.source === 'glb-cc0' && def.url) tpl = await loadBundledGlb(def.url, def.footprint, this.maxTexSize);
      else {
        const rec = await this.imports.get('models', id);
        if (!rec?.buffer?.byteLength) throw new Error('Imported model data is missing from local storage. Re-download or re-import it.');
        const r = await importUserModel({ name: rec.name, buffer: rec.buffer, mtlBuffer: rec.mtlBuffer, resources: rec.resources, targetFootprint: rec.dimensions ? [rec.dimensions[0], rec.dimensions[2]] : undefined }, this.maxTexSize);
        tpl = r.asset;
      }
      this.cache.set(id, tpl); this.touchLru(id); this.applyNightTo(tpl); this.loadErrors.delete(id);
      return tpl;
    })();
    this.pending.set(id, p);
    try { return await p; } catch (e) { this.loadErrors.set(id, e instanceof Error ? e.message : String(e)); throw e; } finally { this.pending.delete(id); }
  }

  isLoaded(id: string): boolean { return this.cache.has(id); }
  peek(id: string): BuiltAsset | undefined { return this.cache.get(id); }

  async importFileDetailed(file: ImportedFile, meta: ImportMetadata = {}, preloaded?: BuiltAsset): Promise<{ def: AssetDef; duplicate: boolean }> {
    const format = detectFormat(file.name);
    if (!format) throw new Error('Use a .glb, .gltf, .fbx or .obj file.');
    const contentHash = await sha256Hex([file.buffer, ...(file.mtlBuffer ? [file.mtlBuffer] : []), ...(file.resources ?? []).map((r) => r.buffer)]);
    const intendedLicense = meta.license ?? 'Unverified — user supplied';
    const intendedAttribution = meta.attribution ?? 'Player-supplied file. Confirm the model license and attribution before redistribution.';
    const existing = Array.from(this.records.values()).find((r) =>
      (meta.sourceId && r.sourceId === meta.sourceId && r.sourceRevision === meta.sourceRevision) ||
      // Never conflate different authors/licenses merely because exported bytes match.
      (!!contentHash && r.contentHash === contentHash && r.license === intendedLicense && r.attribution === intendedAttribution));
    if (existing && !meta.allowDuplicate) {
      existing.lastUsedAt = Date.now(); await this.imports.put('models', existing);
      const def = this.recordToDef(existing); this.defs.set(def.id, def);
      preloaded?.dispose();
      return { def, duplicate: true };
    }
    const asset = preloaded ?? (await importUserModel(file, this.maxTexSize)).asset;
    const mapped = classifyAssetText(file.name, meta.topics);
    const id = `user:${Date.now().toString(36)}:${Math.floor(Math.random() * 1e6).toString(36)}`;
    const byteSize = file.buffer.byteLength + (file.mtlBuffer?.byteLength ?? 0) + (file.resources ?? []).reduce((n, r) => n + r.buffer.byteLength, 0);
    const rec: ImportRecord = {
      schema: 2, id, name: file.name, title: meta.displayName, format, buffer: file.buffer, mtlBuffer: file.mtlBuffer, resources: file.resources,
      footprint: asset.footprint, height: asset.height, createdAt: Date.now(),
      category: meta.category ?? mapped.category, tags: Array.from(new Set([...(meta.topics ?? mapped.topics), ...mapped.topics])),
      license: intendedLicense, attribution: intendedAttribution,
      provider: meta.provider, sourceId: meta.sourceId, sourceRevision: meta.sourceRevision, sourceUrl: meta.sourceUrl,
      contentHash, byteSize, lastUsedAt: Date.now(),
      triangles: asset.stats?.triangles, lodTriangles: asset.stats?.lodTriangles,
      dimensions: asset.stats?.dimensions, textureResolution: asset.stats?.textureResolution,
      animations: asset.animations?.map((a, i) => a.name || `Animation ${i + 1}`),
    };
    await this.imports.put('models', rec);
    this.records.set(id, rec);
    const def = this.recordToDef(rec); this.defs.set(id, def);
    this.cache.set(id, asset); this.touchLru(id); this.applyNightTo(asset);
    return { def, duplicate: false };
  }

  async preparePreview(file: ImportedFile): Promise<BuiltAsset> { return (await importUserModel(file, this.maxTexSize)).asset; }

  async importFile(file: ImportedFile, meta: ImportMetadata = {}): Promise<AssetDef> {
    return (await this.importFileDetailed(file, meta)).def;
  }

  async importPreparedRemote(prepared: { asset: import('./remote').RemoteAsset; buffer: ArrayBuffer; name: string; plan: import('./remote').DownloadPlan }, preloaded?: BuiltAsset): Promise<{ def: AssetDef; duplicate: boolean }> {
    const a = prepared.asset;
    const revision = a.provider === 'polyhaven' ? a.filesHash : a.provider === 'kaykit' ? new URL(a.url!).pathname.split('/')[3] : undefined;
    return this.importFileDetailed({ name: prepared.name, buffer: prepared.buffer, targetFootprint: prepared.plan.targetFootprint }, {
      displayName: a.name, category: a.category, topics: a.topics, license: a.license, attribution: a.attribution,
      provider: a.provider, sourceId: a.id, sourceRevision: revision, sourceUrl: a.pageUrl,
    }, preloaded);
  }

  async deleteImport(id: string): Promise<void> {
    const def = this.defs.get(id); if (!def) return;
    if (def.source === 'user-import') { await this.imports.delete('models', id); this.records.delete(id); }
    else if (def.source === 'custom-preset') { await this.imports.delete('presets', id); this.presets.delete(id); }
    else return;
    await this.imports.delete('prefs', id);
    this.defs.delete(id);
    const tpl = this.cache.get(id); this.cache.delete(id);
    if (tpl && !Array.from(this.cache.values()).includes(tpl)) tpl.dispose();
    this.thumbs.delete(id);
  }

  async deleteUnused(usedAssetIds: Set<string>): Promise<number> {
    const victims = this.list().filter((d) => d.source === 'user-import' && !d.favorite && !usedAssetIds.has(d.id));
    for (const d of victims) await this.deleteImport(d.id);
    return victims.length;
  }

  async setFavorite(id: string, favorite = !this.get(id)?.favorite): Promise<void> {
    const def = this.defs.get(id); if (!def) return;
    def.favorite = favorite; this.defs.set(id, { ...def });
    const rec = this.records.get(id); if (rec) { rec.favorite = favorite; await this.imports.put('models', rec); }
    const preset = this.presets.get(id); if (preset) { preset.favorite = favorite; await this.imports.put('presets', preset); }
    if (!rec && !preset) await this.imports.put('prefs', { id, favorite, lastUsedAt: def.lastUsedAt, name: def.name });
  }

  async touchUsed(id: string): Promise<void> {
    const def = this.defs.get(id); if (!def) return;
    const now = Date.now(); this.defs.set(id, { ...def, lastUsedAt: now });
    const rec = this.records.get(id); if (rec) { rec.lastUsedAt = now; await this.imports.put('models', rec); }
    const preset = this.presets.get(id); if (preset) { preset.lastUsedAt = now; await this.imports.put('presets', preset); }
    if (!rec && !preset) await this.imports.put('prefs', { id, favorite: def.favorite, lastUsedAt: now, name: def.name });
  }

  async saveCustomPreset(m: PlacedModel): Promise<AssetDef> {
    const current = this.defs.get(m.assetId); if (!current) throw new Error('Original asset is missing.');
    const baseAssetId = current.baseAssetId ?? m.assetId;
    const baseScale = (current.defaultScale ?? 1);
    const p: CustomPresetRecord = {
      id: `preset:${Date.now().toString(36)}:${Math.floor(Math.random() * 1e5).toString(36)}`,
      name: `${m.label || current.name} Custom`, baseAssetId, category: current.category,
      scale: m.scale * baseScale, rotY: m.rotY + (current.defaultRotY ?? 0), elev: m.elevOffset,
      createdAt: Date.now(), favorite: true,
    };
    await this.imports.put('presets', p); this.presets.set(p.id, p);
    const def = this.presetToDef(p); this.defs.set(p.id, def); return def;
  }

  missingAssets(assetIds: Iterable<string>): string[] {
    const missing = new Set<string>();
    for (const id of assetIds) if (!this.defs.has(id) || this.loadErrors.has(id)) missing.add(id);
    return Array.from(missing);
  }

  duplicates(): Array<{ hash: string; assets: AssetDef[] }> {
    const by = new Map<string, AssetDef[]>();
    for (const r of this.records.values()) if (r.contentHash) by.set(r.contentHash, [...(by.get(r.contentHash) ?? []), this.defs.get(r.id)!]);
    return Array.from(by.entries()).filter(([, list]) => list.length > 1).map(([hash, assets]) => ({ hash, assets }));
  }

  async storageUsage(): Promise<StorageUsage> {
    let modelBytes = 0, thumbnailBytes = 0;
    for (const r of this.records.values()) { modelBytes += r.byteSize || r.buffer.byteLength; thumbnailBytes += (r.thumbnail?.length ?? 0) * 2; }
    let quota: number | undefined, usage: number | undefined;
    try { const est = await navigator.storage?.estimate(); quota = est?.quota; usage = est?.usage; } catch { /* unavailable */ }
    return { persistent: this.imports.persistent, models: this.records.size, presets: this.presets.size, modelBytes, thumbnailBytes, quota, usage };
  }

  setNight(night01: number): void {
    if (Math.abs(night01 - this.night01) < 0.02) return;
    this.night01 = night01; for (const tpl of new Set(this.cache.values())) this.applyNightTo(tpl);
  }
  private applyNightTo(tpl: BuiltAsset): void {
    for (const m of tpl.nightMaterials) m.emissiveIntensity = this.night01 * ((m.userData.cbpBaseEmissive as number | undefined) ?? 0.8);
  }
  setTextureBudget(px: number): void { this.maxTexSize = px; }
  releaseThumbnailRenderer(): void {
    if (!this.thumbRenderer) return;
    this.thumbRenderer.dispose(); this.thumbRenderer.forceContextLoss(); this.thumbRenderer = null;
  }
  trimMemory(aggressive = false): void {
    const keep = aggressive ? 4 : Math.floor(this.maxCached / 2);
    while (this.lru.length > keep) {
      const id = this.lru.shift()!; const tpl = this.cache.get(id); this.cache.delete(id);
      if (tpl && !Array.from(this.cache.values()).includes(tpl)) tpl.dispose();
    }
    if (aggressive) { this.thumbs.clear(); this.releaseThumbnailRenderer(); }
  }

  async thumbnail(id: string): Promise<string> {
    const hit = this.thumbs.get(id); if (hit) return hit;
    const tpl = await this.loadTemplate(id);
    if (!this.thumbRenderer) {
      const cv = document.createElement('canvas'); cv.width = 192; cv.height = 144;
      this.thumbRenderer = new THREE.WebGLRenderer({ canvas: cv, antialias: true, alpha: true, preserveDrawingBuffer: true });
      this.thumbRenderer.setSize(192, 144, false); this.thumbRenderer.toneMapping = THREE.ACESFilmicToneMapping; this.thumbRenderer.outputColorSpace = THREE.SRGBColorSpace;
    }
    const r = this.thumbRenderer, scene = new THREE.Scene(), cam = new THREE.PerspectiveCamera(38, 192 / 144, 0.05, 5000);
    scene.add(new THREE.HemisphereLight('#dfeaff', '#5a6058', 1.4));
    const sun = new THREE.DirectionalLight('#fff3df', 2.4); sun.position.set(1, 1.6, 1.1); scene.add(sun);
    const obj = tpl.lods[0].clone(true); obj.traverse((o) => { o.layers.set(0); }); scene.add(obj);
    const box = new THREE.Box3().setFromObject(obj), size = box.getSize(new THREE.Vector3()), center = box.getCenter(new THREE.Vector3());
    const radius = Math.max(size.x, size.y, size.z, 0.2);
    cam.position.set(center.x + radius * 1.25, center.y + radius * 0.85, center.z + radius * 1.35); cam.lookAt(center);
    r.render(scene, cam);
    const url = r.domElement.toDataURL('image/webp', 0.78); this.thumbs.set(id, url);
    const rec = this.records.get(id);
    if (rec && !rec.thumbnail) { rec.thumbnail = url; void this.imports.put('models', rec).catch(() => undefined); }
    return url;
  }

  dispose(): void {
    for (const t of new Set(this.cache.values())) t.dispose();
    this.cache.clear(); this.releaseThumbnailRenderer();
  }
}
