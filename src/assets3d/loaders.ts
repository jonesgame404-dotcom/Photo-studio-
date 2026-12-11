import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';
import { SimplifyModifier } from 'three/addons/modifiers/SimplifyModifier.js';
import { patchObjectMaterials } from '../realism/materialFX';
import type { BuiltAsset } from './pbrModels';
import type { ModelFormat } from './catalog';

export const SUPPORTED_EXTENSIONS = ['glb', 'gltf', 'fbx', 'obj'] as const;
export const MAX_IMPORT_BYTES = 48 * 1024 * 1024;
const SIMPLIFY_TRI_BUDGET = 18000;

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
  // Center in X/Z, rest base on Y=0.
  const offset = new THREE.Vector3(-center.x * scale, -minY * scale, -center.z * scale);
  return { scale, offset };
}

/** Pure: parse & validate a binary glTF 2.0 header (unit-tested in Node). */
export function parseGlbHeader(buf: ArrayBuffer | Uint8Array): { version: number; length: number; json: unknown } {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (u8.byteLength < 20) throw new Error('GLB too small');
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('Not a GLB (bad magic)');
  const version = dv.getUint32(4, true);
  const length = dv.getUint32(8, true);
  const chunkLen = dv.getUint32(12, true);
  const chunkType = dv.getUint32(16, true);
  if (chunkType !== 0x4e4f534a) throw new Error('GLB first chunk is not JSON');
  const jsonBytes = u8.subarray(20, 20 + chunkLen);
  const json = JSON.parse(new TextDecoder().decode(jsonBytes));
  return { version, length, json };
}

function countTriangles(root: THREE.Object3D): number {
  let tris = 0;
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || !m.geometry) return;
    const g = m.geometry as THREE.BufferGeometry;
    tris += (g.index ? g.index.count : g.attributes.position?.count ?? 0) / 3;
  });
  return Math.round(tris);
}

function sanitizeMaterials(root: THREE.Object3D, maxTexSize: number, night: THREE.MeshStandardMaterial[]): void {
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      const std = m as THREE.MeshStandardMaterial;
      for (const slot of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'aoMap'] as const) {
        const tex = std[slot] as THREE.Texture | null | undefined;
        const img = tex?.image as { width?: number; height?: number } | undefined;
        if (tex && img && img.width && img.height && Math.max(img.width, img.height) > maxTexSize && typeof document !== 'undefined') {
          // Downscale oversized textures for Android memory budgets.
          const scale = maxTexSize / Math.max(img.width, img.height);
          const cv = document.createElement('canvas');
          cv.width = Math.round(img.width * scale); cv.height = Math.round(img.height * scale);
          cv.getContext('2d')!.drawImage(img as CanvasImageSource, 0, 0, cv.width, cv.height);
          tex.image = cv;
          tex.needsUpdate = true;
        }
      }
      if (std.isMeshStandardMaterial) {
        if (std.emissiveMap || (std.emissive && (std.emissive.r + std.emissive.g + std.emissive.b) > 0.05)) {
          std.userData.cbpBaseEmissive = std.emissiveIntensity || 1;
          night.push(std);
        }
      }
    }
  });
}

function cloneSimplified(src: THREE.Object3D, removeRatio: number, modifier: SimplifyModifier): THREE.Object3D {
  const clone = src.clone(true);
  clone.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const g = (mesh.geometry as THREE.BufferGeometry).clone();
    const pos = g.attributes.position;
    if (!pos) return;
    if (!g.index) {
      // SimplifyModifier requires non-indexed -> ensure consistent layout.
      g.setIndex(Array.from({ length: pos.count }, (_, i) => i));
    }
    const nonIndexed = g.toNonIndexed();
    const verts = nonIndexed.attributes.position.count;
    const remove = Math.min(verts - 3, Math.floor(verts * removeRatio / 3) * 3);
    if (remove >= 3) {
      try {
        const simplified = modifier.modify(nonIndexed, remove);
        simplified.computeVertexNormals();
        mesh.geometry = simplified;
        g.dispose();
        return;
      } catch { /* fall back to original geometry */ }
    }
    mesh.geometry = g;
  });
  return clone;
}

function boundingProxy(src: THREE.Object3D): THREE.Object3D {
  const box = new THREE.Box3().setFromObject(src);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const color = new THREE.Color('#9aa6b0');
  src.traverse((o) => {
    const m = (o as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
    if (m && (m as THREE.MeshStandardMaterial).color) { color.copy((m as THREE.MeshStandardMaterial).color); return; }
  });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(size.x, size.y, size.z), new THREE.MeshStandardMaterial({ color, roughness: 0.8 }));
  mesh.position.set(center.x, center.y, center.z);
  const g = new THREE.Group();
  g.add(mesh);
  return g;
}

