import {
  VEH_MASK,
  type Id,
  type RoadClassId,
  type Vec3,
} from '../core/types';
import {
  clamp,
  cross2,
  dot2,
  normalize2,
  offsetPolyline,
  polylineLengths,
  samplePolyline,
  sampleQuadBezier,
} from '../core/math';
import { ROAD_DEFS } from '../config/catalog';
import {
  edgeAllowedMask,
  junctionRadius,
  type RoadEdge,
  type RoadGraph,
  type RoadNode,
} from '../roads/graph';

/**
 * Kinematic movement seconds advanced per simulation tick.
 * Calendar clock is 6 game-min/tick; traffic uses 24x city-sim space/time compression
 * so vehicles remain visibly continuous on screen while multi-tick trips correspond to
 * plausible 10-40 game-minute commutes.
 */
export const MOVE_SECONDS_PER_TICK = 15;
export const BIKE_MOVE_SECONDS_PER_TICK = 24;
export const PED_MOVE_SECONDS_PER_TICK = 36;

export type LaneKind = 'road' | 'tram' | 'bike' | 'ped';
export type TurnKind = 'right' | 'through' | 'left' | 'uturn';

export interface Lane {
  id: Id;
  key: string;
  edgeId: Id;
  dir: 0 | 1;
  index: number;
  count: number;
  kind: LaneKind;
  mask: number;
  speedKmh: number;
  speedMps: number;
  moveSeconds: number;
  length: number;
  stopS: number;
  startS: number;
  rightOffset: number;
  fromNode: Id;
  toNode: Id;
  outgoing: Id[]; // connector ids
  incoming: Id[]; // connector ids
  midX: number;
  midZ: number;
  _pts?: Vec3[];
  _cum?: number[];
}

export interface LaneConnector {
  id: Id;
  nodeId: Id;
  fromLane: Id;
  toLane: Id;
  kind: TurnKind;
  length: number;
  penaltySec: number;
  signalGroup: 0 | 1;
  rightTurn: boolean;
  onRing: boolean;
  yieldToRing: boolean;
  crosswalk: boolean;
  mask: number;
  _pts: Vec3[];
  _cum: number[];
}

export interface LaneNetwork {
  version: number;
  sourceTopologyVersion: number;
  lanes: Lane[];
  connectors: LaneConnector[];
  laneByKey: Map<string, Id>;
  nodeOutgoing: Map<Id, Id[]>;
  nodeIncoming: Map<Id, Id[]>;
  maxSpeedMps: number;
  edgeLaneIds: Map<Id, Id[]>;
}

export function kmhToMps(kmh: number): number {
  return kmh / 3.6;
}

export function laneKey(edgeId: Id, dir: 0 | 1, kind: LaneKind, index: number): string {
  return `${edgeId}:${dir}:${kind}:${index}`;
}

