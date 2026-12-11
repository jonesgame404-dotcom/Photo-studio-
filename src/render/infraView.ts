import * as THREE from 'three';
import { sampleHeight } from '../sim/world/terrain';
import type { InfraLine } from '../sim/utilities/infra';
import type { GameWorld } from '../sim/world/world';
import { GeomBatch } from './geomBuilder';

interface LineView {
  group: THREE.Group;
  geoms: THREE.BufferGeometry[];
  kind: InfraLine['kind'];
}

export class InfraRenderer {
  readonly group = new THREE.Group();
  readonly xrayGroup = new THREE.Group();
  private views = new Map<number, LineView>();
  private mats = {
    pylon: new THREE.MeshStandardMaterial({ color: '#6f7680', roughness: 0.55, metalness: 0.55 }),
    wire: new THREE.MeshBasicMaterial({ color: '#2f343a' }),
    ballast: new THREE.MeshStandardMaterial({ color: '#8c8a83', roughness: 0.95 }),
    sleeper: new THREE.MeshStandardMaterial({ color: '#5e4c3d', roughness: 0.9 }),
    rail: new THREE.MeshStandardMaterial({ color: '#b8bec5', roughness: 0.3, metalness: 0.8 }),
    pier: new THREE.MeshStandardMaterial({ color: '#b2b5b8', roughness: 0.85 }),
    powerXray: new THREE.MeshBasicMaterial({ color: '#ffd54f', transparent: true, opacity: 0.8, depthTest: false }),
    waterXray: new THREE.MeshBasicMaterial({ color: '#29b6f6', transparent: true, opacity: 0.85, depthTest: false }),
    metroXray: new THREE.MeshBasicMaterial({ color: '#e57373', transparent: true, opacity: 0.75, depthTest: false }),
    buoyRed: new THREE.MeshStandardMaterial({ color: '#e05252', roughness: 0.6, emissive: '#3a0d0d' }),
    buoyGreen: new THREE.MeshStandardMaterial({ color: '#43a047', roughness: 0.6, emissive: '#0d2e10' }),
  };
  private lastOverlay = '';
  private lastXray = false;

  constructor() {
    this.group.name = 'infrastructure';
    this.xrayGroup.name = 'infrastructure-xray';
    this.xrayGroup.renderOrder = 20;
  }

  clearAll(): void {
    for (const v of this.views.values()) this.disposeView(v);
    this.views.clear();
    this.group.clear();
    this.xrayGroup.clear();
    this.lastOverlay = '';
  }

  update(world: GameWorld, undergroundXray: boolean): void {
    const im = world.infra;
    for (const id of im.removedIds) {
      const v = this.views.get(id);
      if (v) { this.disposeView(v); this.views.delete(id); }
    }
    for (const id of im.dirtyIds) {
      const line = im.lines.get(id);
      const old = this.views.get(id);
      if (old) this.disposeView(old);
      if (line) this.views.set(id, this.buildLine(world, line));
    }
    im.dirtyIds.clear();
    im.removedIds.clear();

    const ov = world.activeOverlay;
    if (ov !== this.lastOverlay || undergroundXray !== this.lastXray) {
      this.lastOverlay = ov;
      this.lastXray = undergroundXray;
      for (const v of this.views.values()) {
        const showSurface = v.kind === 'power_line' || v.kind === 'rail' || v.kind === 'ship_channel';
        v.group.visible = showSurface;
        this.setXrayVisibility(v, ov, undergroundXray);
      }
    }
  }

  private setXrayVisibility(v: LineView, ov: string, xray: boolean): void {
    for (const child of v.group.children) {
      if (child.userData.xray) {
        child.visible =
          (v.kind === 'water_pipe' && (ov === 'water' || xray)) ||
          (v.kind === 'power_line' && (ov === 'electricity' || xray) && child.userData.powerGround) ||
          (v.kind === 'metro_tunnel' && (ov === 'transport' || xray));
      }
    }
  }

  private disposeView(v: LineView): void {
    this.group.remove(v.group);
    this.xrayGroup.remove(v.group);
    for (const g of v.geoms) g.dispose();
  }

