import {
  ELEVATION_HEIGHT,
  MAP_SIZE,
  type ElevationLevel,
  type Id,
  type InfraKind,
  type RoadClassId,
  type ValidationIssue,
  type Vec2,
  type Vec3,
} from '../core/types';
import { clamp, dist2D, pointInObb, polylineLengths, projectOnPolyline, samplePolyline, sampleQuadBezier, simplifyPolyline } from '../core/math';
import { ROAD_DEFS, getBuildingDef } from '../config/catalog';
import { type BuildingManager, getBuildingObb } from '../buildings/manager';
import { findSnap, type CorridorChecker, type RoadGraph } from '../roads/graph';
import { DEFAULT_SNAP_FLAGS, planRoadTool, type RoadPlanResult, type RoadSnapFlags, type RoadToolInput } from '../roads/planner';
import { INFRA_DEFS, type InfraManager, type InfraPreview } from '../utilities/infra';
import { isWorldUnlocked, sampleHeight, sampleWaterDepth, type TerrainState } from './terrain';

export type ConnectionKind =
  | 'road' | 'highway' | 'pedestrian' | 'bicycle' | 'bridge' | 'tunnel'
  | 'water_pipe' | 'power_line' | 'rail' | 'metro_tunnel' | 'ship_channel';
export type ConnectionRouteStyle = 'shortest' | 'straight' | 'curved';

export interface ConnectionInput {
  kind: ConnectionKind;
  start: Vec2;
  end: Vec2;
  roadClass?: RoadClassId;
  elevation?: ElevationLevel;
  style?: ConnectionRouteStyle;
  maxGradePct?: number;
  avoidWater?: boolean;
  snap?: RoadSnapFlags;
  /** Search expansion cap; defaults to 14,000 grid states. */
  searchBudget?: number;
}

export interface ConnectionMetrics {
  lengthMeters: number;
  costCents: number;
  maxSlopePct: number;
  minElevationM: number;
  maxElevationM: number;
  bridgeMeters: number;
  tunnelMeters: number;
  junctionCount: number;
  estimatedTravelSeconds: number;
  detourRatio: number;
}

export interface InfraConnectionRequest {
  kind: InfraKind;
  points: Vec2[];
  elevation: ElevationLevel;
  aBuilding: Id;
  bBuilding: Id;
}

export interface ConnectionSolution {
  ok: boolean;
  input: ConnectionInput;
  points: Vec2[];
  metrics: ConnectionMetrics;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  roadPlan?: RoadPlanResult;
  roadInput?: RoadToolInput;
  infraPreview?: InfraPreview;
  infraRequest?: InfraConnectionRequest;
}

export interface ConnectionContext {
  roads: RoadGraph;
  terrain: TerrainState;
  buildings: BuildingManager;
  infra: InfraManager;
  checker?: CorridorChecker;
  tick: number;
  maxMilestone?: number;
  costMult?: number;
}

interface SnappedEndpoint { point: Vec2; buildingId: Id }

const ROAD_KINDS = new Set<ConnectionKind>(['road', 'highway', 'pedestrian', 'bicycle', 'bridge', 'tunnel']);
const DIRS: Array<readonly [number, number]> = [
  [1, 0], [-1, 0], [0, 1], [0, -1],
  [1, 1], [1, -1], [-1, 1], [-1, -1],
  [2, 1], [2, -1], [-2, 1], [-2, -1],
  [1, 2], [1, -2], [-1, 2], [-1, -2],
];

function defaultRoadClass(kind: ConnectionKind): RoadClassId {
  if (kind === 'highway') return 'highway';
  if (kind === 'pedestrian') return 'ped_path';
  if (kind === 'bicycle') return 'cycle_path';
  return 'two_lane';
}

function defaultElevation(input: ConnectionInput): ElevationLevel {
  if (input.elevation !== undefined) return input.elevation;
  if (input.kind === 'bridge') return 1;
  if (input.kind === 'tunnel' || input.kind === 'metro_tunnel') return -1;
  return 0;
}

