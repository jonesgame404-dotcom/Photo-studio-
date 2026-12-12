import {
  type ElevationLevel,
  type Id,
  type RoadClassId,
  type RoadToolMode,
  type ValidationIssue,
  type Vec2,
  type Vec3,
} from '../core/types';
import {
  clamp,
  dist2D,
  normalize2,
  polylineLengths,
  projectOnPolyline,
  sampleQuadBezier,
  simplifyPolyline,
} from '../core/math';
import { ROAD_DEFS } from '../config/catalog';
import type { TerrainState } from '../world/terrain';
import {
  RoadGraphBuilder,
  adjustEdgesElevation,
  buildDemolishPatch,
  buildUpgradePatch,
  dedupeIssues,
  findSnap,
  type CorridorChecker,
  type RoadAddons,
  type RoadEdge,
  type RoadGraph,
  type RoadGraphPatch,
  type RoadNode,
  type RoadRules,
  type SnapTarget,
} from './graph';

export interface RoadSnapFlags {
  snapNodes: boolean;
  snapEdges: boolean;
  angleSnap: boolean;
  gridSnap: boolean;
}

export const DEFAULT_SNAP_FLAGS: RoadSnapFlags = {
  snapNodes: true,
  snapEdges: true,
  angleSnap: true,
  gridSnap: false,
};

export interface RoadToolInput {
  mode: RoadToolMode;
  roadClass: RoadClassId;
  elevation: ElevationLevel;
  start?: Vec2;
  control?: Vec2;
  end?: Vec2;
  freeformPoints?: Vec2[];
  snap?: RoadSnapFlags;
  addons?: Partial<RoadAddons>;
  rules?: Partial<RoadRules>;
  gridRows?: number; // lines running along primary axis
  gridCols?: number; // cross lines
  parallelCount?: number; // 1..3 additional parallel roads
  parallelGap?: number; // clear gap between corridors (m)
  parallelSide?: 1 | -1 | 0; // right, left, or both
  roundaboutRadius?: number;
  arms?: Vec2[]; // approach endpoints around start (center)
  targetEdgeIds?: Id[];
  targetClass?: RoadClassId;
  targetElevation?: ElevationLevel;
  /** Player slope control in percent (4..20); clamped to the road's engineering ceiling. */
  maxGradePct?: number;
}

export interface RoadPlanResult {
  ok: boolean;
  costCents: number;
  refundCents: number;
  lengthMeters: number;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  patch: RoadGraphPatch | null;
  previewEdges: RoadEdge[];
  previewNodes: RoadNode[];
}

function fail(errors: ValidationIssue[], warnings: ValidationIssue[] = []): RoadPlanResult {
  return { ok: false, costCents: 0, refundCents: 0, lengthMeters: 0, errors: dedupeIssues(errors), warnings, patch: null, previewEdges: [], previewNodes: [] };
}

function incidentReferenceAngle(g: RoadGraph, snap: SnapTarget): number | undefined {
  let nodeId: Id | undefined;
  if (snap.kind === 'node') nodeId = snap.nodeId;
  const n = nodeId !== undefined ? g.nodes.get(nodeId) : undefined;
  if (n && n.edges.length > 0) {
    const e = g.edges.get(n.edges[0]);
    if (e) {
      const other = e.a === n.id ? e.points[Math.min(1, e.points.length - 1)] : e.points[Math.max(0, e.points.length - 2)];
      return Math.atan2(n.z - other.z, n.x - other.x);
    }
  }
  return undefined;
}

function snapEndpoint(g: RoadGraph, t: TerrainState, p: Vec2, elevation: ElevationLevel, flags: RoadSnapFlags, from?: { x: number; z: number; referenceAngle?: number }): SnapTarget {
  return findSnap(g, t, p, {
    snapNodes: flags.snapNodes,
    snapEdges: flags.snapEdges,
    angleSnap: flags.angleSnap,
    gridSnap: flags.gridSnap,
    elevation,
    from,
  });
}

