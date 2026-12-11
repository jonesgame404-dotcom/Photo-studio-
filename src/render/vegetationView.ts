import * as THREE from 'three';
import { patchStandardMaterial } from '../realism/materialFX';
import { MAP_CHUNKS } from '../sim/core/types';
import type { PresetConfig } from '../sim/config/catalog';
import type { GameWorld } from '../sim/world/world';
import type { TreeInstance } from '../sim/world/terrain';

interface VegChunk {
  trunk: THREE.InstancedMesh;
  broad: THREE.InstancedMesh;
  pine: THREE.InstancedMesh;
  rock: THREE.InstancedMesh;
  key: string;
}

const M = new THREE.Matrix4();
const P = new THREE.Vector3();
const Q = new THREE.Quaternion();
const S = new THREE.Vector3();
const C = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

const OAK = ['#4f7d3c', '#5b8842', '#47723a'];
const PINE = ['#365f40', '#3f6b47', '#2f563b'];
const AUTUMN = ['#a9783b', '#b88843', '#8f6b35'];

export class VegetationRenderer {
  readonly group = new THREE.Group();
  private chunks: VegChunk[] = [];
  private trunkGeo = new THREE.CylinderGeometry(0.18, 0.28, 1, 5);
  private broadGeo = new THREE.IcosahedronGeometry(1, 0);
  private pineGeo = new THREE.ConeGeometry(1, 2.4, 6);
  private rockGeo = new THREE.DodecahedronGeometry(1, 0);
  private trunkMat = new THREE.MeshStandardMaterial({ color: '#6a4f38', roughness: 0.95 });
  private leafMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.9, flatShading: true });
  private rockMat = new THREE.MeshStandardMaterial({ color: '#8a8b86', roughness: 0.95, flatShading: true });
  private lastDensity = -1;
  private lastSeason = '';
  private lastSnow = -1;
  private lastVegVersion = -1;
  private forceAll = true;
  markAllVegDirty(): void { this.forceAll = true; this.lastVegVersion = -1; }

  constructor() {
    this.group.name = 'vegetation';
    for (let i = 0; i < MAP_CHUNKS * MAP_CHUNKS; i++) {
      const make = (g: THREE.BufferGeometry, m: THREE.Material, cap: number, shadow: boolean) => {
        const im = new THREE.InstancedMesh(g, m, cap);
        im.count = 0;
        im.castShadow = shadow;
        im.receiveShadow = true;
        im.frustumCulled = true;
        this.group.add(im);
        return im;
      };
      this.chunks.push({
        trunk: make(this.trunkGeo, this.trunkMat, 600, true),
        broad: make(this.broadGeo, this.leafMat, 600, true),
        pine: make(this.pineGeo, this.leafMat, 600, true),
        rock: make(this.rockGeo, this.rockMat, 160, true),
        key: '',
      });
    }
  }

  setShadows(on: boolean): void {
    for (const c of this.chunks) {
      c.trunk.castShadow = on; c.broad.castShadow = on; c.pine.castShadow = on; c.rock.castShadow = on;
    }
  }

  applyRealismMaterials(): void {
    patchStandardMaterial(this.leafMat, { snow: 0.85, wet: 0, macro: 0.2 });
    patchStandardMaterial(this.trunkMat, { snow: 0.5, wet: 0.4, macro: 0.2 });
  }

  update(world: GameWorld, preset: PresetConfig, override?: { season?: string; snow01?: number }): void {
    const t = world.terrain;
    const season = override?.season ?? world.weather.season;
    const snow = Math.round((override?.snow01 ?? world.weather.snowCover01) * 4);
    const paletteChanged = season !== this.lastSeason || snow !== this.lastSnow || preset.vegetationDensity !== this.lastDensity;
    const versionChanged = this.forceAll || t._dirtyVegChunks.size > 0 || t.trees.length !== this.lastVegVersion;
    if (!paletteChanged && !versionChanged) return;
    this.forceAll = false;

    const density = preset.vegetationDensity;
    const treesByChunk: TreeInstance[][] = Array.from({ length: this.chunks.length }, () => []);
    for (const tr of t.trees) {
      if (tr.fallen > 0 && world.tick - tr.fallen > 600) continue;
      const ci = Math.max(0, Math.min(this.chunks.length - 1, tr.chunk));
      treesByChunk[ci].push(tr);
    }
    const rocksByChunk = Array.from({ length: this.chunks.length }, () => t.rocks.filter((r) => r.chunk === 0).length); // placeholder replaced below
    void rocksByChunk;

    for (let i = 0; i < this.chunks.length; i++) {
      const list = treesByChunk[i];
      const rocks = versionChanged || paletteChanged ? t.rocks : [];
      const key = `${list.length}:${density}:${season}:${snow}`;
      const vc = this.chunks[i];
      if (vc.key === key && !paletteChanged && !t._dirtyVegChunks.has(i) && this.lastVegVersion >= 0) continue;
      vc.key = key;
      let nb = 0, np = 0, nt = 0;
      for (let k = 0; k < list.length; k++) {
        // Deterministic per-tree thinning by preset density.
        if (((list[k].id * 2654435761) >>> 0) / 4294967296 > density) continue;
        const tr = list[k];
        if (tr.kind === 1) {
          if (np >= vc.pine.instanceMatrix.count / 16 && np >= 600) continue;
        }
        const h = (tr.kind === 1 ? 7.2 : 5.6) * tr.scale;
        if (nt < 600) {
          P.set(tr.x, tr.y + h * 0.24, tr.z);
          Q.setFromAxisAngle(UP, tr.rot);
          S.set(tr.scale, h * 0.48, tr.scale);
          M.compose(P, Q, S);
          vc.trunk.setMatrixAt(nt++, M);
        }
        if (tr.kind === 1) {
          if (np < 600) {
            P.set(tr.x, tr.y + h * 0.68, tr.z);
            S.set(2.0 * tr.scale, h * 0.42, 2.0 * tr.scale);
            M.compose(P, Q, S);
            vc.pine.setMatrixAt(np, M);
            vc.pine.setColorAt(np, this.leafColor(PINE[tr.id % PINE.length], season, snow, tr.id));
            np++;
          }
        } else if (nb < 600) {
          P.set(tr.x, tr.y + h * 0.72, tr.z);
          S.set(2.3 * tr.scale, 2.0 * tr.scale, 2.3 * tr.scale);
          M.compose(P, Q, S);
          vc.broad.setMatrixAt(nb, M);
          const base = season === 'autumn' && tr.id % 3 !== 0 ? AUTUMN[tr.id % AUTUMN.length] : OAK[tr.id % OAK.length];
          vc.broad.setColorAt(nb, this.leafColor(base, season, snow, tr.id));
          nb++;
        }
      }
      vc.trunk.count = nt;
      vc.broad.count = nb;
      vc.pine.count = np;
      vc.trunk.instanceMatrix.needsUpdate = true;
      vc.broad.instanceMatrix.needsUpdate = true;
      vc.pine.instanceMatrix.needsUpdate = true;
      if (vc.broad.instanceColor) vc.broad.instanceColor.needsUpdate = true;
      if (vc.pine.instanceColor) vc.pine.instanceColor.needsUpdate = true;
    }

    // Rocks: single pass into owning chunk meshes.
    if (versionChanged || paletteChanged) {
      const counts = new Int32Array(this.chunks.length);
      for (const r of t.rocks) {
        const ci = Math.max(0, Math.min(this.chunks.length - 1, r.chunk));
        const n = counts[ci];
        if (n >= 160) continue;
        P.set(r.x, r.y + r.scale * 0.4, r.z);
        Q.setFromAxisAngle(UP, r.rot);
        S.set(r.scale * 1.3, r.scale * 0.85, r.scale);
        M.compose(P, Q, S);
        this.chunks[ci].rock.setMatrixAt(n, M);
        counts[ci] = n + 1;
      }
      for (let i = 0; i < this.chunks.length; i++) {
        this.chunks[i].rock.count = counts[i];
        this.chunks[i].rock.instanceMatrix.needsUpdate = true;
      }
    }
    this.lastDensity = density;
    this.lastSeason = season;
    this.lastSnow = snow;
    this.lastVegVersion = t.trees.length;
  }

  private leafColor(base: string, season: string, snow: number, id: number): THREE.Color {
    C.set(base);
    if (season === 'winter') C.multiplyScalar(0.85);
    if (snow > 0 && id % 2 === 0) C.lerp(new THREE.Color('#dfe8ec'), snow * 0.16);
    return C;
  }

  dispose(): void {
    for (const c of this.chunks) {
      c.trunk.dispose(); c.broad.dispose(); c.pine.dispose(); c.rock.dispose();
    }
    this.trunkGeo.dispose(); this.broadGeo.dispose(); this.pineGeo.dispose(); this.rockGeo.dispose();
    this.trunkMat.dispose(); this.leafMat.dispose(); this.rockMat.dispose();
    this.group.clear();
  }
}