function compatibleInfraBuilding(kind: InfraKind, defId: string): boolean {
  const def = getBuildingDef(defId);
  if (kind === 'power_line') return def.powerKw > 0 || def.service === 'power' || def.powerRadius > 0;
  if (kind === 'water_pipe') return def.waterM3Day !== 0 || def.sewageM3Day > 0 || def.waterStorage > 0 || def.service === 'water' || def.service === 'sewage';
  if (kind === 'rail') return def.transitModes.includes('train') || def.transitModes.includes('cargoTrain');
  if (kind === 'metro_tunnel') return def.transitModes.includes('metro');
  if (kind === 'ship_channel') return def.transitModes.includes('ferry');
  return false;
}

function snapEndpoint(ctx: ConnectionContext, input: ConnectionInput, raw: Vec2): SnappedEndpoint {
  const elevation = defaultElevation(input);
  if (ROAD_KINDS.has(input.kind)) {
    const flags = input.snap ?? DEFAULT_SNAP_FLAGS;
    const snapped = findSnap(ctx.roads, ctx.terrain, raw, {
      snapNodes: flags.snapNodes, snapEdges: flags.snapEdges, angleSnap: false,
      gridSnap: flags.gridSnap, elevation,
    });
    if (snapped.kind !== 'free') return { point: { x: snapped.x, z: snapped.z }, buildingId: 0 };
    // Building-access snap lands on the exact curb position in the real road graph.
    let best: { d: number; id: Id; p: Vec2 } | null = null;
    for (const b of ctx.buildings.queryAabb(raw.x - 28, raw.z - 28, raw.x + 28, raw.z + 28)) {
      if (!b.accessEdgeId || !getBuildingDef(b.defId).requiresRoad) continue;
      const edge = ctx.roads.edges.get(b.accessEdgeId);
      if (!edge) continue;
      const box = getBuildingObb(b);
      const dCenter = Math.hypot(b.x - raw.x, b.z - raw.z);
      if (!pointInObb(raw, box, 5) && dCenter > 20) continue;
      const curb = samplePolyline(edge.points, edge.cum, b.accessS).point;
      const d = Math.hypot(curb.x - raw.x, curb.z - raw.z);
      if (!best || d < best.d) best = { d, id: b.id, p: { x: curb.x, z: curb.z } };
    }
    if (best && best.d <= 48) return { point: best.p, buildingId: best.id };
    return { point: { x: snapped.x, z: snapped.z }, buildingId: 0 };
  }

  const kind = input.kind as InfraKind;
  let best: { d: number; p: Vec2; buildingId: Id } | null = null;
  for (const b of ctx.buildings.queryAabb(raw.x - 34, raw.z - 34, raw.x + 34, raw.z + 34)) {
    if (b.status === 'rubble' || !compatibleInfraBuilding(kind, b.defId)) continue;
    const box = getBuildingObb(b);
    const d = Math.hypot(b.x - raw.x, b.z - raw.z);
    if ((pointInObb(raw, box, 6) || d <= 24) && (!best || d < best.d)) best = { d, p: { x: b.x, z: b.z }, buildingId: b.id };
  }
  const attach = INFRA_DEFS[kind].attachRadius;
  for (const l of ctx.infra.lines.values()) {
    if (l.kind !== kind) continue;
    const pr = projectOnPolyline(raw, l.points, l.cum);
    if (pr.dist <= attach && (!best || pr.dist < best.d)) best = { d: pr.dist, p: { x: pr.point.x, z: pr.point.z }, buildingId: 0 };
  }
  return best ? { point: best.p, buildingId: best.buildingId } : { point: { x: raw.x, z: raw.z }, buildingId: 0 };
}

function emptyMetrics(direct: number): ConnectionMetrics {
  return { lengthMeters: 0, costCents: 0, maxSlopePct: 0, minElevationM: 0, maxElevationM: 0, bridgeMeters: 0, tunnelMeters: 0, junctionCount: 0, estimatedTravelSeconds: 0, detourRatio: direct > 0 ? 1 : 0 };
}

