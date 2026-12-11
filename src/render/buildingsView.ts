import * as THREE from 'three';
import { patchStandardMaterial } from '../realism/materialFX';
import type { Id } from '../sim/core/types';
import { BUILDING_DEFS, OVERLAY_DEFS, ZONE_DEFS, type BuildingDef, type PresetConfig, type VisualStyle } from '../sim/config/catalog';
import type { BuildingInstance } from '../sim/buildings/manager';
import { clamp01 } from '../sim/core/math';
import type { GameWorld } from '../sim/world/world';
import { GeomBatch } from './geomBuilder';
import type { ProceduralTextures } from './textures';

interface AssetGeoms {
  key: string;
  solid: THREE.BufferGeometry | null;
  glass: THREE.BufferGeometry | null;
  height: number;
  radius: number;
  solidMesh: THREE.InstancedMesh;
  glassMesh: THREE.InstancedMesh | null;
  count: number;
}

const M = new THREE.Matrix4();
const P = new THREE.Vector3();
const Q = new THREE.Quaternion();
const S = new THREE.Vector3(1, 1, 1);
const UP = new THREE.Vector3(0, 1, 0);
const C = new THREE.Color();
const C_GLASS = new THREE.Color();
const WHITE = new THREE.Color('#ffffff');
const CHAR = new THREE.Color('#3d3a37');
const BOARD = new THREE.Color('#7d766c');

const MAX_PER_ASSET = 2048;

export class BuildingRenderer {
  readonly group = new THREE.Group();
  readonly farGroup = new THREE.Group();
  private assets = new Map<string, AssetGeoms>();
  private solidMat: THREE.MeshStandardMaterial;
  private glassMat: THREE.MeshStandardMaterial;
  private farMat: THREE.MeshStandardMaterial;
  private farMesh: THREE.InstancedMesh;
  private scaffoldMesh: THREE.InstancedMesh;
  private craneMesh: THREE.InstancedMesh;
  private badgeMesh: THREE.InstancedMesh;
  private rotorMesh: THREE.InstancedMesh;
  private rotorMat = new THREE.MeshStandardMaterial({ color: '#eef2f5', roughness: 0.45, metalness: 0.15, side: THREE.DoubleSide });
  private boxGeo = new THREE.BoxGeometry(1, 1, 1);
  private badgeGeo = new THREE.OctahedronGeometry(1, 0);
  private scaffoldMat = new THREE.MeshStandardMaterial({ color: '#d9a843', roughness: 0.7, metalness: 0.3, wireframe: true });
  private craneMat = new THREE.MeshStandardMaterial({ color: '#e6b23a', roughness: 0.65, metalness: 0.25 });
  private badgeMat = new THREE.MeshBasicMaterial({ color: '#ffffff' });
  private lastVersion = -1;
  private lastCamX = Infinity;
  private lastCamZ = Infinity;
  private lastCamY = Infinity;
  private lastOverlay = '';
  private lastNightBucket = -1;
  private lastTickBucket = -1;
  private lastAnimBucket = -1;
  private lastRenderedAnim = -1;
  private hadRotors = false;
  visibleCount = 0;
  farCount = 0;