export function buildLaneNetwork(g: RoadGraph): LaneNetwork {
  const net: LaneNetwork = {
    version: g.topologyVersion,
    sourceTopologyVersion: g.topologyVersion,
    lanes: [],
    connectors: [],
    laneByKey: new Map(),
    nodeOutgoing: new Map(),
    nodeIncoming: new Map(),
    maxSpeedMps: kmhToMps(40),
    edgeLaneIds: new Map(),
  };

  const addLane = (
    e: RoadEdge,
    dir: 0 | 1,
    index: number,
    count: number,
    kind: LaneKind,
    mask: number,
    speedKmh: number,
    rightOffset: number,
    fromNode: Id,
    toNode: Id,
  ): Lane | null => {
    if (mask === 0) return null;
    const id = net.lanes.length;
    const key = laneKey(e.id, dir, kind, index);
    const speedMps = kmhToMps(Math.max(4, speedKmh));
    const moveSec = kind === 'ped' ? PED_MOVE_SECONDS_PER_TICK : kind === 'bike' ? BIKE_MOVE_SECONDS_PER_TICK : MOVE_SECONDS_PER_TICK;
    const mid = samplePolyline(e.points, e.cum, e.length * 0.5).point;
    const jr = junctionRadius(g, fromNode);
    const jr2 = junctionRadius(g, toNode);
    const fromDeg = g.nodes.get(fromNode)?.edges.length ?? 0;
    const toDeg = g.nodes.get(toNode)?.edges.length ?? 0;
    const startS = fromDeg >= 3 ? Math.min(e.length * 0.2, jr * 0.35) : 0;
    const stopS = toDeg >= 3 ? Math.max(startS + 2, e.length - Math.min(e.length * 0.25, jr2 * 0.45 + 2.2)) : e.length;
    const lane: Lane = {
      id,
      key,
      edgeId: e.id,
      dir,
      index,
      count,
      kind,
      mask,
      speedKmh: Math.max(4, speedKmh),
      speedMps,
      moveSeconds: moveSec,
      length: e.length,
      startS,
      stopS,
      rightOffset,
      fromNode,
      toNode,
      outgoing: [],
      incoming: [],
      midX: mid.x,
      midZ: mid.z,
    };
    net.lanes.push(lane);
    net.laneByKey.set(key, id);
    if (speedMps > net.maxSpeedMps) net.maxSpeedMps = speedMps;
    let list = net.edgeLaneIds.get(e.id);
    if (!list) {
      list = [];
      net.edgeLaneIds.set(e.id, list);
    }
    list.push(id);
    return lane;
  };

  // Create lanes per edge in deterministic edge-ID order.
  const edges = Array.from(g.edges.values()).sort((a, b) => a.id - b.id);
  for (const e of edges) {
    const def = ROAD_DEFS[e.roadClass];
    const baseMask = edgeAllowedMask(e);
    const speed = Math.min(e.rules.speedKmh, def.speedKmh) * clamp(e.condition / 100, 0.35, 1);

    if (def.id === 'ped_path') {
      addLane(e, 0, 0, 1, 'ped', VEH_MASK.PED, 6, 0.7, e.a, e.b);
      addLane(e, 1, 0, 1, 'ped', VEH_MASK.PED, 6, -0.7, e.b, e.a);
      continue;
    }
    if (def.id === 'cycle_path') {
      addLane(e, 0, 0, 1, 'bike', VEH_MASK.BIKE, 18, 1.0, e.a, e.b);
      addLane(e, 1, 0, 1, 'bike', VEH_MASK.BIKE, 18, -1.0, e.b, e.a);
      addLane(e, 0, 0, 1, 'ped', VEH_MASK.PED, 6, -1.3, e.a, e.b);
      addLane(e, 1, 0, 1, 'ped', VEH_MASK.PED, 6, 1.3, e.b, e.a);
      continue;
    }

    const lw = def.laneWidth;
    const tramShift = def.hasTram ? 2.7 : 0;
    const divided = def.lanesBack > 0 && (def.lanesFwd >= 2 || def.highwayOnly);
    const median = divided ? 0.6 : 0;
    const F = def.lanesFwd;
    const B = def.lanesBack;
    const carWidth = (F + B) * lw;
    const half = carWidth * 0.5 + tramShift + median;

    // Forward car lanes: index 0 = outermost (rightmost), index F-1 = median lane.
    for (let i = 0; i < F; i++) {
      const off = def.oneWay
        ? carWidth * 0.5 - (i + 0.5) * lw + tramShift
        : half - (i + 0.5) * lw;
      let mask = baseMask & VEH_MASK.ALL_ROAD;
      if (e.rules.busPriority && i === 0 && F >= 2) {
        mask &= VEH_MASK.BUS | VEH_MASK.TAXI | VEH_MASK.EMERGENCY | VEH_MASK.SERVICE;
      }
      addLane(e, 0, i, F, 'road', mask, speed, off, e.a, e.b);
    }
    for (let i = 0; i < B; i++) {
      const off = -(half - (i + 0.5) * lw);
      let mask = baseMask & VEH_MASK.ALL_ROAD;
      if (e.rules.busPriority && i === 0 && B >= 2) {
        mask &= VEH_MASK.BUS | VEH_MASK.TAXI | VEH_MASK.EMERGENCY | VEH_MASK.SERVICE;
      }
      addLane(e, 1, i, B, 'road', mask, speed, off, e.b, e.a);
    }

    if (def.hasTram) {
      addLane(e, 0, 0, 1, 'tram', VEH_MASK.TRAM, Math.min(55, def.speedKmh + 5), 1.15, e.a, e.b);
      addLane(e, 1, 0, 1, 'tram', VEH_MASK.TRAM, Math.min(55, def.speedKmh + 5), -1.15, e.b, e.a);
    }

    if (e.addons.bike && !def.highwayOnly && e.roadClass !== 'ramp') {
      const bikeOff = half + 0.85;
      addLane(e, 0, 0, 1, 'bike', VEH_MASK.BIKE, 18, bikeOff, e.a, e.b);
      if (!def.oneWay) addLane(e, 1, 0, 1, 'bike', VEH_MASK.BIKE, 18, -bikeOff, e.b, e.a);
    }

    if (e.addons.sidewalk && !def.highwayOnly && e.roadClass !== 'ramp') {
      const pedOff = Math.max(half + (e.addons.bike ? 2.1 : 1.1), def.width * 0.5 - 0.9);
      addLane(e, 0, 0, 1, 'ped', VEH_MASK.PED, 6, pedOff, e.a, e.b);
      addLane(e, 1, 0, 1, 'ped', VEH_MASK.PED, 6, -pedOff, e.b, e.a);
    }
  }

  // Build connectors at each node.
  const nodes = Array.from(g.nodes.values()).sort((a, b) => a.id - b.id);
  for (const n of nodes) {
    net.nodeOutgoing.set(n.id, []);
    net.nodeIncoming.set(n.id, []);
    if (n.edges.length === 0) continue;
    const incoming = net.lanes.filter((l) => l.toNode === n.id);
    const outgoing = net.lanes.filter((l) => l.fromNode === n.id);

    for (const inLane of incoming) {
      const inEdge = g.edges.get(inLane.edgeId)!;
      const inDef = ROAD_DEFS[inEdge.roadClass];
      const inSample = samplePolyline(inEdge.points, inEdge.cum, inLane.dir === 0 ? inEdge.length : 0);
      // Tangent pointing INTO node.
      const tIn = inLane.dir === 0 ? { x: inSample.tx, z: inSample.tz } : { x: -inSample.tx, z: -inSample.tz };
      const inPos = lanePointAt(inLane, inEdge, inLane.stopS);

      for (const outLane of outgoing) {
        const mask = inLane.mask & outLane.mask;
        if (mask === 0) continue;
        const outEdge = g.edges.get(outLane.edgeId)!;
        const outDef = ROAD_DEFS[outEdge.roadClass];
        const sameEdge = inLane.edgeId === outLane.edgeId;
        if (sameEdge && inLane.dir === outLane.dir) continue;

        const outSample = samplePolyline(outEdge.points, outEdge.cum, outLane.dir === 0 ? 0 : outEdge.length);
        const tOut = outLane.dir === 0 ? { x: outSample.tx, z: outSample.tz } : { x: -outSample.tx, z: -outSample.tz };
        const turn = sameEdge ? 'uturn' : classifyTurn(tIn.x, tIn.z, tOut.x, tOut.z);

        if (turn === 'uturn') {
          const deadEndTurn = n.edges.length === 1 && !inDef.oneWay && !inDef.highwayOnly && inLane.dir !== outLane.dir;
          const localTurn = n.edges.length === 2 && !inDef.oneWay && !inDef.highwayOnly;
          const allowedStreetTurn = !inEdge.rules.noUTurn && !inDef.oneWay && !inDef.highwayOnly;
          if (!deadEndTurn && !localTurn && !allowedStreetTurn) continue;
        }
        if (turn === 'left' && (inEdge.rules.noLeft || inDef.highwayOnly)) continue;
        if (turn === 'right' && inEdge.rules.noRight) continue;
        if (n.bannedTurns.some((b) => b.fromEdge === inLane.edgeId && b.toEdge === outLane.edgeId)) continue;
        if (inDef.highwayOnly && !outDef.highwayOnly && outDef.id !== 'ramp') continue;
        if (!inDef.highwayOnly && inDef.id !== 'ramp' && outDef.highwayOnly && !n.roundabout) {
          // Entering a motorway directly from a local street is only legal when this junction
          // was built via a ramp (i.e. a ramp is also incident here).
          const hasRamp = n.edges.some((eid) => g.edges.get(eid)?.roadClass === 'ramp');
          if (!hasRamp) continue;
        }

        if (!laneChangeCompatible(inLane, outLane, turn)) continue;

        // Pedestrians only cross carriageways where crosswalks are enabled; they can always
        // continue along the same edge's opposite-side sidewalk via node when degree <= 2.
        const crossingCar = inLane.kind === 'ped' && outLane.kind === 'ped' && n.edges.length >= 3;
        if (crossingCar && !n.crosswalks) {
          // Still allow going back along the other sidewalk of the same road.
          if (inLane.edgeId !== outLane.edgeId) continue;
        }

        const outPos = lanePointAt(outLane, outEdge, outLane.startS);
        const ctrl: Vec3 = {
          x: n.x + (tIn.x + tOut.x) * 1.2,
          y: (inPos.y + outPos.y + n.y * 2) * 0.25,
          z: n.z + (tIn.z + tOut.z) * 1.2,
        };
        const pts = sampleQuadBezier(inPos, ctrl, outPos, 2.2);
        const cum = polylineLengths(pts);
        const len = Math.max(1, cum[cum.length - 1]);
        const id = net.connectors.length;
        const isRingNode = n.roundabout || n.control === 'roundabout';
        const conn: LaneConnector = {
          id,
          nodeId: n.id,
          fromLane: inLane.id,
          toLane: outLane.id,
          kind: turn,
          length: len,
          penaltySec:
            (turn === 'left' ? 5.5 : turn === 'right' ? 2 : turn === 'uturn' ? 9 : 0.8) +
            (n.control === 'signals' ? 4 : n.control === 'stop' ? 3.5 : 1) +
            Math.abs(inLane.rightOffset - outLane.rightOffset) * 0.25,
          signalGroup: Math.abs(tIn.x) >= Math.abs(tIn.z) ? 0 : 1,
          rightTurn: turn === 'right',
          onRing: isRingNode && inEdge.roundaboutId !== undefined && outEdge.roundaboutId !== undefined,
          yieldToRing: isRingNode && inEdge.roundaboutId === undefined && outEdge.roundaboutId !== undefined,
          crosswalk: crossingCar,
          mask,
          _pts: pts,
          _cum: cum,
        };
        net.connectors.push(conn);
        inLane.outgoing.push(id);
        outLane.incoming.push(id);
        net.nodeOutgoing.get(n.id)!.push(id);
        net.nodeIncoming.get(n.id)!.push(id);
      }
    }
  }

  return net;
}

