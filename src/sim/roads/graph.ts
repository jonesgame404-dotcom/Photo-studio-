import {
  ELEVATION_HEIGHT,
  MIN_VERTICAL_CLEARANCE,
  VEH_MASK,
  type ElevationLevel,
  type Id,
  type JunctionControl,
  type RoadClassId,
  type ValidationIssue,
  type Vec2,
  type Vec3,
} from '../core/types';
import {
  clamp,
  clamp01,
  closestPointOnSegment,
  dist2D,
  dist3D,
  polylineLengths,
  projectOnPolyline,
  resampleVertical,
  samplePolyline,
  segmentIntersection,
} from '../core/math';
import {
  ELEVATION_COST_MULT,
  ROAD_ADDON_COST_PER_M,
  ROAD_DEFS,
  type RoadDef,
} from '../config/catalog';
import {
  effectiveWaterSurfaceAt,
  DRY_WATER,
  cellIndex,
  isWorldUnlocked,
  sampleHeight,
  sampleWaterDepth,
  waterDepthAtCell,
  worldToCellX,
  worldToCellZ,
  type TerrainState,
} from '../world/terrain';

export interface RoadAddons {
  sidewalk: boolean;
  bike: boolean;
  trees: boolean;
  barrier: boolean;
  parking: boolean;
}

export interface RoadRules {
  speedKmh: number;
  noTrucks: boolean;
  busPriority: boolean;
  noLeft: boolean;
  noRight: boolean;
  noUTurn: boolean;
  noPrivateCars: boolean;
}

export interface RoadBlockage {
  id: Id;
  dir: 0 | 1;
  lane: number;
  s0: number;
  s1: number;
  untilTick: number;
  reason: 'accident' | 'debris' | 'flood' | 'quake';
  responderVehicleId?: Id;
}

export interface RoadSpan {
  kind: 'bridge' | 'tunnel' | 'elevated' | 'retaining';
  startS: number;
  endS: number;
}

export interface TurnBan {
  fromEdge: Id;
  toEdge: Id;
}

export interface RoadNode {
  id: Id;
  x: number;
  y: number;
  z: number;
  edges: Id[];
  control: JunctionControl;
  crosswalks: boolean;
  bannedTurns: TurnBan[];
  phaseOffset: number;
  roundabout: boolean;
}

export interface EdgeOrigin {
  edgeId: Id;
  s0: number;
  s1: number;
}

export interface RoadEdge {
  id: Id;
  a: Id;
  b: Id;
  roadClass: RoadClassId;
  points: Vec3[];
  cum: number[];
  length: number;
  elevation: ElevationLevel;
  spans: RoadSpan[];
  addons: RoadAddons;
  rules: RoadRules;
  builtTick: number;
  costCents: number;
  condition: number;
  blockages: RoadBlockage[];
  congestion: number;
  avgSpeedKmh: number;
  vehicleCount: number;
  districtId: Id;
  version: number;
  origin?: EdgeOrigin;
  roundaboutId?: Id;
}

export interface RoadGraph {
  nodes: Map<Id, RoadNode>;
  edges: Map<Id, RoadEdge>;
  version: number;
  topologyVersion: number;
  _spatial: Map<string, Id[]>;
  _dirtyEdges: Set<Id>;
  _removedEdges: Set<Id>;
  _dirtyNodes: Set<Id>;
}

export interface EdgeSplitRecord {
  originalId: Id;
  splitS: number;
  keptId: Id;
  newId: Id;
}

export interface RoadGraphPatch {
  label: string;
  upsertNodesBefore: RoadNode[];
  upsertNodesAfter: RoadNode[];
  createdNodes: RoadNode[];
  deletedNodes: RoadNode[];
  upsertEdgesBefore: RoadEdge[];
  upsertEdgesAfter: RoadEdge[];
  createdEdges: RoadEdge[];
  deletedEdges: RoadEdge[];
  splits: EdgeSplitRecord[];
  costCents: number;
  refundCents: number;
}

export interface SnapOptions {
  snapNodes: boolean;
  snapEdges: boolean;
  angleSnap: boolean;
  gridSnap: boolean;
  nodeRadius?: number;
  edgeRadius?: number;
  elevation: ElevationLevel;
  from?: { x: number; z: number; y?: number; nodeId?: Id; referenceAngle?: number };
}

export type SnapTarget =
  | { kind: 'node'; nodeId: Id; x: number; z: number; y: number }
  | { kind: 'edge'; edgeId: Id; s: number; x: number; z: number; y: number }
  | { kind: 'free'; x: number; z: number; y: number };

export type CorridorChecker = (points: readonly Vec3[], width: number, clearanceAbove?: number, ignoreBuildingIds?: readonly Id[]) => ValidationIssue | null;

export const SPATIAL_CELL = 32;
const MAX_EMBANKMENT = 3.4;

export function defaultAddons(def: RoadDef): RoadAddons {
  return {
    sidewalk: def.hasSidewalk,
    bike: def.hasBikeLane,
    trees: def.id === 'four_lane' || def.id === 'six_lane' || def.id === 'tram_avenue',
    barrier: def.highwayOnly,
    parking: def.id === 'two_lane',
  };
}

export function defaultRules(def: RoadDef): RoadRules {
  return {
    speedKmh: def.speedKmh,
    busPriority: false,
    noLeft: def.highwayOnly,
    noRight: false,
    noPrivateCars: false,
    noTrucks: def.id === 'ped_street',
    noUTurn: def.oneWay || def.lanesBack === 0 ? false : def.id !== 'two_lane',
  };
}

export function cloneEdge(e: RoadEdge): RoadEdge {
  return {
    ...e,
    points: e.points.map((p) => ({ ...p })),
    cum: e.cum.slice(),
    spans: e.spans.map((s) => ({ ...s })),
    addons: { ...e.addons },
    rules: { ...e.rules },
    blockages: e.blockages.map((b) => ({ ...b })),
    origin: e.origin ? { ...e.origin } : undefined,
  };
}

export function cloneNode(n: RoadNode): RoadNode {
  return {
    ...n,
    edges: n.edges.slice(),
    bannedTurns: n.bannedTurns.map((t) => ({ ...t })),
  };
}

export function createRoadGraph(): RoadGraph {
  return {
    nodes: new Map(),
    edges: new Map(),
    version: 1,
    topologyVersion: 1,
    _spatial: new Map(),
    _dirtyEdges: new Set(),
    _removedEdges: new Set(),
    _dirtyNodes: new Set(),
  };
}

function spatialKey(cx: number, cz: number): string {
  return `${cx},${cz}`;
}

function cellsForBounds(minX: number, minZ: number, maxX: number, maxZ: number): string[] {
  const x0 = Math.floor(minX / SPATIAL_CELL);
  const x1 = Math.floor(maxX / SPATIAL_CELL);
  const z0 = Math.floor(minZ / SPATIAL_CELL);
  const z1 = Math.floor(maxZ / SPATIAL_CELL);
  const out: string[] = [];
  for (let cz = z0; cz <= z1; cz++) {
    for (let cx = x0; cx <= x1; cx++) out.push(spatialKey(cx, cz));
  }
  return out;
}

function edgeCells(e: RoadEdge): string[] {
  const w = ROAD_DEFS[e.roadClass].width * 0.5 + 9;
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const p of e.points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }
  return cellsForBounds(minX - w, minZ - w, maxX + w, maxZ + w);
}

export function indexEdge(g: RoadGraph, e: RoadEdge): void {
  for (const key of edgeCells(e)) {
    let list = g._spatial.get(key);
    if (!list) {
      list = [];
      g._spatial.set(key, list);
    }
    if (!list.includes(e.id)) list.push(e.id);
  }
}

export function unindexEdge(g: RoadGraph, e: RoadEdge): void {
  for (const key of edgeCells(e)) {
    const list = g._spatial.get(key);
    if (!list) continue;
    const idx = list.indexOf(e.id);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) g._spatial.delete(key);
  }
}

export function rebuildRoadSpatial(g: RoadGraph): void {
  g._spatial.clear();
  for (const e of g.edges.values()) indexEdge(g, e);
}

export function queryEdgeIds(g: RoadGraph, minX: number, minZ: number, maxX: number, maxZ: number): Id[] {
  const seen = new Set<Id>();
  for (const key of cellsForBounds(minX, minZ, maxX, maxZ)) {
    const list = g._spatial.get(key);
    if (list) for (const id of list) seen.add(id);
  }
  return Array.from(seen).sort((a, b) => a - b);
}

export function edgesNearPoint(g: RoadGraph, p: Vec2, radius: number): RoadEdge[] {
  const ids = queryEdgeIds(g, p.x - radius, p.z - radius, p.x + radius, p.z + radius);
  const out: RoadEdge[] = [];
  for (const id of ids) {
    const e = g.edges.get(id);
    if (e && projectOnPolyline(p, e.points, e.cum).dist <= radius) out.push(e);
  }
  return out;
}

export function nearestRoadEdge(g: RoadGraph, p: Vec2, maxDist = 40, filter?: (e: RoadEdge) => boolean): { edge: RoadEdge; s: number; dist: number; point: Vec3 } | null {
  let best: { edge: RoadEdge; s: number; dist: number; point: Vec3 } | null = null;
  for (const id of queryEdgeIds(g, p.x - maxDist, p.z - maxDist, p.x + maxDist, p.z + maxDist)) {
    const e = g.edges.get(id);
    if (!e || (filter && !filter(e))) continue;
    const pr = projectOnPolyline(p, e.points, e.cum);
    if (pr.dist <= maxDist && (!best || pr.dist < best.dist)) {
      best = { edge: e, s: pr.s, dist: pr.dist, point: pr.point };
    }
  }
  return best;
}

