import { packGltfToGlb, type GltfInspection } from './gltfBundle';
import { md5Hex } from './hash';
import { parseGlbHeader } from './loaders';
import { RemoteCatalog, type DownloadPlan, type RemoteAsset, type RemoteResource } from './remote';

export type DownloadState = 'resolving' | 'downloading' | 'paused' | 'packing' | 'validating' | 'complete' | 'error' | 'cancelled';
export interface DownloadTask {
  id: string;
  asset: RemoteAsset;
  resolution: '1k' | '2k';
  state: DownloadState;
  loaded: number;
  total: number;
  currentFile: string;
  fileIndex: number;
  fileCount: number;
  error?: string;
  notice?: string;
  rangeSupported: boolean;
}
export interface PreparedRemoteModel {
  asset: RemoteAsset;
  plan: DownloadPlan;
  name: string;
  buffer: ArrayBuffer;
  inspection: GltfInspection;
}

interface InternalTask extends DownloadTask {
  plan?: DownloadPlan;
  partial: Map<string, Uint8Array[]>;
  fileLoaded: Map<string, number>;
  controller: AbortController;
  resumeWait?: Promise<void>;
  wake?: () => void;
  cancelled: boolean;
  promise?: Promise<PreparedRemoteModel>;
  resolve?: (m: PreparedRemoteModel) => void;
  reject?: (e: Error) => void;
}

