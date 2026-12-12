import { unzipSync, strFromU8 } from 'fflate';
import { detectFormat, MAX_IMPORT_BYTES, type ImportedFile, type ModelResource } from './loaders';
import { packGltfToGlb } from './gltfBundle';
import { normalizeResourcePath } from './paths';
import { classifyAssetText } from './remote';
import type { AssetCategory } from './catalog';

const MAX_ARCHIVE_BYTES = 96 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 256 * 1024 * 1024;
const IMAGE_RE = /\.(png|jpe?g|webp)$/i;
const MODEL_RE = /\.(glb|gltf|fbx|obj)$/i;

export interface ArchiveCandidate {
  path: string;
  name: string;
  format: 'glb' | 'gltf' | 'fbx' | 'obj';
  size: number;
  category: AssetCategory;
  topics: string[];
  textureBytes: number;
}

function dirname(p: string): string { const i = p.lastIndexOf('/'); return i < 0 ? '' : p.slice(0, i); }
function resolveAt(baseFile: string, uri: string): string {
  const clean = uri.split('?')[0].split('#')[0].replace(/\\/g, '/');
  let decoded = clean;
  try { decoded = decodeURIComponent(clean); } catch { /* use original */ }
  const joined = normalizeResourcePath(`${dirname(baseFile)}/${decoded}`);
  if (joined === '..' || joined.startsWith('../') || joined.startsWith('/') || /^[a-z]+:/i.test(decoded)) throw new Error(`Unsafe archive reference: ${uri}`);
  return joined;
}
function exactSlice(u8: Uint8Array): ArrayBuffer { return u8.slice().buffer as ArrayBuffer; }

/** In-memory, zip-slip-safe model pack. Shared textures are embedded once per exported GLB. */
export class ModelArchive {
  readonly files = new Map<string, Uint8Array>();
  constructor(entries: Iterable<[string, Uint8Array]>) {
    let total = 0;
    for (const [rawPath, bytes] of entries) {
      const p = normalizeResourcePath(rawPath);
      if (!p || p === '..' || p.startsWith('../') || p.startsWith('/') || p.includes('/__MACOSX/') || p.startsWith('__MACOSX/') || p.endsWith('/')) continue;
      if (this.files.has(p)) throw new Error(`Archive contains duplicate path: ${p}`);
      total += bytes.byteLength;
      if (total > MAX_EXPANDED_BYTES) throw new Error('Expanded archive exceeds the 256 MB safety limit.');
      this.files.set(p, bytes);
    }
  }

  static fromZip(buffer: ArrayBuffer): ModelArchive {
    if (buffer.byteLength > MAX_ARCHIVE_BYTES) throw new Error('ZIP exceeds the 96 MB archive limit. Split large packs into smaller batches.');
    let unzipped: Record<string, Uint8Array>;
    try { unzipped = unzipSync(new Uint8Array(buffer)); } catch (e) { throw new Error(`Could not read ZIP archive: ${e instanceof Error ? e.message : String(e)}`); }
    return new ModelArchive(Object.entries(unzipped));
  }

  static fromFiles(files: Array<{ name: string; path?: string; buffer: ArrayBuffer }>): ModelArchive {
    return new ModelArchive(files.map((f) => [f.path || f.name, new Uint8Array(f.buffer)]));
  }