  private buildLine(world: GameWorld, l: InfraLine): LineView {
    const group = new THREE.Group();
    const geoms: THREE.BufferGeometry[] = [];
    const t = world.terrain;
    const pts = l.points;
    const add = (b: GeomBatch, mat: THREE.Material, xray = false, powerGround = false, shadows = false) => {
      if (b.empty) return;
      const g = b.build();
      geoms.push(g);
      const m = new THREE.Mesh(g, mat);
      m.castShadow = shadows;
      m.receiveShadow = true;
      m.userData.xray = xray;
      m.userData.powerGround = powerGround;
      m.userData.infraId = l.id;
      if (xray) m.renderOrder = 21;
      group.add(m);
    };

    if (l.kind === 'power_line') {
      const poles = new GeomBatch();
      const wires = new GeomBatch();
      const groundTrace = new GeomBatch();
      let distAcc = 0;
      const polePts: { x: number; y: number; z: number; tx: number; tz: number }[] = [];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const segLen = l.cum[i + 1] - l.cum[i];
        const dx = b.x - a.x, dz = b.z - a.z;
        const hlen = Math.hypot(dx, dz) || 1;
        const tx = dx / hlen, tz = dz / hlen;
        const steps = Math.max(1, Math.ceil(segLen / 6));
        for (let k = 0; k < steps; k++) {
          const f0 = k / steps, f1 = (k + 1) / steps;
          const x0 = a.x + dx * f0, z0 = a.z + dz * f0;
          const x1 = a.x + dx * f1, z1 = a.z + dz * f1;
          groundTrace.addHorizontalQuad(x0, sampleHeight(t, x0, z0) + 0.18, z0, x1, sampleHeight(t, x1, z1) + 0.18, z1, -tz, tx, 0.35, 0.35, 0.35, 0.35);
        }
        while (distAcc <= segLen || i === pts.length - 2) {
          const f = Math.min(1, distAcc / Math.max(1e-6, segLen));
          const x = a.x + dx * f, z = a.z + dz * f;
          const y = Math.max(sampleHeight(t, x, z), t.seaLevel);
          polePts.push({ x, y, z, tx, tz });
          if (distAcc > segLen && !(i === pts.length - 2 && f < 1)) break;
          if (i === pts.length - 2 && f >= 1) break;
          distAcc += 30;
        }
        distAcc -= segLen;
        if (distAcc < 0) distAcc = 0;
      }
      for (const p of polePts) {
        const ph = 13;
        poles.addCylinder(p.x, p.y + ph / 2, p.z, 0.22, ph, 0.16, 6);
        poles.addBox(p.x, p.y + ph - 0.8, p.z, 4.2, 0.22, 0.22, Math.atan2(p.tx, p.tz));
        poles.addBox(p.x, p.y + ph - 2.2, p.z, 3.2, 0.2, 0.2, Math.atan2(p.tx, p.tz));
      }
      // Catenary sag between consecutive poles across 3 conductors.
      for (let i = 0; i < polePts.length - 1; i++) {
        const a = polePts[i], b = polePts[i + 1];
        const span = Math.hypot(b.x - a.x, b.z - a.z);
        if (span > 60) continue;
        const rx = -a.tz, rz = a.tx;
        for (const off of [-1.8, 0, 1.8]) {
          const segs = 5;
          for (let k = 0; k < segs; k++) {
            const f0 = k / segs, f1 = (k + 1) / segs;
            const sag0 = Math.sin(f0 * Math.PI) * 1.1;
            const sag1 = Math.sin(f1 * Math.PI) * 1.1;
            const x0 = a.x + (b.x - a.x) * f0 + rx * off;
            const z0 = a.z + (b.z - a.z) * f0 + rz * off;
            const y0 = a.y + (b.y - a.y) * f0 + 12.2 - sag0;
            const x1 = a.x + (b.x - a.x) * f1 + rx * off;
            const z1 = a.z + (b.z - a.z) * f1 + rz * off;
            const y1 = a.y + (b.y - a.y) * f1 + 12.2 - sag1;
            addRod(wires, x0, y0, z0, x1, y1, z1, 0.05);
          }
        }
      }
      add(poles, this.mats.pylon, false, false, true);
      add(wires, this.mats.wire);
      add(groundTrace, this.mats.powerXray, true, true);
    } else if (l.kind === 'rail') {
      const ballast = new GeomBatch();
      const sleepers = new GeomBatch();
      const rails = new GeomBatch();
      const piers = new GeomBatch();
      const xray = new GeomBatch();
      let sAcc = 0;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const dx = b.x - a.x, dz = b.z - a.z;
        const len = Math.hypot(dx, dz) || 1;
        const tx = dx / len, tz = dz / len;
        const rx = -tz, rz = tx;
        const ang = Math.atan2(tx, tz);
        const ya = a.y + 0.25, yb = b.y + 0.25;
        const sub = Math.max(1, Math.ceil(len / 4));
        for (let k = 0; k < sub; k++) {
          const f0 = k / sub, f1 = (k + 1) / sub;
          const p0 = { x: a.x + dx * f0, y: ya + (yb - ya) * f0, z: a.z + dz * f0 };
          const p1 = { x: a.x + dx * f1, y: ya + (yb - ya) * f1, z: a.z + dz * f1 };
          if (l.elevation < 0) {
            xray.addHorizontalQuad(p0.x, sampleHeight(t, p0.x, p0.z) + 0.2, p0.z, p1.x, sampleHeight(t, p1.x, p1.z) + 0.2, p1.z, rx, rz, 1.2, 1.2, 1.2, 1.2);
            continue;
          }
          ballast.addHorizontalQuad(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z, rx, rz, 2.3, 2.3, 2.3, 2.3);
          for (const ro of [-0.75, 0.75]) {
            rails.addHorizontalQuad(p0.x, p0.y + 0.16, p0.z, p1.x, p1.y + 0.16, p1.z, rx, rz, -ro - 0.07, -ro + 0.07, -ro - 0.07, -ro + 0.07);
          }
          while (sAcc < len / sub) {
            const sf = sAcc / Math.max(0.01, len / sub);
            const sx = p0.x + (p1.x - p0.x) * sf;
            const sy = p0.y + (p1.y - p0.y) * sf + 0.06;
            const sz = p0.z + (p1.z - p0.z) * sf;
            sleepers.addBox(sx, sy, sz, 2.5, 0.12, 0.24, ang);
            sAcc += 1.1;
          }
          sAcc -= len / sub;
          if ((l.elevation > 0 || p0.y - sampleHeight(t, p0.x, p0.z) > 2.5) && k % 3 === 0) {
            const gy = sampleHeight(t, p0.x, p0.z);
            const top = p0.y - 0.3;
            if (top - gy > 1.8) piers.addBox(p0.x, (top + gy) / 2, p0.z, 1.6, top - gy, 2.2, ang);
          }
        }
      }
      add(ballast, this.mats.ballast);
      add(sleepers, this.mats.sleeper);
      add(rails, this.mats.rail);
      add(piers, this.mats.pier, false, false, true);
      add(xray, this.mats.metroXray, true);
    } else if (l.kind === 'water_pipe') {
      const xray = new GeomBatch();
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 6));
        for (let k = 0; k < n; k++) {
          const f0 = k / n, f1 = (k + 1) / n;
          const x0 = a.x + (b.x - a.x) * f0, z0 = a.z + (b.z - a.z) * f0;
          const x1 = a.x + (b.x - a.x) * f1, z1 = a.z + (b.z - a.z) * f1;
          xray.addHorizontalQuad(x0, sampleHeight(t, x0, z0) + 0.22, z0, x1, sampleHeight(t, x1, z1) + 0.22, z1, -(z1 - z0), x1 - x0, 0.45, 0.45, 0.45, 0.45);
        }
      }
      add(xray, this.mats.waterXray, true);
    } else if (l.kind === 'metro_tunnel') {
      const xray = new GeomBatch();
      const portals = new GeomBatch();
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 6));
        for (let k = 0; k < n; k++) {
          const f0 = k / n, f1 = (k + 1) / n;
          const x0 = a.x + (b.x - a.x) * f0, z0 = a.z + (b.z - a.z) * f0;
          const x1 = a.x + (b.x - a.x) * f1, z1 = a.z + (b.z - a.z) * f1;
          xray.addHorizontalQuad(x0, sampleHeight(t, x0, z0) + 0.24, z0, x1, sampleHeight(t, x1, z1) + 0.24, z1, -(z1 - z0), x1 - x0, 1.1, 1.1, 1.1, 1.1);
        }
      }
      for (const p of [pts[0], pts[pts.length - 1]]) {
        if (l.elevation >= 0) portals.addBox(p.x, p.y + 1.6, p.z, 5.5, 3.2, 4.0);
      }
      add(portals, this.mats.pier, false, false, true);
      add(xray, this.mats.metroXray, true);
    } else if (l.kind === 'ship_channel') {
      const red = new GeomBatch();
      const green = new GeomBatch();
      let acc = 0;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const len = l.cum[i + 1] - l.cum[i];
        const dx = b.x - a.x, dz = b.z - a.z;
        const hl = Math.hypot(dx, dz) || 1;
        const rx = -dz / hl, rz = dx / hl;
        while (acc <= len) {
          const f = acc / Math.max(1e-6, len);
          const x = a.x + dx * f, z = a.z + dz * f;
          const y = Math.max(t.seaLevel, a.y) + 0.3;
          red.addCylinder(x + rx * 9, y, z + rz * 9, 0.6, 1.6, 0.6, 6);
          green.addCylinder(x - rx * 9, y, z - rz * 9, 0.6, 1.6, 0.6, 6);
          acc += 32;
        }
        acc -= len;
      }
      add(red, this.mats.buoyRed);
      add(green, this.mats.buoyGreen);
    }

    const view: LineView = { group, geoms, kind: l.kind };
    const showSurface = l.kind === 'power_line' || l.kind === 'rail' || l.kind === 'ship_channel';
    group.visible = showSurface || l.kind === 'water_pipe' || l.kind === 'metro_tunnel';
    this.group.add(group);
    this.setXrayVisibility(view, this.lastOverlay, this.lastXray);
    return view;
  }

  dispose(): void {
    this.clearAll();
    for (const m of Object.values(this.mats)) m.dispose();
  }
}

function addRod(b: GeomBatch, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, r: number): void {
  const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
  const hl = Math.hypot(dx, dz);
  const len = Math.hypot(hl, dy);
  if (len < 1e-4) return;
  // Approximate with a world-yaw box whose pitch follows dy (short segments keep error tiny).
  const ang = Math.atan2(dx, dz);
  b.addBox((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2, r * 2, r * 2 + Math.abs(dy) * 0.4, len + 0.02, ang);
}
