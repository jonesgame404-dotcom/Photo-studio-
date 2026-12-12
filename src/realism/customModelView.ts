import * as THREE from 'three';
import { clone as skeletonClone } from 'three/addons/utils/SkeletonUtils.js';
import type { AssetLibrary } from '../assets3d/library';
import type { BuiltAsset } from '../assets3d/pbrModels';
import type { PresetConfig } from '../sim/config/catalog';
import type { CustomModelStore, PlacedModel } from './customModels';
import type { OcclusionCandidate, WebGL2OcclusionCuller } from './occlusion';

interface SubMesh {
  geometry: THREE.BufferGeometry;
  material: THREE.Material | THREE.Material[];
  local: THREE.Matrix4;
}

interface Batch {
  assetId: string;
  ids: number[];
  /** [lod][submesh] instanced meshes added to group. */
  meshes: THREE.InstancedMesh[][];
  capacity: number;
}

const INSTANCE_THRESHOLD = 4;
const TMP_MAT = new THREE.Matrix4();
const TMP_POS = new THREE.Vector3();
const TMP_QUAT = new THREE.Quaternion();
const TMP_SCALE = new THREE.Vector3();
const Y_AXIS = new THREE.Vector3(0, 1, 0);

function flattenSubMeshes(root: THREE.Object3D): SubMesh[] {
  const out: SubMesh[] = [];
  root.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || !(m as unknown as { isInstancedMesh?: boolean }).isInstancedMesh && !m.geometry) return;
    if (!m.geometry) return;
    const local = new THREE.Matrix4().multiplyMatrices(inv, m.matrixWorld);
    out.push({ geometry: m.geometry as THREE.BufferGeometry, material: m.material, local });
  });
  return out;
}

function instanceMatrix(m: PlacedModel): THREE.Matrix4 {
  TMP_POS.set(m.x, m.y, m.z);
  TMP_QUAT.setFromAxisAngle(Y_AXIS, m.rotY);
  TMP_SCALE.setScalar(m.scale);
  return new THREE.Matrix4().compose(TMP_POS, TMP_QUAT, TMP_SCALE);
}

/**
 * Renders player-placed library models with:
 *  - THREE.LOD (LOD0/1/2) for unique / few-off assets
 *  - GPU InstancedMesh batching per sub-mesh × LOD for repeated assets (>=4 instances)
 *  - frustum + distance culling, optional WebGL2 occlusion culling for large models
 *  - placement ghost, footprint selection ring and cheap box picking
 */
export class CustomModelView {
  readonly group = new THREE.Group();
  readonly overlayGroup = new THREE.Group();
  private lods = new Map<number, THREE.LOD>();
  private mixers = new Map<number, THREE.AnimationMixer>();
  /** Reports unloadable placed assets once per failure set. */
  onMissingAssets: ((ids: string[]) => void) | null = null;
  private lastMissingKey = '';
  private batches = new Map<string, Batch>();
  private pickGroup = new THREE.Group();
  private pickMeshes: THREE.Mesh[] = [];
  private pickMat = new THREE.MeshBasicMaterial({ visible: false });
  private boxGeo = new THREE.BoxGeometry(1, 1, 1);
  private ghost: THREE.Object3D | null = null;
  private ghostAsset: string | null = null;
  private ghostMat = new THREE.MeshStandardMaterial({ color: '#7fd4ff', transparent: true, opacity: 0.5, roughness: 0.4, depthWrite: false });
  private ring: THREE.Mesh;
  private selectionBox: THREE.Box3Helper | null = null;
  private lastVersion = -1;
  private lastCamKey = '';
  private loading = false;
  visibleModels = 0;
  instancedModels = 0;
  get animatedModels(): number { return this.mixers.size; }