/** Normalizes an imported/scene model to ground pivot + meters and produces LOD0/1/2. */
export function toBuiltAsset(root: THREE.Object3D, footprint: [number, number] | null, maxTexSize = 1024): BuiltAsset {
  const night: THREE.MeshStandardMaterial[] = [];
  sanitizeMaterials(root, maxTexSize, night);
  const box = new THREE.Box3().setFromObject(root);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const { scale, offset } = computeNormalization(size, center, box.min.y, footprint);
  const lod0 = new THREE.Group();
  const inner = root;
  inner.scale.multiplyScalar(scale);
  inner.position.add(offset);
  lod0.add(inner);
  lod0.updateMatrixWorld(true);

  const tris = countTriangles(lod0);
  let lod1: THREE.Object3D;
  let lod2: THREE.Object3D;
  if (tris <= SIMPLIFY_TRI_BUDGET && tris > 400) {
    const modifier = new SimplifyModifier();
    lod1 = cloneSimplified(lod0, 0.5, modifier);
    lod2 = cloneSimplified(lod0, 0.82, modifier);
  } else if (tris > SIMPLIFY_TRI_BUDGET) {
    lod1 = lod0.clone(true);
    lod2 = boundingProxy(lod0);
  } else {
    lod1 = lod0.clone(true);
    lod2 = lod0.clone(true);
  }
  const normBox = new THREE.Box3().setFromObject(lod0);
  const normSize = normBox.getSize(new THREE.Vector3());
  patchObjectMaterials(lod0, { snow: 0.8, wet: 0.4, macro: 0.15 });
  patchObjectMaterials(lod1, { snow: 0.8, wet: 0.4, macro: 0.15 });
  return {
    lods: [lod0, lod1, lod2],
    footprint: [Math.max(1, normSize.x), Math.max(1, normSize.z)],
    height: Math.max(0.5, normSize.y),
    nightMaterials: night,
    dispose() {
      for (const l of [lod0, lod1, lod2]) {
        l.traverse((o) => {
          const m = o as THREE.Mesh;
          if (m.isMesh) m.geometry?.dispose();
        });
      }
    },
  };
}

async function parseModel(format: ModelFormat, data: ArrayBuffer | string, mtlText?: string, resourcePath = ''): Promise<THREE.Object3D> {
  if (format === 'glb' || format === 'gltf') {
    const loader = new GLTFLoader();
    const gltf = await new Promise<THREE.Group>((resolve, reject) => {
      loader.parse(data as ArrayBuffer & string, resourcePath, (g) => resolve(g.scene), (e) => reject(e));
    });
    return gltf;
  }
  if (format === 'fbx') {
    const loader = new FBXLoader();
    return loader.parse(data as ArrayBuffer, resourcePath);
  }
  if (format === 'obj') {
    const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
    let objLoader = new OBJLoader();
    if (mtlText) {
      const mtl = new MTLLoader().parse(mtlText, resourcePath);
      mtl.preload();
      objLoader = objLoader.setMaterials(mtl);
    }
    return objLoader.parse(text);
  }
  throw new Error(`Unsupported model format ${format}`);
}

export async function loadBundledGlb(url: string, footprint: [number, number] | null, maxTexSize = 1024): Promise<BuiltAsset> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Model download failed (${res.status})`);
  const buf = await res.arrayBuffer();
  parseGlbHeader(buf);
  const scene = await parseModel('glb', buf);
  return toBuiltAsset(scene, footprint, maxTexSize);
}

export interface ImportedFile {
  name: string;
  buffer: ArrayBuffer;
  mtlBuffer?: ArrayBuffer;
}

export async function importUserModel(file: ImportedFile, maxTexSize = 1024): Promise<{ asset: BuiltAsset; format: ModelFormat; triangles: number }> {
  if (file.buffer.byteLength > MAX_IMPORT_BYTES) throw new Error('Model exceeds 48 MB import limit.');
  const format = detectFormat(file.name);
  if (!format) throw new Error('Unsupported format — use .glb, .gltf, .fbx or .obj (optional .mtl).');
  const mtlText = file.mtlBuffer ? new TextDecoder().decode(file.mtlBuffer) : undefined;
  const scene = await parseModel(format, file.buffer, mtlText);
  const asset = toBuiltAsset(scene, null, maxTexSize);
  let tris = 0;
  asset.lods[0].traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) tris += (m.geometry.index?.count ?? m.geometry.attributes.position.count) / 3; });
  return { asset, format, triangles: Math.round(tris) };
}
