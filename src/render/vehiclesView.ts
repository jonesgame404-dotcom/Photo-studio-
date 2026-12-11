import * as THREE from 'three';
import type { VehicleKind } from '../sim/core/types';
import type { PresetConfig } from '../sim/config/catalog';
import { VEHICLE_SPECS, type Vehicle } from '../sim/traffic/simulation';
import { lerp } from '../sim/core/math';
import type { GameWorld } from '../sim/world/world';
import { GeomBatch } from './geomBuilder';

type Bucket = 'car' | 'truck' | 'bus' | 'tram' | 'train' | 'van' | 'twoWheel' | 'ped' | 'ship' | 'plane';

const M = new THREE.Matrix4();
const P = new THREE.Vector3();
const Q = new THREE.Quaternion();
const S = new THREE.Vector3(1, 1, 1);
const UP = new THREE.Vector3(0, 1, 0);
const C = new THREE.Color();

const CAR_PALETTE = ['#d8dde2', '#2f3b4c', '#b9413c', '#3f6f9e', '#d4b45a', '#5a6b58', '#8d939b', '#f0f2f4', '#37414a', '#7a4b6d'];
const TRUCK_PALETTE = ['#e3e6e8', '#4f79a3', '#c56b3c', '#6d8b5b', '#d5cdbf'];
const PED_PALETTE = ['#3d5a80', '#8d5a4a', '#52796f', '#6d597a', '#b56576', '#355070'];

const KIND_COLOR: Partial<Record<VehicleKind, string>> = {
  taxi: '#f2c94c',
  ambulance: '#f4f6f8',
  fire_engine: '#d9362b',
  police: '#eef2f6',
  garbage_truck: '#5c8a4c',
  recycling_truck: '#3e8fb0',
  hearse: '#24272c',
  maintenance: '#e8963a',
};

function bucketFor(k: VehicleKind): Bucket {
  switch (k) {
    case 'car': case 'taxi': return 'car';
    case 'truck': case 'cargo_train': return k === 'cargo_train' ? 'train' : 'truck';
    case 'bus': return 'bus';
    case 'tram': return 'tram';
    case 'metro_train': case 'passenger_train': return 'train';
    case 'ambulance': case 'fire_engine': case 'police': case 'garbage_truck': case 'recycling_truck': case 'hearse': case 'maintenance': return 'van';
    case 'bicycle': case 'motorcycle': return 'twoWheel';
    case 'pedestrian': return 'ped';
    case 'ship': return 'ship';
    case 'airplane': return 'plane';
    default: return 'car';
  }
}

function makeVehicleGeometry(bucket: Bucket): { body: THREE.BufferGeometry; cabin: THREE.BufferGeometry } {
  const body = new GeomBatch();
  const cabin = new GeomBatch();
  switch (bucket) {
    case 'car':
      body.addBox(0, 0.55, 0, 1.85, 0.7, 4.3);
      cabin.addBox(0, 1.08, -0.15, 1.6, 0.55, 2.1);
      break;
    case 'van':
      body.addBox(0, 0.85, 0, 2.1, 1.3, 5.4);
      cabin.addBox(0, 1.45, 1.5, 1.9, 0.7, 1.6);
      break;
    case 'truck':
      body.addBox(0, 0.85, 3.1, 2.45, 1.5, 2.6);
      body.addBox(0, 1.35, -1.4, 2.5, 2.4, 6.2);
      cabin.addBox(0, 1.65, 3.85, 2.2, 0.8, 0.8);
      break;
    case 'bus':
      body.addBox(0, 1.3, 0, 2.5, 2.2, 11.2);
      cabin.addBox(0, 1.75, 0, 2.56, 0.9, 10.0);
      break;
    case 'tram':
      body.addBox(0, 1.4, 0, 2.45, 2.3, 22);
      cabin.addBox(0, 1.85, 0, 2.5, 1.0, 20.5);
      break;
    case 'train':
      body.addBox(0, 1.5, 0, 2.9, 2.6, 22);
      cabin.addBox(0, 2.0, 0, 2.95, 1.0, 20.5);
      break;
    case 'twoWheel':
      body.addBox(0, 0.55, 0, 0.55, 0.55, 1.9);
      cabin.addBox(0, 1.15, -0.15, 0.42, 0.85, 0.35);
      break;
    case 'ped':
      body.addBox(0, 0.85, 0, 0.42, 1.1, 0.3);
      cabin.addBox(0, 1.55, 0, 0.28, 0.3, 0.28);
      break;
    case 'ship':
      body.addBox(0, 1.6, 0, 11, 3.0, 58);
      cabin.addBox(0, 5.2, -18, 9, 5, 9);
      break;
    case 'plane':
      body.addBox(0, 2.0, 0, 3.6, 3.4, 34);
      body.addBox(0, 1.9, 0, 30, 0.4, 4.5);
      cabin.addBox(0, 4.6, -13, 0.4, 4.0, 4.5);
      break;
  }
  return { body: body.build(), cabin: cabin.empty ? body.build() : cabin.build() };
}