  constructor(private library: AssetLibrary, private occlusion: WebGL2OcclusionCuller | null = null) {
    this.group.name = 'custom-models';
    this.overlayGroup.name = 'custom-models-overlay';
    this.pickGroup.name = 'custom-models-pick';
    this.group.add(this.pickGroup);
    const ringGeo = new THREE.RingGeometry(0.46, 0.5, 40);
    ringGeo.rotateX(-Math.PI / 2);
    this.ring = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: '#6ee7ff', transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide }));
    this.ring.visible = false;
    this.ring.renderOrder = 20;
    this.overlayGroup.add(this.ring);
    this.overlayGroup.traverse((o) => o.layers.set(1));
    this.overlayGroup.layers.set(1);
  }

  private lodDistances(tpl: BuiltAsset, preset: PresetConfig): [number, number] {
    const base = THREE.MathUtils.clamp(tpl.height * 3.2 + 50, 90, 620) * preset.lodBias;
    return [base, base * 2.1];
  }

  /** Loads any not-yet-cached templates, then rebuilds if the store changed. */
  update(store: CustomModelStore, camera: THREE.PerspectiveCamera, preset: PresetConfig, dtSec = 0): void {
    const missing = new Set<string>();
    for (const m of store.models.values()) if (!this.library.isLoaded(m.assetId)) missing.add(m.assetId);
    if (missing.size > 0 && !this.loading) {
      this.loading = true;
      void Promise.allSettled(Array.from(missing).map((id) => this.library.loadTemplate(id))).then(() => {
        this.loading = false;
        this.lastVersion = -1; // force rebuild once templates arrive
      });
    }
    const cp = camera.position;
    const camKey = `${Math.round(cp.x / 6)}:${Math.round(cp.y / 6)}:${Math.round(cp.z / 6)}:${preset.lodBias}:${Math.round(preset.drawDistance)}`;
    for (const mixer of this.mixers.values()) mixer.update(dtSec);
    if (store.version !== this.lastVersion) {
      this.rebuild(store, preset);
      this.lastVersion = store.version;
      this.lastCamKey = camKey;
    } else if (camKey !== this.lastCamKey) {
      this.updateInstanceLods(store, camera, preset);
      this.lastCamKey = camKey;
    }
    if (this.occlusion?.enabled) {
      const candidates: OcclusionCandidate[] = [];
      for (const [id, lod] of this.lods) {
        const m = store.models.get(id);
        if (!m) continue;
        const def = this.library.get(m.assetId);
        if (!def || def.height < 25) continue;
        const tpl = this.library.peek(m.assetId);
        if (!tpl) continue;
        const w = tpl.footprint[0] * m.scale, d = tpl.footprint[1] * m.scale, h = tpl.height * m.scale;
        const r = Math.max(w, d) * 0.5;
        candidates.push({
          id, target: lod,
          box: new THREE.Box3(new THREE.Vector3(m.x - r, m.y, m.z - r), new THREE.Vector3(m.x + r, m.y + h, m.z + r)),
        });
      }
      this.occlusion.setCandidates(candidates);
      this.occlusion.update(camera);
    }
  }

  private clearRenderables(): void {
    for (const mixer of this.mixers.values()) { mixer.stopAllAction(); }
    this.mixers.clear();
    for (const lod of this.lods.values()) this.group.remove(lod);
    this.lods.clear();
    for (const b of this.batches.values()) {
      for (const level of b.meshes) for (const im of level) { this.group.remove(im); im.dispose(); }
    }
    this.batches.clear();
    for (const pm of this.pickMeshes) this.pickGroup.remove(pm);
    this.pickMeshes = [];
  }

  private rebuild(store: CustomModelStore, preset: PresetConfig): void {
    this.clearRenderables();
    const byAsset = new Map<string, PlacedModel[]>();
    for (const m of store.models.values()) {
      if (!this.library.isLoaded(m.assetId)) continue;
      const arr = byAsset.get(m.assetId) ?? [];
      arr.push(m);
      byAsset.set(m.assetId, arr);
    }
    for (const [assetId, list] of byAsset) {
      const tpl = this.library.peek(assetId)!;
      if (list.length >= INSTANCE_THRESHOLD && !(tpl.animations?.length)) this.buildBatch(assetId, list, tpl);
      else for (const m of list) this.addLodInstance(m, tpl, preset);
      for (const m of list) this.addPickBox(m, tpl);
    }
    this.updateCounts(store);
  }

  private addLodInstance(m: PlacedModel, tpl: BuiltAsset, preset: PresetConfig): void {
    const lod = new THREE.LOD();
    const [d0, d1] = this.lodDistances(tpl, preset);
    lod.addLevel(skeletonClone(tpl.lods[0]), 0);
    lod.addLevel(skeletonClone(tpl.lods[1]), d0);
    lod.addLevel(skeletonClone(tpl.lods[2]), d1);
    lod.position.set(m.x, m.y, m.z);
    lod.rotation.y = m.rotY;
    lod.scale.setScalar(m.scale);
    lod.userData.modelId = m.id;
    lod.traverse((o) => o.layers.set(0));
    this.group.add(lod);
    this.lods.set(m.id, lod);
    if (tpl.animations?.length) {
      const mixer = new THREE.AnimationMixer(lod);
      for (const clip of tpl.animations) mixer.clipAction(clip).play();
      this.mixers.set(m.id, mixer);
    }
  }

  private buildBatch(assetId: string, list: PlacedModel[], tpl: BuiltAsset): void {
    const cap = Math.max(list.length, 8);
    const meshes: THREE.InstancedMesh[][] = [];
    for (let l = 0; l < 3; l++) {
      const subs = flattenSubMeshes(tpl.lods[l]);
      const level: THREE.InstancedMesh[] = [];
      for (const s of subs) {
        const im = new THREE.InstancedMesh(s.geometry, s.material, cap);
        im.count = 0;
        im.castShadow = true;
        im.receiveShadow = true;
        im.frustumCulled = false; // per-instance culling is handled during LOD fill
        im.userData.subLocal = s.local;
        im.layers.set(0);
        this.group.add(im);
        level.push(im);
      }
      meshes.push(level);
    }
    this.batches.set(assetId, { assetId, ids: list.map((m) => m.id), meshes, capacity: cap });
  }

  private addPickBox(m: PlacedModel, tpl: BuiltAsset): void {
    const pm = new THREE.Mesh(this.boxGeo, this.pickMat);
    const w = Math.max(2, tpl.footprint[0] * m.scale);
    const d = Math.max(2, tpl.footprint[1] * m.scale);
    const h = Math.max(2, tpl.height * m.scale);
    pm.scale.set(Math.max(w, d), h, Math.max(w, d));
    pm.position.set(m.x, m.y + h / 2, m.z);
    pm.userData.modelId = m.id;
    this.pickGroup.add(pm);
    this.pickMeshes.push(pm);
  }

  private updateInstanceLods(store: CustomModelStore, camera: THREE.PerspectiveCamera, preset: PresetConfig): void {
    const cp = camera.position;
    const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    const sphere = new THREE.Sphere();
    for (const batch of this.batches.values()) {
      const tpl = this.library.peek(batch.assetId);
      if (!tpl) continue;
      const [d0, d1] = this.lodDistances(tpl, preset);
      const counts = [0, 0, 0];
      for (const imLevel of batch.meshes) for (const im of imLevel) im.count = 0;
      for (const id of batch.ids) {
        const m = store.models.get(id);
        if (!m) continue;
        const dist = Math.hypot(m.x - cp.x, m.y - cp.y, m.z - cp.z);
        if (dist > preset.drawDistance) continue;
        const radius = Math.max(tpl.footprint[0], tpl.footprint[1], tpl.height) * m.scale;
        sphere.center.set(m.x, m.y + radius * 0.4, m.z);
        sphere.radius = radius;
        if (!frustum.intersectsSphere(sphere)) continue;
        const level = dist < d0 ? 0 : dist < d1 ? 1 : 2;
        const slot = counts[level]++;
        const world = instanceMatrix(m);
        for (const im of batch.meshes[level]) {
          if (slot >= im.instanceMatrix.count) continue;
          TMP_MAT.multiplyMatrices(world, im.userData.subLocal as THREE.Matrix4);
          im.setMatrixAt(slot, TMP_MAT);
          im.count = slot + 1;
          im.instanceMatrix.needsUpdate = true;
        }
      }
    }
    this.updateCounts(store);
  }

  private updateCounts(store: CustomModelStore): void {
    this.instancedModels = 0;
    for (const b of this.batches.values()) this.instancedModels += b.ids.length;
    this.visibleModels = store.models.size;
  }

  /** Full refresh of instanced transforms after a drag/scale/rotate without structural change. */
  refreshTransforms(store: CustomModelStore, camera: THREE.PerspectiveCamera, preset: PresetConfig): void {
    // Sync non-instanced LOD transforms + pick boxes from the store.
    for (const [id, lod] of this.lods) {
      const m = store.models.get(id);
      if (!m) continue;
      lod.position.set(m.x, m.y, m.z);
      lod.rotation.y = m.rotY;
      lod.scale.setScalar(m.scale);
    }
    for (const pm of this.pickMeshes) {
      const m = store.models.get(pm.userData.modelId as number);
      if (!m) continue;
      const tpl = this.library.peek(m.assetId);
      if (!tpl) continue;
      const h = Math.max(2, tpl.height * m.scale);
      const r = Math.max(2, Math.max(tpl.footprint[0], tpl.footprint[1]) * m.scale);
      pm.scale.set(r, h, r);
      pm.position.set(m.x, m.y + h / 2, m.z);
    }
    this.updateInstanceLods(store, camera, preset);
  }

  async setGhost(assetId: string | null): Promise<void> {
    if (!assetId) {
      if (this.ghost) { this.overlayGroup.remove(this.ghost); this.ghost = null; }
      this.ghostAsset = null;
      return;
    }
    if (this.ghostAsset === assetId && this.ghost) return;
    const tpl = await this.library.loadTemplate(assetId);
    if (this.ghost) this.overlayGroup.remove(this.ghost);
    const g = new THREE.Group();
    const clone = tpl.lods[0].clone(true);
    clone.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (mesh.isMesh) mesh.material = this.ghostMat;
    });
    g.add(clone);
    g.traverse((o) => o.layers.set(1));
    this.ghost = g;
    this.ghostAsset = assetId;
    this.overlayGroup.add(g);
  }

  moveGhost(x: number, y: number, z: number, rotY: number, scale: number, valid: boolean): void {
    if (!this.ghost) return;
    this.ghost.position.set(x, y, z);
    this.ghost.rotation.y = rotY;
    this.ghost.scale.setScalar(scale);
    this.ghostMat.color.set(valid ? '#7fd4ff' : '#ff8080');
  }

  setSelection(m: PlacedModel | null): void {
    if (this.selectionBox) { this.overlayGroup.remove(this.selectionBox); this.selectionBox.dispose(); this.selectionBox = null; }
    if (!m) { this.ring.visible = false; return; }
    const tpl = this.library.peek(m.assetId);
    const w = (tpl?.footprint[0] ?? 10) * m.scale;
    const d = (tpl?.footprint[1] ?? 10) * m.scale;
    const h = (tpl?.height ?? 10) * m.scale;
    const r = Math.max(w, d) * 1.35 + 2;
    this.ring.scale.set(r, 1, r);
    this.ring.position.set(m.x, m.y + 0.25, m.z);
    this.ring.visible = true;
    const box = new THREE.Box3(
      new THREE.Vector3(m.x - w / 2, m.y, m.z - d / 2),
      new THREE.Vector3(m.x + w / 2, m.y + h, m.z + d / 2),
    );
    this.selectionBox = new THREE.Box3Helper(box, new THREE.Color('#6ee7ff'));
    this.selectionBox.layers.set(1);
    this.overlayGroup.add(this.selectionBox);
  }

  pick(raycaster: THREE.Raycaster): number | null {
    const hits = raycaster.intersectObjects(this.pickMeshes, false);
    if (!hits.length) return null;
    return (hits[0].object.userData.modelId as number) ?? null;
  }

  dispose(): void {
    this.clearRenderables();
    this.boxGeo.dispose();
    this.pickMat.dispose();
    this.ghostMat.dispose();
    this.ring.geometry.dispose();
    (this.ring.material as THREE.Material).dispose();
  }
}
