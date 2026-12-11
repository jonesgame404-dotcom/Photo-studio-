import { VEH_MASK, vehicleMaskFor, type Id, type VehicleKind } from '../core/types';
import { clamp } from '../core/math';
import type { RoadEdge, RoadGraph } from '../roads/graph';
import { remapEdgePosition } from '../roads/graph';
import { travelToWorldS, worldToTravelS, type Lane, type LaneKind, type LaneNetwork } from '../traffic/lanes';
import type { Pathfinder } from '../traffic/pathfinding';
import { VEHICLE_SPECS, type TrafficSimulator } from '../traffic/simulation';
import type { BuildingInstance } from '../buildings/manager';

export interface CurbTarget {
  edgeId: Id;
  worldS: number;
  side: 1 | -1;
}

export function buildingCurb(b: BuildingInstance): CurbTarget {
  return { edgeId: b.accessEdgeId, worldS: b.accessS, side: b.accessSide || -1 };
}

/**
 * Pick a lane that serves a curb:
 * - cars/trucks/services: rightmost legal road lane on the side facing the building;
 * - trams/buses on tram track: tram lane when kind is tram;
 * - bikes: bike lane if present, else rightmost road lane;
 * - pedestrians: sidewalk lane nearest the building side.
 */
export function selectCurbLane(
  net: LaneNetwork,
  g: RoadGraph,
  curb: CurbTarget,
  kind: VehicleKind,
  forDestination: boolean,
): { lane: Lane; travelS: number } | null {
  const edge = g.edges.get(curb.edgeId);
  if (!edge) return null;
  const mask = vehicleMaskFor(kind);
  const ids = net.edgeLaneIds.get(edge.id) ?? [];
  const travelS = clamp(worldToTravelS(0, edge.length, curb.worldS), 0, edge.length);

  const preferredKind: LaneKind = kind === 'tram' ? 'tram' : kind === 'bicycle' ? 'bike' : kind === 'pedestrian' ? 'ped' : 'road';
  let candidates: Lane[] = [];
  for (const lid of ids) {
    const l = net.lanes[lid];
    if ((l.mask & mask) === 0) continue;
    candidates.push(l);
  }
  if (!candidates.length) return null;

  const exactKind = candidates.filter((l) => l.kind === preferredKind);
  if (exactKind.length) candidates = exactKind;
  else if (kind === 'bicycle') candidates = candidates.filter((l) => l.kind === 'road');
  else if (kind !== 'pedestrian') candidates = candidates.filter((l) => l.kind === 'road' || (kind === 'bus' && l.kind === 'tram') === false);
  if (!candidates.length) candidates = ids.map((id) => net.lanes[id]).filter((l) => l.kind === preferredKind);
  if (!candidates.length) return null;

  // Building sits at `-side * rightNormal` from centerline.
  // dir 0 right side is +rightNormal => serves side = -1; dir 1 right side serves side = +1.
  const wantDir: 0 | 1 = curb.side < 0 ? 0 : 1;
  let best: Lane | null = null;
  let bestScore = Infinity;
  for (const l of candidates) {
    if (l.kind === 'road') {
      // Index 0 is rightmost; prefer index 0 on matching dir, or closest reachable lane on one-way streets.
      let score = l.index * 6;
      if (l.dir !== wantDir) {
        const edgeDefOneWay = l.count > 0 && !ids.some((id) => net.lanes[id].kind === 'road' && net.lanes[id].dir === wantDir);
        if (!edgeDefOneWay) score += 80; // Prefer arriving/departing on the building side; opposite side only if necessary.
      }
      if (forDestination && l.index > 0) score += l.index * 8;
      if (score < bestScore) { bestScore = score; best = l; }
    } else {
      const offset = l.rightOffset;
      // Building center is on -curb.side side of rightNormal, so nearest sidewalk has same sign of offset as -curb.side.
      const sideMatch = Math.sign(offset || -curb.side) === -curb.side ? 0 : 4;
      const score = sideMatch + Math.abs(Math.abs(offset) - 6) * 0.2;
      if (score < bestScore) { bestScore = score; best = l; }
    }
  }
  if (!best) return null;
  const s = clamp(worldToTravelS(best.dir, edge.length, curb.worldS), best.startS, Math.max(best.startS, best.stopS));
  return { lane: best, travelS: s };
}

export interface SpawnRequest {
  kind: VehicleKind;
  from: CurbTarget;
  to: CurbTarget;
  tripId?: Id;
  lineId?: Id;
  homeBuildingId?: Id;
  destBuildingId?: Id;
  serviceTaskId?: Id;
  passengers?: Id[];
  cargoTonnes?: number;
  priority: 0 | 1 | 2;
  colorIdx?: number;
  onSpawned?: (vehicleId: Id) => void;
  onFailed?: () => void;
}