function classifyTurn(ix: number, iz: number, ox: number, oz: number): TurnKind {
  const d = dot2(ix, iz, ox, oz);
  if (d < -0.72) return 'uturn';
  const c = cross2(ix, iz, ox, oz);
  if (c > 0.38) return 'right';
  if (c < -0.38) return 'left';
  return 'through';
}

function laneChangeCompatible(a: Lane, b: Lane, turn: TurnKind): boolean {
  if (a.kind !== b.kind) return false;
  if (a.count === 1 || b.count === 1) {
    if (turn === 'left' && a.count > 1 && a.index < a.count - 1 && a.kind === 'road') return false;
    if (turn === 'right' && a.count > 1 && a.index > 0 && a.kind === 'road') return false;
    return true;
  }
  if (turn === 'left') return a.index >= a.count - 2 && b.index >= b.count - 2;
  if (turn === 'right') return a.index <= 1 && b.index <= 1;
  // Through movement: stay in lane or shift by one lane across the junction.
  const normA = a.count > 1 ? a.index / (a.count - 1) : 0;
  const normB = b.count > 1 ? b.index / (b.count - 1) : 0;
  return Math.abs(a.index - b.index) <= 1 || Math.abs(normA - normB) <= 0.51;
}

export function lanePolyline(lane: Lane, edge: RoadEdge): { pts: Vec3[]; cum: number[] } {
  if (lane._pts && lane._cum) return { pts: lane._pts, cum: lane._cum };
  const base = lane.dir === 0 ? edge.points : edge.points.slice().reverse().map((p) => ({ ...p }));
  // rightOffset is already signed in world right-normal space (negative for opposing carriageway).
  const pts = offsetPolyline(base, lane.rightOffset);
  // Preserve deck elevation exactly from base points.
  for (let i = 0; i < pts.length; i++) pts[i].y = base[i].y;
  const cum = polylineLengths(pts);
  lane._pts = pts;
  lane._cum = cum;
  return { pts, cum };
}

