import * as THREE from 'three';
import { patchStandardMaterial } from '../realism/materialFX';
import { ROAD_DEFS } from '../sim/config/catalog';
import { sampleHeight, type TerrainState } from '../sim/world/terrain';
import {
  drainRoadDirty,
  junctionRadius,
  type RoadEdge,
  type RoadGraph,
  type RoadNode,
} from '../sim/roads/graph';
import { signalStateAt } from '../sim/traffic/lanes';
import type { GameWorld } from '../sim/world/world';
import { GeomBatch, resampleEdge } from './geomBuilder';
import type { ProceduralTextures } from './textures';

interface EdgeView {
  group: THREE.Group;
  geoms: THREE.BufferGeometry[];
  blockageVersion: string;
}

interface NodeSignalView {
  group: THREE.Group;
  lamps: Array<{ mesh: THREE.Mesh<THREE.SphereGeometry, THREE.MeshBasicMaterial>; group: 0 | 1; kind: 'red' | 'amber' | 'green' }>;
  geoms: THREE.BufferGeometry[];
}

const ASPHALT_COLORS: Record<string, string> = {
  two_lane: '#3f444b',
  one_way: '#41464d',
  four_lane: '#3c4148',
  six_lane: '#383d44',
  tram_avenue: '#3d4248',
  highway: '#363b42',
  ramp: '#3b4047',
  ped_path: '#b9b3a5',
  cycle_path: '#4d7f72',
};

export class RoadRenderer {
  readonly group = new THREE.Group();
  readonly signalGroup = new THREE.Group();
  private edges = new Map<number, EdgeView>();
  private signals = new Map<number, NodeSignalView>();
  private junctions = new Map<number, { mesh: THREE.Mesh; geo: THREE.BufferGeometry }>();
  private mats: Record<string, THREE.MeshStandardMaterial>;