export function edgeAllowedMask(e: RoadEdge): number {
  const def = ROAD_DEFS[e.roadClass];
  let mask = def.allowedMask;
  if (e.addons.bike && !def.highwayOnly && def.id !== 'ramp' && def.id !== 'ped_path') mask |= VEH_MASK.BIKE;
  if (e.addons.sidewalk && !def.highwayOnly && def.id !== 'ramp') mask |= VEH_MASK.PED;
  if (e.rules.noTrucks) mask &= ~VEH_MASK.TRUCK;
  if (e.rules.noPrivateCars) mask &= ~(VEH_MASK.CAR | VEH_MASK.MOTO);
  if (e.rules.busPriority) mask |= VEH_MASK.BUS;
  return mask;
}

export function junctionRadius(g: RoadGraph, nodeId: Id): number {
  const n = g.nodes.get(nodeId);
  if (!n) return 6;
  if (n.roundabout || n.control === 'roundabout') return 12;
  let w = 0;
  for (const eid of n.edges) {
    const e = g.edges.get(eid);
    if (e) w = Math.max(w, ROAD_DEFS[e.roadClass].width);
  }
  return clamp(w * 0.48, 5, 14);
}

export function markEdgeDirty(g: RoadGraph, id: Id): void {
  g._dirtyEdges.add(id);
}

function touchTopology(g: RoadGraph): void {
  g.version++;
  g.topologyVersion++;
}

export function findSnap(g: RoadGraph, t: TerrainState, p: Vec2, o: SnapOptions): SnapTarget {
  const baseY = deckTargetHeight(t, p.x, p.z, o.elevation);
  const nodeR = o.nodeRadius ?? 9;
  const edgeR = o.edgeRadius ?? 7;

  if (o.snapNodes) {
    let best: RoadNode | null = null;
    let bestD = nodeR;
    for (const n of g.nodes.values()) {
      const d = Math.hypot(n.x - p.x, n.z - p.z);
      if (d <= bestD && Math.abs(n.y - baseY) < MIN_VERTICAL_CLEARANCE + 2.5) {
        best = n;
        bestD = d;
      }
    }
    if (best) return { kind: 'node', nodeId: best.id, x: best.x, y: best.y, z: best.z };
  }

  if (o.snapEdges) {
    const near = edgesNearPoint(g, p, edgeR);
    let best: { e: RoadEdge; s: number; d: number; pt: Vec3 } | null = null;
    for (const e of near) {
      const pr = projectOnPolyline(p, e.points, e.cum);
      if (pr.dist > edgeR) continue;
      const expected = o.elevation === 0 ? pr.point.y : baseY;
      if (Math.abs(pr.point.y - expected) > MIN_VERTICAL_CLEARANCE + 2.5 && o.elevation !== 0) continue;
      if (!best || pr.dist < best.d) best = { e, s: pr.s, d: pr.dist, pt: pr.point };
    }
    if (best) return { kind: 'edge', edgeId: best.e.id, s: best.s, x: best.pt.x, y: best.pt.y, z: best.pt.z };
  }

  let x = p.x;
  let z = p.z;
  if (o.from) {
    const dx = x - o.from.x;
    const dz = z - o.from.z;
    const len = Math.hypot(dx, dz);
    if (len > 0.5) {
      let ang = Math.atan2(dz, dx);
      if (o.from.referenceAngle !== undefined && o.angleSnap) {
        // Snap parallel or perpendicular to incident road when within ~12 degrees.
        const cand = [o.from.referenceAngle, o.from.referenceAngle + Math.PI / 2, o.from.referenceAngle - Math.PI / 2, o.from.referenceAngle + Math.PI];
        for (const c of cand) {
          let diff = Math.abs(Math.atan2(Math.sin(ang - c), Math.cos(ang - c)));
          if (diff < (12 * Math.PI) / 180) {
            ang = c;
            break;
          }
        }
      }
      if (o.angleSnap) {
        const step = (15 * Math.PI) / 180;
        ang = Math.round(ang / step) * step;
      }
      const outLen = o.gridSnap ? Math.max(8, Math.round(len / 8) * 8) : len;
      x = o.from.x + Math.cos(ang) * outLen;
      z = o.from.z + Math.sin(ang) * outLen;
    }
  } else if (o.gridSnap) {
    x = Math.round(x / 4) * 4;
    z = Math.round(z / 4) * 4;
  }

  return { kind: 'free', x, z, y: deckTargetHeight(t, x, z, o.elevation) };
}

export function deckTargetHeight(t: TerrainState, x: number, z: number, level: ElevationLevel): number {
  const ground = sampleHeight(t, x, z);
  if (level === 0) return ground + 0.2;
  if (level > 0) {
    const water = sampleWaterDepth(t, x, z);
    const minOverWater = water > 0.2 ? ground + water + 3.5 : -Infinity;
    return Math.max(ground + ELEVATION_HEIGHT[level], minOverWater);
  }
  return ground + ELEVATION_HEIGHT[level];
}

export interface DeckProfile {
  points: Vec3[];
  spans: RoadSpan[];
  maxGrade: number;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  extraCostPerM: number;
}

export function computeDeckProfile(
  t: TerrainState,
  def: RoadDef,
  level: ElevationLevel,
  raw: readonly Vec3[],
  startY: number,
  endY: number,
  startFixed: boolean,
  endFixed: boolean,
  gradeLimit = def.maxGrade,
): DeckProfile {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const pts = raw.map((p) => ({ ...p }));
  const n = pts.length;
  pts[0].y = startY;
  pts[n - 1].y = endY;

  // Pre-sample terrain & water surfaces at each vertex.
  const ground: number[] = new Array(n);
  const waterSurf: number[] = new Array(n);
  for (let i = 0; i < n; i++) {
    ground[i] = sampleHeight(t, pts[i].x, pts[i].z);
    const wd = sampleWaterDepth(t, pts[i].x, pts[i].z);
    waterSurf[i] = wd > 0.15 ? ground[i] + wd : DRY_WATER;
  }

  let sy = startFixed ? startY : Math.max(startY, waterSurf[0] > DRY_WATER / 2 ? waterSurf[0] + 3.2 : startY);
  let ey = endFixed ? endY : Math.max(endY, waterSurf[n - 1] > DRY_WATER / 2 ? waterSurf[n - 1] + 3.2 : endY);
  if (!startFixed && level === 0 && waterSurf[0] <= DRY_WATER / 2) sy = ground[0] + 0.2;
  if (!endFixed && level === 0 && waterSurf[n - 1] <= DRY_WATER / 2) ey = ground[n - 1] + 0.2;

  if (level !== 0) {
    resampleVertical(sy, ey, pts);
    for (let i = 1; i < n - 1; i++) {
      if (level > 0) {
        const endBlend = Math.min(i / (n - 1), 1 - i / (n - 1));
        const rampAllowance = endBlend < 0.25 && (startFixed || endFixed) ? 4.8 * (endBlend / 0.25) : 4.8;
        const minY = Math.max(ground[i] + Math.min(rampAllowance, ELEVATION_HEIGHT[level] - 1), waterSurf[i] > DRY_WATER / 2 ? waterSurf[i] + 3.0 : -Infinity);
        pts[i].y = Math.max(pts[i].y, minY);
      } else {
        const endBlend = Math.min(i / (n - 1), 1 - i / (n - 1));
        if (!(endBlend < 0.2 && (startFixed || endFixed))) {
          const ceiling = Math.min(ground[i], waterSurf[i] > DRY_WATER / 2 ? ground[i] : ground[i]) - 3.8;
          pts[i].y = Math.min(pts[i].y, ceiling);
        }
      }
    }
    // Smooth once more toward linear endpoints to avoid kinks.
    const horiz = polylineLengths(pts);
    const total = horiz[horiz.length - 1] || 1;
    for (let i = 1; i < n - 1; i++) {
      const lin = sy + (ey - sy) * (horiz[i] / total);
      pts[i].y = pts[i].y * 0.65 + lin * 0.35;
    }
  } else {
    // Ground road: target follows smoothed terrain, lifted over water into low bridges.
    const target = ground.map((gY, i) => Math.max(gY + 0.2, waterSurf[i] > DRY_WATER / 2 ? waterSurf[i] + 3.2 : -Infinity));
    // Interior relaxation smooths noisy terrain before enforcing grade limits.
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 1; i < n - 1; i++) target[i] = target[i] * 0.5 + (target[i - 1] + target[i + 1]) * 0.25;
    }
    target[0] = sy;
    target[n - 1] = ey;
    pts[0].y = sy;
    for (let i = 1; i < n; i++) {
      const run = Math.max(0.5, dist2D(pts[i - 1], pts[i]));
      const maxD = gradeLimit * run;
      const desired = target[i];
      const prev = pts[i - 1].y;
      pts[i].y = i === n - 1 ? ey : clamp(desired, prev - maxD, prev + maxD);
    }
    pts[n - 1].y = ey;
    for (let i = n - 2; i >= 0; i--) {
      const run = Math.max(0.5, dist2D(pts[i + 1], pts[i]));
      const maxD = gradeLimit * run;
      const next = pts[i + 1].y;
      const bounded = clamp(pts[i].y, next - maxD, next + maxD);
      pts[i].y = i === 0 ? (startFixed ? sy : bounded) : bounded;
    }
    if (!startFixed) sy = pts[0].y;
    if (!endFixed) ey = pts[n - 1].y;
  }

  // Measure true 3D grade & spans.
  let maxGrade = 0;
  for (let i = 1; i < n; i++) {
    const run = Math.max(0.2, dist2D(pts[i - 1], pts[i]));
    const g = Math.abs(pts[i].y - pts[i - 1].y) / run;
    if (g > maxGrade) maxGrade = g;
  }
  if (maxGrade > gradeLimit + 0.012) {
    errors.push({
      code: 'grade_too_steep',
      message: `Slope ${(maxGrade * 100).toFixed(1)}% exceeds ${def.name} limit ${(gradeLimit * 100).toFixed(0)}%. Lengthen the approach, smooth terrain, or use a lower elevation step.`,
      x: pts[Math.floor(n / 2)].x,
      z: pts[Math.floor(n / 2)].z,
    });
  }

  if (level < 0) {
    for (let i = 0; i < n; i++) {
      if (waterSurf[i] > DRY_WATER / 2 && pts[i].y > ground[i] - 3.2) {
        errors.push({ code: 'shallow_tunnel', message: 'Tunnel crown needs at least 3.2m of cover beneath water channels.', x: pts[i].x, z: pts[i].z });
        break;
      }
    }
  }

  const cum = polylineLengths(pts);
  const spans: RoadSpan[] = [];
  let current: RoadSpan | null = null;
  let extraPerM = 0;
  let bridgeLen = 0;
  let tunnelLen = 0;
  let retainingLen = 0;
  for (let i = 0; i < n - 1; i++) {
    const midY = (pts[i].y + pts[i + 1].y) * 0.5;
    const gY = (ground[i] + ground[i + 1]) * 0.5;
    const wS = Math.max(waterSurf[i], waterSurf[i + 1]);
    let kind: RoadSpan['kind'] | null = null;
    if (wS > DRY_WATER / 2 && midY > wS + 1.4 && midY > gY + 1.4) kind = 'bridge';
    else if (midY < gY - 3.4) kind = 'tunnel';
    else if (midY > gY + 2.4) kind = 'elevated';
    else if (Math.abs(midY - gY) > 1.5) kind = 'retaining';
    const segLen = cum[i + 1] - cum[i];
    if (kind) {
      if (current && current.kind === kind && Math.abs(current.endS - cum[i]) < 0.5) {
        current.endS = cum[i + 1];
      } else {
        if (current) spans.push(current);
        current = { kind, startS: cum[i], endS: cum[i + 1] };
      }
      if (kind === 'bridge') bridgeLen += segLen;
      else if (kind === 'tunnel') tunnelLen += segLen;
      else if (kind === 'retaining') retainingLen += segLen;
    } else if (current) {
      spans.push(current);
      current = null;
    }
  }
  if (current) spans.push(current);

  const totalLen = cum[cum.length - 1] || 1;
  extraPerM = def.costPerM * (0.55 * (bridgeLen / totalLen) + 0.4 * (tunnelLen / totalLen)) + 18 * (retainingLen / totalLen);
  if (retainingLen > 2) warnings.push({ code: 'retaining_wall', message: `${Math.round(retainingLen)}m of retaining wall / embankment required.` });

  // Locked areas & deep water causeway checks.
  for (let i = 0; i < n; i++) {
    if (!isWorldUnlocked(t, pts[i].x, pts[i].z)) {
      errors.push({ code: 'area_locked', message: 'Road crosses a locked city area. Unlock that area from Districts & Areas first.', x: pts[i].x, z: pts[i].z });
      break;
    }
  }

  return { points: pts, spans, maxGrade, errors, warnings, extraCostPerM: extraPerM };
}