  constructor(private tex: ProceduralTextures) {
    this.group.name = 'buildings';
    this.farGroup.name = 'buildings-far-lod';
    this.solidMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0.04 });
    this.glassMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: tex.facade,
      emissiveMap: tex.facadeEmissive,
      emissive: new THREE.Color('#ffdca0'),
      emissiveIntensity: 0,
      roughness: 0.35,
      metalness: 0.2,
    });
    this.farMat = new THREE.MeshStandardMaterial({ roughness: 0.85 });

    this.farMesh = new THREE.InstancedMesh(this.boxGeo, this.farMat, 6000);
    this.farMesh.count = 0;
    this.farGroup.add(this.farMesh);

    this.scaffoldMesh = new THREE.InstancedMesh(this.boxGeo, this.scaffoldMat, 512);
    this.scaffoldMesh.count = 0;
    this.craneMesh = new THREE.InstancedMesh(this.boxGeo, this.craneMat, 256);
    this.craneMesh.count = 0;
    this.craneMesh.castShadow = true;
    this.badgeMesh = new THREE.InstancedMesh(this.badgeGeo, this.badgeMat, 512);
    this.badgeMesh.count = 0;
    const rb = new GeomBatch();
    // Unit rotor in XY plane (hub at origin, blades reach y=1), thickness via two offset triangles.
    for (let k = 0; k < 3; k++) {
      const a = (k / 3) * Math.PI * 2;
      const ca = Math.cos(a), sa = Math.sin(a);
      const px = (x: number, y: number) => [x * ca - y * sa, x * sa + y * ca] as const;
      const [x0, y0] = px(-0.05, 0.08), [x1, y1] = px(0.05, 0.08), [x2, y2] = px(0.035, 0.98), [x3, y3] = px(-0.015, 1.0);
      rb.addTri(x0, y0, 0, x1, y1, 0, x2, y2, 0);
      rb.addTri(x0, y0, 0, x2, y2, 0, x3, y3, 0);
    }
    this.rotorMesh = new THREE.InstancedMesh(rb.build(), this.rotorMat, 128);
    this.rotorMesh.count = 0;
    this.rotorMesh.frustumCulled = false;
    this.group.add(this.scaffoldMesh, this.craneMesh, this.badgeMesh, this.rotorMesh);
  }

  markAllDirty(): void {
    this.lastVersion = -1;
    this.lastCamX = Infinity;
  }

  setShadows(on: boolean): void {
    for (const a of this.assets.values()) {
      a.solidMesh.castShadow = on;
      if (a.glassMesh) a.glassMesh.castShadow = on;
    }
    this.craneMesh.castShadow = on;
  }

  visualNight: number | null = null;

  update(world: GameWorld, camera: THREE.PerspectiveCamera, preset: PresetConfig): void {
    const bm = world.buildings;
    const night = this.visualNight ?? world.weather.night01;
    this.glassMat.emissiveIntensity = night * 1.25;

    const cp = camera.position;
    const camMoved = Math.hypot(cp.x - this.lastCamX, cp.z - this.lastCamZ) > 18 || Math.abs(cp.y - this.lastCamY) > 12;
    const nightBucket = Math.round(night * 6);
    const tickBucket = Math.floor(world.tick / 30);
    const animBucket = Math.floor(performance.now() / 120);
    if (animBucket !== this.lastAnimBucket && this.hadRotors) { this.lastAnimBucket = animBucket; }
    const animChanged = this.hadRotors && animBucket !== this.lastRenderedAnim;
    const versionChanged = bm.version !== this.lastVersion || bm.dirtyIds.size > 0 || bm.removedIds.size > 0;
    const overlayChanged = world.activeOverlay !== this.lastOverlay;
    const statusSweep = tickBucket !== this.lastTickBucket;
    if (!versionChanged && !camMoved && !overlayChanged && nightBucket === this.lastNightBucket && !statusSweep && !animChanged) return;
    this.lastRenderedAnim = animBucket;

    this.lastVersion = bm.version;
    this.lastCamX = cp.x; this.lastCamZ = cp.z; this.lastCamY = cp.y;
    this.lastOverlay = world.activeOverlay;
    this.lastNightBucket = nightBucket;
    this.lastTickBucket = tickBucket;
    bm.dirtyIds.clear();
    bm.removedIds.clear();

    for (const a of this.assets.values()) a.count = 0;
    let farN = 0;
    let scafN = 0;
    let craneN = 0;
    let badgeN = 0;
    let nearN = 0;
    let rotorN = 0;
    const animTime = performance.now() * 0.001;

    // Distance threshold for full geometry vs single-box LOD.
    const camHeight = Math.max(30, cp.y - world.terrain.seaLevel);
    const fullDetailDist = Math.min(preset.drawDistance * 0.62, Math.max(190, camHeight * 2.6)) * preset.lodBias;
    const showBadges = camHeight < 340;
    const showScaffolds = camHeight < 520;
    const overlay = world.activeOverlay;

    const taskedBuildings = new Set<Id>();
    for (const task of world.services.tasks.values()) if (task.targetBuildingId) taskedBuildings.add(task.targetBuildingId);
    for (const b of bm.buildings.values()) {
      const def = BUILDING_DEFS[b.defId] ?? getDefFallback(b.defId);
      const dx = b.x - cp.x;
      const dz = b.z - cp.z;
      const dist = Math.hypot(dx, dz);
      const rubble = b.status === 'rubble';
      const h = rubble ? Math.min(3.2, def.height * 0.18) : Math.max(1.2, def.height * (b.level >= 3 ? 1.22 : b.level === 2 ? 1.1 : 1));
      const progress = b.status === 'constructing' ? clamp01(b.progressTicks / Math.max(1, def.buildTicks)) : 1;
      this.instanceColors(world, b, def, night, overlay);

      if (dist > fullDetailDist && !rubble && b.status !== 'constructing') {
        if (farN < 6000 && dist < preset.drawDistance * 1.15) {
          P.set(b.x, b.y + (h * progress) / 2, b.z);
          Q.setFromAxisAngle(UP, b.angle);
          S.set(def.width * 0.82, h * progress, def.depth * 0.82);
          M.compose(P, Q, S);
          this.farMesh.setMatrixAt(farN, M);
          this.farMesh.setColorAt(farN, C);
          farN++;
        }
        continue;
      }

      nearN++;
      if (def.visual.shape === 'turbine' && !rubble && b.status !== 'constructing' && dist < preset.animatePropsDistance && rotorN < 128) {
        const radius = h * 0.30;
        const ca = Math.cos(b.angle), sa = Math.sin(b.angle);
        // Local (0, h*0.9, +2.35) rotated by b.angle; spin around local Z.
        P.set(b.x + 2.35 * sa, b.y + h * 0.9, b.z + 2.35 * ca);
        const spin = b.powerRatio > 0.2 ? animTime * (1.4 + world.weather.wind01 * 2.2) + b.id : b.id * 0.7;
        Q.setFromEuler(new THREE.Euler(0, b.angle, spin, 'YXZ'));
        S.set(radius, radius, 1);
        M.compose(P, Q, S);
        this.rotorMesh.setMatrixAt(rotorN++, M);
      }
      const asset = this.getAsset(def, b.level, rubble);
      if (asset.count < MAX_PER_ASSET) {
        const sy = b.status === 'constructing' ? Math.max(0.08, 0.15 + progress * 0.85) : 1;
        P.set(b.x, b.y, b.z);
        Q.setFromAxisAngle(UP, b.angle);
        S.set(1, sy, 1);
        M.compose(P, Q, S);
        asset.solidMesh.setMatrixAt(asset.count, M);
        asset.solidMesh.setColorAt(asset.count, C);
        if (asset.glassMesh) {
          asset.glassMesh.setMatrixAt(asset.count, M);
          // Unpowered or abandoned buildings have dark windows at night.
          const lit = night > 0.1 && b.powered && b.status === 'active';
          C_GLASS.multiplyScalar(lit ? 1 : 0.35);
          asset.glassMesh.setColorAt(asset.count, C_GLASS);
        }
        asset.count++;
      }

      if (b.status === 'constructing' && showScaffolds && scafN < 512) {
        P.set(b.x, b.y + (h * 0.5), b.z);
        Q.setFromAxisAngle(UP, b.angle);
        S.set(def.width + 1.2, Math.max(2, h), def.depth + 1.2);
        M.compose(P, Q, S);
        this.scaffoldMesh.setMatrixAt(scafN++, M);
        if (craneN < 256 && def.height >= 10) {
          const ch = h + 8;
          P.set(b.x + Math.cos(b.angle) * (def.width * 0.5 + 2), b.y + ch * 0.5, b.z - Math.sin(b.angle) * (def.width * 0.5 + 2));
          Q.identity();
          S.set(0.7, ch, 0.7);
          M.compose(P, Q, S);
          this.craneMesh.setMatrixAt(craneN++, M);
        }
      }

      const badgeColor = this.problemColor(world, b, taskedBuildings);
      if (badgeColor && showBadges && badgeN < 512 && dist < 300) {
        P.set(b.x, b.y + h + 3.5 + Math.sin(world.tick * 0.2 + b.id) * 0.35, b.z);
        Q.setFromAxisAngle(UP, world.tick * 0.06 + b.id);
        S.set(1.1, 1.5, 1.1);
        M.compose(P, Q, S);
        this.badgeMesh.setMatrixAt(badgeN, M);
        this.badgeMesh.setColorAt(badgeN, badgeColor);
        badgeN++;
      }
    }

    for (const a of this.assets.values()) {
      a.solidMesh.count = a.count;
      a.solidMesh.instanceMatrix.needsUpdate = true;
      if (a.solidMesh.instanceColor) a.solidMesh.instanceColor.needsUpdate = true;
      a.solidMesh.visible = a.count > 0;
      if (a.glassMesh) {
        a.glassMesh.count = a.count;
        a.glassMesh.instanceMatrix.needsUpdate = true;
        if (a.glassMesh.instanceColor) a.glassMesh.instanceColor.needsUpdate = true;
        a.glassMesh.visible = a.count > 0;
      }
    }
    this.farMesh.count = farN;
    this.farMesh.instanceMatrix.needsUpdate = true;
    if (this.farMesh.instanceColor) this.farMesh.instanceColor.needsUpdate = true;
    this.scaffoldMesh.count = scafN;
    this.scaffoldMesh.instanceMatrix.needsUpdate = true;
    this.craneMesh.count = craneN;
    this.craneMesh.instanceMatrix.needsUpdate = true;
    this.badgeMesh.count = badgeN;
    this.badgeMesh.instanceMatrix.needsUpdate = true;
    if (this.badgeMesh.instanceColor) this.badgeMesh.instanceColor.needsUpdate = true;
    this.hadRotors = rotorN > 0;
    this.rotorMesh.count = rotorN;
    this.rotorMesh.instanceMatrix.needsUpdate = true;
    this.visibleCount = nearN;
    this.farCount = farN;
  }

  private instanceColors(world: GameWorld, b: BuildingInstance, def: BuildingDef, night: number, overlay: GameWorld['activeOverlay']): void {
    C.copy(WHITE);
    C_GLASS.set(def.visual.glass ?? '#b8d4e6');
    if (b.status === 'abandoned') C.copy(BOARD).multiplyScalar(0.85);
    if (b.status === 'damaged' || b.damage > 15) C.lerp(CHAR, clamp01(Math.max(b.status === 'damaged' ? 0.45 : 0, b.damage / 120)));
    if (b.status === 'constructing') C.lerp(new THREE.Color('#e2d5b8'), 0.25);
    if (night > 0 && overlay === 'none') C.multiplyScalar(1 - night * 0.05);
    if (overlay !== 'none') {
      const v = buildingOverlayValue(world, b, overlay);
      if (v !== null) {
        const colors = OVERLAY_DEFS[overlay]?.colors ?? ['#4aa3df', '#f0d264', '#e05252'];
        const t = clamp01(v);
        const c0 = new THREE.Color(t < 0.5 ? colors[0] : colors[1]);
        const c1 = new THREE.Color(t < 0.5 ? colors[1] : colors[2]);
        C.lerp(c0.lerp(c1, t < 0.5 ? t * 2 : (t - 0.5) * 2), 0.72);
      } else {
        C.multiplyScalar(0.62);
      }
    }
  }

  private problemColor(_world: GameWorld, b: BuildingInstance, tasked: Set<Id>): THREE.Color | null {
    if (b.fire > 5) return new THREE.Color('#ff5a36');
    if (b.status === 'abandoned') return new THREE.Color('#8d6e63');
    if (!b.powered && (BUILDING_DEFS[b.defId]?.powerKw ?? 0) < 0) return new THREE.Color('#ffd54f');
    if (!b.watered && (BUILDING_DEFS[b.defId]?.waterM3Day ?? 0) < 0) return new THREE.Color('#4fc3f7');
    if (!b.sewaged && (BUILDING_DEFS[b.defId]?.sewageM3Day ?? 0) < 0) return new THREE.Color('#a1887f');
    if (b.wasteKg > 1400) return new THREE.Color('#9ccc65');
    if (tasked.has(b.id)) return new THREE.Color('#ef5350');
    if (b.accessEdgeId === 0 && (BUILDING_DEFS[b.defId]?.requiresRoad ?? false)) return new THREE.Color('#bdbdbd');
    return null;
  }

  private getAsset(def: BuildingDef, level: number, rubble: boolean): AssetGeoms {
    const key = `${def.id}:L${level}${rubble ? ':R' : ''}`;
    let a = this.assets.get(key);
    if (a) return a;
    const { solid, glass, height, radius } = buildArchetype(def, level, rubble);
    const solidMesh = new THREE.InstancedMesh(solid ?? this.boxGeo, this.solidMat, MAX_PER_ASSET);
    solidMesh.count = 0;
    solidMesh.castShadow = true;
    solidMesh.receiveShadow = true;
    this.group.add(solidMesh);
    let glassMesh: THREE.InstancedMesh | null = null;
    if (glass) {
      glassMesh = new THREE.InstancedMesh(glass, this.glassMat, MAX_PER_ASSET);
      glassMesh.count = 0;
      glassMesh.castShadow = true;
      this.group.add(glassMesh);
    }
    a = { key, solid, glass, height, radius, solidMesh, glassMesh, count: 0 };
    this.assets.set(key, a);
    return a;
  }

  /** Photorealistic PBR: reflective low-roughness glass + seasonal/wetness surface detail. */
  applyRealismMaterials(on: boolean): void {
    if (on) {
      patchStandardMaterial(this.solidMat, { snow: 1, wet: 0.5, macro: 0.5 });
      patchStandardMaterial(this.farMat, { snow: 1, wet: 0.4, macro: 0.4 });
      this.solidMat.envMapIntensity = 0.55;
      this.glassMat.roughness = 0.2;
      this.glassMat.metalness = 0.22;
      this.glassMat.envMapIntensity = 0.55;
    } else {
      this.solidMat.envMapIntensity = 1;
      this.glassMat.roughness = 0.35;
      this.glassMat.metalness = 0.2;
      this.glassMat.envMapIntensity = 1;
    }
  }

  dispose(): void {
    for (const a of this.assets.values()) {
      a.solidMesh.dispose(); a.solid?.dispose();
      a.glassMesh?.dispose(); a.glass?.dispose();
    }
    this.assets.clear();
    this.farMesh.dispose(); this.scaffoldMesh.dispose(); this.craneMesh.dispose(); this.badgeMesh.dispose();
    this.rotorMesh.dispose(); this.rotorMesh.geometry.dispose(); this.rotorMat.dispose();
    this.boxGeo.dispose(); this.badgeGeo.dispose();
    this.solidMat.dispose(); this.glassMat.dispose(); this.farMat.dispose();
    this.scaffoldMat.dispose(); this.craneMat.dispose(); this.badgeMat.dispose();
    this.group.clear(); this.farGroup.clear();
  }
}