/** Vehicle `s` is travel-arc from `fromNode`; edge geometry & blockages use world-arc from `edge.a`. */
export function travelToWorldS(dir: 0 | 1, edgeLength: number, travelS: number): number {
  return dir === 0 ? travelS : edgeLength - travelS;
}

export function worldToTravelS(dir: 0 | 1, edgeLength: number, worldS: number): number {
  return dir === 0 ? worldS : edgeLength - worldS;
}

export function lanePointAt(lane: Lane, edge: RoadEdge, s: number): Vec3 {
  const ws = clamp(travelToWorldS(lane.dir, edge.length, s), 0, edge.length);
  const sample = samplePolyline(edge.points, edge.cum, ws);
  const rx = -sample.tz;
  const rz = sample.tx;
  return {
    x: sample.point.x + rx * lane.rightOffset,
    y: sample.point.y,
    z: sample.point.z + rz * lane.rightOffset,
  };
}

export function laneHeadingAt(lane: Lane, edge: RoadEdge, s: number): { tx: number; tz: number; angle: number } {
  const ws = clamp(travelToWorldS(lane.dir, edge.length, s), 0, edge.length);
  const sample = samplePolyline(edge.points, edge.cum, ws);
  const tx = lane.dir === 0 ? sample.tx : -sample.tx;
  const tz = lane.dir === 0 ? sample.tz : -sample.tz;
  return { tx, tz, angle: Math.atan2(tx, tz) };
}