function profileMetrics(points: readonly Vec3[], speedKmh: number, costCents: number, direct: number, terrain: TerrainState): ConnectionMetrics {
  let length = 0, maxGrade = 0, bridge = 0, tunnel = 0;
  let minY = Infinity, maxY = -Infinity;
  for (const p of points) { minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); }
  profileInto(points, terrain, (v) => {
    length += v.length; maxGrade = Math.max(maxGrade, v.grade); bridge += v.bridge; tunnel += v.tunnel;
  });
  return {
    lengthMeters: length,
    costCents,
    maxSlopePct: maxGrade * 100,
    minElevationM: Number.isFinite(minY) ? minY : 0,
    maxElevationM: Number.isFinite(maxY) ? maxY : 0,
    bridgeMeters: bridge,
    tunnelMeters: tunnel,
    junctionCount: 0,
    estimatedTravelSeconds: length / Math.max(1, speedKmh / 3.6),
    detourRatio: direct > 0.1 ? length / direct : 1,
  };
}

function profileInto(
  points: readonly Vec3[], terrain: TerrainState,
  emit: (v: { length: number; grade: number; bridge: number; tunnel: number }) => void,
): void {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    const run = Math.max(0.2, dist2D(a, b));
    const len = Math.hypot(run, b.y - a.y);
    const midY = (a.y + b.y) * 0.5;
    const ground = sampleHeight(terrain, (a.x + b.x) * 0.5, (a.z + b.z) * 0.5);
    const clearance = midY - ground;
    emit({ length: len, grade: Math.abs(b.y - a.y) / run, bridge: clearance >= 2.5 ? len : 0, tunnel: clearance <= -3 ? len : 0 });
  }
}

function roadMetrics(plan: RoadPlanResult, input: ConnectionInput, direct: number, terrain: TerrainState): ConnectionMetrics {
  const created = plan.patch?.createdEdges ?? plan.previewEdges;
  const pts: Vec3[] = [];
  // Per-edge profiling avoids artificial segments between disjoint split pieces.
  let length = 0, grade = 0, bridge = 0, tunnel = 0, minY = Infinity, maxY = -Infinity;
  for (const e of created) {
    for (const p of e.points) { minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y); }
    profileInto(e.points, terrain, (v) => { length += v.length; grade = Math.max(grade, v.grade); bridge += v.bridge; tunnel += v.tunnel; });
    pts.push(...e.points);
  }
  const def = ROAD_DEFS[input.roadClass ?? defaultRoadClass(input.kind)];
  const junctions = new Set<Id>();
  for (const n of plan.patch?.createdNodes ?? []) if (n.edges.length >= 3) junctions.add(n.id);
  for (const n of plan.patch?.upsertNodesAfter ?? []) if (n.edges.length >= 3) junctions.add(n.id);
  return {
    lengthMeters: length || plan.lengthMeters,
    costCents: plan.costCents,
    maxSlopePct: grade * 100,
    minElevationM: Number.isFinite(minY) ? minY : 0,
    maxElevationM: Number.isFinite(maxY) ? maxY : 0,
    bridgeMeters: bridge,
    tunnelMeters: tunnel,
    junctionCount: junctions.size,
    estimatedTravelSeconds: (length || plan.lengthMeters) / Math.max(1, def.speedKmh / 3.6),
    detourRatio: direct > 0.1 ? (length || plan.lengthMeters) / direct : 1,
  };
}

function infraMetrics(preview: InfraPreview, input: ConnectionInput, direct: number, terrain: TerrainState): ConnectionMetrics {
  if (!preview.line) return { ...emptyMetrics(direct), costCents: preview.costCents };
  const speed = input.kind === 'metro_tunnel' ? 75 : input.kind === 'rail' ? 90 : input.kind === 'ship_channel' ? 32 : 1;
  return { ...profileMetrics(preview.line.points, speed, preview.costCents, direct, terrain), costCents: preview.costCents };
}