interface BucketMesh {
  body: THREE.InstancedMesh;
  cabin: THREE.InstancedMesh;
  count: number;
  cap: number;
}

export class VehicleRenderer {
  visualNight: number | null = null;
  readonly group = new THREE.Group();
  private buckets = new Map<Bucket, BucketMesh>();
  private bodyMat = new THREE.MeshStandardMaterial({ roughness: 0.45, metalness: 0.18 });
  private cabinMat = new THREE.MeshStandardMaterial({ color: '#243447', roughness: 0.2, metalness: 0.35 });
  private beaconRed: THREE.InstancedMesh;
  private beaconBlue: THREE.InstancedMesh;
  private headlights: THREE.InstancedMesh;
  private unitBox = new THREE.BoxGeometry(1, 1, 1);
  renderedVehicles = 0;
  renderedPedestrians = 0;

  constructor() {
    this.group.name = 'vehicles';
    const caps: Record<Bucket, number> = {
      car: 1800, van: 320, truck: 500, bus: 240, tram: 120, train: 120,
      twoWheel: 320, ped: 900, ship: 40, plane: 24,
    };
    for (const key of Object.keys(caps) as Bucket[]) {
      const { body, cabin } = makeVehicleGeometry(key);
      const bm = new THREE.InstancedMesh(body, this.bodyMat, caps[key]);
      const cm = new THREE.InstancedMesh(cabin, this.cabinMat, caps[key]);
      bm.count = 0; cm.count = 0;
      bm.frustumCulled = false; cm.frustumCulled = false;
      this.group.add(bm, cm);
      this.buckets.set(key, { body: bm, cabin: cm, count: 0, cap: caps[key] });
    }
    this.beaconRed = new THREE.InstancedMesh(this.unitBox, new THREE.MeshBasicMaterial({ color: '#ff2d55' }), 128);
    this.beaconBlue = new THREE.InstancedMesh(this.unitBox, new THREE.MeshBasicMaterial({ color: '#3aa0ff' }), 128);
    this.headlights = new THREE.InstancedMesh(this.unitBox, new THREE.MeshBasicMaterial({ color: '#fff3c4' }), 1200);
    this.beaconRed.count = 0; this.beaconBlue.count = 0; this.headlights.count = 0;
    this.beaconRed.frustumCulled = false; this.beaconBlue.frustumCulled = false; this.headlights.frustumCulled = false;
    this.group.add(this.beaconRed, this.beaconBlue, this.headlights);
  }

  setShadows(on: boolean): void {
    for (const b of this.buckets.values()) b.body.castShadow = on && (b.cap <= 500);
  }