export class MobilityRouter {
  private pendingSeq = 1;
  readonly pending = new Map<number, SpawnRequest>();

  constructor(
    private net: LaneNetwork,
    private graph: RoadGraph,
    private pathfinder: Pathfinder,
    private traffic: TrafficSimulator,
    private alloc: () => Id,
  ) {}

  setNetwork(net: LaneNetwork): void {
    this.net = net;
  }

  request(req: SpawnRequest, tick: number): boolean {
    const a = selectCurbLane(this.net, this.graph, req.from, req.kind, false);
    const b = selectCurbLane(this.net, this.graph, req.to, req.kind, true);
    if (!a || !b) {
      req.onFailed?.();
      return false;
    }
    const mask = vehicleMaskFor(req.kind);
    // Same-edge opposite-way motor trip: drive to the junction and return on the opposite carriageway.
    const goalAdj = adjustSameEdgeGoal(this.net, this.graph, a, b, req.kind);
    const epoch = Math.floor(tick / 24);
    // Fast path: try synchronous cached/cheap search first; if budget exhausted, queue with priority.
    const res = this.pathfinder.findRoute(this.net, this.graph, {
      fromLane: a.lane.id, fromS: a.travelS, toLane: goalAdj.lane.id, toS: goalAdj.travelS, mask, avoidCongestion: true,
    }, req.priority === 0 ? 1800 : 700, epoch);
    if (res.status === 'ok' && res.path) {
      return this.spawnWithPath(req, a.lane, a.travelS, res.path.lanes, res.path.connectors, goalAdj.travelS, tick);
    }
    if (res.status === 'budget_exhausted') {
      const key = this.pendingSeq++;
      this.pending.set(key, req);
      this.pathfinder.enqueue({
        fromLane: a.lane.id, fromS: a.travelS, toLane: goalAdj.lane.id, toS: goalAdj.travelS, mask, avoidCongestion: true, priority: req.priority,
      }, tick, (r) => {
        this.pending.delete(key);
        if (r.status === 'ok' && r.path) {
          this.spawnWithPath(req, a.lane, a.travelS, r.path.lanes, r.path.connectors, goalAdj.travelS, tick);
        } else {
          req.onFailed?.();
        }
      });
      return true;
    }
    req.onFailed?.();
    return false;
  }

  private spawnWithPath(
    req: SpawnRequest,
    startLane: Lane,
    fromS: number,
    lanes: Id[],
    connectors: Id[],
    toS: number,
    tick: number,
  ): boolean {
    const edge = this.graph.edges.get(startLane.edgeId);
    if (!edge) { req.onFailed?.(); return false; }
    const spec = VEHICLE_SPECS[req.kind];
    // Avoid spawning directly on top of an existing vehicle on the same lane.
    let s = fromS;
    for (const otherId of this.traffic.activeList) {
      const o = this.traffic.vehicles.get(otherId);
      if (o && o.active && o.laneId === startLane.id && Math.abs(o.s - s) < spec.lengthM + 2.5) {
        s = clamp(o.s - spec.lengthM - 2.5, startLane.startS, Math.max(startLane.startS, startLane.stopS));
      }
    }
    const sameLaneBackward = startLane.id === lanes[lanes.length - 1] && toS < s - 0.5;
    const id = this.alloc();
    const v = this.traffic.spawn({
      id,
      kind: req.kind,
      laneId: startLane.id,
      s,
      route: sameLaneBackward ? [] : lanes,
      connectors: sameLaneBackward ? [] : connectors,
      targetS: toS,
      tick,
      tripId: req.tripId,
      lineId: req.lineId,
      homeBuildingId: req.homeBuildingId,
      destBuildingId: req.destBuildingId,
      serviceTaskId: req.serviceTaskId,
      passengers: req.passengers,
      cargoTonnes: req.cargoTonnes,
      colorIdx: req.colorIdx,
    });
    if (!v) {
      req.onFailed?.();
      return false;
    }
    req.onSpawned?.(v.id);
    return true;
  }

  /** Re-route an already active vehicle from its current lane/s to its destination curb (never teleports). */
  reroute(vehicleId: Id, to: CurbTarget | null, tick: number): boolean {
    const v = this.traffic.vehicles.get(vehicleId);
    if (!v || !v.active) return false;
    const cur = this.net.lanes[v.laneId];
    if (!cur) return false;
    if (!to) {
      // Keep following current route if no curb supplied (e.g. mid-route graph edit).
      const lastId = v.route[v.route.length - 1];
      const last = lastId !== undefined ? this.net.lanes[lastId] : undefined;
      if (!last) return false;
      return this.tryAssignReroute(v.id, cur.id, v.s, last.id, v.targetS, v.mask, tick);
    }
    const dest = selectCurbLane(this.net, this.graph, to, v.kind, true);
    if (!dest) return false;
    const goalAdj = adjustSameEdgeGoal(this.net, this.graph, { lane: cur, travelS: v.s }, dest, v.kind);
    return this.tryAssignReroute(v.id, cur.id, v.s, goalAdj.lane.id, goalAdj.travelS, v.mask, tick);
  }

