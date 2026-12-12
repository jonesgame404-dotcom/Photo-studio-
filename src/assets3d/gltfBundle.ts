import { MAX_IMPORT_BYTES, parseGlbHeader } from './loaders';
import { normalizeResourcePath } from './paths';

export interface BundleResource { uri: string; bytes: Uint8Array }
export interface GltfInspection {
  meshes: number;
  primitives: number;
  triangles: number;
  materials: number;
  textures: number;
  animations: string[];
  externalUris: string[];
  hasPbr: boolean;
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();
const SUPPORTED_REQUIRED = new Set([
  'KHR_materials_unlit', 'KHR_texture_transform', 'KHR_mesh_quantization',
  'KHR_materials_clearcoat', 'KHR_materials_emissive_strength', 'KHR_materials_ior',
  'KHR_materials_transmission', 'KHR_materials_specular', 'KHR_materials_sheen',
  'KHR_materials_volume', 'KHR_materials_iridescence', 'KHR_materials_anisotropy',
  'KHR_materials_dispersion', 'KHR_materials_variants',
]);


function dataUriBytes(uri: string): Uint8Array {
  const comma = uri.indexOf(',');
  if (comma < 0) throw new Error('Malformed glTF data URI.');
  const head = uri.slice(0, comma), body = uri.slice(comma + 1);
  if (/;base64$/i.test(head)) {
    if (typeof atob !== 'undefined') {
      const bin = atob(body);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(body, 'base64'));
  }
  return encoder.encode(decodeURIComponent(body));
}

function cloneBytes(u8: Uint8Array): Uint8Array {
  return u8.slice();
}

/** Exact glTF-relative lookup (also tolerates URL encoding and unique basename matches). */
export function resolveResource(uri: string, resources: ReadonlyMap<string, Uint8Array>): Uint8Array | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(uri) || uri.startsWith('//')) throw new Error(`External URLs are not allowed inside an offline model: ${uri}`);
  const clean = normalizeResourcePath(uri.split('?')[0].split('#')[0]);
  if (clean === '..' || clean.startsWith('../') || clean.startsWith('/')) throw new Error(`Unsafe resource path: ${uri}`);
  let decoded = clean;
  try { decoded = normalizeResourcePath(decodeURIComponent(clean)); } catch { /* keep encoded path */ }
  for (const key of [clean, decoded]) {
    const direct = resources.get(key);
    if (direct) return direct;
  }
  const base = decoded.split('/').pop()!;
  const matches: Uint8Array[] = [];
  for (const [key, value] of resources) if (key.split('/').pop() === base) matches.push(value);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`Ambiguous model resource name: ${base}`);
  return null;
}

export function inspectGltf(doc: any): GltfInspection {
  const nodeMeshCount = new Map<number, number>();
  const visit = (idx: number) => {
    const n = doc.nodes?.[idx];
    if (!n) return;
    if (Number.isInteger(n.mesh)) nodeMeshCount.set(n.mesh, (nodeMeshCount.get(n.mesh) ?? 0) + 1);
    for (const c of n.children ?? []) visit(c);
  };
  for (const scene of doc.scenes ?? []) for (const n of scene.nodes ?? []) visit(n);
  if (!(doc.scenes?.length)) for (const [i] of (doc.meshes ?? []).entries()) nodeMeshCount.set(i, 1);
  let primitives = 0, triangles = 0;
  for (const [meshIndex, mesh] of (doc.meshes ?? []).entries()) {
    const instances = nodeMeshCount.get(meshIndex) ?? 0;
    for (const p of mesh.primitives ?? []) {
      primitives += instances;
      if ((p.mode ?? 4) !== 4) continue;
      const accessor = doc.accessors?.[p.indices ?? p.attributes?.POSITION];
      triangles += instances * Math.floor((accessor?.count ?? 0) / 3);
    }
  }
  const externalUris = [...(doc.buffers ?? []), ...(doc.images ?? [])]
    .map((r: { uri?: string }) => r.uri).filter((u: string | undefined): u is string => !!u && !u.startsWith('data:'));
  return {
    meshes: doc.meshes?.length ?? 0, primitives, triangles,
    materials: doc.materials?.length ?? 0, textures: doc.images?.length ?? 0,
    animations: (doc.animations ?? []).map((a: { name?: string }, i: number) => a.name || `Animation ${i + 1}`),
    externalUris,
    hasPbr: (doc.materials ?? []).some((m: any) => !!m.pbrMetallicRoughness),
  };
}

function mimeFor(uri: string, bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes[0] === 0x52 && bytes[1] === 0x49) return 'image/webp';
  const ext = uri.toLowerCase().split('.').pop();
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp') return ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  throw new Error(`Unsupported texture format for ${uri}; use PNG, JPEG or WebP.`);
}

function validGltf(doc: any): void {
  if (!doc || String(doc.asset?.version ?? '').split('.')[0] !== '2') throw new Error('Only glTF 2.0 files are supported.');
  if (!Array.isArray(doc.meshes) || !doc.meshes.length || !Array.isArray(doc.accessors)) throw new Error('The glTF contains no mesh geometry.');
  for (const ext of doc.extensionsRequired ?? []) {
    if (!SUPPORTED_REQUIRED.has(ext)) throw new Error(`Required glTF extension ${ext} needs an external decoder and is not Android-safe in this build.`);
  }
}