function chaikin(pts: Vec3[], iterations = 2): Vec3[] {
  let cur = pts;
  for (let it = 0; it < iterations; it++) {
    if (cur.length < 3) break;
    const next: Vec3[] = [{ ...cur[0] }];
    for (let i = 0; i < cur.length - 1; i++) {
      const a = cur[i];
      const b = cur[i + 1];
      next.push({ x: a.x * 0.75 + b.x * 0.25, y: a.y * 0.75 + b.y * 0.25, z: a.z * 0.75 + b.z * 0.25 });
      next.push({ x: a.x * 0.25 + b.x * 0.75, y: a.y * 0.25 + b.y * 0.75, z: a.z * 0.25 + b.z * 0.75 });
    }
    next.push({ ...cur[cur.length - 1] });
    cur = next;
  }
  return cur;
}

function circumRadius(a: Vec2, b: Vec2, c: Vec2): number {
  const ab = dist2D(a, b);
  const bc = dist2D(b, c);
  const ca = dist2D(c, a);
  const area2 = Math.abs((b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x));
  if (area2 < 1) return Infinity;
  return (ab * bc * ca) / (2 * area2);
}

function offsetCenterline(pts: readonly Vec3[], distance: number): Vec3[] {
  const out: Vec3[] = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[Math.max(0, i - 1)];
    const cur = pts[i];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    const t0 = normalize2(cur.x - prev.x, cur.z - prev.z);
    const t1 = normalize2(next.x - cur.x, next.z - cur.z);
    // right normals
    const n0 = { x: -t0.z, z: t0.x };
    const n1 = { x: -t1.z, z: t1.x };
    let mx = n0.x + n1.x;
    let mz = n0.z + n1.z;
    const ml = Math.hypot(mx, mz);
    if (ml < 1e-4) {
      mx = n1.x;
      mz = n1.z;
    } else {
      mx /= ml;
      mz /= ml;
    }
    const denom = clamp(mx * n1.x + mz * n1.z, 0.45, 1);
    const d = distance / denom;
    out.push({ x: cur.x + mx * d, y: cur.y, z: cur.z + mz * d });
  }
  return out;
}

function sliceFlatPath(points: readonly Vec3[], s0: number, s1: number): Vec3[] {
  const cum: number[] = [0];
  for (let i = 1; i < points.length; i++) cum.push(cum[i - 1] + dist2D(points[i - 1], points[i]));
  const total = cum[cum.length - 1] ?? 0;
  const a = clamp(s0, 0, total), b = clamp(s1, a, total);
  const at = (s: number): Vec3 => {
    let i = 1;
    while (i < cum.length - 1 && cum[i] < s) i++;
    const p = points[Math.max(0, i - 1)], q = points[Math.min(points.length - 1, i)];
    const f = clamp((s - cum[i - 1]) / Math.max(1e-6, cum[i] - cum[i - 1]), 0, 1);
    return { x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f, z: p.z + (q.z - p.z) * f };
  };
  const out = [at(a)];
  for (let i = 1; i < points.length - 1; i++) if (cum[i] > a + 0.2 && cum[i] < b - 0.2) out.push({ ...points[i] });
  out.push(at(b));
  return out;
}

function snapNeedsHighwayRamp(g: RoadGraph, snap: SnapTarget): boolean {
  if (snap.kind === 'edge') {
    const e = g.edges.get(snap.edgeId);
    return !!e && !ROAD_DEFS[e.roadClass].highwayOnly && e.roadClass !== 'ramp';
  }
  if (snap.kind === 'node') {
    const n = g.nodes.get(snap.nodeId);
    return !!n && n.edges.some((id) => {
      const e = g.edges.get(id);
      return !!e && !ROAD_DEFS[e.roadClass].highwayOnly && e.roadClass !== 'ramp';
    });
  }
  return false;
}