export function edgeCostCents(e: RoadEdge): number {
  const def = ROAD_DEFS[e.roadClass];
  let perM = def.costPerM * (ELEVATION_COST_MULT[e.elevation] ?? 1);
  for (const s of e.spans) {
    const frac = Math.max(0, s.endS - s.startS) / Math.max(1, e.length);
    if (s.kind === 'bridge') perM += def.costPerM * 0.55 * frac;
    else if (s.kind === 'tunnel') perM += def.costPerM * 0.4 * frac;
    else if (s.kind === 'retaining') perM += 18 * frac;
  }
  if (e.addons.bike && !ROAD_DEFS[e.roadClass].hasBikeLane) perM += ROAD_ADDON_COST_PER_M.bike;
  if (e.addons.trees) perM += ROAD_ADDON_COST_PER_M.trees;
  if (e.addons.barrier && !def.highwayOnly) perM += ROAD_ADDON_COST_PER_M.barrier;
  if (e.addons.parking && def.id !== 'two_lane') perM += ROAD_ADDON_COST_PER_M.parking;
  return Math.round(e.length * perM * 100);
}

function makeNode(id: Id, x: number, y: number, z: number, control: JunctionControl = 'priority'): RoadNode {
  return {
    id,
    x,
    y,
    z,
    edges: [],
    control,
    crosswalks: true,
    bannedTurns: [],
    phaseOffset: ((id * 37) % 100) / 100,
    roundabout: control === 'roundabout',
  };
}

function defaultControlFor(incident: RoadEdge[]): JunctionControl {
  if (incident.length >= 4) {
    const major = incident.filter((e) => ROAD_DEFS[e.roadClass].lanesFwd + ROAD_DEFS[e.roadClass].lanesBack >= 4 && !ROAD_DEFS[e.roadClass].highwayOnly).length;
    if (major >= 2 || incident.length >= 4) return 'signals';
  }
  return 'priority';
}

/**
 * Transactional builder used by BOTH live preview (negative temp IDs) and commit (real IDs).
 * Existing edges are cloned lazily; splits keep the original edge ID on the first sub-piece
 * so building frontage, stops and active vehicles can be remapped exactly via `origin`.
 */
export class RoadGraphBuilder {
  gradeLimit?: number;
  readonly graph: RoadGraph;
  readonly terrain: TerrainState;
  private alloc: () => Id;
  readonly tick: number;
  private realIds: boolean;
  private tempCounter = -1;
  private touchedNodes = new Map<Id, { before: RoadNode | null; after: RoadNode }>();
  private touchedEdges = new Map<Id, { before: RoadEdge | null; after: RoadEdge | null }>();
  readonly errors: ValidationIssue[] = [];
  readonly warnings: ValidationIssue[] = [];
  readonly splits: EdgeSplitRecord[] = [];
  readonly createdEdgeIds: Id[] = [];
  readonly createdNodeIds: Id[] = [];
  private localSpatial = new Set<Id>();
  costCents = 0;
  refundCents = 0;

  constructor(graph: RoadGraph, terrain: TerrainState, alloc: () => Id, tick: number, realIds: boolean, gradeLimit?: number) {
    this.graph = graph;
    this.terrain = terrain;
    this.alloc = alloc;
    this.tick = tick;
    this.realIds = realIds;
    this.gradeLimit = gradeLimit;
  }

  nextId(): Id {
    return this.realIds ? this.alloc() : this.tempCounter--;
  }

  getNode(id: Id): RoadNode | undefined {
    const t = this.touchedNodes.get(id);
    return t ? t.after : this.graph.nodes.get(id);
  }

  getEdge(id: Id): RoadEdge | undefined {
    const t = this.touchedEdges.get(id);
    if (t) return t.after ?? undefined;
    return this.graph.edges.get(id);
  }

  private putNode(n: RoadNode): void {
    const existing = this.touchedNodes.get(n.id);
    if (existing) existing.after = n;
    else {
      const orig = this.graph.nodes.get(n.id);
      this.touchedNodes.set(n.id, { before: orig ? cloneNode(orig) : null, after: n });
    }
  }

  private putEdge(e: RoadEdge | null, prior?: RoadEdge): void {
    const id = (e ?? prior)!.id;
    const existing = this.touchedEdges.get(id);
    if (existing) existing.after = e ? cloneEdge(e) : null;
    else {
      const orig = this.graph.edges.get(id);
      this.touchedEdges.set(id, { before: orig ? cloneEdge(orig) : prior ? cloneEdge(prior) : null, after: e ? cloneEdge(e) : null });
    }
  }

  private allCandidateEdges(minX: number, minZ: number, maxX: number, maxZ: number): RoadEdge[] {
    const ids = new Set<Id>(queryEdgeIds(this.graph, minX, minZ, maxX, maxZ));
    for (const id of this.localSpatial) ids.add(id);
    const out: RoadEdge[] = [];
    for (const id of ids) {
      const e = this.getEdge(id);
      if (e) out.push(e);
    }
    return out.sort((a, b) => a.id - b.id);
  }

  findOrCreateNode(x: number, y: number, z: number, hintNodeId?: Id, mergeR = 7.5): Id {
    if (hintNodeId !== undefined) {
      const h = this.getNode(hintNodeId);
      if (h) return h.id;
    }
    let best: RoadNode | null = null;
    let bestD = mergeR;
    const consider = (n: RoadNode) => {
      const d = Math.hypot(n.x - x, n.z - z);
      if (d <= bestD && Math.abs(n.y - y) < 4.2) {
        best = n;
        bestD = d;
      }
    };
    for (const n of this.graph.nodes.values()) if (!this.touchedNodes.has(n.id) || this.touchedNodes.get(n.id)!.after) consider(this.getNode(n.id)!);
    for (const t of this.touchedNodes.values()) if (!this.graph.nodes.has(t.after.id) && t.after) consider(t.after);
    if (best) return (best as RoadNode).id;
    const id = this.nextId();
    this.putNode(makeNode(id, x, y, z));
    this.createdNodeIds.push(id);
    return id;
  }