/**
 * Converts JSON glTF + every declared buffer/image into one self-contained GLB 2.0.
 * Preserves PBR materials, skins and animations; validates all ranges and size limits.
 */
export function packGltfToGlb(input: ArrayBuffer | Uint8Array, resources: ReadonlyMap<string, Uint8Array> = new Map()): { glb: ArrayBuffer; inspection: GltfInspection } {
  const raw = input instanceof Uint8Array ? input : new Uint8Array(input);
  let doc: any;
  let embeddedBin: Uint8Array | null = null;
  if (raw.byteLength >= 4 && new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0, true) === 0x46546c67) {
    const header = parseGlbHeader(raw);
    if (header.version !== 2 || header.length !== raw.byteLength) throw new Error('Invalid or truncated GLB header.');
    doc = header.json;
    const jsonLen = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(12, true);
    const binHeader = 20 + jsonLen;
    if (binHeader + 8 <= raw.byteLength) {
      const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      const len = dv.getUint32(binHeader, true), type = dv.getUint32(binHeader + 4, true);
      if (type !== 0x004e4942 || binHeader + 8 + len > raw.byteLength) throw new Error('Invalid GLB binary chunk.');
      embeddedBin = raw.subarray(binHeader + 8, binHeader + 8 + len);
    }
  } else {
    try { doc = JSON.parse(decoder.decode(raw)); } catch { throw new Error('Invalid glTF JSON.'); }
  }
  validGltf(doc);
  const inspection = inspectGltf(doc);
  const sourceBuffers: Uint8Array[] = (doc.buffers ?? []).map((b: { uri?: string; byteLength?: number }, i: number) => {
    let bytes: Uint8Array | null;
    if (b.uri?.startsWith('data:')) bytes = dataUriBytes(b.uri);
    else if (b.uri) bytes = resolveResource(b.uri, resources);
    else if (i === 0 && embeddedBin) bytes = embeddedBin;
    else throw new Error(`Buffer ${i} has no data.`);
    if (!bytes) throw new Error(`Missing model dependency: ${b.uri}`);
    if (b.byteLength !== undefined && bytes.byteLength < b.byteLength) throw new Error(`Truncated model dependency: ${b.uri ?? `buffer ${i}`}`);
    return bytes;
  });

  const binParts: Uint8Array[] = [];
  let binLength = 0;
  const append = (bytes: Uint8Array): number => {
    const pad = (4 - (binLength & 3)) & 3;
    if (pad) { binParts.push(new Uint8Array(pad)); binLength += pad; }
    const offset = binLength;
    const copy = cloneBytes(bytes);
    binParts.push(copy); binLength += copy.byteLength;
    if (binLength > MAX_IMPORT_BYTES) throw new Error('Packed GLB exceeds the 48 MB Android import limit. Choose 1K textures or optimize the source model.');
    return offset;
  };

  const views = doc.bufferViews ?? [];
  for (const v of views) {
    const src = sourceBuffers[v.buffer];
    const start = v.byteOffset ?? 0, len = v.byteLength ?? 0;
    if (!src || start < 0 || len < 0 || start + len > src.byteLength) throw new Error('glTF bufferView is outside its buffer.');
    v.byteOffset = append(src.subarray(start, start + len));
    v.buffer = 0;
  }
  for (const image of doc.images ?? []) {
    if (!image.uri) continue;
    const bytes = image.uri.startsWith('data:') ? dataUriBytes(image.uri) : resolveResource(image.uri, resources);
    if (!bytes) throw new Error(`Missing texture dependency: ${image.uri}`);
    image.mimeType = image.mimeType ?? mimeFor(image.uri, bytes);
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(image.mimeType)) throw new Error(`Unsupported texture MIME type: ${image.mimeType}`);
    image.bufferView = views.length;
    views.push({ buffer: 0, byteOffset: append(bytes), byteLength: bytes.byteLength });
    delete image.uri;
  }
  doc.bufferViews = views;
  doc.buffers = [{ byteLength: binLength }];
  doc.asset = { ...doc.asset, version: '2.0', generator: `${doc.asset?.generator ?? 'unknown'} + CITY BUILDER PRO offline packer` };

  const jsonRaw = encoder.encode(JSON.stringify(doc));
  const jsonPad = (4 - (jsonRaw.byteLength & 3)) & 3;
  const jsonLen = jsonRaw.byteLength + jsonPad;
  const binPad = (4 - (binLength & 3)) & 3;
  const total = 12 + 8 + jsonLen + 8 + binLength + binPad;
  if (total > MAX_IMPORT_BYTES) throw new Error('Packed GLB exceeds the 48 MB Android import limit.');
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, jsonLen, true); dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonRaw, 20); out.fill(0x20, 20 + jsonRaw.byteLength, 20 + jsonLen);
  const binAt = 20 + jsonLen;
  dv.setUint32(binAt, binLength + binPad, true); dv.setUint32(binAt + 4, 0x004e4942, true);
  let at = binAt + 8;
  for (const part of binParts) { out.set(part, at); at += part.byteLength; }
  return { glb: out.buffer, inspection };
}
