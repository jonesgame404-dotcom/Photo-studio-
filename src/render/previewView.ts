import * as THREE from 'three';
import { BUILDING_DEFS, ROAD_DEFS, type BuildingDef } from '../sim/config/catalog';
import type { Id, Vec2 } from '../sim/core/types';
import { cellIndex, sampleHeight, worldToCellX, worldToCellZ } from '../sim/world/terrain';
import { buildArchetype } from './buildingsView';
import { GeomBatch } from './geomBuilder';

export interface SelectionState {
  kind: 'none' | 'building' | 'road' | 'node' | 'infra' | 'transit' | 'citizen';
  id: Id;
}

export interface BrushCursor {
  x: number;
  z: number;
  shape: 'square' | 'circle' | 'diamond' | 'line' | 'marquee';
  size: number;
  endX?: number;
  endZ?: number;
  color: string;
  valid: boolean;
}

export interface GhostState {
  kind: 'none' | 'road' | 'infra' | 'building';
  valid: boolean;
  points?: Array<{ x: number; y: number; z: number }>;
  polylines?: Array<Array<{ x: number; y: number; z: number }>>;
  width?: number;
  snap?: { x: number; y: number; z: number; kind?: string } | null;
  building?: { defId: string; x: number; y: number; z: number; angle: number; radius?: number } | null;
  label?: string;
}