  /** Snap against committed graph PLUS nodes/edges created earlier in this transaction. */
  snapInTransaction(p: Vec2, elevation: ElevationLevel, enabled = true): SnapTarget {
    const base = findSnap(this.graph, this.terrain, p, {
      snapNodes: enabled,
      snapEdges: enabled,
      angleSnap: false,
      gridSnap: false,
      elevation,
    });
    if (!enabled) return base;
    const expectedY = base.y;
    let bestNode: RoadNode | null = null;
    let bestD = 8.5;
    for (const t of this.touchedNodes.values()) {
      const n = t.after;
      if (!n) continue;
      const d = Math.hypot(n.x - p.x, n.z - p.z);
      if (d <= bestD && Math.abs(n.y - expectedY) < MIN_VERTICAL_CLEARANCE) {
        bestNode = n;
        bestD = d;
      }
    }
    if (bestNode) return { kind: 'node', nodeId: bestNode.id, x: bestNode.x, y: bestNode.y, z: bestNode.z };

    let bestEdge: { e: RoadEdge; s: number; d: number; pt: Vec3 } | null = null;
    for (const e of this.allCandidateEdges(p.x - 8, p.z - 8, p.x + 8, p.z + 8)) {
      const pr = projectOnPolyline(p, e.points, e.cum);
      if (pr.dist > 7.5) continue;
      if (Math.abs(pr.point.y - expectedY) > MIN_VERTICAL_CLEARANCE && elevation !== 0) continue;
      if (!bestEdge || pr.dist < bestEdge.d) bestEdge = { e, s: pr.s, d: pr.dist, pt: pr.point };
    }
    if (bestEdge) return { kind: 'edge', edgeId: bestEdge.e.id, s: bestEdge.s, x: bestEdge.pt.x, y: bestEdge.pt.y, z: bestEdge.pt.z };
    return base;
  }

  /** Resolve a SnapTarget to a concrete node ID, splitting an edge if needed. */
  resolveAnchor(s: SnapTarget, mergeR = 7.5): Id {
    if (s.kind === 'node') return s.nodeId;
    if (s.kind === 'edge') {
      const e = this.getEdge(s.edgeId) ?? this.graph.edges.get(s.edgeId);
      if (!e) return this.findOrCreateNode(s.x, s.y, s.z, undefined, mergeR);
      if (s.s <= 3.5) return e.a;
      if (s.s >= e.length - 3.5) return e.b;
      const split = this.splitEdgeAt(e.id, s.s);
      return split ? split.nodeId : this.findOrCreateNode(s.x, s.y, s.z, undefined, mergeR);
    }
    return this.findOrCreateNode(s.x, s.y, s.z, undefined, mergeR);
  }

  splitEdgeAt(edgeId: Id, s: number): { nodeId: Id; keptId: Id; newId: Id } | null {
    const e = this.getEdge(edgeId);
    if (!e || s <= 2.5 || s >= e.length - 2.5) return null;
    const sample = samplePolyline(e.points, e.cum, s);
    const p = sample.point;
    const nodeId = this.findOrCreateNode(p.x, p.y, p.z, undefined, 3.5);
    if (nodeId === e.a || nodeId === e.b) return null;

    const leftPts: Vec3[] = [];
    const rightPts: Vec3[] = [];
    for (let i = 0; i <= sample.seg; i++) leftPts.push({ ...e.points[i] });
    leftPts.push({ ...p });
    rightPts.push({ ...p });
    for (let i = sample.seg + 1; i < e.points.length; i++) rightPts.push({ ...e.points[i] });

    const leftCum = polylineLengths(leftPts);
    const rightCum = polylineLengths(rightPts);
    const leftLen = leftCum[leftCum.length - 1];
    const rightLen = rightCum[rightCum.length - 1];
    const totalLen = Math.max(0.01, e.length);
    const ratio = clamp01(s / totalLen);

    const splitSpans = (offset: number, len: number): RoadSpan[] => {
      const out: RoadSpan[] = [];
      for (const sp of e.spans) {
        const a = clamp(sp.startS - offset, 0, len);
        const b = clamp(sp.endS - offset, 0, len);
        if (b - a > 0.5) out.push({ kind: sp.kind, startS: a, endS: b });
      }
      return out;
    };
    const splitBlocks = (offset: number): RoadBlockage[] =>
      e.blockages
        .map((b) => ({ ...b, s0: b.s0 - offset, s1: b.s1 - offset }))
        .filter((b) => b.s1 > 0 && b.s0 < (offset === 0 ? leftLen : rightLen))
        .map((b) => ({ ...b, s0: Math.max(0, b.s0), s1: Math.min(offset === 0 ? leftLen : rightLen, b.s1) }));

    const orig = e.origin ?? { edgeId: e.id, s0: 0, s1: e.length };
    const globalSplit = orig.s0 + s * ((orig.s1 - orig.s0) / totalLen);

    const left: RoadEdge = {
      ...cloneEdge(e),
      b: nodeId,
      points: leftPts,
      cum: leftCum,
      length: leftLen,
      spans: splitSpans(0, leftLen),
      blockages: splitBlocks(0),
      costCents: Math.round(e.costCents * ratio),
      version: e.version + 1,
      origin: { edgeId: orig.edgeId, s0: orig.s0, s1: globalSplit },
    };
    const newId = this.nextId();
    const right: RoadEdge = {
      ...cloneEdge(e),
      id: newId,
      a: nodeId,
      points: rightPts,
      cum: rightCum,
      length: rightLen,
      spans: splitSpans(s, rightLen),
      blockages: splitBlocks(s),
      costCents: e.costCents - left.costCents,
      builtTick: this.tick,
      version: e.version + 1,
      origin: { edgeId: orig.edgeId, s0: globalSplit, s1: orig.s1 },
    };

    const nodeA = this.getNode(e.a);
    if (nodeA) {
      const na = cloneNode(nodeA);
      na.edges = na.edges.map((id) => id).concat([]); // unchanged at outer endpoint
      this.putNode(na);
    }
    const nodeB = this.getNode(e.b);
    if (nodeB) {
      const nb = cloneNode(nodeB);
      nb.edges = nb.edges.filter((id) => id !== e.id);
      if (!nb.edges.includes(newId)) nb.edges.push(newId);
      this.putNode(nb);
    }
    const mid = this.getNode(nodeId)!;
    const nm = cloneNode(mid);
    if (!nm.edges.includes(e.id)) nm.edges.push(e.id);
    if (!nm.edges.includes(newId)) nm.edges.push(newId);
    this.putNode(nm);

    this.putEdge(left, e);
    this.putEdge(right);
    this.localSpatial.add(e.id);
    this.localSpatial.add(newId);
    this.splits.push({ originalId: e.id, splitS: s, keptId: e.id, newId });
    return { nodeId, keptId: e.id, newId };
  }