  update(world: GameWorld, camera: THREE.PerspectiveCamera, preset: PresetConfig, alpha: number, timeSec: number): void {
    for (const b of this.buckets.values()) b.count = 0;
    let nr = 0, nb = 0, nh = 0;
    const cp = camera.position;
    const maxVeh = preset.maxVehiclesRendered;
    const maxPed = preset.maxPedestriansRendered;
    const night = this.visualNight ?? world.weather.night01;
    const drawDist2 = (preset.drawDistance * 1.1) ** 2;

    // Deterministic cap: sort active road vehicles by distance to camera, tie-break by ID.
    const candidates: Array<{ v: Vehicle; d2: number }> = [];
    for (const id of world.traffic.activeList) {
      const v = world.traffic.vehicles.get(id);
      if (!v || !v.active) continue;
      const x = lerp(v.prevX, v.x, alpha);
      const z = lerp(v.prevZ, v.z, alpha);
      const d2 = (x - cp.x) ** 2 + (z - cp.z) ** 2;
      if (d2 > drawDist2) continue;
      if (v.kind === 'pedestrian' && cp.y > 420) continue;
      candidates.push({ v, d2 });
    }
    candidates.sort((a, b) => a.d2 - b.d2 || a.v.id - b.v.id);
    let vehUsed = 0, pedUsed = 0;
    for (const { v } of candidates) {
      const isPed = v.kind === 'pedestrian';
      if (isPed && pedUsed >= maxPed) continue;
      if (!isPed && vehUsed >= maxVeh) continue;
      const lineColor = v.lineId ? world.transit.lines.get(v.lineId)?.color : undefined;
      const added = this.place(
        v.kind,
        lerp(v.prevX, v.x, alpha),
        lerp(v.prevY, v.y, alpha) + 0.12,
        lerp(v.prevZ, v.z, alpha),
        lerpAngle(v.prevAngle, v.angle, alpha),
        v.id,
        lineColor,
      );
      if (!added) continue;
      if (isPed) pedUsed++; else vehUsed++;

      const spec = VEHICLE_SPECS[v.kind];
      const x = lerp(v.prevX, v.x, alpha), y = lerp(v.prevY, v.y, alpha) + 0.12, z = lerp(v.prevZ, v.z, alpha);
      const ang = lerpAngle(v.prevAngle, v.angle, alpha);
      const fx = Math.sin(ang), fz = Math.cos(ang);
      const rx = Math.cos(ang), rz = -Math.sin(ang);
      const isEmergency = v.kind === 'ambulance' || v.kind === 'fire_engine' || v.kind === 'police';
      if (isEmergency && v.serviceTaskId) {
        const phase = Math.floor(timeSec * 6 + v.id) % 2 === 0;
        Q.setFromAxisAngle(UP, ang);
        S.set(0.32, 0.18, 0.28);
        const topY = y + (v.kind === 'fire_engine' ? 2.6 : 2.1);
        P.set(x + rx * 0.4, topY, z + rz * 0.4);
        M.compose(P, Q, S);
        if (phase && nr < 128) this.beaconRed.setMatrixAt(nr++, M);
        else if (!phase && nb < 128) this.beaconBlue.setMatrixAt(nb++, M);
        P.set(x - rx * 0.4, topY, z - rz * 0.4);
        M.compose(P, Q, S);
        if (!phase && nr < 128) this.beaconRed.setMatrixAt(nr++, M);
        else if (phase && nb < 128) this.beaconBlue.setMatrixAt(nb++, M);
      }
      if (night > 0.25 && !isPed && v.kind !== 'bicycle' && v.kind !== 'motorcycle' && cp.y < 360 && nh < 1200) {
        Q.setFromAxisAngle(UP, ang);
        S.set(0.28, 0.16, 0.1);
        for (const side of [-1, 1]) {
          if (nh >= 1200) break;
          P.set(x + fx * (spec.lengthM * 0.48) + rx * side * spec.widthM * 0.32, y + 0.55, z + fz * (spec.lengthM * 0.48) + rz * side * spec.widthM * 0.32);
          M.compose(P, Q, S);
          this.headlights.setMatrixAt(nh++, M);
        }
      }
    }

    // Guided rail / metro / ship / air shuttles (multi-car consist for trains).
    for (const g of world.transit.guided.values()) {
      if (!g.active || vehUsed >= maxVeh) continue;
      const line = world.transit.lines.get(g.lineId);
      const x = lerp(g.prevX, g.x, alpha), y = lerp(g.prevY, g.y, alpha), z = lerp(g.prevZ, g.z, alpha);
      const ang = lerpAngle(g.prevAngle, g.angle, alpha);
      const cars = g.kind === 'metro_train' ? 3 : g.kind === 'passenger_train' || g.kind === 'cargo_train' ? 4 : 1;
      for (let c = 0; c < cars; c++) {
        const back = c * 23.5;
        const cx = x - Math.sin(ang) * back;
        const cz = z - Math.cos(ang) * back;
        if (this.place(g.kind, cx, y + (g.kind === 'ship' ? -0.2 : 0.15), cz, ang, g.id + c * 17, line?.color)) vehUsed++;
      }
    }

    for (const b of this.buckets.values()) {
      b.body.count = b.count;
      b.cabin.count = b.count;
      b.body.instanceMatrix.needsUpdate = true;
      b.cabin.instanceMatrix.needsUpdate = true;
      if (b.body.instanceColor) b.body.instanceColor.needsUpdate = true;
    }
    this.beaconRed.count = nr; this.beaconRed.instanceMatrix.needsUpdate = true;
    this.beaconBlue.count = nb; this.beaconBlue.instanceMatrix.needsUpdate = true;
    this.headlights.count = nh; this.headlights.instanceMatrix.needsUpdate = true;
    this.renderedVehicles = vehUsed;
    this.renderedPedestrians = pedUsed;
  }