/** Fillet grid corners with sampled quadratic arcs while preserving exact endpoints. */
function filletPath(raw: readonly Vec2[], radius: number, spacing = 4): Vec2[] {
  if (raw.length < 3 || radius <= 0.5) return raw.map((p) => ({ ...p }));
  const out: Vec2[] = [{ ...raw[0] }];
  for (let i = 1; i < raw.length - 1; i++) {
    const a = raw[i - 1], b = raw[i], c = raw[i + 1];
    const ab = dist2D(a, b), bc = dist2D(b, c);
    if (ab < 1 || bc < 1) continue;
    const ux = (a.x - b.x) / ab, uz = (a.z - b.z) / ab;
    const vx = (c.x - b.x) / bc, vz = (c.z - b.z) / bc;
    const dot = clamp(ux * vx + uz * vz, -1, 1);
    if (dot < -0.985) { out.push({ ...b }); continue; }
    if (dot > 0.985) return raw.map((p) => ({ ...p })); // hairpin: never disguise it as a curve
    const halfAngle = Math.acos(dot) * 0.5;
    const tangentDistance = radius / Math.max(0.18, Math.tan(halfAngle));
    const trim = Math.min(tangentDistance, ab * 0.44, bc * 0.44);
    const p = { x: b.x + ux * trim, z: b.z + uz * trim };
    const q = { x: b.x + vx * trim, z: b.z + vz * trim };
    const curve = sampleQuadBezier({ ...p, y: 0 }, { ...b, y: 0 }, { ...q, y: 0 }, spacing);
    for (let k = 0; k < curve.length; k++) {
      const v = curve[k];
      const prev = out[out.length - 1];
      if (Math.hypot(v.x - prev.x, v.z - prev.z) > 0.4) out.push({ x: v.x, z: v.z });
    }
  }
  const last = raw[raw.length - 1];
  const prev = out[out.length - 1];
  if (Math.hypot(last.x - prev.x, last.z - prev.z) > 0.4) out.push({ ...last });
  else out[out.length - 1] = { ...last };
  return out;
}

class MinHeap {
  private ids: Int32Array;
  private scores: Float64Array;
  private size = 0;
  constructor(cap: number) { this.ids = new Int32Array(cap); this.scores = new Float64Array(cap); }
  get length(): number { return this.size; }
  push(id: number, score: number): void {
    if (this.size >= this.ids.length) {
      const ids = new Int32Array(this.ids.length * 2); ids.set(this.ids); this.ids = ids;
      const scores = new Float64Array(this.scores.length * 2); scores.set(this.scores); this.scores = scores;
    }
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.scores[p] <= score) break;
      this.ids[i] = this.ids[p]; this.scores[i] = this.scores[p]; i = p;
    }
    this.ids[i] = id; this.scores[i] = score;
  }
  pop(): { id: number; score: number } {
    const id = this.ids[0], score = this.scores[0];
    const n = --this.size;
    const lastId = this.ids[n], lastScore = this.scores[n];
    let i = 0;
    while (true) {
      const l = i * 2 + 1;
      if (l >= n) break;
      const r = l + 1;
      const c = r < n && this.scores[r] < this.scores[l] ? r : l;
      if (this.scores[c] >= lastScore) break;
      this.ids[i] = this.ids[c]; this.scores[i] = this.scores[c]; i = c;
    }
    if (n > 0) { this.ids[i] = lastId; this.scores[i] = lastScore; }
    return { id, score };
  }
}

interface SearchGrid {
  step: number; nx: number; nz: number; minX: number; minZ: number;
  blocked: Uint8Array; ground: Float32Array; water: Uint8Array;
  start: number; goal: number;
  solid: (x: number, z: number) => boolean;
}

