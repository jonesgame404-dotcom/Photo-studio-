import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';
import { clone as skeletonClone } from 'three/addons/utils/SkeletonUtils.js';
import { MeshoptSimplifier } from 'meshoptimizer';
import { patchObjectMaterials } from '../realism/materialFX';
import type { BuiltAsset } from './pbrModels';
import type { ModelFormat } from './catalog';
import { normalizeResourcePath } from './paths';

export const SUPPORTED_EXTENSIONS = ['glb', 'gltf', 'fbx', 'obj'] as const;
export const MAX_IMPORT_BYTES = 48 * 1024 * 1024;
export const MAX_IMPORT_TRIANGLES = 2_000_000;

export function detectFormat(filename: string): ModelFormat | null {
  const ext = filename.toLowerCase().split('.').pop() ?? '';
  if (ext === 'glb' || ext === 'gltf' || ext === 'fbx' || ext === 'obj') return ext;
  if (ext === 'mtl') return 'obj';
  return null;
}

/** Pure: uniform ground-pivot normalization to a target footprint size (meters). */
export function computeNormalization(size: THREE.Vector3, center: THREE.Vector3, minY: number, targetFootprint: [number, number] | null): { scale: number; offset: THREE.Vector3 } {
  const maxXZ = Math.max(size.x, size.z, 1e-6);
  const scale = targetFootprint ? Math.max(targetFootprint[0], targetFootprint[1]) / maxXZ : (maxXZ > 400 || maxXZ < 0.5 ? 16 / maxXZ : 1);
  const offset = new THREE.Vector3(-center.x * scale, -minY * scale, -center.z * scale);
  return { scale, offset };
}

/** Pure: strict binary glTF 2.0 header/JSON validation. */
export function parseGlbHeader(buf: ArrayBuffer | Uint8Array): { version: number; length: number; json: unknown } {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u8.byteLength < 20) throw new Error('GLB too small');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('Not a GLB (bad magic)');
  const version = dv.getUint32(4, true);
  const length = dv.getUint32(8, true);
  const chunkLen = dv.getUint32(12, true);
  const chunkType = dv.getUint32(16, true);
  if (version !== 2) throw new Error(`Unsupported GLB version ${version}; expected glTF 2.0`);
  if (length !== u8.byteLength || chunkLen > u8.byteLength - 20) throw new Error('Truncated or corrupt GLB length');
  if (chunkType !== 0x4e4f534a) throw new Error('GLB first chunk is not JSON');
  const jsonBytes = u8.subarray(20, 20 + chunkLen);
  const json = JSON.parse(new TextDecoder().decode(jsonBytes));
  return { version, length, json };
}

function triangleCount(root: THREE.Object3D): number {
  let tris = 0;
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || !m.geometry) return;
    const g = m.geometry as THREE.BufferGeometry;
    tris += (g.index ? g.index.count : g.attributes.position?.count ?? 0) / 3;
  });
  return Math.round(tris);
}

const TEX_SLOTS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap'] as const;
function sourceTextureResolution(root: THREE.Object3D): number {
  let max = 0;
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      const std = m as THREE.MeshStandardMaterial;
      for (const slot of TEX_SLOTS) {
        const img = std[slot]?.image as { width?: number; height?: number } | undefined;
        if (img?.width && img.height) max = Math.max(max, img.width, img.height);
      }
    }
  });
  return max;
}

function sanitizeMaterials(root: THREE.Object3D, maxTexSize: number, night: THREE.MeshStandardMaterial[]): void {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true; mesh.receiveShadow = true;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      const std = m as THREE.MeshStandardMaterial;
      for (const slot of TEX_SLOTS) {
        const tex = std[slot] as THREE.Texture | null | undefined;
        const img = tex?.image as { width?: number; height?: number } | undefined;
        if (tex && img && img.width && img.height && Math.max(img.width, img.height) > maxTexSize && typeof document !== 'undefined') {
          const scale = maxTexSize / Math.max(img.width, img.height);
          const cv = document.createElement('canvas');
          cv.width = Math.round(img.width * scale); cv.height = Math.round(img.height * scale);
          cv.getContext('2d')!.drawImage(img as CanvasImageSource, 0, 0, cv.width, cv.height);
          tex.image = cv; tex.needsUpdate = true;
        }
      }
      if (std.isMeshStandardMaterial && (std.emissiveMap || (std.emissive && std.emissive.r + std.emissive.g + std.emissive.b > 0.05))) {
        std.userData.cbpBaseEmissive = std.emissiveIntensity || 1;
        night.push(std);
      }
    }
  });
}

function boundingProxy(src: THREE.Object3D): THREE.Object3D {
  const box = new THREE.Box3().setFromObject(src);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const color = new THREE.Color('#9aa6b0');
  src.traverse((o) => {
    const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
    if (m?.color) { color.copy(m.color); return; }
  });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(size.x, size.y, size.z), new THREE.MeshStandardMaterial({ color, roughness: 0.8 }));
  mesh.position.copy(center);
  const g = new THREE.Group(); g.add(mesh); return g;
}