  candidates(): ArchiveCandidate[] {
    const out: ArchiveCandidate[] = [];
    for (const [p, bytes] of this.files) {
      if (!MODEL_RE.test(p)) continue;
      const format = detectFormat(p) as ArchiveCandidate['format'];
      const mapped = classifyAssetText(p.replace(/[/_-]/g, ' '));
      const sameFolderTextures = Array.from(this.files.entries()).filter(([q]) => IMAGE_RE.test(q) && dirname(q) === dirname(p)).reduce((n, [, b]) => n + b.byteLength, 0);
      out.push({ path: p, name: p.split('/').pop()!, format, size: bytes.byteLength, category: mapped.category, topics: mapped.topics, textureBytes: sameFolderTextures });
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  private lookup(path: string): Uint8Array {
    const hit = this.files.get(path);
    if (hit) return hit;
    const base = path.split('/').pop();
    const matches = Array.from(this.files.entries()).filter(([p]) => p.split('/').pop() === base);
    if (matches.length === 1) return matches[0][1];
    throw new Error(`Archive is missing required dependency: ${path}`);
  }

  private packGltf(path: string): ImportedFile {
    const original = this.files.get(path)!;
    const doc = JSON.parse(strFromU8(original));
    const resources = new Map<string, Uint8Array>();
    let n = 0;
    for (const entry of [...(doc.buffers ?? []), ...(doc.images ?? [])]) {
      const uri = entry.uri;
      if (!uri || uri.startsWith('data:')) continue;
      const resolved = resolveAt(path, uri);
      const key = `cbp-resource-${n++}`;
      resources.set(key, this.lookup(resolved));
      entry.uri = key;
    }
    const packed = packGltfToGlb(new TextEncoder().encode(JSON.stringify(doc)), resources);
    return { name: path.split('/').pop()!.replace(/\.gltf$/i, '.glb'), buffer: packed.glb };
  }

  private objResources(path: string, objText: string): { mtlBuffer?: ArrayBuffer; resources: ModelResource[] } {
    const resources: ModelResource[] = [];
    const mtlLine = objText.split(/\r?\n/).find((l) => /^\s*mtllib\s+/i.test(l));
    if (!mtlLine) return { resources };
    const mtlName = mtlLine.replace(/^\s*mtllib\s+/i, '').trim().split(/\s+/)[0];
    const mtlPath = resolveAt(path, mtlName);
    const mtl = this.lookup(mtlPath);
    const mtlText = strFromU8(mtl);
    for (const line of mtlText.split(/\r?\n/)) {
      const m = line.match(/^\s*map_[a-z0-9_]+\s+(?:-[^\s]+\s+)*([^\s]+)\s*$/i);
      if (!m || /^[a-z]+:/i.test(m[1])) continue;
      try {
        const texPath = resolveAt(mtlPath, m[1]);
        if (!resources.some((r) => r.path === texPath)) resources.push({ path: texPath, buffer: exactSlice(this.lookup(texPath)) });
      } catch { /* loader will report unresolved optional maps; base color remains usable */ }
    }
    return { mtlBuffer: exactSlice(mtl), resources };
  }

  private fbxResources(path: string): ModelResource[] {
    const bytes = this.files.get(path)!;
    const ascii = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.byteLength, 4 * 1024 * 1024)));
    const out: ModelResource[] = [];
    for (const [p, data] of this.files) {
      const base = p.split('/').pop()!;
      if (!IMAGE_RE.test(p)) continue;
      if (dirname(p) === dirname(path) || ascii.includes(base) || ascii.includes(p)) out.push({ path: p, buffer: exactSlice(data) });
    }
    return out;
  }

  toImportedFile(path: string): ImportedFile {
    const bytes = this.files.get(path);
    if (!bytes) throw new Error(`Model disappeared from archive: ${path}`);
    if (bytes.byteLength > MAX_IMPORT_BYTES) throw new Error(`${path} exceeds the 48 MB model limit.`);
    const format = detectFormat(path);
    if (format === 'gltf') return this.packGltf(path);
    if (format === 'glb') {
      const packed = packGltfToGlb(bytes);
      return { name: path.split('/').pop()!, buffer: packed.glb };
    }
    if (format === 'obj') {
      const text = strFromU8(bytes);
      const { mtlBuffer, resources } = this.objResources(path, text);
      return { name: path.split('/').pop()!, buffer: exactSlice(bytes), basePath: dirname(path), mtlBuffer, resources };
    }
    if (format === 'fbx') return { name: path.split('/').pop()!, buffer: exactSlice(bytes), basePath: dirname(path), resources: this.fbxResources(path) };
    throw new Error(`Unsupported archive model: ${path}`);
  }
}