function buildSearchGrid(ctx: ConnectionContext, input: ConnectionInput, a: Vec2, b: Vec2, step: number): SearchGrid | null {
  const d = dist2D(a, b);
  const margin = clamp(d * 0.38 + 64, 96, 320);
  const half = MAP_SIZE * 0.5 - 6;
  const minX = Math.max(-half, Math.floor((Math.min(a.x, b.x) - margin) / step) * step);
  const maxX = Math.min(half, Math.ceil((Math.max(a.x, b.x) + margin) / step) * step);
  const minZ = Math.max(-half, Math.floor((Math.min(a.z, b.z) - margin) / step) * step);
  const maxZ = Math.min(half, Math.ceil((Math.max(a.z, b.z) + margin) / step) * step);
  const nx = Math.floor((maxX - minX) / step) + 1;
  const nz = Math.floor((maxZ - minZ) / step) + 1;
  if (nx < 2 || nz < 2 || nx * nz > 42000) return null;
  const n = nx * nz;
  const blocked = new Uint8Array(n);
  const ground = new Float32Array(n);
  const water = new Uint8Array(n);
  const elevation = defaultElevation(input);
  const isRoad = ROAD_KINDS.has(input.kind);
  const cls = input.roadClass ?? defaultRoadClass(input.kind);
  const clearance = isRoad ? ROAD_DEFS[cls].width * 0.5 + 2.5 : input.kind === 'rail' ? 7 : input.kind === 'ship_channel' ? 10 : 3;
  const underground = elevation < 0 || input.kind === 'water_pipe' || input.kind === 'metro_tunnel';
  const nearby = ctx.buildings.queryAabb(minX - 40, minZ - 40, maxX + 40, maxZ + 40).filter((b) => b.status !== 'rubble');
  const boxes = nearby.map((b) => ({ b, box: getBuildingObb(b) }));
  const buildingBlocked = (x: number, z: number, h: number): boolean => {
    if (input.kind === 'ship_channel' && sampleWaterDepth(ctx.terrain, x, z) > 0.3) return false;
    if (underground) return false;
    const deckY = input.kind === 'power_line' ? h + 11 : h + (elevation !== 0 ? ELEVATION_HEIGHT[elevation] : 0.3);
    for (const { box } of boxes) {
      if (!pointInObb({ x, z }, box, clearance)) continue;
      const bMin = (box.minY ?? h) - 0.5;
      const bMax = box.maxY ?? h + 8;
      const verticalClear = deckY > bMax + (input.kind === 'power_line' ? 2 : 4.5);
      if (!verticalClear && deckY > bMin - 1.5) return true;
    }
    return false;
  };
  for (let iz = 0; iz < nz; iz++) {
    const z = minZ + iz * step;
    for (let ix = 0; ix < nx; ix++) {
      const x = minX + ix * step;
      const i = ix + iz * nx;
      const h = sampleHeight(ctx.terrain, x, z);
      ground[i] = h;
      water[i] = sampleWaterDepth(ctx.terrain, x, z) > 0.3 ? 1 : 0;
      if (!isWorldUnlocked(ctx.terrain, x, z)) { blocked[i] = 1; continue; }
      if (buildingBlocked(x, z, h)) blocked[i] = 1;
    }
  }
  const closestOpen = (p: Vec2): number => {
    const cx = clamp(Math.round((p.x - minX) / step), 0, nx - 1);
    const cz = clamp(Math.round((p.z - minZ) / step), 0, nz - 1);
    let best = -1, bestD = Infinity;
    for (let r = 0; r <= 5; r++) {
      for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
        if (r > 0 && Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const x = cx + dx, z = cz + dz;
        if (x < 0 || z < 0 || x >= nx || z >= nz) continue;
        const id = x + z * nx;
        if (blocked[id]) continue;
        const dd = Math.hypot(minX + x * step - p.x, minZ + z * step - p.z);
        if (dd < bestD) { bestD = dd; best = id; }
      }
      if (best >= 0) break;
    }
    return best;
  };
  const start = closestOpen(a), goal = closestOpen(b);
  if (start < 0 || goal < 0) return null;
  return { step, nx, nz, minX, minZ, blocked, ground, water, start, goal, solid: (x, z) => !isWorldUnlocked(ctx.terrain, x, z) || buildingBlocked(x, z, sampleHeight(ctx.terrain, x, z)) };
}