export class PreviewRenderer {
  readonly group = new THREE.Group();
  private lineMatOk = new THREE.LineBasicMaterial({ color: '#4ade80', transparent: true, opacity: 0.95, depthTest: false });
  private lineMatBad = new THREE.LineBasicMaterial({ color: '#f87171', transparent: true, opacity: 0.95, depthTest: false });
  private fillMatOk = new THREE.MeshBasicMaterial({ color: '#4ade80', transparent: true, opacity: 0.28, depthWrite: false, depthTest: false, side: THREE.DoubleSide });
  private fillMatBad = new THREE.MeshBasicMaterial({ color: '#f87171', transparent: true, opacity: 0.28, depthWrite: false, depthTest: false, side: THREE.DoubleSide });
  private selectMat = new THREE.MeshBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.85, depthWrite: false, depthTest: false });
  private radiusMat = new THREE.MeshBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.12, depthWrite: false, side: THREE.DoubleSide });
  private radiusLineMat = new THREE.LineBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.55, depthTest: false });
  private solidGhostOk = new THREE.MeshStandardMaterial({ vertexColors: true, transparent: true, opacity: 0.55, depthWrite: false });
  private solidGhostBad = new THREE.MeshStandardMaterial({ vertexColors: true, color: '#ff6b6b', transparent: true, opacity: 0.45, depthWrite: false });

  private dynamic = new THREE.Group();
  private ghostCache = new Map<string, { solid: THREE.BufferGeometry | null; glass: THREE.BufferGeometry | null }>();
  private grid: THREE.LineSegments;
  private lastKey = '';

  constructor() {
    this.group.name = 'preview-and-selection';
    this.group.renderOrder = 30;
    this.dynamic.renderOrder = 30;
    this.grid = this.buildChunkGrid();
    this.group.add(this.dynamic, this.grid);
  }

  setGridVisible(v: boolean): void { this.grid.visible = v; }

  update(
    world: import('../sim/world/world').GameWorld,
    ghost: GhostState,
    brush: BrushCursor | null,
    selection: SelectionState,
    timeSec: number,
  ): void {
    this.selectMat.opacity = 0.55 + Math.sin(timeSec * 4) * 0.25;
    const key = JSON.stringify({
      g: ghost.kind === 'none' ? 'none' : {
        k: ghost.kind, v: ghost.valid,
        p: ghost.points?.map((p) => [Math.round(p.x * 2) / 2, Math.round(p.y * 2) / 2, Math.round(p.z * 2) / 2]),
        w: ghost.width,
        s: ghost.snap ? [Math.round(ghost.snap.x * 2) / 2, Math.round(ghost.snap.z * 2) / 2, ghost.snap.kind] : null,
        b: ghost.building ? [ghost.building.defId, Math.round(ghost.building.x * 2) / 2, Math.round(ghost.building.z * 2) / 2, Math.round(ghost.building.angle * 20) / 20, ghost.building.radius] : null,
      },
      br: brush ? [Math.round(brush.x * 2) / 2, Math.round(brush.z * 2) / 2, brush.shape, brush.size, Math.round((brush.endX ?? 0) * 2) / 2, Math.round((brush.endZ ?? 0) * 2) / 2, brush.color, brush.valid] : null,
      sel: [selection.kind, selection.id, world.tick],
    });
    if (key === this.lastKey) return;
    this.lastKey = key;
    this.clearDynamic();

    if (ghost.kind === 'road' || ghost.kind === 'infra') {
      const allPolys = ghost.polylines?.length ? ghost.polylines : (ghost.points ? [ghost.points] : []);
      for (const pts of allPolys) {
      if (pts.length >= 2) {
        const mat = ghost.valid ? this.fillMatOk : this.fillMatBad;
        const b = new GeomBatch();
        const half = Math.max(0.8, (ghost.width ?? 4) * 0.5);
        for (let i = 0; i < pts.length - 1; i++) {
          const a = pts[i], c = pts[i + 1];
          const dx = c.x - a.x, dz = c.z - a.z;
          const l = Math.hypot(dx, dz) || 1;
          const rx = -dz / l, rz = dx / l;
          b.addHorizontalQuad(a.x, a.y + 0.45, a.z, c.x, c.y + 0.45, c.z, rx, rz, half, half, half, half);
        }
        if (!b.empty) this.addDisposable(new THREE.Mesh(b.build(), mat));
        const lp = pts.map((p) => new THREE.Vector3(p.x, p.y + 0.7, p.z));
        const lg = new THREE.BufferGeometry().setFromPoints(lp);
        const line = new THREE.Line(lg, ghost.valid ? this.lineMatOk : this.lineMatBad);
        line.renderOrder = 31;
        this.addDisposable(line);
        for (const p of pts) {
          const ng = new THREE.SphereGeometry(0.9, 10, 8);
          const nm = new THREE.Mesh(ng, ghost.valid ? this.fillMatOk : this.fillMatBad);
          nm.position.set(p.x, p.y + 0.8, p.z);
          nm.renderOrder = 32;
          this.addDisposable(nm);
        }
      }
      }
      if (ghost.snap) {
        const rg = new THREE.RingGeometry(1.6, 2.3, 24);
        rg.rotateX(-Math.PI / 2);
        const rm = new THREE.Mesh(rg, ghost.valid ? this.fillMatOk : this.fillMatBad);
        rm.position.set(ghost.snap.x, ghost.snap.y + 0.9, ghost.snap.z);
        rm.renderOrder = 33;
        this.addDisposable(rm);
      }
    }

    if (ghost.kind === 'building' && ghost.building) {
      const g = ghost.building;
      const def = BUILDING_DEFS[g.defId] ?? fallbackDef(g.defId);
      let cached = this.ghostCache.get(def.id);
      if (!cached) {
        const built = buildArchetype(def, 1, false);
        cached = { solid: built.solid, glass: built.glass };
        this.ghostCache.set(def.id, cached);
      }
      const mat = ghost.valid ? this.solidGhostOk : this.solidGhostBad;
      if (cached.solid) {
        const m = new THREE.Mesh(cached.solid, mat);
        m.position.set(g.x, g.y, g.z);
        m.rotation.y = g.angle;
        m.renderOrder = 31;
        this.addDisposable(m, false);
      }
      this.addFootprint(world, g.x, g.z, def.width, def.depth, g.angle, ghost.valid ? this.lineMatOk : this.lineMatBad);
      const rad = g.radius ?? def.radius;
      if (rad > 0) this.addRadius(g.x, g.y, g.z, rad, ghost.valid);
    }

    if (brush) this.addBrush(world, brush);

    if (selection.kind === 'building' && selection.id) {
      const b = world.buildings.buildings.get(selection.id);
      if (b) {
        const def = BUILDING_DEFS[b.defId] ?? fallbackDef(b.defId);
        this.addFootprint(world, b.x, b.z, def.width + 1.2, def.depth + 1.2, b.angle, this.selectMat);
        if (def.radius > 0) this.addRadius(b.x, b.y, b.z, def.radius, true);
        if (b.accessEdgeId) {
          const e = world.roads.edges.get(b.accessEdgeId);
          if (e) {
            const p = pointOnEdge(e.points, e.cum, b.accessS);
            const lg = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(b.x, b.y + 0.6, b.z), new THREE.Vector3(p.x, p.y + 0.6, p.z)]);
            this.addDisposable(new THREE.Line(lg, this.selectMat));
          }
        }
      }
    } else if (selection.kind === 'road' && selection.id) {
      const e = world.roads.edges.get(selection.id);
      if (e) {
        const b = new GeomBatch();
        const half = ROAD_DEFS[e.roadClass].width * 0.5 + 0.4;
        for (let i = 0; i < e.points.length - 1; i++) {
          const a = e.points[i], c = e.points[i + 1];
          const dx = c.x - a.x, dz = c.z - a.z;
          const l = Math.hypot(dx, dz) || 1;
          b.addHorizontalQuad(a.x, a.y + 0.5, a.z, c.x, c.y + 0.5, c.z, -dz / l, dx / l, half, half, half, half);
        }
        if (!b.empty) {
          const m = new THREE.Mesh(b.build(), new THREE.MeshBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.25, depthWrite: false, depthTest: false }));
          (m.material as THREE.Material).userData.owned = true;
          m.renderOrder = 30;
          this.addDisposable(m);
        }
      }
    } else if (selection.kind === 'node' && selection.id) {
      const n = world.roads.nodes.get(selection.id);
      if (n) this.addRadius(n.x, n.y, n.z, 9, true);
    }
  }

  private addFootprint(world: import('../sim/world/world').GameWorld, x: number, z: number, w: number, d: number, angle: number, mat: THREE.Material): void {
    const hw = w / 2, hd = d / 2;
    const ca = Math.cos(angle), sa = Math.sin(angle);
    const corners: Array<[number, number]> = [[-hw, -hd], [hw, -hd], [hw, hd], [-hw, hd]];
    const pts = corners.map(([lx, lz]) => {
      const wx = x + lx * ca + lz * sa;
      const wz = z - lx * sa + lz * ca;
      return new THREE.Vector3(wx, sampleHeight(world.terrain, wx, wz) + 0.5, wz);
    });
    pts.push(pts[0].clone());
    const g = new THREE.BufferGeometry().setFromPoints(pts);
    const l = new THREE.Line(g, mat);
    l.renderOrder = 32;
    this.addDisposable(l);
  }

  private addRadius(x: number, y: number, z: number, r: number, ok: boolean): void {
    const cg = new THREE.CircleGeometry(r, 48);
    cg.rotateX(-Math.PI / 2);
    const cm = new THREE.Mesh(cg, ok ? this.radiusMat : this.fillMatBad);
    cm.position.set(x, y + 0.35, z);
    cm.renderOrder = 29;
    this.addDisposable(cm);
    const rg = new THREE.RingGeometry(r - 0.25, r + 0.25, 48);
    rg.rotateX(-Math.PI / 2);
    const rl = new THREE.Mesh(rg, ok ? this.radiusLineMat as unknown as THREE.Material : this.lineMatBad as unknown as THREE.Material);
    // LineBasicMaterial on Mesh works poorly; use LineLoop for crisp ring.
    rl.geometry.dispose();
    const pts: THREE.Vector3[] = [];
    for (let i = 0; i < 64; i++) {
      const a = (i / 64) * Math.PI * 2;
      pts.push(new THREE.Vector3(x + Math.cos(a) * r, y + 0.45, z + Math.sin(a) * r));
    }
    const lg = new THREE.BufferGeometry().setFromPoints(pts);
    const loop = new THREE.LineLoop(lg, ok ? this.radiusLineMat : this.lineMatBad);
    loop.renderOrder = 31;
    this.addDisposable(loop);
  }

  private addBrush(world: import('../sim/world/world').GameWorld, br: BrushCursor): void {
    const mat = (br.valid ? this.fillMatOk : this.fillMatBad).clone();
    mat.color.set(br.valid ? br.color : '#f87171');
    mat.userData.owned = true;
    mat.opacity = 0.42;
    const t = world.terrain;
    const yAt = (x: number, z: number) => sampleHeight(t, x, z) + 0.45;
    if (br.shape === 'circle') {
      const r = Math.max(2, br.size * 2);
      const g = new THREE.CircleGeometry(r, 36);
      g.rotateX(-Math.PI / 2);
      const m = new THREE.Mesh(g, mat);
      m.position.set(br.x, yAt(br.x, br.z), br.z);
      m.renderOrder = 31;
      this.addDisposable(m);
      return;
    }
    if (br.shape === 'marquee' || br.shape === 'line') {
      const x0 = Math.min(br.x, br.endX ?? br.x), x1 = Math.max(br.x, br.endX ?? br.x);
      const z0 = Math.min(br.z, br.endZ ?? br.z), z1 = Math.max(br.z, br.endZ ?? br.z);
      const cx0 = worldToCellX(x0), cx1 = worldToCellX(x1);
      const cz0 = worldToCellZ(z0), cz1 = worldToCellZ(z1);
      const b = new GeomBatch();
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          if (cx < 0 || cz < 0 || cx >= 288 || cz >= 288) continue;
          if (br.shape === 'line' && cz !== cz0 && cx !== cx0 && Math.abs(cz - cz0) > 0 && Math.abs(cx - cx0) > 0) {
            // Bresenham-like thin line along dominant axis.
            if (Math.abs(x1 - x0) >= Math.abs(z1 - z0) && cz !== Math.round(cz0 + ((cx - cx0) * (cz1 - cz0)) / Math.max(1, cx1 - cx0))) continue;
            if (Math.abs(z1 - z0) > Math.abs(x1 - x0) && cx !== Math.round(cx0 + ((cz - cz0) * (cx1 - cx0)) / Math.max(1, cz1 - cz0))) continue;
          }
          const wx = -576 + cx * 4, wz = -576 + cz * 4;
          b.addHorizontalQuad(wx, yAt(wx, wz), wz, wx, yAt(wx, wz + 4), wz + 4, 1, 0, -2, 2, -2, 2);
          void cellIndex;
        }
      }
      if (!b.empty) { const m = new THREE.Mesh(b.build(), mat); m.renderOrder = 31; this.addDisposable(m); }
      return;
    }
    const half = Math.max(4, br.size * 4);
    const g = new THREE.PlaneGeometry(half * 2, half * 2);
    g.rotateX(-Math.PI / 2);
    const m = new THREE.Mesh(g, mat);
    m.position.set(br.x, yAt(br.x, br.z), br.z);
    if (br.shape === 'diamond') m.rotation.y = Math.PI / 4;
    m.renderOrder = 31;
    this.addDisposable(m);
  }

  private buildChunkGrid(): THREE.LineSegments {
    const pts: number[] = [];
    const half = 576;
    for (let i = 0; i <= 9; i++) {
      const v = -half + i * 128;
      pts.push(-half, 0.3, v, half, 0.3, v);
      pts.push(v, 0.3, -half, v, 0.3, half);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    const ls = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: '#94a3b8', transparent: true, opacity: 0.22 }));
    ls.visible = false;
    return ls;
  }

  private addDisposable(obj: THREE.Object3D, ownGeo = true): void {
    obj.userData.ownGeo = ownGeo;
    this.dynamic.add(obj);
  }

  private clearDynamic(): void {
    for (const o of this.dynamic.children) {
      const mesh = o as THREE.Mesh;
      if (o.userData.ownGeo && mesh.geometry) mesh.geometry.dispose();
      const m = mesh.material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(m)) m.forEach((x) => x.userData.owned && x.dispose());
      else if (m?.userData.owned) m.dispose();
    }
    this.dynamic.clear();
  }

  dispose(): void {
    this.clearDynamic();
    for (const c of this.ghostCache.values()) { c.solid?.dispose(); c.glass?.dispose(); }
    this.ghostCache.clear();
    this.grid.geometry.dispose();
    (this.grid.material as THREE.Material).dispose();
    for (const m of [this.lineMatOk, this.lineMatBad, this.fillMatOk, this.fillMatBad, this.selectMat, this.radiusMat, this.radiusLineMat, this.solidGhostOk, this.solidGhostBad]) m.dispose();
    this.group.clear();
  }
}

function pointOnEdge(pts: readonly Vec2[] | readonly { x: number; y: number; z: number }[], cum: readonly number[], s: number) {
  const arr = pts as readonly { x: number; y: number; z: number }[];
  for (let i = 0; i < arr.length - 1; i++) {
    if (s <= cum[i + 1]) {
      const f = (s - cum[i]) / Math.max(1e-6, cum[i + 1] - cum[i]);
      return { x: arr[i].x + (arr[i + 1].x - arr[i].x) * f, y: arr[i].y + (arr[i + 1].y - arr[i].y) * f, z: arr[i].z + (arr[i + 1].z - arr[i].z) * f };
    }
  }
  return arr[arr.length - 1];
}

function fallbackDef(id: string): BuildingDef {
  const base = Object.values(BUILDING_DEFS)[0];
  return { ...base, id, name: id, radius: 0 };
}