  addPolyline(
    roadClass: RoadClassId,
    elevation: ElevationLevel,
    raw: readonly Vec3[],
    startAnchor?: SnapTarget,
    endAnchor?: SnapTarget,
    addonsOverride?: Partial<RoadAddons>,
    rulesOverride?: Partial<RoadRules>,
    checker?: CorridorChecker,
    opts?: { allowShort?: boolean; roundaboutId?: Id; control?: JunctionControl },
  ): Id[] {
    const def = ROAD_DEFS[roadClass];
    if (raw.length < 2) return [];
    const p0 = raw[0];
    const p1 = raw[raw.length - 1];
    const sA: SnapTarget = startAnchor ?? this.snapInTransaction(p0, elevation, true);
    const sB: SnapTarget = endAnchor ?? this.snapInTransaction(p1, elevation, true);

    const startY = sA.y;
    const endY = sB.y;
    // Densify long straight spans so deck profiling sees mid-span rivers, ridges and grades.
    const dense: Vec3[] = [];
    for (let i = 0; i < raw.length - 1; i++) {
      const a = raw[i];
      const b = raw[i + 1];
      const run = dist2D(a, b);
      const steps = Math.max(1, Math.min(96, Math.ceil(run / 10)));
      for (let k = 0; k < steps; k++) {
        const f = k / steps;
        dense.push({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f });
      }
    }
    dense.push({ ...raw[raw.length - 1] });
    const profile = computeDeckProfile(this.terrain, def, elevation, dense, startY, endY, sA.kind !== 'free', sB.kind !== 'free', this.gradeLimit);
    for (const e of profile.errors) this.errors.push(e);
    for (const w of profile.warnings) if (!this.warnings.some((x) => x.code === w.code)) this.warnings.push(w);
    if (profile.errors.length) return [];

    let pts = profile.points;
    const total = polylineLengths(pts);
    const totalLen = total[total.length - 1];
    if (totalLen < (opts?.allowShort ? 3.5 : def.minLength)) {
      this.errors.push({ code: 'too_short', message: `Segment too short (${totalLen.toFixed(1)}m). Minimum is ${opts?.allowShort ? 4 : def.minLength}m.`, x: p1.x, z: p1.z });
      return [];
    }

    // Check corridor vs. buildings/props before splitting graph.
    if (checker) {
      const issue = checker(pts, def.width);
      if (issue) {
        this.errors.push(issue);
        return [];
      }
    }

    // Collect same-level crossings & overlap/clearance failures against existing + newly built edges.
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    for (const p of pts) {
      minX = Math.min(minX, p.x);
      maxX = Math.max(maxX, p.x);
      minZ = Math.min(minZ, p.z);
      maxZ = Math.max(maxZ, p.z);
    }
    const pad = def.width + 30;
    const candidates = this.allCandidateEdges(minX - pad, minZ - pad, maxX + pad, maxZ + pad);
    interface Cut {
      s: number;
      x: number;
      y: number;
      z: number;
      otherEdgeId: Id;
      otherS: number;
    }
    const cuts: Cut[] = [];
    const newCum = polylineLengths(pts);

    for (const other of candidates) {
      const oDef = ROAD_DEFS[other.roadClass];
      const minSep = (def.width + oDef.width) * 0.42;
      const clearZone = Math.max(11, (def.width + oDef.width) * 0.58);
      const junctionCuts: number[] = [];
      let overlapSamples = 0;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        for (let j = 0; j < other.points.length - 1; j++) {
          const c = other.points[j];
          const d = other.points[j + 1];
          const hit = segmentIntersection(a, b, c, d);
          if (hit) {
            const ny = a.y + (b.y - a.y) * hit.t;
            const oy = c.y + (d.y - c.y) * hit.u;
            const dy = Math.abs(ny - oy);
            const ns = newCum[i] + (newCum[i + 1] - newCum[i]) * hit.t;
            const os = other.cum[j] + (other.cum[j + 1] - other.cum[j]) * hit.u;
            const nearNewEnd = ns < 8 || ns > totalLen - 8;
            const nearOtherEnd = os < 8 || os > other.length - 8;
            if (dy < MIN_VERTICAL_CLEARANCE) {
              junctionCuts.push(ns);
              if ((def.highwayOnly && !oDef.highwayOnly && other.roadClass !== 'ramp') || (oDef.highwayOnly && !def.highwayOnly && roadClass !== 'ramp')) {
                this.errors.push({
                  code: 'highway_at_grade',
                  message: 'Highways cannot form at-grade junctions with city streets. Elevate for an overpass (≥5.2m clearance) or connect with a Highway Ramp.',
                  x: hit.x,
                  z: hit.z,
                });
                return [];
              }
              if ((def.id === 'ped_path' || def.id === 'cycle_path') && oDef.highwayOnly) {
                this.errors.push({ code: 'path_highway', message: 'Paths cannot cross a highway at grade; use an elevated bridge.', x: hit.x, z: hit.z });
                return [];
              }
              if (nearNewEnd && nearOtherEnd) continue; // shared endpoint handled by anchor merge
              if (dy < 2.5 || (def.highwayOnly || oDef.highwayOnly ? dy < MIN_VERTICAL_CLEARANCE : false)) {
                cuts.push({ s: ns, x: hit.x, y: (ny + oy) * 0.5, z: hit.z, otherEdgeId: other.id, otherS: os });
              } else if (dy < MIN_VERTICAL_CLEARANCE) {
                this.errors.push({
                  code: 'insufficient_clearance',
                  message: `Vertical clearance ${dy.toFixed(1)}m is below ${MIN_VERTICAL_CLEARANCE}m at crossing. Use ground junction or full +6m elevation.`,
                  x: hit.x,
                  z: hit.z,
                });
                return [];
              }
            } else {
              // True grade-separated crossing: record warning if tight but legal.
              if (dy < MIN_VERTICAL_CLEARANCE + 0.8 && !this.warnings.some((w) => w.code === 'tight_clearance')) {
                this.warnings.push({ code: 'tight_clearance', message: `Grade-separated crossing with ${dy.toFixed(1)}m clearance.` });
              }
            }
          }
        }
      }
      // Overlap detection (after junction cuts are known so legal junction throats are excluded).
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const ms = (newCum[i] + newCum[i + 1]) * 0.5;
        if (ms < clearZone * 0.75 || ms > totalLen - clearZone * 0.75) continue;
        if (junctionCuts.some((cs) => Math.abs(ms - cs) < clearZone)) continue;
        const mid: Vec2 = { x: (a.x + b.x) * 0.5, z: (a.z + b.z) * 0.5 };
        const midY = (a.y + b.y) * 0.5;
        const pr = projectOnPolyline(mid, other.points, other.cum);
        if (pr.s < clearZone * 0.75 || pr.s > other.length - clearZone * 0.75) continue;
        if (pr.dist < minSep && Math.abs(pr.point.y - midY) < 2.5) overlapSamples++;
      }
      if (overlapSamples >= 2 && !opts?.roundaboutId) {
        this.errors.push({
          code: 'road_overlap',
          message: `Overlaps an existing ${oDef.name}. Use Upgrade to widen it, or Parallel/offset farther apart.`,
          x: (p0.x + p1.x) * 0.5,
          z: (p0.z + p1.z) * 0.5,
        });
        return [];
      }
    }

    // Sort cuts along new segment; merge cuts within junction spacing.
    cuts.sort((a, b) => a.s - b.s);
    const mergedCuts: Cut[] = [];
    for (const c of cuts) {
      const last = mergedCuts[mergedCuts.length - 1];
      if (last && Math.abs(c.s - last.s) < Math.max(6, def.width * 0.5)) {
        // Keep earliest cut; the second crossing edge will split near the same node and merge into it.
        continue;
      }
      if (c.s < 4 || c.s > totalLen - 4) continue;
      mergedCuts.push(c);
    }

    // Split crossed edges at their projected positions (or merge into nearby node).
    interface PieceNode {
      s: number;
      nodeId?: Id;
      snap?: SnapTarget;
      x: number;
      y: number;
      z: number;
    }
    const stations: PieceNode[] = [{ s: 0, snap: sA, x: pts[0].x, y: pts[0].y, z: pts[0].z }];
    for (const c of mergedCuts) {
      const other = this.getEdge(c.otherEdgeId);
      let nodeId: Id | undefined;
      if (other) {
        if (c.otherS <= 3.5) nodeId = other.a;
        else if (c.otherS >= other.length - 3.5) nodeId = other.b;
        else {
          const res = this.splitEdgeAt(other.id, c.otherS);
          if (res) {
            nodeId = res.nodeId;
          } else {
            const pr = samplePolyline(other.points, other.cum, c.otherS).point;
            nodeId = this.findOrCreateNode(pr.x, pr.y, pr.z, undefined, Math.max(4, def.width * 0.45));
          }
        }
      }
      if (nodeId !== undefined) {
        const nd = this.getNode(nodeId)!;
        stations.push({ s: c.s, nodeId, x: nd.x, y: nd.y, z: nd.z });
      } else {
        stations.push({ s: c.s, x: c.x, y: c.y, z: c.z });
      }
    }
    stations.push({ s: totalLen, snap: sB, x: pts[pts.length - 1].x, y: pts[pts.length - 1].y, z: pts[pts.length - 1].z });

    const outIds: Id[] = [];
    for (let k = 0; k < stations.length - 1; k++) {
      const st0 = stations[k];
      const st1 = stations[k + 1];
      if (st1.s - st0.s < 2) continue;
      const sub = slicePolyline(pts, newCum, st0.s, st1.s);
      sub[0] = { x: st0.x, y: st0.y, z: st0.z };
      sub[sub.length - 1] = { x: st1.x, y: st1.y, z: st1.z };
      const cum = polylineLengths(sub);
      const len = cum[cum.length - 1];
      if (len < 2.5) continue;

      const snapA: SnapTarget | undefined = st0.snap?.kind === 'free' ? { kind: 'free', x: st0.x, y: st0.y, z: st0.z } : st0.snap;
      const snapB: SnapTarget | undefined = st1.snap?.kind === 'free' ? { kind: 'free', x: st1.x, y: st1.y, z: st1.z } : st1.snap;
      const aId = st0.nodeId ?? (snapA ? this.resolveAnchor(snapA, Math.max(5, def.width * 0.45)) : this.findOrCreateNode(st0.x, st0.y, st0.z));
      const bId = st1.nodeId ?? (snapB ? this.resolveAnchor(snapB, Math.max(5, def.width * 0.45)) : this.findOrCreateNode(st1.x, st1.y, st1.z));
      if (aId === bId) continue;

      const na = this.getNode(aId)!;
      const nb = this.getNode(bId)!;
      // Newly created free endpoints adopt the water/terrain-profiled deck height.
      if (!this.graph.nodes.has(aId) && Math.abs(na.y - sub[0].y) > 1e-3) {
        const fixed = cloneNode(na);
        fixed.y = sub[0].y;
        this.putNode(fixed);
        na.y = fixed.y;
      }
      if (!this.graph.nodes.has(bId) && Math.abs(nb.y - sub[sub.length - 1].y) > 1e-3) {
        const fixed = cloneNode(nb);
        fixed.y = sub[sub.length - 1].y;
        this.putNode(fixed);
        nb.y = fixed.y;
      }
      sub[0].y = na.y;
      sub[sub.length - 1].y = nb.y;

      // Recompute spans on the sub-piece.
      const subProfile = computeDeckProfile(this.terrain, def, elevation, sub, na.y, nb.y, true, true, this.gradeLimit);
      if (subProfile.maxGrade > (this.gradeLimit ?? def.maxGrade) + 0.015 && stations.length === 2) {
        this.errors.push({ code: 'grade_too_steep', message: `Junction slope ${(subProfile.maxGrade * 100).toFixed(1)}% exceeds ${((this.gradeLimit ?? def.maxGrade) * 100).toFixed(0)}% limit.` });
        return [];
      }

      const id = this.nextId();
      const addons: RoadAddons = { ...defaultAddons(def), ...(addonsOverride ?? {}) };
      const rules: RoadRules = { ...defaultRules(def), ...(rulesOverride ?? {}) };
      const subCum = polylineLengths(subProfile.points);
      const length = subCum[subCum.length - 1];
      const edge: RoadEdge = {
        id,
        a: aId,
        b: bId,
        roadClass,
        points: subProfile.points,
        cum: subCum,
        length,
        elevation,
        spans: subProfile.spans,
        addons,
        rules,
        builtTick: this.tick,
        costCents: 0,
        condition: 100,
        blockages: [],
        congestion: 0,
        avgSpeedKmh: rules.speedKmh,
        vehicleCount: 0,
        districtId: 0,
        version: 1,
        roundaboutId: opts?.roundaboutId,
      };
      edge.costCents = edgeCostCents(edge);

      const ca = cloneNode(na);
      if (!ca.edges.includes(id)) ca.edges.push(id);
      const cb = cloneNode(nb);
      if (!cb.edges.includes(id)) cb.edges.push(id);
      if (opts?.control) {
        ca.control = opts.control;
        cb.control = opts.control;
        if (opts.control === 'roundabout') {
          ca.roundabout = true;
          cb.roundabout = true;
        }
      }
      this.putNode(ca);
      this.putNode(cb);
      this.putEdge(edge);
      this.localSpatial.add(id);
      this.createdEdgeIds.push(id);
      outIds.push(id);
      this.costCents += edge.costCents;
    }

    return outIds;
  }

  /** Finalize junction controls & validate highway-street ramp connectivity. */
  finalize(label: string): { ok: boolean; costCents: number; refundCents: number; errors: ValidationIssue[]; warnings: ValidationIssue[]; patch: RoadGraphPatch | null; previewEdges: RoadEdge[]; previewNodes: RoadNode[] } {
    if (this.errors.length > 0) {
      return { ok: false, costCents: this.costCents, refundCents: this.refundCents, errors: dedupeIssues(this.errors), warnings: this.warnings, patch: null, previewEdges: [], previewNodes: [] };
    }

    for (const t of this.touchedNodes.values()) {
      const n = t.after;
      const incident = n.edges
        .map((id) => this.getEdge(id))
        .filter((e): e is RoadEdge => !!e && (e.a === n.id || e.b === n.id));
      n.edges = incident.map((e) => e.id);
      if (incident.length === 0 && t.before) {
        // Will be recorded as deleted node.
        continue;
      }
      const hasHighway = incident.some((e) => ROAD_DEFS[e.roadClass].highwayOnly);
      if (hasHighway && incident.length > 0) {
        for (const e of incident) {
          const d = ROAD_DEFS[e.roadClass];
          if (!d.highwayOnly && e.roadClass !== 'ramp' && !n.roundabout) {
            this.errors.push({
              code: 'highway_needs_ramp',
              message: 'Highways may only meet city streets through a Highway Ramp (or grade-separated overpass).',
              x: n.x,
              z: n.z,
            });
            break;
          }
        }
      }
      if (!n.roundabout && n.control !== 'custom' && n.control !== 'stop') {
        const auto = defaultControlFor(incident);
        if (incident.length >= 3) n.control = auto;
        else if (incident.length <= 2) n.control = 'priority';
      }
    }

    if (this.errors.length > 0) {
      return { ok: false, costCents: this.costCents, refundCents: this.refundCents, errors: dedupeIssues(this.errors), warnings: this.warnings, patch: null, previewEdges: [], previewNodes: [] };
    }

    const patch: RoadGraphPatch = {
      label,
      upsertNodesBefore: [],
      upsertNodesAfter: [],
      createdNodes: [],
      deletedNodes: [],
      upsertEdgesBefore: [],
      upsertEdgesAfter: [],
      createdEdges: [],
      deletedEdges: [],
      splits: this.splits.slice(),
      costCents: this.costCents,
      refundCents: this.refundCents,
    };

    const previewNodes: RoadNode[] = [];
    for (const t of this.touchedNodes.values()) {
      previewNodes.push(cloneNode(t.after));
      if (t.before && t.after.edges.length === 0) {
        patch.upsertNodesBefore.push(t.before);
        patch.deletedNodes.push(cloneNode(t.after));
      } else if (t.before) {
        patch.upsertNodesBefore.push(t.before);
        patch.upsertNodesAfter.push(cloneNode(t.after));
      } else {
        patch.createdNodes.push(cloneNode(t.after));
      }
    }

    const previewEdges: RoadEdge[] = [];
    for (const t of this.touchedEdges.values()) {
      if (t.after) previewEdges.push(cloneEdge(t.after));
      if (t.before && t.after) {
        patch.upsertEdgesBefore.push(t.before);
        patch.upsertEdgesAfter.push(cloneEdge(t.after));
      } else if (t.before && !t.after) {
        patch.deletedEdges.push(t.before);
      } else if (!t.before && t.after) {
        patch.createdEdges.push(cloneEdge(t.after));
      }
    }

    return {
      ok: true,
      costCents: this.costCents,
      refundCents: this.refundCents,
      errors: [],
      warnings: this.warnings,
      patch,
      previewEdges,
      previewNodes,
    };
  }
}