function astar(grid: SearchGrid, ctx: ConnectionContext, input: ConnectionInput, turnWeight: number): Vec2[] | null {
  const { nx, nz, step, blocked, ground, water } = grid;
  const n = nx * nz;
  const g = new Float64Array(n); g.fill(Infinity);
  const parent = new Int32Array(n); parent.fill(-1);
  const incoming = new Int8Array(n); incoming.fill(-1);
  const closed = new Uint8Array(n);
  const goalX = grid.goal % nx, goalZ = Math.floor(grid.goal / nx);
  const cls = input.roadClass ?? defaultRoadClass(input.kind);
  const engineeringGrade = ROAD_KINDS.has(input.kind)
    ? Math.min(ROAD_DEFS[cls].maxGrade, (input.maxGradePct ?? ROAD_DEFS[cls].maxGrade * 100) / 100)
    : input.kind === 'rail' ? 0.04 : input.kind === 'metro_tunnel' ? 0.07 : 0.3;
  const hardGrade = input.kind === 'power_line' ? 0.65 : Math.max(0.18, engineeringGrade * 2.5);
  const heap = new MinHeap(Math.max(256, n >> 1));
  g[grid.start] = 0;
  heap.push(grid.start, 0);
  const budget = input.searchBudget ?? 14000;
  let expanded = 0;
  while (heap.length && expanded < budget) {
    const cur = heap.pop().id;
    if (closed[cur]) continue;
    if (cur === grid.goal) {
      const out: Vec2[] = [];
      let at = cur;
      while (at >= 0) {
        out.push({ x: grid.minX + (at % nx) * step, z: grid.minZ + Math.floor(at / nx) * step });
        at = parent[at];
      }
      out.reverse();
      return out;
    }
    closed[cur] = 1;
    expanded++;
    const cx = cur % nx, cz = Math.floor(cur / nx);
    for (let di = 0; di < DIRS.length; di++) {
      const [dx, dz] = DIRS[di];
      const tx = cx + dx, tz = cz + dz;
      if (tx < 0 || tz < 0 || tx >= nx || tz >= nz) continue;
      const to = tx + tz * nx;
      if (blocked[to] || closed[to]) continue;
      // Prevent cutting across blocked corners for diagonal and knight moves.
      if (dx !== 0 && dz !== 0) {
        const sx = Math.sign(dx), sz = Math.sign(dz);
        if (blocked[(cx + sx) + cz * nx] && blocked[cx + (cz + sz) * nx]) continue;
        if (Math.abs(dx) === 2 || Math.abs(dz) === 2) {
          const mx = cx + Math.sign(dx), mz = cz + Math.sign(dz);
          if (blocked[mx + mz * nx]) continue;
        }
      }
      if (dx !== 0 && dz !== 0) {
        // Raster centers alone can straddle an inflated building corner; sample the continuous edge.
        let edgeClips = false;
        for (const f of [0.25, 0.5, 0.75]) {
          const x = grid.minX + (cx + dx * f) * step;
          const z = grid.minZ + (cz + dz * f) * step;
          if (grid.solid(x, z)) { edgeClips = true; break; }
        }
        if (edgeClips) continue;
      }
      const run = Math.hypot(dx, dz) * step;
      const dh = Math.abs(ground[to] - ground[cur]);
      const grade = dh / run;
      if (grade > hardGrade) continue;
      let cost = run * (1 + Math.min(2.2, (grade / Math.max(0.02, engineeringGrade)) ** 2 * 0.32));
      const wet = water[to] || water[cur];
      if (wet) {
        if (input.avoidWater && input.kind !== 'ship_channel') cost += run * 12;
        else if (ROAD_KINDS.has(input.kind) && defaultElevation(input) === 0) cost += run * 0.5;
        if (input.kind === 'ship_channel') cost *= 0.72;
      } else if (input.kind === 'ship_channel') cost += run * 8;
      const prevDir = incoming[cur];
      if (prevDir >= 0 && prevDir !== di) {
        const [px, pz] = DIRS[prevDir];
        const cos = clamp((px * dx + pz * dz) / (Math.hypot(px, pz) * Math.hypot(dx, dz)), -1, 1);
        cost += Math.acos(cos) * step * turnWeight;
      }
      const ng = g[cur] + cost;
      if (ng + 1e-6 >= g[to]) continue;
      g[to] = ng; parent[to] = cur; incoming[to] = di;
      const h = Math.hypot(goalX - tx, goalZ - tz) * step;
      heap.push(to, ng + h);
    }
  }
  void ctx;
  return null;
}