/** Ground pivot + meter scale + safe initial LODs. Async meshopt pass replaces LOD1/2 for real imports. */
export function toBuiltAsset(root: THREE.Object3D, footprint: [number, number] | null, maxTexSize = 1024, animations: THREE.AnimationClip[] = []): BuiltAsset {
  const originalTextureResolution = sourceTextureResolution(root);
  const night: THREE.MeshStandardMaterial[] = [];
  sanitizeMaterials(root, maxTexSize, night);
  const box = new THREE.Box3().setFromObject(root);
  if (box.isEmpty()) throw new Error('Model contains no visible mesh bounds.');
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const { scale, offset } = computeNormalization(size, center, box.min.y, footprint);
  const lod0 = new THREE.Group();
  root.scale.multiplyScalar(scale); root.position.add(offset); lod0.add(root); lod0.updateMatrixWorld(true);
  const tris = triangleCount(lod0);
  if (tris < 1) throw new Error('Model has no renderable triangles.');
  if (tris > MAX_IMPORT_TRIANGLES) throw new Error(`Model has ${tris.toLocaleString()} triangles; the Android safety limit is ${MAX_IMPORT_TRIANGLES.toLocaleString()}. Optimize it first.`);
  const lod1 = skeletonClone(lod0);
  const lod2 = tris > 18000 ? boundingProxy(lod0) : skeletonClone(lod0);
  const normBox = new THREE.Box3().setFromObject(lod0);
  const normSize = normBox.getSize(new THREE.Vector3());
  patchObjectMaterials(lod0, { snow: 0.8, wet: 0.4, macro: 0.15 });
  patchObjectMaterials(lod1, { snow: 0.8, wet: 0.4, macro: 0.15 });
  const materials = new Set<THREE.Material>();
  lod0.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) for (const mat of Array.isArray(m.material) ? m.material : [m.material]) materials.add(mat); });
  return {
    lods: [lod0, lod1, lod2], footprint: [Math.max(0.05, normSize.x), Math.max(0.05, normSize.z)], height: Math.max(0.02, normSize.y),
    nightMaterials: night, animations,
    stats: { triangles: tris, textureResolution: originalTextureResolution, dimensions: [normSize.x, normSize.y, normSize.z], materials: materials.size },
    dispose() {
      const geos = new Set<THREE.BufferGeometry>();
      for (const l of [lod0, lod1, lod2]) l.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh && m.geometry) geos.add(m.geometry); });
      for (const g of geos) g.dispose();
    },
  };
}

async function simplifiedClone(src: THREE.Object3D, ratio: number, error: number): Promise<THREE.Object3D> {
  await MeshoptSimplifier.ready;
  if (!MeshoptSimplifier.supported) return skeletonClone(src);
  const clone = skeletonClone(src);
  clone.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry || (mesh as unknown as THREE.SkinnedMesh).isSkinnedMesh) return;
    const g = mesh.geometry as THREE.BufferGeometry;
    const pos = g.attributes.position;
    if (!pos || pos.count < 32) return;
    const count = g.index?.count ?? pos.count;
    if (count < 96) return;
    const indices = g.index ? new Uint32Array(g.index.array) : Uint32Array.from({ length: pos.count }, (_, i) => i);
    const positions = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) { positions[i * 3] = pos.getX(i); positions[i * 3 + 1] = pos.getY(i); positions[i * 3 + 2] = pos.getZ(i); }
    const target = Math.max(3, Math.floor(count * ratio / 3) * 3);
    try {
      const [result] = MeshoptSimplifier.simplify(indices, positions, 3, target, error, []);
      if (result.length > 0 && result.length < count) {
        const next = g.clone();
        next.setIndex(new THREE.BufferAttribute(result, 1));
        next.computeBoundingBox(); next.computeBoundingSphere();
        mesh.geometry = next;
      }
    } catch { /* retain full geometry for this submesh rather than breaking an import */ }
  });
  return clone;
}

/** Actual polygon reduction for imported models, with conservative borders for buildings/props. */
export async function optimizeImportedLods(asset: BuiltAsset): Promise<void> {
  const tris = asset.stats?.triangles ?? triangleCount(asset.lods[0]);
  if (tris <= 400 || (asset.animations?.length ?? 0) > 0) {
    if (asset.stats) asset.stats.lodTriangles = [tris, tris, tris];
    return;
  }
  const lod1 = await simplifiedClone(asset.lods[0], 0.52, 0.02);
  const lod2 = await simplifiedClone(asset.lods[0], 0.22, 0.07);
  patchObjectMaterials(lod1, { snow: 0.8, wet: 0.4, macro: 0.15 });
  asset.lods[1] = lod1; asset.lods[2] = lod2;
  if (asset.stats) asset.stats.lodTriangles = [tris, triangleCount(lod1), triangleCount(lod2)];
}