export function planRoadTool(
  g: RoadGraph,
  t: TerrainState,
  input: RoadToolInput,
  alloc: () => Id,
  tick: number,
  realIds: boolean,
  checker?: CorridorChecker,
  maxMilestone = 6,
): RoadPlanResult {
  const flags = input.snap ?? DEFAULT_SNAP_FLAGS;

  if (input.mode === 'upgrade' || input.mode === 'replace') {
    const targetClass = input.targetClass ?? input.roadClass;
    const def = ROAD_DEFS[targetClass];
    if (def.milestone > maxMilestone) {
      return fail([{ code: 'locked', message: `${def.name} unlocks at milestone ${def.milestone}.` }]);
    }
    const res = buildUpgradePatch(g, t, input.targetEdgeIds ?? [], targetClass, input.addons ?? {}, checker, input.mode === 'replace', tick);
    return {
      ok: res.ok,
      costCents: res.costCents,
      refundCents: res.patch?.refundCents ?? 0,
      lengthMeters: (input.targetEdgeIds ?? []).reduce((s, id) => s + (g.edges.get(id)?.length ?? 0), 0),
      errors: res.errors,
      warnings: res.warnings,
      patch: res.patch,
      previewEdges: res.patch?.upsertEdgesAfter ?? [],
      previewNodes: [],
    };
  }

  if (input.mode === 'elevation') {
    const target = input.targetElevation ?? input.elevation;
    const res = adjustEdgesElevation(g, t, input.targetEdgeIds ?? [], target);
    return {
      ok: res.ok,
      costCents: res.costCents,
      refundCents: 0,
      lengthMeters: (input.targetEdgeIds ?? []).reduce((s, id) => s + (g.edges.get(id)?.length ?? 0), 0),
      errors: res.errors,
      warnings: [],
      patch: res.patch,
      previewEdges: res.patch?.upsertEdgesAfter ?? [],
      previewNodes: res.patch?.upsertNodesAfter ?? [],
    };
  }

  const def = ROAD_DEFS[input.roadClass];
  if (def.milestone > maxMilestone) {
    return fail([{ code: 'locked', message: `${def.name} unlocks at milestone ${def.milestone} (Sandbox/Creative unlock all).` }]);
  }

  const gradeLimit = input.maxGradePct === undefined ? undefined : clamp(input.maxGradePct / 100, 0.04, Math.min(0.2, def.maxGrade));
  const builder = new RoadGraphBuilder(g, t, alloc, tick, realIds, gradeLimit);
  let lengthMeters = 0;
  const add = (
    pts: Vec3[],
    sa?: SnapTarget,
    sb?: SnapTarget,
    opts?: { allowShort?: boolean; roundaboutId?: Id; control?: 'roundabout' },
    cls: RoadClassId = input.roadClass,
    addons?: Partial<RoadAddons>,
    rules?: Partial<RoadRules>,
  ) => {
    const ids = builder.addPolyline(cls, input.elevation, pts, sa, sb, addons ?? input.addons, rules ?? input.rules, checker, opts);
    for (const id of ids) lengthMeters += builder.getEdge(id)?.length ?? 0;
    return ids;
  };

  if (input.mode === 'straight') {
    if (!input.start || !input.end) return fail([{ code: 'incomplete', message: 'Choose start and end points.' }]);
    const sa = snapEndpoint(g, t, input.start, input.elevation, flags);
    const ref = incidentReferenceAngle(g, sa);
    const sb = snapEndpoint(g, t, input.end, input.elevation, flags, { x: sa.x, z: sa.z, referenceAngle: ref });
    add([
      { x: sa.x, y: sa.y, z: sa.z },
      { x: sb.x, y: sb.y, z: sb.z },
    ], sa, sb);
  } else if (input.mode === 'curved') {
    if (!input.start || !input.control || !input.end) return fail([{ code: 'incomplete', message: 'Curved road needs start, control point and end.' }]);
    const sa = snapEndpoint(g, t, input.start, input.elevation, flags);
    const ref = incidentReferenceAngle(g, sa);
    const sb = snapEndpoint(g, t, input.end, input.elevation, flags, { x: sa.x, z: sa.z, referenceAngle: ref });
    const r = circumRadius(sa, input.control, sb);
    if (r < def.minRadius) {
      return fail([{ code: 'radius_too_tight', message: `Curve radius ${r.toFixed(1)}m is below ${def.name} minimum ${def.minRadius}m.`, x: input.control.x, z: input.control.z }]);
    }
    const pts = sampleQuadBezier(
      { x: sa.x, y: sa.y, z: sa.z },
      { x: input.control.x, y: (sa.y + sb.y) * 0.5, z: input.control.z },
      { x: sb.x, y: sb.y, z: sb.z },
      3.5,
    );
    pts[0] = { x: sa.x, y: sa.y, z: sa.z };
    pts[pts.length - 1] = { x: sb.x, y: sb.y, z: sb.z };
    add(pts, sa, sb);
  } else if (input.mode === 'freeform' || input.mode === 'connect') {
    const raw = input.freeformPoints ?? [];
    if (raw.length < 2) return fail([{ code: 'incomplete', message: 'Draw a path with at least two points.' }]);
    const simplified = input.mode === 'connect'
      ? raw.map((p) => ({ x: p.x, y: 0, z: p.z })).filter((p, i, arr) => i === 0 || dist2D(p, arr[i - 1]) > 0.55)
      : simplifyPolyline(raw.map((p) => ({ x: p.x, y: 0, z: p.z })), 2.2);
    // Auto-connector paths are already collision/terrain optimized and corner-filleted;
    // a second Chaikin pass could cut back into an obstacle.
    const smoothed = input.mode === 'connect' ? simplified : chaikin(simplified, 2);
    const sa = snapEndpoint(g, t, raw[0], input.elevation, flags);
    const sb = snapEndpoint(g, t, raw[raw.length - 1], input.elevation, flags);
    smoothed[0] = { x: sa.x, y: sa.y, z: sa.z };
    smoothed[smoothed.length - 1] = { x: sb.x, y: sb.y, z: sb.z };
    const rampA = input.mode === 'connect' && def.highwayOnly && snapNeedsHighwayRamp(g, sa);
    const rampB = input.mode === 'connect' && def.highwayOnly && snapNeedsHighwayRamp(g, sb);
    if (rampA || rampB) {
      const total = smoothed.slice(1).reduce((sum, p, i) => sum + dist2D(smoothed[i], p), 0);
      const cutA = rampA ? Math.min(64, total * 0.27) : 0;
      const cutB = rampB ? Math.max(cutA + 36, total - Math.min(64, total * 0.27)) : total;
      if (cutB - cutA < 32) {
        builder.errors.push({ code: 'ramp_too_short', message: 'At least 100m is needed for automatic highway ramps at both ends.', x: sa.x, z: sa.z });
      } else {
        const pA = sliceFlatPath(smoothed, cutA, cutA)[0];
        const pB = sliceFlatPath(smoothed, cutB, cutB)[0];
        const anchorA: SnapTarget = { kind: 'free', ...pA };
        const anchorB: SnapTarget = { kind: 'free', ...pB };
        if (rampA) add(sliceFlatPath(smoothed, 0, cutA), sa, anchorA, undefined, 'ramp');
        add(sliceFlatPath(smoothed, cutA, cutB), rampA ? anchorA : sa, rampB ? anchorB : sb);
        if (rampB) add(sliceFlatPath(smoothed, cutB, total), anchorB, sb, undefined, 'ramp');
      }
    } else add(smoothed, sa, sb);
  } else if (input.mode === 'parallel') {
    if (!input.start || !input.end) return fail([{ code: 'incomplete', message: 'Parallel tool needs start and end of the primary road.' }]);
    const sa = snapEndpoint(g, t, input.start, input.elevation, flags);
    const ref = incidentReferenceAngle(g, sa);
    const sb = snapEndpoint(g, t, input.end, input.elevation, flags, { x: sa.x, z: sa.z, referenceAngle: ref });
    const basePts: Vec3[] = input.control
      ? sampleQuadBezier({ x: sa.x, y: sa.y, z: sa.z }, { x: input.control.x, y: (sa.y + sb.y) * 0.5, z: input.control.z }, { x: sb.x, y: sb.y, z: sb.z }, 4)
      : [{ x: sa.x, y: sa.y, z: sa.z }, { x: sb.x, y: sb.y, z: sb.z }];
    basePts[0] = { x: sa.x, y: sa.y, z: sa.z };
    basePts[basePts.length - 1] = { x: sb.x, y: sb.y, z: sb.z };
    add(basePts, sa, sb);

    const copies = clamp(Math.round(input.parallelCount ?? 1), 1, 3);
    const gap = Math.max(4, input.parallelGap ?? 14);
    const step = def.width + gap;
    const side = input.parallelSide ?? 1;
    const offsets: number[] = [];
    if (side === 0) {
      for (let k = 1; k <= copies; k++) offsets.push(step * k, -step * k);
    } else {
      for (let k = 1; k <= copies; k++) offsets.push(step * k * side);
    }
    for (const off of offsets) {
      const op = offsetCenterline(basePts, off);
      add(op);
    }
  } else if (input.mode === 'grid') {
    if (!input.start || !input.end) return fail([{ code: 'incomplete', message: 'Drag from one grid corner to the opposite corner.' }]);
    const sa = snapEndpoint(g, t, input.start, input.elevation, flags);
    const ref = incidentReferenceAngle(g, sa);
    const uAng = flags.angleSnap && ref !== undefined ? ref : 0;
    const ux = Math.cos(uAng);
    const uz = Math.sin(uAng);
    const vx = -uz;
    const vz = ux;
    const dx = input.end.x - sa.x;
    const dz = input.end.z - sa.z;
    const W = flags.gridSnap ? Math.max(32, Math.round((dx * ux + dz * uz) / 8) * 8) : dx * ux + dz * uz;
    const H = flags.gridSnap ? Math.max(32, Math.round((dx * vx + dz * vz) / 8) * 8) : dx * vx + dz * vz;
    const absW = Math.abs(W);
    const absH = Math.abs(H);
    const minSpan = def.width + 14;
    if (absW < minSpan || absH < minSpan) return fail([{ code: 'grid_too_small', message: `Grid block must be at least ${Math.round(minSpan)}m × ${Math.round(minSpan)}m.`, x: input.end.x, z: input.end.z }]);
    if (absW > 700 || absH > 700) return fail([{ code: 'grid_too_large', message: 'Single grid tool stroke is limited to 700m × 700m.' }]);
    const rows = clamp(Math.round(input.gridRows ?? Math.max(2, Math.round(absH / 80) + 1)), 2, 8);
    const cols = clamp(Math.round(input.gridCols ?? Math.max(2, Math.round(absW / 80) + 1)), 2, 8);
    if (absW / (cols - 1) < minSpan || absH / (rows - 1) < minSpan) {
      return fail([{ code: 'grid_spacing', message: `Grid spacing is tighter than ${Math.round(minSpan)}m. Reduce rows/columns or enlarge the rectangle.`, x: input.end.x, z: input.end.z }]);
    }
    const at = (u: number, v: number): Vec3 => ({
      x: sa.x + ux * u + vx * v,
      y: sa.y,
      z: sa.z + uz * u + vz * v,
    });
    // Perimeter first so interior streets snap & split outer streets inside one transaction.
    add([at(0, 0), at(W, 0)], sa);
    add([at(W, 0), at(W, H)]);
    add([at(W, H), at(0, H)]);
    add([at(0, H), at(0, 0)]);
    for (let r = 1; r < rows - 1; r++) {
      const v = (H * r) / (rows - 1);
      add([at(0, v), at(W, v)]);
    }
    for (let c = 1; c < cols - 1; c++) {
      const u = (W * c) / (cols - 1);
      add([at(u, 0), at(u, H)]);
    }
  } else if (input.mode === 'roundabout') {
    const center = input.start ?? input.end;
    if (!center) return fail([{ code: 'incomplete', message: 'Choose a roundabout center.' }]);
    if (input.elevation < 0) return fail([{ code: 'tunnel_roundabout', message: 'Roundabouts must be built at ground or elevated level.', x: center.x, z: center.z }]);
    const R = clamp(input.roundaboutRadius ?? 20, 14, 36);
    const centerY = findSnap(g, t, center, { ...flags, angleSnap: false, gridSnap: false, elevation: input.elevation }).y;
    const segs = clamp(Math.ceil((Math.PI * 2 * R) / 7), 14, 28);
    const ringClass: RoadClassId = def.highwayOnly || def.id === 'ramp' ? 'ramp' : 'one_way';
    const ringId = realIds ? -1 : -9999;
    const ringPts: Vec3[] = [];
    // Decreasing angle keeps central island on each driver's left (right-hand traffic).
    for (let i = 0; i <= segs; i++) {
      const th = -(i / segs) * Math.PI * 2;
      ringPts.push({ x: center.x + Math.cos(th) * R, y: centerY, z: center.z + Math.sin(th) * R });
    }
    for (let i = 0; i < segs; i++) {
      const a = ringPts[i];
      const b = ringPts[i + 1];
      add(
        [
          { ...a },
          { x: (a.x + b.x) * 0.5, y: centerY, z: (a.z + b.z) * 0.5 },
          { ...b },
        ],
        { kind: 'free', ...a },
        i === segs - 1 ? { kind: 'free', ...ringPts[0] } : { kind: 'free', ...b },
        { allowShort: true, roundaboutId: ringId, control: 'roundabout' },
        ringClass,
        { sidewalk: true, parking: false, trees: false, bike: false, barrier: false },
        { speedKmh: 30, noUTurn: true, noLeft: true },
      );
    }

    const arms = (input.arms ?? []).slice(0, 6);
    const usedAngles: number[] = [];
    for (const arm of arms) {
      const dx = arm.x - center.x;
      const dz = arm.z - center.z;
      const d = Math.hypot(dx, dz);
      if (d < R + 16) {
        builder.errors.push({ code: 'arm_too_close', message: `Roundabout approach must start at least ${Math.round(R + 16)}m from center.`, x: arm.x, z: arm.z });
        continue;
      }
      const phi = Math.atan2(dz, dx);
      if (usedAngles.some((a) => Math.abs(Math.atan2(Math.sin(phi - a), Math.cos(phi - a))) < (24 * Math.PI) / 180)) {
        builder.warnings.push({ code: 'arm_merged', message: 'Skipped an approach arm closer than 24° to another arm.', x: arm.x, z: arm.z });
        continue;
      }
      usedAngles.push(phi);
      // Entry point slightly clockwise of radial line so entering traffic merges with ring flow.
      const entryAng = phi + 0.32;
      const ringTarget: Vec3 = { x: center.x + Math.cos(entryAng) * R, y: centerY, z: center.z + Math.sin(entryAng) * R };
      const sa = snapEndpoint(g, t, arm, input.elevation, flags);
      const ctrl: Vec3 = {
        x: center.x + Math.cos(phi) * (R + Math.min(24, (d - R) * 0.45)),
        y: (sa.y + centerY) * 0.5,
        z: center.z + Math.sin(phi) * (R + Math.min(24, (d - R) * 0.45)),
      };
      const armClass: RoadClassId = def.highwayOnly || def.id === 'ramp' || def.id === 'ped_path' || def.id === 'cycle_path' ? 'two_lane' : input.roadClass;
      const pts = sampleQuadBezier({ x: sa.x, y: sa.y, z: sa.z }, ctrl, ringTarget, 3.5);
      add(pts, sa, { kind: 'free', ...ringTarget }, { allowShort: true, control: 'roundabout' }, armClass);
    }
  }

  const fin = builder.finalize(`${input.mode} ${def.name}`);
  return {
    ok: fin.ok,
    costCents: fin.costCents,
    refundCents: fin.refundCents,
    lengthMeters,
    errors: fin.errors,
    warnings: fin.warnings,
    patch: fin.patch,
    previewEdges: fin.previewEdges,
    previewNodes: fin.previewNodes,
  };
}

export function planRoadDemolition(g: RoadGraph, edgeIds: Id[], tick: number): RoadPlanResult {
  const res = buildDemolishPatch(g, edgeIds, tick);
  return {
    ok: res.ok,
    costCents: 0,
    refundCents: res.refundCents,
    lengthMeters: edgeIds.reduce((s, id) => s + (g.edges.get(id)?.length ?? 0), 0),
    errors: res.errors,
    warnings: [],
    patch: res.patch,
    previewEdges: [],
    previewNodes: [],
  };
}

/** Estimate polyline length for HUD cursor tooltip before committing. */
export function previewStrokeLength(pts: readonly Vec3[]): number {
  const cum = polylineLengths(pts);
  return cum[cum.length - 1] ?? 0;
}

export { projectOnPolyline };