function simplifyVisible(raw: readonly Vec2[], grid: SearchGrid, a: Vec2, b: Vec2): Vec2[] {
  const points = [{ ...a }, ...raw, { ...b }].filter((p, i, arr) => i === 0 || dist2D(p, arr[i - 1]) > 1);
  const clear = (p: Vec2, q: Vec2): boolean => {
    const len = dist2D(p, q);
    const steps = Math.max(1, Math.ceil(len / (grid.step * 0.45)));
    for (let k = 1; k < steps; k++) {
      const f = k / steps;
      const x = p.x + (q.x - p.x) * f, z = p.z + (q.z - p.z) * f;
      const ix = Math.round((x - grid.minX) / grid.step), iz = Math.round((z - grid.minZ) / grid.step);
      if (ix < 0 || iz < 0 || ix >= grid.nx || iz >= grid.nz) return false;
      // Exact OBB clearance prevents rounded raster samples from skipping an obstacle corner.
      if ((grid.solid(x, z) || grid.blocked[ix + iz * grid.nx]) && Math.min(dist2D({ x, z }, a), dist2D({ x, z }, b)) > grid.step * 0.8) return false;
    }
    return true;
  };
  const out: Vec2[] = [points[0]];
  let i = 0;
  while (i < points.length - 1) {
    let j = points.length - 1;
    while (j > i + 1 && !clear(points[i], points[j])) j--;
    out.push(points[j]);
    i = j;
  }
  return out;
}

/**
 * Shared obstacle/terrain-aware A→B planner. Geometry search is only a proposal:
 * every returned candidate has passed the same authoritative builder used by manual tools.
 */