export function slicePolyline(pts: readonly Vec3[], cum: readonly number[], s0: number, s1: number): Vec3[] {
  const total = cum[cum.length - 1];
  const a = clamp(s0, 0, total);
  const b = clamp(s1, a, total);
  const p0 = samplePolyline(pts, cum, a).point;
  const p1 = samplePolyline(pts, cum, b).point;
  const out: Vec3[] = [p0];
  for (let i = 0; i < pts.length; i++) {
    if (cum[i] > a + 0.2 && cum[i] < b - 0.2) out.push({ ...pts[i] });
  }
  out.push(p1);
  return out.length >= 2 ? out : [p0, p1];
}

export function dedupeIssues(list: ValidationIssue[]): ValidationIssue[] {
  const seen = new Set<string>();
  const out: ValidationIssue[] = [];
  for (const i of list) {
    const key = `${i.code}:${Math.round(i.x ?? 0)}:${Math.round(i.z ?? 0)}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(i);
    }
  }
  return out;
}

export function applyRoadPatch(g: RoadGraph, patch: RoadGraphPatch, forward: boolean): void {
  if (forward) {
    for (const e of patch.deletedEdges) removeEdgeRaw(g, e.id);
    for (const n of patch.deletedNodes) {
      if (g.nodes.delete(n.id)) g._dirtyNodes.add(n.id);
    }
    for (const e of patch.upsertEdgesAfter) putEdgeRaw(g, e);
    for (const e of patch.createdEdges) putEdgeRaw(g, e);
    for (const n of patch.upsertNodesAfter) putNodeRaw(g, n);
    for (const n of patch.createdNodes) putNodeRaw(g, n);
  } else {
    for (const e of patch.createdEdges) removeEdgeRaw(g, e.id);
    for (const n of patch.createdNodes) {
      if (g.nodes.delete(n.id)) g._dirtyNodes.add(n.id);
    }
    for (const e of patch.deletedEdges) putEdgeRaw(g, e);
    for (const n of patch.deletedNodes) putNodeRaw(g, n);
    for (const e of patch.upsertEdgesBefore) putEdgeRaw(g, e);
    for (const n of patch.upsertNodesBefore) putNodeRaw(g, n);
    for (const id of patch.createdEdges.map((e) => e.id)) g._removedEdges.delete(id);
  }
  touchTopology(g);
}

function putEdgeRaw(g: RoadGraph, e: RoadEdge): void {
  const prev = g.edges.get(e.id);
  if (prev) unindexEdge(g, prev);
  const copy = cloneEdge(e);
  g.edges.set(e.id, copy);
  indexEdge(g, copy);
  g._dirtyEdges.add(e.id);
}

function removeEdgeRaw(g: RoadGraph, id: Id): void {
  const prev = g.edges.get(id);
  if (!prev) return;
  unindexEdge(g, prev);
  g.edges.delete(id);
  g._dirtyEdges.delete(id);
  g._removedEdges.add(id);
}

function putNodeRaw(g: RoadGraph, n: RoadNode): void {
  g.nodes.set(n.id, cloneNode(n));
  g._dirtyNodes.add(n.id);
}

/** Map an arc position on an original edge after applying a split patch. */
export function remapEdgePosition(g: RoadGraph, originalEdgeId: Id, originalS: number): { edgeId: Id; s: number } | null {
  let best: { edgeId: Id; s: number; span: number } | null = null;
  for (const e of g.edges.values()) {
    if (e.id === originalEdgeId && !e.origin) {
      return { edgeId: e.id, s: clamp(originalS, 0, e.length) };
    }
    const o = e.origin;
    if (o && o.edgeId === originalEdgeId && originalS >= o.s0 - 0.05 && originalS <= o.s1 + 0.05) {
      const scale = e.length / Math.max(0.001, o.s1 - o.s0);
      const local = clamp((originalS - o.s0) * scale, 0, e.length);
      const span = o.s1 - o.s0;
      if (!best || span < best.span) best = { edgeId: e.id, s: local, span };
    }
  }
  return best ? { edgeId: best.edgeId, s: best.s } : null;
}

export function makeSingleEdgePatch(g: RoadGraph, before: RoadEdge | null, after: RoadEdge | null, label: string, costCents = 0, refundCents = 0): RoadGraphPatch {
  return {
    label,
    upsertNodesBefore: [],
    upsertNodesAfter: [],
    createdNodes: [],
    deletedNodes: [],
    upsertEdgesBefore: before && after ? [cloneEdge(before)] : [],
    upsertEdgesAfter: before && after ? [cloneEdge(after)] : [],
    createdEdges: !before && after ? [cloneEdge(after)] : [],
    deletedEdges: before && !after ? [cloneEdge(before)] : [],
    splits: [],
    costCents,
    refundCents,
  };
}

export function combineRoadPatches(label: string, patches: RoadGraphPatch[]): RoadGraphPatch {
  const out: RoadGraphPatch = {
    label,
    upsertNodesBefore: [],
    upsertNodesAfter: [],
    createdNodes: [],
    deletedNodes: [],
    upsertEdgesBefore: [],
    upsertEdgesAfter: [],
    createdEdges: [],
    deletedEdges: [],
    splits: [],
    costCents: 0,
    refundCents: 0,
  };
  for (const p of patches) {
    out.upsertNodesBefore.push(...p.upsertNodesBefore);
    out.upsertNodesAfter.push(...p.upsertNodesAfter);
    out.createdNodes.push(...p.createdNodes);
    out.deletedNodes.push(...p.deletedNodes);
    out.upsertEdgesBefore.push(...p.upsertEdgesBefore);
    out.upsertEdgesAfter.push(...p.upsertEdgesAfter);
    out.createdEdges.push(...p.createdEdges);
    out.deletedEdges.push(...p.deletedEdges);
    out.splits.push(...p.splits);
    out.costCents += p.costCents;
    out.refundCents += p.refundCents;
  }
  return out;
}

export function buildDemolishPatch(g: RoadGraph, edgeIds: readonly Id[], tick: number): { ok: boolean; errors: ValidationIssue[]; patch: RoadGraphPatch | null; refundCents: number } {
  const errors: ValidationIssue[] = [];
  const ids = Array.from(new Set(edgeIds)).filter((id) => g.edges.has(id));
  if (ids.length === 0) return { ok: false, errors: [{ code: 'no_road', message: 'No road segments selected.' }], patch: null, refundCents: 0 };

  const patch: RoadGraphPatch = {
    label: `Demolish ${ids.length} road segment${ids.length > 1 ? 's' : ''}`,
    upsertNodesBefore: [],
    upsertNodesAfter: [],
    createdNodes: [],
    deletedNodes: [],
    upsertEdgesBefore: [],
    upsertEdgesAfter: [],
    createdEdges: [],
    deletedEdges: [],
    splits: [],
    costCents: 0,
    refundCents: 0,
  };
  const removing = new Set(ids);
  const affectedNodes = new Set<Id>();
  for (const id of ids) {
    const e = g.edges.get(id)!;
    patch.deletedEdges.push(cloneEdge(e));
    const age = Math.max(0, tick - e.builtTick);
    const rate = age <= 60 ? 1 : 0.25;
    patch.refundCents += Math.round(e.costCents * rate * (e.condition / 100));
    affectedNodes.add(e.a);
    affectedNodes.add(e.b);
  }
  for (const nid of Array.from(affectedNodes).sort((a, b) => a - b)) {
    const n = g.nodes.get(nid);
    if (!n) continue;
    const before = cloneNode(n);
    const after = cloneNode(n);
    after.edges = after.edges.filter((id) => !removing.has(id));
    after.bannedTurns = after.bannedTurns.filter((t) => !removing.has(t.fromEdge) && !removing.has(t.toEdge));
    if (after.edges.length === 0) {
      patch.deletedNodes.push(after);
    } else {
      if (after.edges.length < 3 && after.control !== 'custom') after.control = 'priority';
      patch.upsertNodesAfter.push(after);
    }
    patch.upsertNodesBefore.push(before);
  }
  return { ok: true, errors, patch, refundCents: patch.refundCents };
}

export function buildUpgradePatch(
  g: RoadGraph,
  t: TerrainState,
  edgeIds: readonly Id[],
  targetClass: RoadClassId,
  addons: Partial<RoadAddons>,
  checker?: CorridorChecker,
  replacement = false,
  tick = 0,
): { ok: boolean; costCents: number; errors: ValidationIssue[]; warnings: ValidationIssue[]; patch: RoadGraphPatch | null } {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const def = ROAD_DEFS[targetClass];
  const ids = Array.from(new Set(edgeIds)).filter((id) => g.edges.has(id));
  if (!ids.length) return { ok: false, costCents: 0, errors: [{ code: 'no_road', message: 'Select at least one road segment to upgrade.' }], warnings, patch: null };

  const patch: RoadGraphPatch = {
    label: `${replacement ? 'Replace' : 'Upgrade'} ${ids.length} segment${ids.length > 1 ? 's' : ''} with ${def.name}`,
    upsertNodesBefore: [],
    upsertNodesAfter: [],
    createdNodes: [],
    deletedNodes: [],
    upsertEdgesBefore: [],
    upsertEdgesAfter: [],
    createdEdges: [],
    deletedEdges: [],
    splits: [],
    costCents: 0,
    refundCents: 0,
  };
  const touchedNodes = new Map<Id, { before: RoadNode; after: RoadNode }>();

  for (const id of ids) {
    const before = g.edges.get(id)!;
    const oldDef = ROAD_DEFS[before.roadClass];
    const after = cloneEdge(before);
    after.roadClass = targetClass;
    after.addons = { ...defaultAddons(def), ...before.addons, ...addons };
    after.rules = { ...defaultRules(def), speedKmh: Math.min(before.rules.speedKmh, def.speedKmh) };
    if (before.rules.speedKmh === oldDef.speedKmh) after.rules.speedKmh = def.speedKmh;
    after.rules.busPriority = before.rules.busPriority;
    after.rules.noTrucks = before.rules.noTrucks && !def.highwayOnly;
    after.rules.noRight = before.rules.noRight;
    after.rules.noPrivateCars = before.rules.noPrivateCars && !def.highwayOnly;
    after.version++;
    after.avgSpeedKmh = after.rules.speedKmh;

    if (def.width > oldDef.width + 0.5 || def.highwayOnly !== oldDef.highwayOnly) {
      const prof = computeDeckProfile(t, def, after.elevation, after.points, after.points[0].y, after.points[after.points.length - 1].y, true, true);
      if (prof.errors.length) {
        errors.push(...prof.errors);
        continue;
      }
      after.spans = prof.spans;
    }
    if (checker && def.width > oldDef.width + 0.5) {
      const issue = checker(after.points, def.width);
      if (issue) {
        errors.push({ ...issue, message: `Cannot widen to ${def.name}: ${issue.message}` });
        continue;
      }
    }

    for (const nid of [after.a, after.b]) {
      const n = g.nodes.get(nid);
      if (!n) continue;
      if (!touchedNodes.has(nid)) touchedNodes.set(nid, { before: cloneNode(n), after: cloneNode(n) });
      const entry = touchedNodes.get(nid)!;
      const incidentClasses = entry.after.edges.map((eid) => (eid === id ? targetClass : g.edges.get(eid)?.roadClass)).filter(Boolean) as RoadClassId[];
      const hasHw = incidentClasses.some((c) => ROAD_DEFS[c].highwayOnly);
      if (hasHw && incidentClasses.some((c) => !ROAD_DEFS[c].highwayOnly && c !== 'ramp') && !entry.after.roundabout) {
        errors.push({ code: 'highway_needs_ramp', message: 'Upgrade would create an at-grade highway/street junction; use a ramp.', x: n.x, z: n.z });
      }
      if (incidentClasses.length >= 3 && !entry.after.roundabout && entry.after.control !== 'custom' && entry.after.control !== 'stop') {
        entry.after.control = defaultControlFor(incidentClasses.map((c) => ({ roadClass: c }) as RoadEdge));
      }
    }

    const newCost = edgeCostCents(after);
    const creditRate = replacement ? (tick - before.builtTick <= 60 ? 0.85 : 0.25) : 0.55;
    const credit = Math.round(before.costCents * creditRate);
    const delta = replacement ? newCost : Math.max(0, newCost - credit);
    after.costCents = newCost;
    if (replacement) {
      patch.costCents += newCost;
      patch.refundCents += credit;
      after.builtTick = tick;
      after.condition = 100;
    } else patch.costCents += targetClass === before.roadClass ? Math.max(0, newCost - before.costCents) : delta;
    if (targetClass === before.roadClass && delta === 0 && newCost <= before.costCents) {
      // Removing paid add-ons refunds 40% of the add-on price difference.
      patch.refundCents += Math.round(Math.max(0, before.costCents - newCost) * 0.4);
    }
    patch.upsertEdgesBefore.push(cloneEdge(before));
    patch.upsertEdgesAfter.push(after);
  }

  for (const { before, after } of touchedNodes.values()) {
    patch.upsertNodesBefore.push(before);
    patch.upsertNodesAfter.push(after);
  }

  return { ok: errors.length === 0, costCents: patch.costCents, errors: dedupeIssues(errors), warnings, patch: errors.length ? null : patch };
}

export function setJunctionConfig(
  g: RoadGraph,
  nodeId: Id,
  cfg: { control?: JunctionControl; crosswalks?: boolean; bannedTurns?: TurnBan[] },
): RoadGraphPatch | null {
  const n = g.nodes.get(nodeId);
  if (!n) return null;
  const before = cloneNode(n);
  const after = cloneNode(n);
  if (cfg.control) {
    after.control = cfg.control;
    after.roundabout = cfg.control === 'roundabout';
  }
  if (cfg.crosswalks !== undefined) after.crosswalks = cfg.crosswalks;
  if (cfg.bannedTurns) {
    const valid = new Set(after.edges);
    after.bannedTurns = cfg.bannedTurns.filter((t) => valid.has(t.fromEdge) && valid.has(t.toEdge) && t.fromEdge !== t.toEdge);
  }
  return {
    label: `Junction #${nodeId} settings`,
    upsertNodesBefore: [before],
    upsertNodesAfter: [after],
    createdNodes: [],
    deletedNodes: [],
    upsertEdgesBefore: [],
    upsertEdgesAfter: [],
    createdEdges: [],
    deletedEdges: [],
    splits: [],
    costCents: cfg.control === 'signals' && before.control !== 'signals' ? 250000 : cfg.control === 'roundabout' && before.control !== 'roundabout' ? 400000 : 0,
    refundCents: 0,
  };
}