export interface ModelResource { path: string; buffer: ArrayBuffer }
export interface ImportedFile {
  name: string;
  buffer: ArrayBuffer;
  mtlBuffer?: ArrayBuffer;
  resources?: ModelResource[];
  basePath?: string;
  targetFootprint?: [number, number];
}

interface ParsedScene { scene: THREE.Object3D; animations: THREE.AnimationClip[] }
function resourceManager(resources: ModelResource[] = []): { manager: THREE.LoadingManager; revoke: () => void } {
  const manager = new THREE.LoadingManager();
  const urls: string[] = [];
  if (!resources.length || typeof URL.createObjectURL !== 'function') return { manager, revoke: () => undefined };
  const byPath = new Map(resources.map((r) => [normalizeResourcePath(r.path), r]));
  const urlsByPath = new Map<string, string>();
  manager.setURLModifier((raw) => {
    if (/^(data:|blob:)/i.test(raw)) return raw;
    let clean = raw.replace(/^https?:\/\/[^/]+\//i, '').replace(/^\.\//, '');
    try { clean = decodeURIComponent(clean); } catch { /* use raw */ }
    clean = normalizeResourcePath(clean);
    let rec = byPath.get(clean);
    if (!rec) {
      const base = clean.split('/').pop();
      const matches = resources.filter((r) => r.path.split('/').pop() === base);
      if (matches.length === 1) rec = matches[0];
    }
    if (!rec) return raw;
    let blobUrl = urlsByPath.get(rec.path);
    if (!blobUrl) {
      const ext = rec.path.toLowerCase().split('.').pop();
      const type = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
      blobUrl = URL.createObjectURL(new Blob([rec.buffer], { type }));
      urlsByPath.set(rec.path, blobUrl); urls.push(blobUrl);
    }
    return blobUrl;
  });
  return { manager, revoke: () => { for (const u of urls) URL.revokeObjectURL(u); } };
}

async function parseModel(file: ImportedFile, format: ModelFormat): Promise<ParsedScene> {
  const resourcePath = file.basePath ? `${file.basePath.replace(/\/$/, '')}/` : '';
  const { manager, revoke } = resourceManager(file.resources);
  try {
    if (format === 'glb' || format === 'gltf') {
      if (format === 'glb') parseGlbHeader(file.buffer);
      const loader = new GLTFLoader(manager);
      const data = format === 'gltf' ? new TextDecoder().decode(file.buffer) : file.buffer;
      const gltf = await new Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }>((resolve, reject) => {
        loader.parse(data as ArrayBuffer & string, resourcePath, resolve, reject);
      });
      return { scene: gltf.scene, animations: gltf.animations ?? [] };
    }
    if (format === 'fbx') {
      const scene = new FBXLoader(manager).parse(file.buffer, resourcePath);
      return { scene, animations: scene.animations ?? [] };
    }
    if (format === 'obj') {
      const text = new TextDecoder().decode(file.buffer);
      let objLoader = new OBJLoader(manager);
      if (file.mtlBuffer) {
        const mtl = new MTLLoader(manager).parse(new TextDecoder().decode(file.mtlBuffer), resourcePath);
        mtl.preload(); objLoader = objLoader.setMaterials(mtl);
      }
      const scene = objLoader.parse(text);
      // OBJ MTL TextureLoader starts asynchronously; keep blob URLs alive with the template.
      (scene.userData as Record<string, unknown>).cbpRevokeResources = revoke;
      return { scene, animations: [] };
    }
    throw new Error(`Unsupported model format ${format}`);
  } catch (e) {
    revoke();
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`Could not parse ${format.toUpperCase()}: ${msg}`);
  }
}

export async function loadBundledGlb(url: string, footprint: [number, number] | null, maxTexSize = 1024): Promise<BuiltAsset> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Model download failed (${res.status})`);
  const buf = await res.arrayBuffer();
  const parsed = await parseModel({ name: 'bundled.glb', buffer: buf }, 'glb');
  const asset = toBuiltAsset(parsed.scene, footprint, maxTexSize, parsed.animations);
  await optimizeImportedLods(asset);
  return asset;
}

export async function importUserModel(file: ImportedFile, maxTexSize = 1024): Promise<{ asset: BuiltAsset; format: ModelFormat; triangles: number }> {
  if (file.buffer.byteLength > MAX_IMPORT_BYTES) throw new Error('Model exceeds 48 MB import limit.');
  const format = detectFormat(file.name);
  if (!format) throw new Error('Unsupported format — use .glb, .gltf, .fbx or .obj (optional .mtl).');
  const parsed = await parseModel(file, format);
  const asset = toBuiltAsset(parsed.scene, file.targetFootprint ?? null, maxTexSize, parsed.animations);
  const revoke = parsed.scene.userData.cbpRevokeResources as (() => void) | undefined;
  if (revoke) { const baseDispose = asset.dispose.bind(asset); asset.dispose = () => { baseDispose(); revoke(); }; }
  await optimizeImportedLods(asset);
  return { asset, format, triangles: asset.stats?.triangles ?? 0 };
}