export function findLane(net: LaneNetwork, edgeId: Id, dir: 0 | 1, kind: LaneKind = 'road', index = 0): Lane | undefined {
  const id = net.laneByKey.get(laneKey(edgeId, dir, kind, index));
  return id === undefined ? undefined : net.lanes[id];
}

export function lanesOnEdge(net: LaneNetwork, edgeId: Id, mask?: number): Lane[] {
  const ids = net.edgeLaneIds.get(edgeId) ?? [];
  const out: Lane[] = [];
  for (const id of ids) {
    const l = net.lanes[id];
    if (mask === undefined || (l.mask & mask) !== 0) out.push(l);
  }
  return out;
}

export function isLaneBlocked(e: RoadEdge, lane: Lane, s: number): boolean {
  const ws = travelToWorldS(lane.dir, e.length, s);
  for (const b of e.blockages) {
    if (b.dir === lane.dir && (b.lane === lane.index || b.lane < 0) && ws >= b.s0 - 4 && ws <= b.s1) return true;
  }
  return false;
}

export function nearestBlockageAhead(e: RoadEdge, lane: Lane, s: number): number | null {
  let best: number | null = null;
  for (const b of e.blockages) {
    if (b.dir !== lane.dir) continue;
    if (b.lane >= 0 && b.lane !== lane.index && lane.kind === 'road') continue;
    const t0 = worldToTravelS(lane.dir, e.length, b.s1);
    const stopAt = t0 - 5;
    if (stopAt >= s - 1 && (best === null || stopAt < best)) best = stopAt;
  }
  return best;
}

/** Deterministic traffic-signal phase at a junction for the current tick. */
export interface SignalState {
  greenGroup: 0 | 1 | 2; // 0/1 vehicle groups, 2 = all-red / pedestrian scramble
  amber: boolean;
  pedWalk: boolean;
  preemptGroup: 0 | 1 | null;
}

export function signalStateAt(node: RoadNode, tick: number, preemptGroup: 0 | 1 | null = null): SignalState {
  if (node.control !== 'signals') {
    return { greenGroup: 0, amber: false, pedWalk: true, preemptGroup: null };
  }
  if (preemptGroup !== null) {
    return { greenGroup: preemptGroup, amber: false, pedWalk: false, preemptGroup };
  }
  const cycle = 24; // 24 ticks = 2.4 game hours compressed signal cycle (~6s at 1x, ~12 ticks green each)
  const offset = Math.floor(node.phaseOffset * cycle);
  const phase = (((tick + offset) % cycle) + cycle) % cycle;
  if (phase < 10) return { greenGroup: 0, amber: false, pedWalk: false, preemptGroup: null };
  if (phase < 12) return { greenGroup: 0, amber: true, pedWalk: false, preemptGroup: null };
  if (phase < 22) return { greenGroup: 1, amber: false, pedWalk: false, preemptGroup: null };
  if (phase < 23) return { greenGroup: 1, amber: true, pedWalk: false, preemptGroup: null };
  return { greenGroup: 2, amber: false, pedWalk: node.crosswalks, preemptGroup: null };
}

export function roadClassOfLane(net: LaneNetwork, g: RoadGraph, lane: Lane): RoadClassId {
  return g.edges.get(lane.edgeId)!.roadClass;
}

export { normalize2 };