  constructor(private tex: ProceduralTextures) {
    this.group.name = 'roads';
    this.signalGroup.name = 'signals';
    const std = (color: string, rough = 0.88, metal = 0, map?: THREE.Texture) =>
      new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal, map: map ?? null });
    this.mats = {
      asphalt: std('#ffffff', 0.92, 0, tex.asphaltDetail),
      ped: std('#b9b3a5', 0.95, 0, tex.asphaltDetail),
      cycle: std('#4d7f72', 0.9, 0, tex.asphaltDetail),
      sidewalk: std('#9fa3a6', 0.92),
      curb: std('#c5c8ca', 0.9),
      median: std('#6e8c5e', 0.95),
      white: new THREE.MeshStandardMaterial({ color: '#e9ecef', roughness: 0.7, emissive: '#2a2a2a', polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }),
      yellow: new THREE.MeshStandardMaterial({ color: '#e5c04b', roughness: 0.7, emissive: '#2a2008', polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 }),
      rail: std('#9aa1a8', 0.35, 0.75),
      structure: std('#b4b7ba', 0.85),
      barrier: std('#c8ccd0', 0.6, 0.25),
      portal: std('#7f858c', 0.9),
      debris: new THREE.MeshStandardMaterial({ color: '#e07830', roughness: 0.8, emissive: '#3a1404' }),
    };
    // Vertex colors let one asphalt material serve all road classes.
    this.mats.asphalt.vertexColors = true;
  }

  applyRealismMaterials(): void {
    for (const [k, m] of Object.entries(this.mats)) {
      if (k === 'white' || k === 'yellow' || k === 'debris') continue;
      patchStandardMaterial(m, { snow: k === 'asphalt' ? 0.5 : 0.9, wet: 1, macro: 0.35 });
      m.envMapIntensity = 0.5;
    }
  }

  clearAll(): void {
    for (const v of this.edges.values()) this.disposeEdge(v);
    this.edges.clear();
    for (const s of this.signals.values()) this.disposeSignal(s);
    this.signals.clear();
    for (const j of this.junctions.values()) { this.group.remove((j.mesh as any)._group); j.geo.dispose(); if (j.mesh.userData.extraGeo) j.mesh.userData.extraGeo.dispose(); }
    this.junctions.clear();
    this.group.clear();
    this.signalGroup.clear();
  }

  update(world: GameWorld): void {
    const g = world.roads;
    const d = drainRoadDirty(g);
    for (const id of d.removed) {
      const v = this.edges.get(id);
      if (v) { this.disposeEdge(v); this.edges.delete(id); }
    }
    for (const id of d.edges) {
      if (!g.edges.has(id)) continue;
      const old = this.edges.get(id);
      if (old) this.disposeEdge(old);
      const e = g.edges.get(id)!;
      const view = this.buildEdge(e, world.terrain, world.tick);
      this.edges.set(id, view);
      d.nodes.push(e.a, e.b);
    }
    for (const id of d.nodes) {
      const old = this.signals.get(id);
      if (old) { this.disposeSignal(old); this.signals.delete(id); }
      const n = g.nodes.get(id);
      const oldJ = this.junctions.get(id);
      if (oldJ) { this.group.remove((oldJ.mesh as any)._group); oldJ.geo.dispose(); if (oldJ.mesh.userData.extraGeo) oldJ.mesh.userData.extraGeo.dispose(); this.junctions.delete(id); }
      if (n && n.edges.length >= 2) {
        const j = this.buildJunction(n, g);
        if (j) this.junctions.set(id, j);
      }
      if (n && n.control === 'signals') {
        const sv = this.buildSignal(n, g);
        this.signals.set(id, sv);
      } else if (n) {
        // Crosswalks depend on junction degree & crosswalk toggle: refresh incident edges.
        for (const eid of n.edges) {
          const e = g.edges.get(eid);
          if (!e) continue;
          const prev = this.edges.get(eid);
          if (prev) this.disposeEdge(prev);
          this.edges.set(eid, this.buildEdge(e, world.terrain, world.tick));
        }
      }
    }

    // Refresh blockage overlays & signal phases without rebuilding road geometry.
    if (world.tick % 4 === 0) {
      for (const e of g.edges.values()) {
        const v = this.edges.get(e.id);
        if (!v) continue;
        const key = e.blockages.map((b) => `${b.id}:${b.dir}:${b.lane}:${Math.round(b.s0)}:${Math.round(b.s1)}`).join('|');
        if (key !== v.blockageVersion) {
          this.disposeEdge(v);
          this.edges.set(e.id, this.buildEdge(e, world.terrain, world.tick));
        }
      }
    }
    for (const [nid, sv] of this.signals) {
      const n = g.nodes.get(nid);
      if (!n) continue;
      const st = signalStateAt(n, world.tick);
      for (const l of sv.lamps) {
        const active = st.greenGroup === l.group && (l.kind === 'green' || (l.kind === 'amber' && st.amber));
        const redOn = l.kind === 'red' && (st.greenGroup !== l.group || st.amber);
        const on = l.kind === 'amber' ? active && st.amber : l.kind === 'green' ? active && !st.amber : redOn;
        l.mesh.material.color.set(on ? (l.kind === 'red' ? '#ff3b30' : l.kind === 'amber' ? '#ffcc00' : '#34e07a') : '#2b3036');
      }
    }
  }

  private disposeEdge(v: EdgeView): void {
    this.group.remove(v.group);
    for (const g of v.geoms) g.dispose();
  }

  private disposeSignal(v: NodeSignalView): void {
    this.signalGroup.remove(v.group);
    for (const g of v.geoms) g.dispose();
    for (const l of v.lamps) { l.mesh.geometry.dispose(); l.mesh.material.dispose(); }
  }

  private buildEdge(e: RoadEdge, t: TerrainState, tick: number): EdgeView {
    const def = ROAD_DEFS[e.roadClass];
    const group = new THREE.Group();
    group.userData.edgeId = e.id;
    const geoms: THREE.BufferGeometry[] = [];
    const { pts, s } = resampleEdge(e.points, e.cum, 5);
    const isPath = def.id === 'ped_path';
    const isCycle = def.id === 'cycle_path';
    const halfW = def.width * 0.5;
    const deckLift = e.spans.length > 0 || e.elevation > 0 ? 0.22 : 0.07;

    const deck = new GeomBatch();
    const walk = new GeomBatch();
    const white = new GeomBatch();
    const yellow = new GeomBatch();
    const rail = new GeomBatch();
    const structure = new GeomBatch();
    const green = new GeomBatch();
    const debris = new GeomBatch();

    const lift = deckLift;
    const deckColor = new THREE.Color(ASPHALT_COLORS[e.roadClass] ?? '#3f444b');
    if (e.condition < 55) deckColor.lerp(new THREE.Color('#6a6055'), (55 - e.condition) / 90);

    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const segL = Math.hypot(dx, dz) || 1;
      const tx = dx / segL, tz = dz / segL;
      const rx = -tz, rz = tx;
      const s0 = s[i], s1 = s[i + 1];
      const inTunnel = e.elevation < 0;
      const deckY0 = a.y + lift;
      const deckY1 = b.y + lift;

      deck.addHorizontalQuad(a.x, deckY0, a.z, b.x, deckY1, b.z, rx, rz, halfW, halfW, halfW, halfW, s0 / 4, s1 / 4);

      // Deck fascia / side thickness for elevated decks & bridges.
      const elevated = e.elevation > 0 || e.spans.some((sp) => s0 >= sp.startS - 1 && s1 <= sp.endS + 1 && sp.kind !== 'retaining');
      if (elevated || inTunnel) {
        structure.addHorizontalQuad(a.x, deckY0 - 0.55, a.z, b.x, deckY1 - 0.55, b.z, rx, rz, halfW + 0.25, halfW + 0.25, halfW + 0.25, halfW + 0.25);
        for (const side of [-1, 1]) {
          structure.addBox(
            (a.x + b.x) / 2 + rx * side * (halfW + 0.15), (deckY0 + deckY1) / 2 - 0.25, (a.z + b.z) / 2 + rz * side * (halfW + 0.15),
            0.3, 0.85, segL + 0.1, Math.atan2(tx, tz),
          );
        }
      }

      // Sidewalks & curbs (lifted above deck; skip on highway/ramp).
      const hasWalk = !def.highwayOnly && def.id !== 'ramp' && !isPath && !isCycle && (def.hasSidewalk || e.addons.sidewalk);
      const walkW = Math.min(2.0, def.width * 0.22);
      if (hasWalk) {
        for (const side of [-1, 1]) {
          const cOff = side * (halfW - walkW * 0.5);
          walk.addBox((a.x + b.x) / 2 + rx * cOff, (deckY0 + deckY1) / 2 + 0.08, (a.z + b.z) / 2 + rz * cOff, walkW, 0.16, segL + 0.08, Math.atan2(tx, tz));
        }
      }

      // Median / barrier on divided roads.
      const divided = def.lanesBack > 0 && (def.lanesFwd >= 2 || def.highwayOnly || def.oneWay);
      if (divided && !isPath && !isCycle) {
        const mw = def.highwayOnly ? 0.9 : 0.7;
        if (e.addons.barrier || def.highwayOnly) {
          structure.addBox((a.x + b.x) / 2, (deckY0 + deckY1) / 2 + 0.35, (a.z + b.z) / 2, 0.35, 0.7, segL, Math.atan2(tx, tz));
        } else {
          green.addBox((a.x + b.x) / 2, (deckY0 + deckY1) / 2 + 0.06, (a.z + b.z) / 2, mw, 0.12, segL, Math.atan2(tx, tz));
        }
      }

      // Bike lane tint strip.
      if ((def.hasBikeLane || e.addons.bike) && !def.highwayOnly && def.id !== 'ramp' && !isPath && !isCycle) {
        const carHalf = ((def.lanesFwd + def.lanesBack) * def.laneWidth) * 0.5 + (def.hasTram ? 2.7 : 0);
        for (const side of [-1, 1]) {
          const cOff = side * (carHalf + 0.65);
          green.addHorizontalQuad(a.x, deckY0 + 0.06, a.z, b.x, deckY1 + 0.06, b.z, rx, rz, -cOff - 0.55, -cOff + 0.55, -cOff - 0.55, -cOff + 0.55);
        }
      }

      // Tram rails.
      if (def.hasTram) {
        for (const trackCenter of [-1.15, 1.15]) {
          for (const gOff of [-0.72, 0.72]) {
            const off = trackCenter + gOff;
            rail.addHorizontalQuad(a.x, deckY0 + 0.07, a.z, b.x, deckY1 + 0.07, b.z, rx, rz, -off - 0.06, -off + 0.06, -off - 0.06, -off + 0.06);
          }
        }
      }

      // Lane markings (respect junction clear zones).
      const jrA = junctionClear(e.a, s0, s1);
      const jrB = junctionClear(e.b, s0, s1);
      void jrA; void jrB;
      if (!isPath && !isCycle) {
        const F = def.lanesFwd;
        const B = def.lanesBack;
        const lw = def.laneWidth;
        const tramShift = def.hasTram ? 2.7 : 0;
        const carW = (F + B) * lw;
        const med = divided ? 0.35 : 0;
        // Center line (yellow when undivided two-way, white edge of median otherwise).
        if (B > 0 && F > 0 && !def.oneWay && !divided) {
          yellow.addHorizontalQuad(a.x, deckY0 + 0.07, a.z, b.x, deckY1 + 0.07, b.z, rx, rz, -0.07, 0.07, -0.07, 0.07);
        }
        const dashOn = Math.floor(s0 / 6) % 2 === 0;
        const dashStart = s0 % 6;
        const dashLen = Math.min(3, segL);
        for (let k = 1; k < F; k++) {
          const off = tramShift + med + carW / 2 - k * lw;
          if (dashOn) {
            white.addHorizontalQuad(
              a.x + tx * dashStart * 0, deckY0 + 0.07, a.z,
              a.x + tx * Math.min(segL, (6 - dashStart) > 3 ? 3 : 6 - dashStart), deckY1 + 0.07, a.z + tz * Math.min(segL, (6 - dashStart) > 3 ? 3 : 6 - dashStart),
              rx, rz, -off - 0.06, -off + 0.06, -off - 0.06, -off + 0.06,
            );
          }
          void dashLen;
        }
        for (let k = 1; k < B; k++) {
          const off = -(tramShift + med + carW / 2 - k * lw);
          if (dashOn) {
            const dl = Math.min(segL, (6 - dashStart) > 3 ? 3 : 6 - dashStart);
            white.addHorizontalQuad(a.x, deckY0 + 0.07, a.z, a.x + tx * dl, deckY1 + 0.07, a.z + tz * dl, rx, rz, -off - 0.06, -off + 0.06, -off - 0.06, -off + 0.06);
          }
        }
      }

      // Piers under elevated decks every ~20m where deck clears ground/water.
      if (elevated && i % 3 === 0) {
        const gy = Math.min(sampleHeight(t, a.x, a.z), t.seaLevel > sampleHeight(t, a.x, a.z) ? t.seaLevel - 1 : sampleHeight(t, a.x, a.z));
        const top = deckY0 - 0.6;
        if (top - gy > 2.2) {
          structure.addBox(a.x, (top + gy) / 2, a.z, 1.4, top - gy, 1.8, Math.atan2(tx, tz));
          structure.addBox(a.x, top - 0.3, a.z, Math.max(3, def.width * 0.7), 0.6, 1.6, Math.atan2(tx, tz));
        }
      } else if (!elevated && !inTunnel) {
        // Low retaining walls where road sits >1.3m above adjacent ground.
        if (i % 2 === 0) {
          for (const side of [-1, 1]) {
            const gx = a.x + rx * side * (halfW + 0.6);
            const gz = a.z + rz * side * (halfW + 0.6);
            const gy = sampleHeight(t, gx, gz);
            if (a.y - gy > 1.3 && a.y - gy < 6) {
              structure.addBox(gx, (a.y + gy) / 2, gz, 0.4, a.y - gy + 0.3, segL * 2, Math.atan2(tx, tz));
            }
          }
        }
      }
    }

    // Tunnel portals at ends.
    if (e.elevation < 0) {
      for (const [p, q] of [[pts[0], pts[1]], [pts[pts.length - 1], pts[pts.length - 2]]]) {
        const ang = Math.atan2(q.x - p.x, q.z - p.z);
        structure.addBox(p.x, p.y + 2.8, p.z, def.width + 2.4, 6.2, 1.2, ang);
        // Dark opening inset.
        debris.addBox(p.x, p.y + 2.1, p.z, def.width - 0.6, 4.2, 1.3, ang);
      }
    }

    // Crosswalks & stop bars at junction end.
    const end = pts[pts.length - 1];
    const prev = pts[pts.length - 2];
    const edx = end.x - prev.x, edz = end.z - prev.z;
    const el = Math.hypot(edx, edz) || 1;
    const etx = edx / el, etz = edz / el;
    const erx = -etz, erz = etx;
    const jrEnd = junctionRadiusFromEdge(e);
    if (e.length > jrEnd + 10 && !isPath && !isCycle && !def.highwayOnly && def.id !== 'ramp') {
      const stopS = Math.max(4, e.length - Math.min(e.length * 0.25, jrEnd * 0.45 + 2.2) - 0.8);
      const px = pts[0].x + (end.x - pts[0].x) * 0; // use arc interpolation below
      void px;
      const sp = pointAt(pts, s, stopS);
      const carW = (def.lanesFwd + def.lanesBack) * def.laneWidth;
      const halfCar = carW * 0.5 + (def.hasTram ? 2.7 : 0);
      if (def.lanesFwd > 0) {
        const midOff = def.lanesBack > 0 ? halfCar * 0.5 : 0;
        const w0 = def.lanesBack > 0 ? 0.3 : -halfCar + 0.2;
        const w1 = halfCar - 0.2;
        void midOff;
        white.addHorizontalQuad(
          sp.x - etx * 0.2, sp.y + lift + 0.08, sp.z - etz * 0.2,
          sp.x + etx * 0.2, sp.y + lift + 0.08, sp.z + etz * 0.2,
          erx, erz, -w0, -w1, -w0, -w1,
        );
      }
    }

    // Active blockages: striped barrier + cones at s0.
    for (const bl of e.blockages) {
      if (bl.untilTick <= tick) continue;
      const bp = pointAt(pts, s, bl.s0);
      const ang = Math.atan2(etx, etz);
      const dirSign = bl.dir === 0 ? 1 : -1;
      const off = bl.lane >= 0 ? dirSign * (1.6 + bl.lane * def.laneWidth) : 0;
      const bw = bl.lane >= 0 ? def.laneWidth * 0.8 : def.width * 0.7;
      debris.addBox(bp.x + erx * off, bp.y + lift + 0.55, bp.z + erz * off, bw, 0.7, 0.35, ang);
      debris.addCylinder(bp.x + erx * (off - bw * 0.4), bp.y + lift + 0.35, bp.z + erz * (off - bw * 0.4), 0.22, 0.7, 0.22, 6);
      debris.addCylinder(bp.x + erx * (off + bw * 0.4), bp.y + lift + 0.35, bp.z + erz * (off + bw * 0.4), 0.22, 0.7, 0.22, 6);
    }

    const addBatch = (batch: GeomBatch, mat: THREE.Material, shadows = false, color?: THREE.Color) => {
      if (batch.empty) return;
      const geo = batch.build();
      if (color) {
        const n = geo.getAttribute('position').count;
        const arr = new Float32Array(n * 3);
        for (let i = 0; i < n; i++) { arr[i * 3] = color.r; arr[i * 3 + 1] = color.g; arr[i * 3 + 2] = color.b; }
        geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
      }
      const mesh = new THREE.Mesh(geo, mat);
      mesh.receiveShadow = true;
      mesh.castShadow = shadows;
      mesh.userData.edgeId = e.id;
      group.add(mesh);
      geoms.push(geo);
    };

    addBatch(deck, isPath ? this.mats.ped : isCycle ? this.mats.cycle : this.mats.asphalt, false, isPath || isCycle ? undefined : deckColor);
    addBatch(walk, this.mats.sidewalk, true);
    addBatch(green, this.mats.median);
    addBatch(white, this.mats.white);
    addBatch(yellow, this.mats.yellow);
    addBatch(rail, this.mats.rail);
    addBatch(structure, this.mats.structure, true);
    addBatch(debris, this.mats.debris, true);
    this.group.add(group);
    return {
      group,
      geoms,
      blockageVersion: e.blockages.filter((b) => b.untilTick > tick).map((b) => `${b.id}:${b.dir}:${b.lane}:${Math.round(b.s0)}:${Math.round(b.s1)}`).join('|'),
    };
  }

  private buildJunction(n: RoadNode, g: RoadGraph): { mesh: THREE.Mesh; geo: THREE.BufferGeometry } | null {
    const r = junctionRadius(g, n.id);
    let maxW = 0;
    let roadClass = 'two_lane';
    for (const eid of n.edges) {
      const e = g.edges.get(eid);
      if (e && ROAD_DEFS[e.roadClass].width >= maxW) { maxW = ROAD_DEFS[e.roadClass].width; roadClass = e.roadClass; }
    }
    const def = ROAD_DEFS[roadClass as keyof typeof ROAD_DEFS];
    if (!def || def.id === 'ped_path' || def.id === 'cycle_path') return null;
    const b = new GeomBatch();
    const isRb = n.control === 'roundabout' || !!n.roundabout;
    const y = n.y + 0.085;
    const seg = isRb ? 24 : 16;
    // Fan disc (asphalt).
    const col = new THREE.Color(ASPHALT_COLORS[def.id] ?? '#3f444b');
    const pos: number[] = [];
    const nrm: number[] = [];
    const uv: number[] = [];
    const cols: number[] = [];
    const islandR = isRb ? r * 0.42 : 0;
    for (let i = 0; i < seg; i++) {
      const a0 = (i / seg) * Math.PI * 2;
      const a1 = ((i + 1) / seg) * Math.PI * 2;
      const x0 = Math.cos(a0) * r, z0 = Math.sin(a0) * r;
      const x1 = Math.cos(a1) * r, z1 = Math.sin(a1) * r;
      const ix0 = Math.cos(a0) * islandR, iz0 = Math.sin(a0) * islandR;
      const ix1 = Math.cos(a1) * islandR, iz1 = Math.sin(a1) * islandR;
      // CCW from above: center -> (a1) -> (a0)
      pos.push(n.x + ix0, y, n.z + iz0, n.x + x1, y, n.z + z1, n.x + x0, y, n.z + z0);
      if (isRb) pos.push(n.x + ix0, y, n.z + iz0, n.x + ix1, y, n.z + iz1, n.x + x1, y, n.z + z1);
      for (let k = 0; k < (isRb ? 6 : 3); k++) {
        nrm.push(0, 1, 0);
        uv.push(0, 0);
        cols.push(col.r, col.g, col.b);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, this.mats.asphalt);
    mesh.receiveShadow = true;
    mesh.userData.nodeId = n.id;
    const group = new THREE.Group();
    group.add(mesh);
    if (isRb) {
      b.addCylinder(n.x, y + 0.18, n.z, islandR, 0.36, islandR, 20);
      const ig = b.build();
      const im = new THREE.Mesh(ig, this.mats.median);
      im.castShadow = true;
      group.add(im);
      // Dispose island geo alongside disc via onBeforeRender? Track on mesh userData.
      mesh.userData.extraGeo = ig;
    }
    this.group.add(group);
    (mesh as any)._group = group;
    return { mesh, geo };
  }

  private buildSignal(n: RoadNode, g: RoadGraph): NodeSignalView {
    const group = new THREE.Group();
    const geoms: THREE.BufferGeometry[] = [];
    const lamps: NodeSignalView['lamps'] = [];
    const poles = new GeomBatch();
    const seen = new Set<number>();
    for (const eid of n.edges) {
      const e = g.edges.get(eid);
      if (!e || seen.has(eid)) continue;
      seen.add(eid);
      const def = ROAD_DEFS[e.roadClass];
      if (def.id === 'ped_path' || def.highwayOnly) continue;
      const isA = e.a === n.id;
      const p = isA ? e.points[0] : e.points[e.points.length - 1];
      const q = isA ? e.points[1] : e.points[e.points.length - 2];
      const dx = p.x - q.x, dz = p.z - q.z; // approach direction toward junction
      const l = Math.hypot(dx, dz) || 1;
      const tx = dx / l, tz = dz / l;
      const rx = -tz, rz = tx;
      const off = def.width * 0.5 + 0.8;
      const px = p.x - tx * 4 + rx * off;
      const pz = p.z - tz * 4 + rz * off;
      const py = p.y + 0.2;
      poles.addCylinder(px, py + 2.2, pz, 0.09, 4.4, 0.09, 6);
      const grp: 0 | 1 = Math.abs(tx) >= Math.abs(tz) ? 0 : 1;
      const ang = Math.atan2(-tx, -tz);
      poles.addBox(px, py + 3.6, pz, 0.42, 1.15, 0.3, ang);
      (['red', 'amber', 'green'] as const).forEach((kind, k) => {
        const mat = new THREE.MeshBasicMaterial({ color: '#2b3036' });
        const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.13, 6, 5), mat);
        mesh.position.set(px - tx * 0.18, py + 3.95 - k * 0.34, pz - tz * 0.18);
        group.add(mesh);
        lamps.push({ mesh, group: grp, kind });
      });
    }
    if (!poles.empty) {
      const geo = poles.build();
      geoms.push(geo);
      group.add(new THREE.Mesh(geo, this.mats.barrier));
    }
    this.signalGroup.add(group);
    return { group, lamps, geoms };
  }

  dispose(): void {
    this.clearAll();
    for (const m of Object.values(this.mats)) m.dispose();
  }
}

function pointAt(pts: readonly { x: number; y: number; z: number }[], sArr: readonly number[], target: number) {
  for (let i = 0; i < pts.length - 1; i++) {
    if (target <= sArr[i + 1]) {
      const f = (target - sArr[i]) / Math.max(1e-6, sArr[i + 1] - sArr[i]);
      const a = pts[i], b = pts[i + 1];
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f };
    }
  }
  return pts[pts.length - 1];
}

function junctionClear(_nodeId: number, _s0: number, _s1: number): number { return 0; }
function junctionRadiusFromEdge(e: RoadEdge): number { return Math.max(6, ROAD_DEFS[e.roadClass].width * 0.65); }

export { junctionRadius };