  private tryAssignReroute(vehicleId: Id, fromLane: Id, fromS: number, toLane: Id, toS: number, mask: number, tick: number): boolean {
    const res = this.pathfinder.findRoute(this.net, this.graph, { fromLane, fromS, toLane, toS, mask, avoidCongestion: true }, 1400, Math.floor(tick / 24));
    if (res.status !== 'ok' || !res.path) {
      if (res.status === 'budget_exhausted') {
        this.pathfinder.enqueue({ fromLane, fromS, toLane, toS, mask, avoidCongestion: true, priority: 0 }, tick, (r) => {
          const v = this.traffic.vehicles.get(vehicleId);
          if (v?.active && r.path) this.traffic.assignRoute(v, r.path.lanes, r.path.connectors, toS);
        });
        return true;
      }
      return false;
    }
    const v = this.traffic.vehicles.get(vehicleId);
    if (!v || !v.active) return false;
    if (res.path.lanes.length === 1 && res.path.lanes[0] === v.laneId) {
      v.targetS = clamp(toS, this.net.lanes[v.laneId].startS, Math.max(this.net.lanes[v.laneId].startS, this.net.lanes[v.laneId].stopS));
      v.docked = false;
      v.state = 'driving';
      v.noProgressTicks = 0;
      return true;
    }
    return this.traffic.assignRoute(v, res.path.lanes, res.path.connectors, toS);
  }

  /** Approximate network distance (Euclidean fallback when no edge). */
  distanceBetweenEdges(aEdge: Id, aS: number, bEdge: Id, bS: number): number {
    if (!aEdge || !bEdge) return 0;
    const ea = this.graph.edges.get(aEdge);
    const eb = this.graph.edges.get(bEdge);
    if (!ea || !eb) return 0;
    return sampleDist(ea, aS, eb, bS);
  }
}

export function sampleDist(ea: RoadEdge, aS: number, eb: RoadEdge, bS: number): number {
  if (ea.id === eb.id) return Math.abs(aS - bS);
  const pa = pointOnEdge(ea, aS);
  const pb = pointOnEdge(eb, bS);
  return Math.hypot(pa.x - pb.x, pa.z - pb.z) * 1.18;
}

export function pointOnEdge(e: RoadEdge, s: number): { x: number; y: number; z: number } {
  const cs = clamp(s, 0, e.length);
  for (let i = 0; i < e.points.length - 1; i++) {
    if (cs <= e.cum[i + 1]) {
      const f = (cs - e.cum[i]) / Math.max(0.001, e.cum[i + 1] - e.cum[i]);
      const a = e.points[i];
      const b = e.points[i + 1];
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f };
    }
  }
  return e.points[e.points.length - 1] ?? { x: 0, y: 0, z: 0 };
}

export function curbAfterRoadChange(g: RoadGraph, edgeId: Id, worldS: number): CurbTarget | null {
  if (g.edges.has(edgeId)) return { edgeId, worldS: Math.min(worldS, g.edges.get(edgeId)!.length), side: -1 };
  const rem = remapEdgePosition(g, edgeId, worldS);
  return rem ? { edgeId: rem.edgeId, worldS: rem.s, side: -1 } : null;
}

export { VEH_MASK };

function adjustSameEdgeGoal(
  net: LaneNetwork,
  g: RoadGraph,
  a: { lane: Lane; travelS: number },
  b: { lane: Lane; travelS: number },
  kind: VehicleKind,
): { lane: Lane; travelS: number } {
  if (a.lane.id === b.lane.id && b.lane.kind === 'road' && b.travelS < a.travelS - 1.5 && kind !== 'pedestrian' && kind !== 'bicycle') {
    const e = g.edges.get(b.lane.edgeId);
    const ids = net.edgeLaneIds.get(b.lane.edgeId) ?? [];
    const mask = vehicleMaskFor(kind);
    const oppDir = (1 - b.lane.dir) as 0 | 1;
    let best: Lane | null = null;
    for (const lid of ids) {
      const l = net.lanes[lid];
      if (l.kind === b.lane.kind && l.dir === oppDir && (l.mask & mask) !== 0) {
        if (!best || Math.abs(l.index - b.lane.index) < Math.abs(best.index - b.lane.index)) best = l;
      }
    }
    if (best && e) {
      const worldS = travelToWorldS(b.lane.dir, e.length, b.travelS);
      const ts = clamp(worldToTravelS(best.dir, e.length, worldS), best.startS, Math.max(best.startS, best.stopS));
      return { lane: best, travelS: ts };
    }
  }
  return b;
}