  private place(kind: VehicleKind, x: number, y: number, z: number, angle: number, seed: number, lineColor?: string): boolean {
    const bk = bucketFor(kind);
    const b = this.buckets.get(bk)!;
    if (b.count >= b.cap) return false;
    P.set(x, y, z);
    Q.setFromAxisAngle(UP, angle);
    if (kind === 'fire_engine') S.set(1.15, 1.15, 1.5);
    else if (kind === 'garbage_truck' || kind === 'recycling_truck') S.set(1.15, 1.35, 1.45);
    else if (kind === 'motorcycle') S.set(1, 1, 1.15);
    else S.set(1, 1, 1);
    M.compose(P, Q, S);
    b.body.setMatrixAt(b.count, M);
    b.cabin.setMatrixAt(b.count, M);
    const fixed = KIND_COLOR[kind];
    if (lineColor && (kind === 'bus' || kind === 'tram' || kind === 'metro_train' || kind === 'passenger_train' || kind === 'taxi')) C.set(lineColor);
    else if (fixed) C.set(fixed);
    else if (kind === 'car') C.set(CAR_PALETTE[seed % CAR_PALETTE.length]);
    else if (kind === 'truck') C.set(TRUCK_PALETTE[seed % TRUCK_PALETTE.length]);
    else if (kind === 'pedestrian') C.set(PED_PALETTE[seed % PED_PALETTE.length]);
    else if (kind === 'bus') C.set('#4a90c2');
    else if (kind === 'tram') C.set('#c94f4f');
    else if (kind === 'cargo_train') C.set('#7d6b58');
    else if (kind === 'ship') C.set('#b84a3d');
    else if (kind === 'airplane') C.set('#e8edf2');
    else C.set('#c9ced4');
    b.body.setColorAt(b.count, C);
    b.count++;
    return true;
  }

  dispose(): void {
    for (const b of this.buckets.values()) {
      b.body.geometry.dispose(); b.cabin.geometry.dispose();
      b.body.dispose(); b.cabin.dispose();
    }
    this.buckets.clear();
    this.beaconRed.dispose(); this.beaconBlue.dispose(); this.headlights.dispose();
    (this.beaconRed.material as THREE.Material).dispose();
    (this.beaconBlue.material as THREE.Material).dispose();
    (this.headlights.material as THREE.Material).dispose();
    this.unitBox.dispose();
    this.bodyMat.dispose(); this.cabinMat.dispose();
    this.group.clear();
  }
}

export function lerpAngle(a: number, b: number, t: number): number {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}