export function solveConnection(ctx: ConnectionContext, input: ConnectionInput, alloc: () => Id, realIds = false): ConnectionSolution {
  const style = input.style ?? 'shortest';
  const sa = snapEndpoint(ctx, input, input.start);
  const sb = snapEndpoint(ctx, input, input.end);
  const a = sa.point, b = sb.point;
  const direct = dist2D(a, b);
  const base: Omit<ConnectionSolution, 'ok' | 'errors' | 'warnings' | 'metrics'> = { input, points: [a, b] };
  if (direct < 4) return { ...base, ok: false, metrics: emptyMetrics(direct), errors: [{ code: 'too_short', message: 'Choose two distinct connection points at least 4m apart.' }], warnings: [] };
  if (direct > MAP_SIZE * 1.35) return { ...base, ok: false, metrics: emptyMetrics(direct), errors: [{ code: 'too_long', message: 'Connection endpoints are outside the supported map span.' }], warnings: [] };

  const elevation = defaultElevation(input);
  const isRoad = ROAD_KINDS.has(input.kind);
  const roadClass = input.roadClass ?? defaultRoadClass(input.kind);
  const seen = new Set<string>();
  let lastErrors: ValidationIssue[] = [];
  let lastWarnings: ValidationIssue[] = [];
  let best: ConnectionSolution | null = null;

  const consider = (candidate: readonly Vec2[]): boolean => {
    const clean = candidate.filter((p, i, arr) => i === 0 || dist2D(p, arr[i - 1]) > 0.55).map((p) => ({ x: p.x, z: p.z }));
    if (clean.length < 2) return false;
    clean[0] = { ...a }; clean[clean.length - 1] = { ...b };
    const key = clean.map((p) => `${Math.round(p.x / 5)},${Math.round(p.z / 5)}`).join(';');
    if (seen.has(key)) return false;
    seen.add(key);
    if (isRoad) {
      const roadInput: RoadToolInput = {
        mode: 'connect', roadClass, elevation, freeformPoints: clean, snap: input.snap ?? DEFAULT_SNAP_FLAGS,
        maxGradePct: input.maxGradePct,
      };
      const plan = planRoadTool(ctx.roads, ctx.terrain, roadInput, alloc, ctx.tick, realIds, ctx.checker, ctx.maxMilestone ?? 6);
      if (!plan.ok) { lastErrors = plan.errors; lastWarnings = plan.warnings; return false; }
      const sol: ConnectionSolution = { ok: true, input, points: clean, metrics: roadMetrics(plan, { ...input, roadClass }, direct, ctx.terrain), errors: [], warnings: plan.warnings, roadPlan: plan, roadInput };
      if (!best || sol.metrics.lengthMeters < best.metrics.lengthMeters) best = sol;
      return true;
    }
    const infraRequest: InfraConnectionRequest = { kind: input.kind as InfraKind, points: clean, elevation, aBuilding: sa.buildingId, bBuilding: sb.buildingId };
    const preview = ctx.infra.previewBuild(infraRequest.kind, clean, elevation, ctx.terrain, alloc, ctx.tick, ctx.maxMilestone ?? 6, ctx.costMult ?? 1, sa.buildingId, sb.buildingId, ctx.checker);
    if (!preview.ok) { lastErrors = preview.errors; lastWarnings = preview.warnings; return false; }
    const sol: ConnectionSolution = { ok: true, input, points: clean, metrics: infraMetrics(preview, input, direct, ctx.terrain), errors: [], warnings: preview.warnings, infraPreview: preview, infraRequest };
    if (!best || sol.metrics.lengthMeters < best.metrics.lengthMeters) best = sol;
    return true;
  };

  const waterOnDirect = (): boolean => {
    const steps = Math.ceil(direct / 8);
    for (let i = 1; i < steps; i++) {
      const f = i / steps;
      if (sampleWaterDepth(ctx.terrain, a.x + (b.x - a.x) * f, a.z + (b.z - a.z) * f) > 0.35) return true;
    }
    return false;
  };

  if (style !== 'curved' && !(input.avoidWater && waterOnDirect())) {
    if (consider([a, b])) return best!;
  }
  if (style === 'straight') {
    return { ...base, ok: false, metrics: emptyMetrics(direct), errors: lastErrors.length ? lastErrors : [{ code: 'straight_blocked', message: 'The straight connection is obstructed. Use Auto Shortest to route around obstacles.' }], warnings: lastWarnings };
  }

  if (style === 'curved') {
    const dx = b.x - a.x, dz = b.z - a.z;
    const nx = -dz / direct, nz = dx / direct;
    for (const side of [1, -1]) {
      for (const bend of [0.16, 0.28]) {
        const c = { x: (a.x + b.x) * 0.5 + nx * direct * bend * side, z: (a.z + b.z) * 0.5 + nz * direct * bend * side };
        const radius = isRoad ? ROAD_DEFS[roadClass].minRadius : 12;
        const arc = sampleQuadBezier({ ...a, y: 0 }, { ...c, y: 0 }, { ...b, y: 0 }, 3.5).map((p) => ({ x: p.x, z: p.z }));
        if (consider(filletPath(arc, radius * 0.2))) return best!;
      }
    }
  }

  const step = isRoad ? clamp(ROAD_DEFS[roadClass].minRadius * 0.42, 12, 24) : input.kind === 'rail' ? 20 : 12;
  const grid = buildSearchGrid(ctx, input, a, b, step);
  if (!grid) {
    return { ...base, ok: false, metrics: emptyMetrics(direct), errors: lastErrors.length ? lastErrors : [{ code: 'no_search_area', message: 'No unlocked, traversable search area connects these endpoints.' }], warnings: lastWarnings };
  }
  const radius = isRoad ? ROAD_DEFS[roadClass].minRadius : input.kind === 'rail' ? 45 : 8;
  const turnWeights = style === 'curved' ? [1.15, 0.55] : [0.32, 0.85, 0.08];
  for (const turn of turnWeights) {
    const raw = astar(grid, ctx, input, turn);
    if (!raw) continue;
    const visible = simplifyVisible(raw, grid, a, b);
    for (const rMult of [1, 0.55, 0]) {
      if (consider(filletPath(visible, radius * rMult))) return best!;
    }
    // Dense raw path is a final fallback for narrow pedestrian/pipe corridors.
    if (!isRoad && consider([a, ...raw, b])) return best!;
  }
  return {
    ...base,
    ok: false,
    metrics: emptyMetrics(direct),
    errors: lastErrors.length ? lastErrors : [{ code: 'no_valid_connection', message: 'No valid route found within the slope, clearance, water and unlocked-area constraints.' }],
    warnings: lastWarnings,
  };
}