function getDefFallback(id: string): BuildingDef {
  const anyDef = Object.values(BUILDING_DEFS)[0];
  return { ...anyDef, id, name: id };
}

function buildingOverlayValue(world: GameWorld, b: BuildingInstance, ov: GameWorld['activeOverlay']): number | null {
  switch (ov) {
    case 'electricity': return b.powerRatio;
    case 'water': return Math.min(b.waterRatio, b.sewaged ? 1 : 0);
    case 'fire': return b.fire > 1 ? 1 : 1 - b.fireCoverage;
    case 'crime': return b.policeCoverage > 0 ? 1 - b.crime : 0.15;
    case 'healthcare': return b.healthCoverage;
    case 'education': return b.eduCoverage;
    case 'landValue': return b.landValue / 100;
    case 'happiness': return b.happiness / 100;
    case 'pollution': return b.pollution / 100;
    case 'noise': return b.noise / 100;
    case 'transport': return b.transitCoverage;
    case 'density': return b.level / 3;
    case 'zoning': return b.districtId ? 0.75 : null;
    case 'population': return b.occupancy > 0 ? Math.min(1, b.occupancy / 12) : null;
    case 'employment': {
      const def = BUILDING_DEFS[b.defId];
      const cap = def ? def.jobs.reduce((a, c) => a + c, 0) : 0;
      return cap > 0 ? Math.min(1, b.workers / cap) : null;
    }
    case 'traffic': return b.accessEdgeId ? clamp01(world.overlaySample('traffic', cellIdxFor(world, b.x, b.z))) : null;
    default: return null;
  }
}