export function setEdgesRules(g: RoadGraph, edgeIds: readonly Id[], rules: Partial<RoadRules>, addons?: Partial<RoadAddons>): RoadGraphPatch | null {
  const patch: RoadGraphPatch = {
    label: 'Road rules & features',
    upsertNodesBefore: [],
    upsertNodesAfter: [],
    createdNodes: [],
    deletedNodes: [],
    upsertEdgesBefore: [],
    upsertEdgesAfter: [],
    createdEdges: [],
    deletedEdges: [],
    splits: [],
    costCents: 0,
    refundCents: 0,
  };
  for (const id of Array.from(new Set(edgeIds)).sort((a, b) => a - b)) {
    const e = g.edges.get(id);
    if (!e) continue;
    const def = ROAD_DEFS[e.roadClass];
    const before = cloneEdge(e);
    const after = cloneEdge(e);
    after.rules = { ...after.rules, ...rules };
    after.rules.speedKmh = clamp(Math.round(after.rules.speedKmh / 5) * 5, def.id === 'ped_path' ? 5 : 20, def.speedKmh);
    if (addons) after.addons = { ...after.addons, ...addons };
    after.version++;
    const newCost = edgeCostCents(after);
    if (newCost > before.costCents) patch.costCents += newCost - before.costCents;
    else patch.refundCents += Math.round((before.costCents - newCost) * 0.4);
    after.costCents = Math.max(newCost, before.costCents);
    patch.upsertEdgesBefore.push(before);
    patch.upsertEdgesAfter.push(after);
  }
  return patch.upsertEdgesAfter.length ? patch : null;
}