function asError(e: unknown): Error { return e instanceof Error ? e : new Error(String(e)); }
function concat(chunks: Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

/** Real streaming downloads with byte progress, HTTP Range resume, retries, MD5 and GLB validation. */
export class RemoteDownloadManager {
  readonly tasks = new Map<string, InternalTask>();
  private listeners = new Set<() => void>();
  private prepared = new Map<string, PreparedRemoteModel>();
  private catalog: RemoteCatalog;

  constructor(catalog = new RemoteCatalog()) { this.catalog = catalog; }

  subscribe(fn: () => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  private emit(): void { for (const fn of this.listeners) fn(); }
  private snapshot(task: InternalTask): DownloadTask {
    const { plan: _p, partial: _pa, fileLoaded: _f, controller: _c, resumeWait: _r, wake: _w, cancelled: _ca, promise: _pr, resolve: _re, reject: _rj, ...pub } = task;
    return { ...pub };
  }
  list(): DownloadTask[] { return Array.from(this.tasks.values(), (t) => this.snapshot(t)); }
  cached(assetId: string, resolution: '1k' | '2k' = '1k'): PreparedRemoteModel | undefined { return this.prepared.get(`${resolution}:${assetId}`); }

  download(asset: RemoteAsset, resolution: '1k' | '2k' = '1k'): Promise<PreparedRemoteModel> {
    const cacheKey = `${resolution}:${asset.id}`;
    const hit = this.prepared.get(cacheKey);
    if (hit) return Promise.resolve(hit);
    let task = this.tasks.get(cacheKey);
    if (task && (task.state === 'error' || task.state === 'cancelled' || task.state === 'complete')) {
      task.state = 'resolving'; task.error = undefined; task.notice = undefined; task.cancelled = false;
      task.controller = new AbortController(); task.partial.clear(); task.fileLoaded.clear(); task.loaded = 0;
    } else if (!task) {
      task = {
        id: cacheKey, asset, resolution, state: 'resolving', loaded: 0, total: asset.size ?? 0,
        currentFile: '', fileIndex: 0, fileCount: 0, rangeSupported: true,
        partial: new Map(), fileLoaded: new Map(), controller: new AbortController(), cancelled: false,
      };
      this.tasks.set(cacheKey, task);
    } else if (task.promise) return task.promise;
    const t = task;
    t.promise = new Promise<PreparedRemoteModel>((resolve, reject) => { t.resolve = resolve; t.reject = reject; });
    void this.run(t);
    return t.promise;
  }

  pause(id: string): void {
    const t = this.tasks.get(id);
    if (!t || !['resolving', 'downloading'].includes(t.state)) return;
    t.state = 'paused';
    t.resumeWait = new Promise<void>((resolve) => { t.wake = resolve; });
    t.controller.abort();
    this.emit();
  }

  resume(id: string): void {
    const t = this.tasks.get(id);
    if (!t || t.state !== 'paused') return;
    t.state = t.plan ? 'downloading' : 'resolving';
    t.controller = new AbortController();
    t.wake?.(); t.wake = undefined; t.resumeWait = undefined;
    this.emit();
  }

  retry(id: string): Promise<PreparedRemoteModel> {
    const t = this.tasks.get(id);
    if (!t) return Promise.reject(new Error('Unknown download task.'));
    t.partial.clear(); t.fileLoaded.clear(); t.loaded = 0; t.plan = undefined;
    return this.download(t.asset, t.resolution);
  }

  cancel(id: string): void {
    const t = this.tasks.get(id);
    if (!t || t.state === 'complete') return;
    t.cancelled = true; t.state = 'cancelled'; t.controller.abort(); t.wake?.();
    t.partial.clear(); t.reject?.(new Error('Download cancelled.')); t.promise = undefined;
    this.emit();
  }

  dismiss(id: string): void {
    const t = this.tasks.get(id);
    if (t && ['complete', 'error', 'cancelled'].includes(t.state)) { this.tasks.delete(id); this.emit(); }
  }

  clearFinished(): void {
    for (const [id, t] of this.tasks) if (['complete', 'cancelled', 'error'].includes(t.state)) this.tasks.delete(id);
    this.emit();
  }

  private async waitIfPaused(t: InternalTask): Promise<void> {
    if (t.resumeWait) await t.resumeWait;
    if (t.cancelled) throw new Error('Download cancelled.');
  }

  private updateLoaded(t: InternalTask): void {
    t.loaded = Array.from(t.fileLoaded.values()).reduce((a, b) => a + b, 0);
    this.emit();
  }

  private async fetchResource(t: InternalTask, r: RemoteResource): Promise<Uint8Array> {
    let chunks = t.partial.get(r.url) ?? [];
    let offset = chunks.reduce((n, c) => n + c.byteLength, 0);
    t.partial.set(r.url, chunks);
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.waitIfPaused(t);
      const headers: Record<string, string> = {};
      if (offset > 0) headers.Range = `bytes=${offset}-`;
      let res: Response;
      try {
        res = await fetch(r.url, { signal: t.controller.signal, headers, cache: 'no-store' });
      } catch (e) {
        if (t.cancelled || t.state === 'paused' || (e as Error).name === 'AbortError') throw e;
        if (attempt < 2) { await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1))); continue; }
        throw new Error(`Network failed for ${r.uri}: ${asError(e).message}`);
      }
      if (offset > 0 && res.status === 200) {
        chunks = []; offset = 0; t.partial.set(r.url, chunks); t.fileLoaded.set(r.url, 0);
        t.rangeSupported = false; t.notice = 'Server does not support Range; resumed file restarted safely.';
        this.updateLoaded(t);
      } else if (offset > 0 && res.status === 206) {
        const range = res.headers.get('Content-Range') ?? '';
        if (!range.startsWith(`bytes ${offset}-`)) { res.body?.cancel(); throw new Error('Server returned an invalid resume range. Retry the download.'); }
        t.rangeSupported = true;
      }
      if (!res.ok) {
        if ((res.status >= 500 || res.status === 429) && attempt < 2) continue;
        if (offset > 0 && res.status === 416) { chunks = []; t.partial.delete(r.url); t.fileLoaded.set(r.url, 0); throw new Error('Saved partial data no longer matches the server. Tap Retry to restart.'); }
        throw new Error(`${r.uri}: HTTP ${res.status}. No file was imported.`);
      }
      try {
        if (!res.body) {
          const buf = new Uint8Array(await res.arrayBuffer());
          chunks = [buf]; offset = buf.byteLength; t.partial.set(r.url, chunks); t.fileLoaded.set(r.url, offset); this.updateLoaded(t);
        } else {
          const reader = res.body.getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value?.byteLength) {
              chunks.push(value); offset += value.byteLength;
              t.fileLoaded.set(r.url, offset); this.updateLoaded(t);
              if (offset > 64 * 1024 * 1024) { await reader.cancel(); throw new Error('Single dependency exceeds the 64 MB safety limit.'); }
            }
          }
        }
        if (r.size > 0 && offset !== r.size) throw new Error(`${r.uri}: expected ${r.size} bytes, received ${offset}.`);
        const bytes = concat(chunks, offset);
        if (r.md5 && md5Hex(bytes) !== r.md5.toLowerCase()) throw new Error(`${r.uri}: MD5 checksum mismatch. The file was rejected.`);
        t.partial.delete(r.url);
        return bytes;
      } catch (e) {
        if (t.cancelled || t.state === 'paused' || (e as Error).name === 'AbortError') throw e;
        if (attempt < 2 && /Network|fetch|terminated|read/i.test(asError(e).message)) continue;
        throw e;
      }
    }
    throw new Error(`Could not download ${r.uri}.`);
  }

  private async run(t: InternalTask): Promise<void> {
    try {
      t.state = 'resolving'; this.emit();
      t.plan ??= await this.catalog.plan(t.asset, t.resolution);
      await this.waitIfPaused(t);
      const plan = t.plan;
      t.total = plan.totalBytes; t.fileCount = 1 + plan.resources.length;
      const files = [plan.root, ...plan.resources];
      const bytes = new Map<string, Uint8Array>();
      for (let i = 0; i < files.length; i++) {
        t.state = 'downloading'; t.fileIndex = i + 1; t.currentFile = files[i].uri; this.emit();
        const data = await this.fetchResource(t, files[i]);
        bytes.set(files[i].uri, data);
        t.fileLoaded.set(files[i].url, data.byteLength); this.updateLoaded(t);
      }
      t.state = 'packing'; t.currentFile = 'Embedding geometry + PBR textures into GLB'; this.emit();
      await new Promise((resolve) => setTimeout(resolve, 0));
      const root = bytes.get(plan.root.uri)!;
      const resourceMap = new Map<string, Uint8Array>();
      for (const r of plan.resources) resourceMap.set(r.uri.replace(/\\/g, '/'), bytes.get(r.uri)!);
      const packed = packGltfToGlb(root, resourceMap);
      t.state = 'validating'; t.currentFile = 'Validating GLB header, meshes and compatibility'; this.emit();
      parseGlbHeader(packed.glb);
      const result: PreparedRemoteModel = {
        asset: t.asset, plan, name: plan.root.uri.replace(/\.gltf$/i, '.glb'),
        buffer: packed.glb, inspection: packed.inspection,
      };
      this.prepared.set(t.id, result);
      if (this.prepared.size > 3) this.prepared.delete(this.prepared.keys().next().value!);
      t.state = 'complete'; t.loaded = t.total || packed.glb.byteLength; this.emit();
      t.resolve?.(result); t.promise = undefined;
    } catch (e) {
      if (t.cancelled) return;
      if (t.state === 'paused' || (e as Error).name === 'AbortError') {
        try { await this.waitIfPaused(t); } catch { return; }
        void this.run(t); return;
      }
      t.state = 'error'; t.error = asError(e).message; this.emit();
      t.reject?.(asError(e)); t.promise = undefined;
    }
  }
}