function cellIdxFor(world: GameWorld, x: number, z: number): number {
  const cx = Math.max(0, Math.min(287, Math.floor((x + 576) / 4)));
  const cz = Math.max(0, Math.min(287, Math.floor((z + 576) / 4)));
  return cz * 288 + cx;
}

/** Build distinct, recognizable low-poly geometry per VisualStyle.shape. */
export function buildArchetype(def: BuildingDef, level: number, rubble: boolean): {
  solid: THREE.BufferGeometry | null;
  glass: THREE.BufferGeometry | null;
  height: number;
  radius: number;
} {
  const solid = new GeomBatch();
  const glass = new GeomBatch();
  const v: VisualStyle = def.visual;
  const w = def.width;
  const d = def.depth;
  const h = Math.max(1.5, def.height * (level >= 3 ? 1.22 : level === 2 ? 1.1 : 1));
  const body = new THREE.Color(v.body);
  const roof = new THREE.Color(v.roof);
  const acc = new THREE.Color(v.accent);
  const glassCol = new THREE.Color(v.glass ?? '#b7d5e8');
  const floors = v.floors ?? Math.max(1, Math.round(h / 3.4));

  // Colored-box helpers (push per-vertex color after each primitive range).
  const colored = (batch: GeomBatch, color: THREE.Color, fn: () => void) => {
    const start = batch.triangleCount * 9;
    fn();
    const end = batch.triangleCount * 9;
    batchColors.set(batch, start, end, color);
  };

  if (rubble) {
    colored(solid, new THREE.Color('#6d655d'), () => {
      solid.addBox(0, 0.25, 0, w * 0.92, 0.5, d * 0.92);
      solid.addBox(-w * 0.18, 1.0, d * 0.1, w * 0.35, 1.8, d * 0.3, 0.3);
      solid.addBox(w * 0.2, 0.8, -d * 0.15, w * 0.3, 1.4, d * 0.28, -0.45);
      solid.addBox(0, 0.7, 0, w * 0.45, 0.35, d * 0.4, 0.7);
    });
    return { solid: solid.build(), glass: null, height: 2.2, radius: Math.hypot(w, d) * 0.5 };
  }

  // Foundation slab for almost all built assets.
  const slab = (color = new THREE.Color('#b8b5ad'), inset = 0.96) =>
    colored(solid, color, () => solid.addBox(0, 0.18, 0, w * inset, 0.36, d * inset));

  switch (v.shape) {
    case 'house': {
      slab();
      const bw = w * 0.72, bd = d * 0.68, bh = Math.min(h * 0.72, 4.2 + level * 1.2);
      colored(solid, body, () => solid.addBox(0, 0.36 + bh / 2, -d * 0.05, bw, bh, bd));
      colored(solid, roof, () => solid.addPitchedRoof(0, 0.36 + bh, -d * 0.05, bw + 0.5, bd + 0.5, Math.min(2.6, bw * 0.32)));
      colored(solid, acc, () => {
        solid.addBox(0, 0.36 + 1.05, -d * 0.05 + bd / 2 + 0.04, 1.0, 2.1, 0.12);
        solid.addBox(bw * 0.28, 0.36 + bh + 0.9, -d * 0.15, 0.55, 1.8, 0.55);
      });
      colored(glass, glassCol, () => {
        for (const sx of [-0.24, 0.24]) {
          glass.addBox(bw * sx, 0.36 + bh * 0.55, -d * 0.05 + bd / 2 + 0.05, bw * 0.2, 1.1, 0.08);
          glass.addBox(bw * sx, 0.36 + bh * 0.55, -d * 0.05 - bd / 2 - 0.05, bw * 0.2, 1.1, 0.08);
        }
      });
      break;
    }
    case 'townhouse':
    case 'block': {
      slab();
      const podiumH = Math.min(3.6, h * 0.22);
      colored(solid, body, () => solid.addBox(0, 0.36 + h / 2, 0, w * 0.88, h, d * 0.86));
      colored(solid, acc, () => {
        solid.addBox(0, 0.36 + podiumH, 0, w * 0.9, 0.35, d * 0.88);
        for (let f = 2; f < floors; f++) solid.addBox(0, 0.36 + (h * f) / floors, d * 0.43 + 0.06, w * 0.86, 0.14, 0.16);
      });
      colored(solid, roof, () => {
        solid.addBox(0, 0.36 + h + 0.25, 0, w * 0.9, 0.5, d * 0.88);
        solid.addBox(w * 0.18, 0.36 + h + 0.9, -d * 0.15, w * 0.25, 1.3, d * 0.25);
      });
      colored(glass, glassCol, () => {
        // Four continuous curtain strips slightly proud of each facade.
        glass.addBox(0, 0.36 + h * 0.55, d * 0.43 + 0.04, w * 0.8, h * 0.78, 0.08, 0, Math.max(1, w / 4));
        glass.addBox(0, 0.36 + h * 0.55, -d * 0.43 - 0.04, w * 0.8, h * 0.78, 0.08, 0, Math.max(1, w / 4));
        glass.addBox(w * 0.44 + 0.04, 0.36 + h * 0.55, 0, 0.08, h * 0.78, d * 0.78);
        glass.addBox(-w * 0.44 - 0.04, 0.36 + h * 0.55, 0, 0.08, h * 0.78, d * 0.78);
      });
      break;
    }
    case 'tower': {
      slab();
      const podH = Math.min(8, h * 0.2);
      colored(solid, body, () => solid.addBox(0, 0.36 + podH / 2, 0, w * 0.9, podH, d * 0.9));
      const th = h - podH;
      colored(glass, glassCol, () => {
        glass.addBox(0, 0.36 + podH + th / 2, 0, w * 0.66, th, d * 0.66, 0, Math.max(2, w / 3));
      });
      colored(solid, body, () => {
        for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
          solid.addBox(sx * w * 0.31, 0.36 + podH + th / 2, sz * d * 0.31, w * 0.08, th, d * 0.08);
        }
      });
      colored(solid, acc, () => {
        solid.addBox(0, 0.36 + h + 0.4, 0, w * 0.72, 0.8, d * 0.72);
        if (h > 45) solid.addCylinder(0, 0.36 + h + 4, 0, 0.18, 7, 0.18, 6);
      });
      break;
    }
    case 'shop':
    case 'mall': {
      slab();
      const bh = Math.min(h, v.shape === 'mall' ? 12 : 5.5);
      colored(solid, body, () => solid.addBox(0, 0.36 + bh / 2, -d * 0.04, w * 0.9, bh, d * 0.86));
      colored(solid, roof, () => {
        solid.addBox(0, 0.36 + bh + 0.25, -d * 0.04, w * 0.93, 0.5, d * 0.89);
        if (v.shape === 'mall') {
          solid.addBox(-w * 0.2, 0.36 + bh + 0.9, 0, w * 0.2, 1.2, d * 0.2);
          solid.addBox(w * 0.18, 0.36 + bh + 0.9, -d * 0.15, w * 0.16, 1.2, d * 0.18);
        }
      });
      colored(solid, acc, () => solid.addBox(0, 0.36 + Math.min(bh - 0.6, 3.4), d * 0.4, w * 0.92, 0.8, 0.5));
      colored(glass, glassCol, () => {
        glass.addBox(0, 0.36 + Math.min(1.7, bh * 0.4), d * 0.39 + 0.05, w * 0.78, Math.min(2.6, bh * 0.6), 0.1);
      });
      break;
    }
    case 'factory': {
      slab(new THREE.Color('#9a9890'));
      const hallH = Math.min(h * 0.7, 12);
      colored(solid, body, () => solid.addBox(-w * 0.08, 0.36 + hallH / 2, 0, w * 0.74, hallH, d * 0.82));
      colored(solid, roof, () => {
        const teeth = 3;
        for (let i = 0; i < teeth; i++) {
          const tx = -w * 0.08 - (w * 0.74) / 2 + ((i + 0.5) * w * 0.74) / teeth;
          solid.addBox(tx, 0.36 + hallH + 0.6, 0, (w * 0.74) / teeth - 0.15, 1.2, d * 0.82);
        }
      });
      colored(solid, acc, () => {
        const ch = Math.max(h, hallH + 6);
        solid.addCylinder(w * 0.36, 0.36 + ch / 2, -d * 0.28, 0.9, ch, 0.9, 10);
        solid.addCylinder(w * 0.36, 0.36 + ch * 0.82, -d * 0.28, 0.95, 0.5, 0.95, 10);
      });
      colored(glass, glassCol, () => glass.addBox(-w * 0.08, 0.36 + hallH * 0.75, d * 0.41 + 0.04, w * 0.66, 1.6, 0.08));
      break;
    }
    case 'warehouse': {
      slab(new THREE.Color('#9a9890'));
      const bh = Math.min(h, 10);
      colored(solid, body, () => solid.addBox(0, 0.36 + bh / 2, 0, w * 0.9, bh, d * 0.84));
      colored(solid, roof, () => solid.addBox(0, 0.36 + bh + 0.25, 0, w * 0.93, 0.5, d * 0.87));
      colored(solid, acc, () => {
        const doors = Math.max(2, Math.floor(w / 6));
        for (let i = 0; i < doors; i++) {
          const x = -w * 0.36 + (i * w * 0.72) / Math.max(1, doors - 1);
          solid.addBox(x, 0.36 + 1.8, d * 0.42 + 0.05, 2.6, 3.4, 0.14);
        }
      });
      break;
    }
    case 'civic':
    case 'hospital':
    case 'school': {
      slab();
      const mainH = v.shape === 'hospital' ? Math.max(h, 12) : Math.min(h, 14);
      colored(solid, body, () => solid.addBox(0, 0.36 + mainH / 2, -d * 0.08, w * 0.78, mainH, d * 0.72));
      colored(solid, body, () => {
        solid.addBox(-w * 0.32, 0.36 + mainH * 0.32, d * 0.1, w * 0.28, mainH * 0.64, d * 0.55);
        solid.addBox(w * 0.32, 0.36 + mainH * 0.32, d * 0.1, w * 0.28, mainH * 0.64, d * 0.55);
      });
      colored(solid, roof, () => solid.addBox(0, 0.36 + mainH + 0.35, -d * 0.08, w * 0.82, 0.7, d * 0.76));
      colored(solid, acc, () => {
        // Entrance portico / cross / clock tower.
        solid.addBox(0, 0.36 + 2.2, d * 0.32, w * 0.3, 0.5, 2.4);
        for (const px of [-0.12, 0.12]) solid.addCylinder(w * px, 0.36 + 1.1, d * 0.38, 0.22, 2.2, 0.22, 6);
        if (v.shape === 'hospital') {
          solid.addBox(0, 0.36 + mainH * 0.72, d * 0.28 + 0.1, 2.8, 0.8, 0.16);
          solid.addBox(0, 0.36 + mainH * 0.72, d * 0.28 + 0.1, 0.8, 2.8, 0.16);
        } else {
          solid.addBox(0, 0.36 + mainH + 2.2, -d * 0.08, 3.2, 4.0, 3.2);
        }
      });
      colored(glass, glassCol, () => {
        glass.addBox(0, 0.36 + mainH * 0.55, d * 0.28 + 0.05, w * 0.66, mainH * 0.7, 0.08, 0, Math.max(1, w / 4));
        glass.addBox(0, 0.36 + mainH * 0.55, -d * 0.44 - 0.05, w * 0.66, mainH * 0.7, 0.08, 0, Math.max(1, w / 4));
      });
      break;
    }
    case 'station': {
      slab(new THREE.Color('#c2beb4'));
      const bh = Math.min(h, 9);
      colored(solid, body, () => solid.addBox(0, 0.36 + bh * 0.45, -d * 0.22, w * 0.72, bh * 0.9, d * 0.42));
      colored(solid, roof, () => {
        solid.addBox(0, 0.36 + bh, 0, w * 0.92, 0.45, d * 0.9);
        for (let i = -2; i <= 2; i++) solid.addBox(i * w * 0.18, 0.36 + bh * 0.5, d * 0.32, 0.25, bh, 0.25);
      });
      colored(glass, glassCol, () => glass.addBox(0, 0.36 + bh * 0.5, -d * 0.01, w * 0.64, bh * 0.65, 0.1));
      break;
    }
    case 'park': {
      slab(new THREE.Color('#7ba663'), 1);
      colored(solid, new THREE.Color('#d2c8ae'), () => {
        solid.addBox(0, 0.38, 0, w * 0.9, 0.06, 1.8);
        solid.addBox(0, 0.38, 0, 1.8, 0.06, d * 0.9);
      });
      colored(solid, acc, () => {
        if (def.subcategory.includes('plaza') || def.subcategory.includes('fountain')) {
          solid.addCylinder(0, 0.55, 0, Math.min(w, d) * 0.18, 0.5, Math.min(w, d) * 0.18, 12);
        } else {
          solid.addBox(w * 0.2, 0.7, d * 0.15, 2.4, 0.5, 1.0);
          solid.addBox(-w * 0.2, 0.7, -d * 0.15, 2.4, 0.5, 1.0);
        }
      });
      colored(solid, new THREE.Color('#4f7d3c'), () => {
        const n = Math.max(2, Math.min(6, Math.floor((w * d) / 80)));
        for (let i = 0; i < n; i++) {
          const a = (i / n) * Math.PI * 2 + 0.4;
          const tx = Math.cos(a) * w * 0.3;
          const tz = Math.sin(a) * d * 0.3;
          solid.addCylinder(tx, 1.4, tz, 0.18, 2.4, 0.18, 5);
          solid.addBox(tx, 3.3, tz, 2.4, 2.4, 2.4, a);
        }
      });
      break;
    }
    case 'monument': {
      slab(new THREE.Color('#cfcbc0'));
      colored(solid, body, () => {
        solid.addBox(0, 0.8, 0, w * 0.6, 1.2, d * 0.6);
        solid.addBox(0, 1.8 + h * 0.35, 0, w * 0.22, h * 0.7, d * 0.22);
      });
      colored(solid, acc, () => {
        solid.addCylinder(0, 1.8 + h * 0.82, 0, w * 0.16, h * 0.24, d * 0.16, 10);
      });
      break;
    }
    case 'stadium': {
      slab(new THREE.Color('#7aa062'));
      colored(solid, body, () => {
        const rx = w * 0.42, rz = d * 0.42;
        const seg = 20;
        for (let i = 0; i < seg; i++) {
          const a = (i / seg) * Math.PI * 2;
          solid.addBox(Math.cos(a) * rx, 0.36 + h * 0.4, Math.sin(a) * rz, w * 0.16, h * 0.8, d * 0.16, -a);
        }
      });
      colored(solid, new THREE.Color('#4d8a4a'), () => solid.addBox(0, 0.45, 0, w * 0.52, 0.2, d * 0.42));
      break;
    }
    case 'turbine': {
      slab(new THREE.Color('#bdbdb6'), 0.5);
      colored(solid, body, () => {
        solid.addCylinder(0, h * 0.45, 0, 0.9, h * 0.9, 0.55, 10);
        solid.addBox(0, h * 0.9, 0.4, 1.6, 1.6, 3.6);
      });
      // Nacelle hub; 3-blade XY rotor is instanced & animated in BuildingRenderer.update.
      colored(solid, acc, () => solid.addCylinder(0, h * 0.9, 2.15, 0.55, 0.9, 0.55, 8));
      break;
    }
    case 'solar': {
      slab(new THREE.Color('#b5b19f'));
      colored(solid, body, () => solid.addBox(0, 1.4, -d * 0.32, w * 0.3, 2.4, d * 0.22));
      colored(solid, new THREE.Color('#23486e'), () => {
        const rows = Math.max(2, Math.min(6, Math.floor(d / 6)));
        const cols = Math.max(2, Math.min(6, Math.floor(w / 6)));
        for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
          const x = -w * 0.38 + (c * w * 0.76) / Math.max(1, cols - 1);
          const z = -d * 0.25 + (r * d * 0.65) / Math.max(1, rows - 1);
          solid.addBox(x, 1.3, z, Math.min(4.5, w / cols - 0.5), 0.18, 2.6);
          solid.addCylinder(x, 0.7, z, 0.12, 1.2, 0.12, 5);
        }
      });
      break;
    }
    case 'plant': {
      slab(new THREE.Color('#9c9a93'));
      const bh = Math.min(h * 0.65, 16);
      colored(solid, body, () => solid.addBox(-w * 0.12, 0.36 + bh / 2, 0, w * 0.62, bh, d * 0.76));
      colored(solid, acc, () => {
        if (def.powerSource === 'coal' || def.powerSource === 'gas') {
          solid.addCylinder(w * 0.28, 0.36 + h / 2, -d * 0.22, 1.4, h, 1.0, 12);
          solid.addCylinder(w * 0.22, 0.36 + bh * 0.6, d * 0.22, w * 0.14, bh * 1.1, w * 0.1, 12);
        } else if (def.category === 'water') {
          for (const sx of [-0.2, 0.2]) solid.addCylinder(w * sx, 0.9, d * 0.25, w * 0.18, 1.2, w * 0.18, 14);
        } else {
          solid.addBox(w * 0.25, 0.36 + bh * 0.4, d * 0.2, w * 0.3, bh * 0.8, d * 0.35);
        }
      });
      colored(solid, roof, () => solid.addBox(-w * 0.12, 0.36 + bh + 0.3, 0, w * 0.65, 0.6, d * 0.79));
      break;
    }
    case 'tower_water': {
      slab();
      colored(solid, body, () => {
        for (const sx of [-1, 1]) for (const sz of [-1, 1]) solid.addBox(sx * w * 0.2, h * 0.32, sz * d * 0.2, 0.6, h * 0.64, 0.6);
        solid.addCylinder(0, h * 0.76, 0, Math.min(w, d) * 0.38, h * 0.3, Math.min(w, d) * 0.38, 14);
      });
      colored(solid, roof, () => solid.addCylinder(0, h * 0.93, 0, Math.min(w, d) * 0.39, h * 0.08, Math.min(w, d) * 0.39, 14));
      break;
    }
    case 'substation': {
      slab(new THREE.Color('#a9a79f'));
      colored(solid, acc, () => {
        for (const sx of [-0.22, 0.22]) {
          solid.addBox(w * sx, 1.6, 0, w * 0.25, 2.4, d * 0.4);
          for (const sz of [-0.12, 0.12]) solid.addCylinder(w * sx, 3.2, d * sz, 0.18, 0.9, 0.18, 6);
        }
        for (const sz of [-0.42, 0.42]) solid.addBox(0, 1.4, d * sz, w * 0.92, 2.8, 0.1);
      });
      break;
    }
    case 'mast': {
      slab(new THREE.Color('#b8b5ad'), 0.6);
      colored(solid, body, () => {
        solid.addCylinder(0, h * 0.5, 0, 0.45, h, 0.2, 6);
        for (let i = 1; i <= 3; i++) solid.addBox(0, (h * i) / 3.5, 0, 3.2 - i * 0.6, 0.25, 0.25);
      });
      colored(solid, acc, () => solid.addBox(w * 0.2, 1.4, d * 0.15, 2.4, 2.2, 2.0));
      break;
    }
    case 'runway': {
      slab(new THREE.Color('#4a4e55'), 0.98);
      colored(solid, new THREE.Color('#eceff1'), () => {
        const n = Math.max(3, Math.floor(d / 12));
        for (let i = 0; i < n; i++) solid.addBox(0, 0.39, -d * 0.4 + (i * d * 0.8) / (n - 1), 0.5, 0.04, 5);
      });
      break;
    }
    case 'harbor': {
      slab(new THREE.Color('#9d9a90'));
      colored(solid, body, () => solid.addBox(-w * 0.2, 2.8, -d * 0.1, w * 0.45, 5, d * 0.55));
      colored(solid, acc, () => {
        for (const sx of [0.15, 0.35]) {
          solid.addBox(w * sx, h * 0.5, 0, 0.8, h, 0.8);
          solid.addBox(w * sx, h * 0.9, d * 0.15, 0.6, 0.6, d * 0.5);
        }
      });
      break;
    }
    case 'parking': {
      slab(new THREE.Color('#5a5e64'));
      if (h > 5) {
        colored(solid, body, () => {
          const decks = Math.max(2, Math.round(h / 3));
          for (let i = 0; i < decks; i++) solid.addBox(0, 0.4 + i * 3, 0, w * 0.9, 0.35, d * 0.9);
          for (const sx of [-0.42, 0.42]) for (const sz of [-0.42, 0.42]) solid.addBox(w * sx, h * 0.45, d * sz, 0.5, h * 0.9, 0.5);
        });
      } else {
        colored(solid, new THREE.Color('#e6e9ec'), () => {
          const n = Math.max(2, Math.floor(w / 3));
          for (let i = 0; i < n; i++) solid.addBox(-w * 0.4 + (i * w * 0.8) / (n - 1), 0.39, 0, 0.12, 0.04, d * 0.7);
        });
      }
      break;
    }
    default: {
      slab();
      colored(solid, body, () => solid.addBox(0, 0.36 + h / 2, 0, w * 0.85, h, d * 0.85));
      colored(solid, roof, () => solid.addBox(0, 0.36 + h + 0.25, 0, w * 0.88, 0.5, d * 0.88));
    }
  }

  const solidGeo = solid.empty ? null : batchColors.apply(solid.build(), solid);
  const glassGeo = glass.empty ? null : batchColors.apply(glass.build(), glass);
  return { solid: solidGeo, glass: glassGeo, height: h, radius: Math.hypot(w, d) * 0.5 };
}

/** Store per-triangle-vertex colors alongside the batch without changing GeomBatch's hot path. */
const batchColors = (() => {
  const ranges = new WeakMap<GeomBatch, Array<{ start: number; end: number; color: THREE.Color }>>();
  return {
    set(batch: GeomBatch, start: number, end: number, color: THREE.Color) {
      let list = ranges.get(batch);
      if (!list) { list = []; ranges.set(batch, list); }
      list.push({ start, end, color });
    },
    apply(geo: THREE.BufferGeometry, batch: GeomBatch): THREE.BufferGeometry {
      const pos = geo.getAttribute('position');
      const arr = new Float32Array(pos.count * 3);
      arr.fill(1);
      for (const r of ranges.get(batch) ?? []) {
        for (let i = r.start; i < Math.min(pos.count * 3, r.end); i += 3) {
          arr[i] = r.color.r; arr[i + 1] = r.color.g; arr[i + 2] = r.color.b;
        }
      }
      geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
      ranges.delete(batch);
      return geo;
    },
  };
})();

export function zoneColorForGrowable(def: BuildingDef): THREE.Color {
  return new THREE.Color(def.growableZone ? ZONE_DEFS[def.growableZone]?.color ?? '#ffffff' : '#ffffff');
}