export function adjustEdgesElevation(
  g: RoadGraph,
  t: TerrainState,
  edgeIds: readonly Id[],
  target: ElevationLevel,
): { ok: boolean; costCents: number; errors: ValidationIssue[]; patch: RoadGraphPatch | null } {
  const errors: ValidationIssue[] = [];
  const ids = Array.from(new Set(edgeIds)).filter((id) => g.edges.has(id));
  if (!ids.length) return { ok: false, costCents: 0, errors: [{ code: 'no_road', message: 'Select road segments to adjust elevation.' }], patch: null };
  const selecting = new Set(ids);
  const patch: RoadGraphPatch = {
    label: `Set elevation ${target >= 0 ? '+' : ''}${ELEVATION_HEIGHT[target]}m`,
    upsertNodesBefore: [],
    upsertNodesAfter: [],
    createdNodes: [],
    deletedNodes: [],
    upsertEdgesBefore: [],
    upsertEdgesAfter: [],
    createdEdges: [],
    deletedEdges: [],
    splits: [],
    costCents: 0,
    refundCents: 0,
  };
  const nodeDelta = new Map<Id, number>();

  for (const id of ids) {
    const before = g.edges.get(id)!;
    const def = ROAD_DEFS[before.roadClass];
    const after = cloneEdge(before);
    after.elevation = target;
    const raw = after.points.map((p) => ({ ...p }));
    const sy = deckTargetHeight(t, raw[0].x, raw[0].z, target);
    const ey = deckTargetHeight(t, raw[raw.length - 1].x, raw[raw.length - 1].z, target);
    const prof = computeDeckProfile(t, def, target, raw, sy, ey, false, false);
    if (prof.errors.length) {
      errors.push(...prof.errors);
      continue;
    }
    after.points = prof.points;
    after.cum = polylineLengths(after.points);
    after.length = after.cum[after.cum.length - 1];
    after.spans = prof.spans;
    after.version++;
    const newCost = edgeCostCents(after);
    patch.costCents += Math.max(0, newCost - Math.round(before.costCents * 0.7));
    after.costCents = Math.max(newCost, before.costCents);
    patch.upsertEdgesBefore.push(before);
    patch.upsertEdgesAfter.push(after);
    for (const [nid, py] of [
      [after.a, after.points[0].y],
      [after.b, after.points[after.points.length - 1].y],
    ] as const) {
      const prev = nodeDelta.get(nid);
      if (prev === undefined || Math.abs(py - (g.nodes.get(nid)?.y ?? py)) > Math.abs(prev)) nodeDelta.set(nid, py - (g.nodes.get(nid)?.y ?? py));
    }
  }

  for (const [nid, dy] of Array.from(nodeDelta.entries()).sort((a, b) => a[0] - b[0])) {
    const n = g.nodes.get(nid);
    if (!n) continue;
    // Attached unselected edges must tolerate the shifted node within grade limits.
    for (const eid of n.edges) {
      if (selecting.has(eid)) continue;
      const e = g.edges.get(eid);
      if (!e) continue;
      const otherDef = ROAD_DEFS[e.roadClass];
      const allowed = otherDef.maxGrade * e.length;
      if (Math.abs(dy) > allowed + 0.5) {
        errors.push({
          code: 'attached_grade',
          message: `Cannot shift junction #${nid} by ${Math.abs(dy).toFixed(1)}m: connected ${otherDef.name} would exceed its ${(otherDef.maxGrade * 100).toFixed(0)}% slope limit. Select a longer approach.`,
          x: n.x,
          z: n.z,
        });
      }
    }
    const before = cloneNode(n);
    const after = cloneNode(n);
    after.y += dy;
    patch.upsertNodesBefore.push(before);
    patch.upsertNodesAfter.push(after);
  }

  return { ok: errors.length === 0, costCents: patch.costCents, errors: dedupeIssues(errors), patch: errors.length ? null : patch };
}

export function updateEdgeEnvironmentBlocks(g: RoadGraph, t: TerrainState, tick: number): boolean {
  let changed = false;
  for (const e of g.edges.values()) {
    const beforeCount = e.blockages.length;
    e.blockages = e.blockages.filter((b) => b.untilTick > tick);
    if (e.blockages.length !== beforeCount) {
      e.version++;
      g._dirtyEdges.add(e.id);
      changed = true;
    }
    // Flooded low bridge/causeway decks become temporarily impassable to normal traffic.
    if (t.floodOffset > 0.45 && e.elevation === 0) {
      const mid = samplePolyline(e.points, e.cum, e.length * 0.5).point;
      const ci = worldToCellX(mid.x);
      const cz = worldToCellZ(mid.z);
      const idx = cellIndex(ci, cz);
      const depth = waterDepthAtCell(t, idx);
      const surf = effectiveWaterSurfaceAt(t, idx);
      const hasFlood = e.blockages.some((b) => b.reason === 'flood');
      if (depth > 0.65 && surf > mid.y + 0.25 && !hasFlood) {
        const def = ROAD_DEFS[e.roadClass];
        if (!def.highwayOnly || depth > 0.9) {
          e.blockages.push({ id: -e.id, dir: 0, lane: 0, s0: 0, s1: e.length, untilTick: tick + 80, reason: 'flood' });
          e.version++;
          g._dirtyEdges.add(e.id);
          changed = true;
        }
      }
    }
  }
  if (changed) g.version++;
  return changed;
}

export function drainRoadDirty(g: RoadGraph): { edges: Id[]; removed: Id[]; nodes: Id[] } {
  const edges = Array.from(g._dirtyEdges);
  const removed = Array.from(g._removedEdges);
  const nodes = Array.from(g._dirtyNodes);
  g._dirtyEdges.clear();
  g._removedEdges.clear();
  g._dirtyNodes.clear();
  return { edges, removed, nodes };
}

export function serializeRoadGraph(g: RoadGraph): unknown {
  return {
    version: g.version,
    topologyVersion: g.topologyVersion,
    nodes: Array.from(g.nodes.values()).sort((a, b) => a.id - b.id),
    edges: Array.from(g.edges.values()).sort((a, b) => a.id - b.id),
  };
}

export function deserializeRoadGraph(raw: any): RoadGraph {
  const g = createRoadGraph();
  g.version = raw?.version ?? 1;
  g.topologyVersion = raw?.topologyVersion ?? 1;
  for (const n of raw?.nodes ?? []) {
    const copy = cloneNode(n);
    g.nodes.set(copy.id, copy);
    g._dirtyNodes.add(copy.id);
  }
  for (const e of raw?.edges ?? []) {
    const rc = String(e?.roadClass) as RoadClassId;
    if (!Object.prototype.hasOwnProperty.call(ROAD_DEFS, rc) || !Array.isArray(e.points) || e.points.length < 2) continue;
    const def = ROAD_DEFS[rc];
    const copy = cloneEdge({ ...e, roadClass: rc, addons: { ...defaultAddons(def), ...(e.addons ?? {}) }, rules: { ...defaultRules(def), ...(e.rules ?? {}) } });
    copy.cum = polylineLengths(copy.points);
    copy.length = copy.cum[copy.cum.length - 1];
    g.edges.set(copy.id, copy);
    g._dirtyEdges.add(copy.id);
  }
  rebuildRoadSpatial(g);
  return g;
}

/** Integrity checks used by tests, crash recovery and save validation. */
export function validateRoadGraphIntegrity(g: RoadGraph): string[] {
  const problems: string[] = [];
  for (const e of g.edges.values()) {
    if (!g.nodes.has(e.a) || !g.nodes.has(e.b)) problems.push(`Edge ${e.id} references missing node`);
    if (e.a === e.b) problems.push(`Edge ${e.id} is a self-loop at node ${e.a}`);
    if (!(e.length > 0) || !Number.isFinite(e.length)) problems.push(`Edge ${e.id} has invalid length ${e.length}`);
    for (const p of e.points) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) problems.push(`Edge ${e.id} has non-finite vertex`);
    }
    for (const nid of [e.a, e.b]) {
      const n = g.nodes.get(nid);
      if (n && !n.edges.includes(e.id)) problems.push(`Node ${nid} missing incident edge ${e.id}`);
    }
  }
  for (const n of g.nodes.values()) {
    if (n.edges.length === 0) problems.push(`Orphan node ${n.id}`);
    for (const eid of n.edges) {
      const e = g.edges.get(eid);
      if (!e) problems.push(`Node ${n.id} references missing edge ${eid}`);
      else if (e.a !== n.id && e.b !== n.id) problems.push(`Node ${n.id} not endpoint of edge ${eid}`);
    }
  }
  return problems;
}

export function pointClearanceToEdge(p: Vec2, e: RoadEdge): { dist: number; y: number; s: number } {
  const pr = projectOnPolyline(p, e.points, e.cum);
  return { dist: pr.dist, y: pr.point.y, s: pr.s };
}

export function segmentNearNode(e: RoadEdge, nodeId: Id): boolean {
  return e.a === nodeId || e.b === nodeId;
}
