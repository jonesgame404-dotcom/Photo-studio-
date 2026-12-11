import {
  isEmergency,
  vehicleMaskFor,
  VEH_MASK,
  type Id,
  type VehicleKind,
} from '../core/types';
import { clamp, clamp01 } from '../core/math';
import { ROAD_DEFS } from '../config/catalog';
import type { RoadEdge, RoadGraph, RoadGraphPatch, RoadNode } from '../roads/graph';
import { remapEdgePosition } from '../roads/graph';
import {
  laneHeadingAt,
  laneKey,
  lanePointAt,
  nearestBlockageAhead,
  signalStateAt,
  travelToWorldS,
  worldToTravelS,
  type Lane,
  type LaneConnector,
  type LaneNetwork,
} from './lanes';

export interface VehicleSpec {
  lengthM: number;
  widthM: number;
  speedFactor: number;
  accel: number;
  brake: number;
  capacity: number;
  headwaySec: number;
  minGapM: number;
  priority: number;
}

export const VEHICLE_SPECS: Record<VehicleKind, VehicleSpec> = {
  car: { lengthM: 4.4, widthM: 1.9, speedFactor: 1, accel: 2.2, brake: 4.6, capacity: 4, headwaySec: 1.1, minGapM: 1.8, priority: 2 },
  motorcycle: { lengthM: 2.2, widthM: 0.9, speedFactor: 1.05, accel: 3, brake: 5, capacity: 2, headwaySec: 0.9, minGapM: 1.5, priority: 2 },
  truck: { lengthM: 9.5, widthM: 2.5, speedFactor: 0.82, accel: 1.1, brake: 3.2, capacity: 2, headwaySec: 1.6, minGapM: 2.6, priority: 2 },
  bus: { lengthM: 11.5, widthM: 2.55, speedFactor: 0.86, accel: 1.3, brake: 3.3, capacity: 40, headwaySec: 1.5, minGapM: 2.5, priority: 1 },
  tram: { lengthM: 24, widthM: 2.5, speedFactor: 0.95, accel: 1.1, brake: 2.8, capacity: 140, headwaySec: 1.8, minGapM: 4, priority: 1 },
  taxi: { lengthM: 4.5, widthM: 1.9, speedFactor: 1.02, accel: 2.3, brake: 4.6, capacity: 3, headwaySec: 1.1, minGapM: 1.8, priority: 1 },
  ambulance: { lengthM: 5.4, widthM: 2.1, speedFactor: 1.28, accel: 2.8, brake: 5.2, capacity: 2, headwaySec: 1, minGapM: 1.8, priority: 0 },
  fire_engine: { lengthM: 8.6, widthM: 2.5, speedFactor: 1.12, accel: 1.7, brake: 4, capacity: 4, headwaySec: 1.3, minGapM: 2.4, priority: 0 },
  police: { lengthM: 4.9, widthM: 1.95, speedFactor: 1.25, accel: 2.8, brake: 5.2, capacity: 4, headwaySec: 1, minGapM: 1.8, priority: 0 },
  garbage_truck: { lengthM: 8.2, widthM: 2.5, speedFactor: 0.76, accel: 1.1, brake: 3.2, capacity: 3, headwaySec: 1.6, minGapM: 2.6, priority: 1 },
  recycling_truck: { lengthM: 8.2, widthM: 2.5, speedFactor: 0.78, accel: 1.1, brake: 3.2, capacity: 3, headwaySec: 1.6, minGapM: 2.6, priority: 1 },
  hearse: { lengthM: 5.2, widthM: 1.95, speedFactor: 0.9, accel: 1.8, brake: 4, capacity: 2, headwaySec: 1.3, minGapM: 2, priority: 1 },
  maintenance: { lengthM: 6.4, widthM: 2.3, speedFactor: 0.9, accel: 1.6, brake: 3.8, capacity: 3, headwaySec: 1.3, minGapM: 2.2, priority: 1 },
  metro_train: { lengthM: 72, widthM: 2.9, speedFactor: 1, accel: 1.1, brake: 1.6, capacity: 320, headwaySec: 2, minGapM: 10, priority: 1 },
  passenger_train: { lengthM: 96, widthM: 3, speedFactor: 1, accel: 0.9, brake: 1.5, capacity: 420, headwaySec: 2, minGapM: 15, priority: 1 },
  cargo_train: { lengthM: 120, widthM: 3, speedFactor: 0.85, accel: 0.6, brake: 1.2, capacity: 0, headwaySec: 2, minGapM: 20, priority: 2 },
  airplane: { lengthM: 38, widthM: 34, speedFactor: 1, accel: 3, brake: 4, capacity: 160, headwaySec: 3, minGapM: 50, priority: 1 },
  ship: { lengthM: 65, widthM: 14, speedFactor: 1, accel: 0.4, brake: 0.8, capacity: 240, headwaySec: 3, minGapM: 30, priority: 2 },
  bicycle: { lengthM: 1.8, widthM: 0.7, speedFactor: 1, accel: 1.6, brake: 3.5, capacity: 1, headwaySec: 0.7, minGapM: 0.9, priority: 3 },
  pedestrian: { lengthM: 0.55, widthM: 0.5, speedFactor: 1, accel: 2, brake: 4, capacity: 1, headwaySec: 0.45, minGapM: 0.45, priority: 3 },
};

export type VehicleMotionState = 'driving' | 'arrived' | 'waiting_route';

export interface Vehicle {
  id: Id;
  kind: VehicleKind;
  mask: number;
  active: boolean;
  laneId: Id;
  s: number;
  x: number;
  y: number;
  z: number;
  prevX: number;
  prevY: number;
  prevZ: number;
  viaX: number;
  viaY: number;
  viaZ: number;
  hasVia: boolean;
  angle: number;
  prevAngle: number;
  speed: number;
  desiredSpeed: number;
  route: Id[];
  connectors: Id[];
  routePos: number;
  targetS: number;
  state: VehicleMotionState;
  tripId: Id;
  lineId: Id;
  homeBuildingId: Id;
  destBuildingId: Id;
  serviceTaskId: Id;
  passengers: Id[];
  capacity: number;
  cargoTonnes: number;
  stoppedTicks: number;
  noProgressTicks: number;
  reroutes: number;
  totalDistanceM: number;
  spawnTick: number;
  netVersion: number;
  boxNodeId: Id;
  boxHoldTicks: number;
  /** Parked at curb performing multi-tick service work; occupies lane space without re-triggering arrival. */
  docked: boolean;
  lastAdvance: number;
  colorIdx: number;
  speedBias: number;
  // Scratch fields reused each tick (never serialized):
  _planAdvance: number;
  _planSpeed: number;
  _stopReason: number;
}

export interface TrafficStats {
  activeVehicles: number;
  activeRoadVehicles: number;
  activePedestrians: number;
  spawnedTotal: number;
  arrivedTotal: number;
  cancelledTotal: number;
  reroutesTotal: number;
  watchdogRecoveries: number;
  maxNoProgressSeen: number;
  avgSpeedKmh: number;
  congestionIndex: number;
  congestedEdges: number;
  blockedEdges: number;
  pooledObjects: number;
}

export interface TrafficHooks {
  onArrive: (v: Vehicle) => void;
  onCancel: (v: Vehicle, reason: 'demolished' | 'unreachable' | 'watchdog') => void;
  requestReroute: (v: Vehicle, urgent: boolean) => boolean;
}

interface BoxReservation {
  vehicleId: Id;
  ticks: number;
}

/** At most one junction crossing per tick: planVehicle validates permission & outgoing space for exactly that connector. */
const MAX_LINKS_PER_TICK = 1;
const MIN_BUMPER = 0.5;

function makePooledVehicle(): Vehicle {
  return {
    id: 0,
    kind: 'car',
    mask: VEH_MASK.CAR,
    active: false,
    laneId: -1,
    s: 0,
    x: 0,
    y: 0,
    z: 0,
    prevX: 0,
    prevY: 0,
    prevZ: 0,
    viaX: 0,
    viaY: 0,
    viaZ: 0,
    hasVia: false,
    angle: 0,
    prevAngle: 0,
    speed: 0,
    desiredSpeed: 0,
    route: [],
    connectors: [],
    routePos: 0,
    targetS: 0,
    state: 'driving',
    tripId: 0,
    lineId: 0,
    homeBuildingId: 0,
    destBuildingId: 0,
    serviceTaskId: 0,
    passengers: [],
    capacity: 4,
    cargoTonnes: 0,
    stoppedTicks: 0,
    noProgressTicks: 0,
    reroutes: 0,
    totalDistanceM: 0,
    spawnTick: 0,
    netVersion: 0,
    boxNodeId: 0,
    boxHoldTicks: 0,
    docked: false,
    lastAdvance: 0,
    colorIdx: 0,
    speedBias: 1,
    _planAdvance: 0,
    _planSpeed: 0,
    _stopReason: 0,
  };
}

export class TrafficSimulator {
  readonly vehicles = new Map<Id, Vehicle>();
  private activeIds: Id[] = [];
  private pool: Vehicle[] = [];
  private laneBuckets: Id[][] = [];
  /** Start-of-tick REAR bumper of the rearmost occupant per lane (world arc s; +1e30 when empty). */
  private tailRear0: Float64Array = new Float64Array(0);
  /** Nearest REAR bumper claimed by same-tick incoming vehicles per lane (+1e30 when none). */
  private claimedRear: Float64Array = new Float64Array(0);
  /** Furthest FRONT bumper claimed by same-tick incoming vehicles per lane (-1e30 when none). */
  private claimedFront: Float64Array = new Float64Array(0);
  private edgeCounts = new Map<Id, { count: number; speedSum: number; queued: number; cap: number }>();
  private boxReservations = new Map<Id, BoxReservation>();
  private preempt = new Map<Id, 0 | 1>();
  private approachCacheTick = -1;
  private nodeApproaches = new Map<Id, Array<{ x: number; z: number; speed: number; group: 0 | 1; major: boolean; ring: boolean; id: Id }>>();
  readonly stats: TrafficStats = {
    activeVehicles: 0,
    activeRoadVehicles: 0,
    activePedestrians: 0,
    spawnedTotal: 0,
    arrivedTotal: 0,
    cancelledTotal: 0,
    reroutesTotal: 0,
    watchdogRecoveries: 0,
    maxNoProgressSeen: 0,
    avgSpeedKmh: 0,
    congestionIndex: 0,
    congestedEdges: 0,
    blockedEdges: 0,
    pooledObjects: 0,
  };

  constructor(
    private graph: RoadGraph,
    private net: LaneNetwork,
    private hooks: TrafficHooks,
  ) {
    this.laneBuckets = Array.from({ length: Math.max(1, net.lanes.length) }, () => []);
  }

  setNetwork(net: LaneNetwork): void {
    this.net = net;
    if (this.laneBuckets.length < net.lanes.length) {
      while (this.laneBuckets.length < net.lanes.length) this.laneBuckets.push([]);
    }
    if (this.tailRear0.length < net.lanes.length) {
      this.tailRear0 = new Float64Array(net.lanes.length * 2);
      this.claimedRear = new Float64Array(net.lanes.length * 2);
      this.claimedFront = new Float64Array(net.lanes.length * 2);
    }
    this.boxReservations.clear();
    this.preempt.clear();
    this.approachCacheTick = -1;
  }

  surfaceSpeedMult = 1;

  get activeList(): readonly Id[] {
    return this.activeIds;
  }

  spawn(init: {
    id: Id;
    kind: VehicleKind;
    laneId: Id;
    s: number;
    route: Id[];
    connectors: Id[];
    targetS: number;
    tick: number;
    tripId?: Id;
    lineId?: Id;
    homeBuildingId?: Id;
    destBuildingId?: Id;
    serviceTaskId?: Id;
    passengers?: Id[];
    cargoTonnes?: number;
    colorIdx?: number;
    speedBias?: number;
  }): Vehicle | null {
    const lane = this.net.lanes[init.laneId];
    if (!lane || init.route.length === 0 || this.net.lanes[init.route[init.route.length - 1]] === undefined) return null;
    const spec = VEHICLE_SPECS[init.kind];
    const v = this.pool.pop() ?? makePooledVehicle();
    v.id = init.id;
    v.kind = init.kind;
    v.mask = vehicleMaskFor(init.kind);
    v.active = true;
    v.laneId = init.laneId;
    v.s = clamp(init.s, lane.startS, Math.max(lane.startS, lane.stopS));
    v.route = init.route.slice();
    v.connectors = init.connectors.slice();
    v.routePos = 0;
    if (v.route[0] !== init.laneId) {
      const connId = lane.outgoing.find((cid) => {
        const c = this.net.connectors[cid];
        return c.toLane === v.route[0] && (c.mask & v.mask) !== 0;
      });
      if (connId === undefined) {
        this.pool.push(v);
        return null;
      }
      v.route = [init.laneId, ...v.route];
      v.connectors = [connId, ...v.connectors];
    }
    const lastLane = this.net.lanes[v.route[v.route.length - 1]];
    v.targetS = clamp(init.targetS, lastLane.startS, Math.max(lastLane.startS, lastLane.stopS));
    v.state = 'driving';
    v.tripId = init.tripId ?? 0;
    v.lineId = init.lineId ?? 0;
    v.homeBuildingId = init.homeBuildingId ?? 0;
    v.destBuildingId = init.destBuildingId ?? 0;
    v.serviceTaskId = init.serviceTaskId ?? 0;
    v.passengers.length = 0;
    if (init.passengers) for (const p of init.passengers) v.passengers.push(p);
    v.capacity = spec.capacity;
    v.cargoTonnes = init.cargoTonnes ?? 0;
    v.stoppedTicks = 0;
    v.noProgressTicks = 0;
    v.reroutes = 0;
    v.totalDistanceM = 0;
    v.spawnTick = init.tick;
    v.netVersion = this.net.version;
    v.boxNodeId = 0;
    v.boxHoldTicks = 0;
    v.docked = false;
    v.lastAdvance = 0;
    v.colorIdx = init.colorIdx ?? init.id % 8;
    v.speedBias = clamp(init.speedBias ?? 1, 0.82, 1.15);
    v.desiredSpeed = lane.speedMps * spec.speedFactor * v.speedBias;
    v.speed = v.desiredSpeed * 0.45;
    v.hasVia = false;
    v._planAdvance = 0;
    v._planSpeed = v.speed;
    v._stopReason = 0;

    const edge = this.graph.edges.get(lane.edgeId);
    if (!edge) {
      this.pool.push(v);
      return null;
    }
    const pt = lanePointAt(lane, edge, v.s);
    const hd = laneHeadingAt(lane, edge, v.s);
    v.x = v.prevX = pt.x;
    v.y = v.prevY = pt.y;
    v.z = v.prevZ = pt.z;
    v.angle = v.prevAngle = hd.angle;

    this.vehicles.set(v.id, v);
    this.activeIds.push(v.id);
    this.stats.spawnedTotal++;
    return v;
  }

  assignRoute(v: Vehicle, lanes: readonly Id[], connectors: readonly Id[], targetS: number): boolean {
    if (lanes.length === 0) return false;
    const idx = lanes.indexOf(v.laneId);
    if (idx === 0) {
      v.route = lanes.slice();
      v.connectors = connectors.slice();
    } else if (idx > 0) {
      v.route = lanes.slice(idx);
      v.connectors = connectors.slice(idx);
    } else {
      v.route = [v.laneId, ...lanes];
      v.connectors = [];
      const cur = this.net.lanes[v.laneId];
      const firstConn = cur?.outgoing.find((cid) => this.net.connectors[cid].toLane === lanes[0] && (this.net.connectors[cid].mask & v.mask) !== 0);
      if (cur && lanes.length > 1 && firstConn === undefined) return false;
      if (firstConn !== undefined) v.connectors.push(firstConn);
      v.connectors.push(...connectors);
    }
    const last = this.net.lanes[v.route[v.route.length - 1]];
    if (!last) return false;
    v.routePos = 0;
    v.targetS = clamp(targetS, last.startS, Math.max(last.startS, last.stopS));
    v.netVersion = this.net.version;
    v.docked = false;
    v.state = 'driving';
    return true;
  }

  private _pendingRemap: Map<Id, { origEdgeId: Id; origS: number; dir: 0 | 1; kind: string; index: number; deleted: boolean }> | null = null;

  /** Call BEFORE applyRoadPatch so active arc positions are captured in root-edge coordinates. */
  prepareGraphPatch(patch: RoadGraphPatch): void {
    const deleted = new Set(patch.deletedEdges.map((e) => e.id));
    const snap = new Map<Id, { origEdgeId: Id; origS: number; dir: 0 | 1; kind: string; index: number; deleted: boolean }>();
    for (const id of this.activeIds) {
      const v = this.vehicles.get(id);
      if (!v || !v.active) continue;
      const lane = this.net.lanes[v.laneId];
      if (!lane) continue;
      const e = this.graph.edges.get(lane.edgeId);
      const origin = e?.origin;
      const origEdgeId = origin?.edgeId ?? lane.edgeId;
      const worldS = e ? travelToWorldS(lane.dir, e.length, v.s) : v.s;
      const origS = origin && e
        ? origin.s0 + clamp(worldS / Math.max(0.01, e.length), 0, 1) * (origin.s1 - origin.s0)
        : worldS;
      snap.set(v.id, { origEdgeId, origS, dir: lane.dir, kind: lane.kind, index: lane.index, deleted: deleted.has(lane.edgeId) });
    }
    this._pendingRemap = snap;
  }

  /** Call AFTER applyRoadPatch + buildLaneNetwork to re-anchor vehicles without visual jumps. */
  handleGraphPatch(net: LaneNetwork): void {
    const snap = this._pendingRemap;
    this._pendingRemap = null;
    for (const id of this.activeIds.slice()) {
      const v = this.vehicles.get(id);
      if (!v || !v.active) continue;
      const rec = snap?.get(id);
      if (!rec || rec.deleted) {
        this.cancelVehicle(v, 'demolished');
        continue;
      }
      const rem = remapEdgePosition(this.graph, rec.origEdgeId, rec.origS);
      const edgeId = rem?.edgeId ?? rec.origEdgeId;
      const s = rem?.s ?? rec.origS;
      const edge = this.graph.edges.get(edgeId);
      if (!edge) {
        this.cancelVehicle(v, 'demolished');
        continue;
      }
      const candidates = net.edgeLaneIds.get(edgeId) ?? [];
      let newLaneId = -1;
      const wantIndex = rec.index;
      for (const lid of candidates) {
        const l = net.lanes[lid];
        if (l.dir === rec.dir && l.kind === rec.kind && (l.mask & v.mask) !== 0) {
          if (newLaneId < 0) newLaneId = lid;
          if (l.index === Math.min(wantIndex, l.count - 1)) {
            newLaneId = lid;
            break;
          }
        }
      }
      if (newLaneId < 0) {
        this.cancelVehicle(v, 'demolished');
        continue;
      }
      const nl = net.lanes[newLaneId];
      v.laneId = newLaneId;
      v.s = clamp(worldToTravelS(nl.dir, edge.length, s), nl.startS, Math.max(nl.startS, nl.stopS));
      const pt = lanePointAt(nl, edge, v.s);
      v.x = v.prevX = pt.x;
      v.y = v.prevY = pt.y;
      v.z = v.prevZ = pt.z;
      v.netVersion = -1;
      const ok = this.hooks.requestReroute(v, true);
      if (!ok) v.state = 'waiting_route';
    }
    this.setNetwork(net);
  }

  step(tick: number): void {
    const net = this.net;
    const g = this.graph;
    if (this.laneBuckets.length < net.lanes.length) this.setNetwork(net);
    for (let i = 0; i < net.lanes.length; i++) this.laneBuckets[i].length = 0;
    this.edgeCounts.clear();
    this.preempt.clear();
    this.approachCacheTick = tick;
    this.nodeApproaches.clear();

    // Age junction reservations; guard against orphaned holds.
    for (const [nodeId, r] of this.boxReservations) {
      const owner = this.vehicles.get(r.vehicleId);
      if (!owner || !owner.active || r.ticks > 20) this.boxReservations.delete(nodeId);
      else r.ticks++;
    }

    // Bucket active vehicles by lane & detect stale network versions / emergencies.
    let roadCount = 0;
    let pedCount = 0;
    for (let i = 0; i < this.activeIds.length; i++) {
      const v = this.vehicles.get(this.activeIds[i])!;
      if (!v.active) continue;
      v.prevX = v.x;
      v.prevY = v.y;
      v.prevZ = v.z;
      v.prevAngle = v.angle;
      v.hasVia = false;

      let lane = net.lanes[v.laneId];
      if (!lane) {
        this.cancelVehicle(v, 'demolished');
        continue;
      }
      if (v.netVersion !== net.version || v.routePos >= v.route.length || v.route[v.routePos] !== v.laneId) {
        const ok = this.hooks.requestReroute(v, true);
        if (!ok && (v.routePos >= v.route.length || v.route[v.routePos] !== v.laneId)) {
          v.noProgressTicks++;
          if (v.noProgressTicks > 8) {
            this.cancelVehicle(v, 'unreachable');
            continue;
          }
          v._planAdvance = 0;
          v._planSpeed = 0;
          this.laneBuckets[lane.id].push(v.id);
          continue;
        }
        lane = net.lanes[v.laneId];
      }
      if (v.kind === 'pedestrian' || v.kind === 'bicycle') pedCount++;
      else roadCount++;

      this.laneBuckets[lane.id].push(v.id);

      if (isEmergency(v.kind) && v.routePos < v.connectors.length) {
        const conn = net.connectors[v.connectors[v.routePos]];
        const node = g.nodes.get(lane.toNode);
        if (conn && node?.control === 'signals' && lane.stopS - v.s < 70) {
          const existing = this.preempt.get(node.id);
          if (existing === undefined) this.preempt.set(node.id, conn.signalGroup);
        }
      }
    }

    // Sort each lane front-to-back (insertion sort: nearly sorted across ticks).
    const vehiclesById = this.vehicles;
    for (let li = 0; li < net.lanes.length; li++) {
      const bucket = this.laneBuckets[li];
      for (let i = 1; i < bucket.length; i++) {
        const curId = bucket[i];
        const curS = vehiclesById.get(curId)!.s;
        let j = i - 1;
        while (j >= 0) {
          const prevId = bucket[j];
          const prevS = vehiclesById.get(prevId)!.s;
          if (prevS > curS || (prevS === curS && prevId < curId)) break;
          bucket[j + 1] = prevId;
          j--;
        }
        bucket[j + 1] = curId;
      }
    }

    if (this.tailRear0.length < net.lanes.length) {
      this.tailRear0 = new Float64Array(net.lanes.length * 2);
      this.claimedRear = new Float64Array(net.lanes.length * 2);
      this.claimedFront = new Float64Array(net.lanes.length * 2);
    }
    for (let li = 0; li < net.lanes.length; li++) {
      const bucket = this.laneBuckets[li];
      this.claimedRear[li] = 1e30;
      this.claimedFront[li] = -1e30;
      if (bucket.length === 0) {
        this.tailRear0[li] = 1e30;
      } else {
        const tail = vehiclesById.get(bucket[bucket.length - 1])!;
        this.tailRear0[li] = tail.s - VEHICLE_SPECS[tail.kind].lengthM * 0.5;
      }
    }

    // Pass A: compute safe advance & speed for every active vehicle.
    for (let i = 0; i < this.activeIds.length; i++) {
      const v = this.vehicles.get(this.activeIds[i])!;
      if (!v.active) continue;
      this.planVehicle(v, tick);
    }

    // Pass B: integrate simultaneously.
    let speedSumKmh = 0;
    let speedSamples = 0;
    for (let i = 0; i < this.activeIds.length; i++) {
      const id = this.activeIds[i];
      const v = this.vehicles.get(id)!;
      if (!v.active) continue;
      this.integrateVehicle(v, tick);
      if (!v.active) continue;
      if (v.kind !== 'pedestrian') {
        speedSumKmh += v.speed * 3.6;
        speedSamples++;
      }
      this.accumulateEdge(v);
    }

    // Compact active list.
    let w = 0;
    for (let i = 0; i < this.activeIds.length; i++) {
      const id = this.activeIds[i];
      const v = this.vehicles.get(id);
      if (v && v.active) this.activeIds[w++] = id;
    }
    this.activeIds.length = w;

    this.updateEdgeMetrics(tick);
    this.stats.activeVehicles = w;
    this.stats.activeRoadVehicles = roadCount;
    this.stats.activePedestrians = pedCount;
    this.stats.avgSpeedKmh = speedSamples > 0 ? speedSumKmh / speedSamples : 0;
    this.stats.pooledObjects = this.pool.length;
  }

  private planVehicle(v: Vehicle, tick: number): void {
    if (v.docked) {
      v._planAdvance = 0;
      v._planSpeed = 0;
      v.speed = 0;
      return;
    }
    const net = this.net;
    const g = this.graph;
    const spec = VEHICLE_SPECS[v.kind];
    const lane = net.lanes[v.laneId];
    const edge = g.edges.get(lane.edgeId);
    if (!lane || !edge) {
      v._planAdvance = 0;
      v._planSpeed = 0;
      return;
    }
    const isLast = v.routePos >= v.route.length - 1;
    const endLimit = isLast ? Math.min(v.targetS, lane.stopS) : lane.stopS;
    const dt = lane.moveSeconds;
    const condFactor = clamp(edge.condition / 100, 0.4, 1);
    const weatherMult = lane.kind === 'road' || lane.kind === 'tram' ? this.surfaceSpeedMult : 1;
    const v0 = Math.max(1.2, lane.speedMps * spec.speedFactor * v.speedBias * condFactor * weatherMult);
    v.desiredSpeed = v0;

    let limitS = endLimit;
    let stopCode = 0;

    // Leader on same lane.
    const bucket = this.laneBuckets[lane.id];
    const halfSelf = spec.lengthM * 0.5;
    const myFront = v.s + halfSelf;
    let leader: Vehicle | null = null;
    let gap = Infinity;
    let gapLeadSpeed = v0;
    let selfIdx = -1;
    for (let i = 0; i < bucket.length; i++) {
      if (bucket[i] === v.id) {
        selfIdx = i;
        break;
      }
    }
    // Bucket is sorted front-to-back: the nearest active vehicle immediately before selfIdx is the true leader.
    for (let j = selfIdx - 1; j >= 0; j--) {
      const other = this.vehicles.get(bucket[j]);
      if (other && other.active && other.s >= v.s - 0.01) {
        leader = other;
        break;
      }
    }
    if (leader) {
      const leadSpec = VEHICLE_SPECS[leader.kind];
      gap = leader.s - leadSpec.lengthM * 0.5 - myFront - spec.minGapM;
      gapLeadSpeed = leader.speed;
    }
    // Same-tick entrant claiming a landing spot ahead on THIS lane acts as a stationary virtual leader.
    const ownClaimFront = this.claimedFront[lane.id];
    if (ownClaimFront > myFront + 0.01 && this.claimedRear[lane.id] < 1e29) {
      const cg = this.claimedRear[lane.id] - myFront - spec.minGapM;
      if (cg < gap) {
        gap = cg;
        gapLeadSpeed = 0;
      }
    }
    if (!leader && !isLast && v.routePos < v.connectors.length) {
      // Look through the connector to current tail OR same-tick entrants on the next lane.
      const conn = net.connectors[v.connectors[v.routePos]];
      if (conn) {
        const nextLane = net.lanes[conn.toLane];
        const cc = connectorTravelCost(conn);
        const distFromFront = Math.max(0, lane.stopS - myFront) + cc;
        const obsRear = Math.min(this.tailRear0[nextLane.id], this.claimedRear[nextLane.id]);
        if (obsRear < 1e29) {
          const ng = distFromFront + (obsRear - nextLane.startS) - spec.minGapM;
          if (ng < gap) {
            gap = ng;
            const nextBucket = this.laneBuckets[nextLane.id];
            const tailId = nextBucket[nextBucket.length - 1];
            const tail = tailId !== undefined ? this.vehicles.get(tailId) : undefined;
            gapLeadSpeed = this.tailRear0[nextLane.id] <= this.claimedRear[nextLane.id] ? tail?.speed ?? 0 : 0;
          }
        } else if (gap === Infinity) {
          gap = distFromFront + 30;
          gapLeadSpeed = v0;
        }
      }
    }

    // Blockages (accidents, debris, flood, quake).
    const blockS = nearestBlockageAhead(edge, lane, v.s);
    if (blockS !== null && blockS < limitS) {
      const responderHere = edge.blockages.some((b) => b.reason === 'accident' && b.responderVehicleId && Math.abs(b.s0 - v.s) < 18);
      if (!(isEmergency(v.kind) && responderHere)) {
        limitS = Math.max(v.s, blockS - halfSelf);
        stopCode = 4;
      }
    }

    // Junction control at stop line.
    if (!isLast && v.routePos < v.connectors.length && limitS >= lane.stopS - 0.01) {
      const conn = net.connectors[v.connectors[v.routePos]];
      if (conn) {
        const perm = this.junctionPermission(v, lane, conn, tick);
        if (!perm.allowed) {
          limitS = Math.max(v.s, Math.min(limitS, lane.stopS - halfSelf - 0.3));
          stopCode = perm.reason;
        }
      }
    }

    // Arrival curb cap.
    if (isLast && endLimit <= v.s + 0.35) {
      v._planAdvance = Math.max(0, endLimit - v.s);
      v._planSpeed = 0;
      v._stopReason = 5;
      return;
    }

    // IDM longitudinal model + hard kinematic non-overlap cap.
    let speed = v.speed;
    const distToLimit = Math.max(0, limitS - halfSelf - v.s);
    let targetSpeed = v0;
    if (distToLimit < Math.max(18, v.speed * 3.5)) {
      targetSpeed = Math.min(targetSpeed, Math.sqrt(Math.max(0, 2 * spec.brake * 0.75 * distToLimit)));
    }
    if (Number.isFinite(gap)) {
      const leadSpeed = gapLeadSpeed;
      const dv = speed - leadSpeed;
      const sStar = spec.minGapM + Math.max(0, speed * spec.headwaySec + (speed * dv) / (2 * Math.sqrt(spec.accel * spec.brake)));
      const free = 1 - Math.pow(clamp01(speed / v0), 4);
      const interaction = Math.pow(sStar / Math.max(spec.minGapM, gap), 2);
      const acc = clamp(spec.accel * (free - interaction), -spec.brake * 1.6, spec.accel);
      speed = Math.max(0, speed + acc * dt);
      const safeGapSpeed = Math.max(0, (gap - MIN_BUMPER) / Math.max(1, dt * 0.5)) + leadSpeed * 0.35;
      speed = Math.min(speed, safeGapSpeed);
    }
    if (stopCode !== 0 && distToLimit < 2.5) speed = Math.min(speed, distToLimit / Math.max(1, dt * 0.25));
    if (distToLimit < Math.max(15, speed * dt) && stopCode !== 0) {
      speed = Math.min(speed, targetSpeed);
    }
    speed = clamp(speed, 0, v0);

    let maxMove = speed * dt;
    // Hard non-overlap cap: never assume uncommitted leader motion (leader may be held at a red light or full box).
    if (Number.isFinite(gap)) maxMove = Math.min(maxMove, Math.max(0, gap - MIN_BUMPER));
    if (stopCode !== 0) maxMove = Math.min(maxMove, distToLimit);
    if (isLast) maxMove = Math.min(maxMove, Math.max(0, endLimit - v.s));

    // Prevent junction box entry unless downstream space is guaranteed.
    if (!isLast && v.routePos < v.connectors.length && stopCode === 0 && v.s + maxMove >= lane.stopS - halfSelf) {
      const conn = net.connectors[v.connectors[v.routePos]];
      if (conn) {
        const nextLane = net.lanes[conn.toLane];
        const cc = connectorTravelCost(conn);
        const pastLine = Math.max(0, v.s + maxMove - lane.stopS);
        const entryS = nextLane.startS + Math.max(0, pastLine - cc);
        const entryFront = entryS + halfSelf;
        const obsRear = Math.min(this.tailRear0[nextLane.id], this.claimedRear[nextLane.id]);
        const clearOfTail = obsRear > 1e29 || entryFront + spec.minGapM + MIN_BUMPER <= obsRear;
        const fullBodyFits = obsRear > 1e29 || nextLane.startS + spec.lengthM + spec.minGapM + MIN_BUMPER <= obsRear || pastLine >= cc + spec.lengthM;
        if (!clearOfTail || !fullBodyFits) {
          maxMove = Math.min(maxMove, Math.max(0, lane.stopS - halfSelf - 0.3 - v.s));
          speed = Math.min(speed, maxMove / dt);
          stopCode = 6;
        } else if (v.kind !== 'pedestrian' && v.kind !== 'bicycle') {
          const res = this.boxReservations.get(conn.nodeId);
          const crossTraffic = this.hasConflictingBoxUser(conn, v);
          if ((res && res.vehicleId !== v.id && res.ticks < 16) || crossTraffic) {
            maxMove = Math.min(maxMove, Math.max(0, lane.stopS - halfSelf - 0.3 - v.s));
            speed = Math.min(speed, maxMove / dt);
            stopCode = 2;
          } else {
            this.boxReservations.set(conn.nodeId, { vehicleId: v.id, ticks: 0 });
            v.boxNodeId = conn.nodeId;
            this.claimedRear[nextLane.id] = Math.min(this.claimedRear[nextLane.id], entryS - halfSelf);
            this.claimedFront[nextLane.id] = Math.max(this.claimedFront[nextLane.id], entryFront);
          }
        } else {
          this.claimedRear[nextLane.id] = Math.min(this.claimedRear[nextLane.id], entryS - halfSelf);
          this.claimedFront[nextLane.id] = Math.max(this.claimedFront[nextLane.id], entryFront);
        }
      }
    }

    v._planSpeed = speed;
    v._planAdvance = Math.max(0, maxMove);
    v._stopReason = stopCode;
  }

  private hasConflictingBoxUser(conn: LaneConnector, v: Vehicle): boolean {
    // Allow compatible same-direction streams to follow; cross streams enter one platoon at a time.
    const approaches = this.getNodeApproaches(conn.nodeId);
    const spec = VEHICLE_SPECS[v.kind];
    void spec;
    for (let i = 0; i < approaches.length; i++) {
      const a = approaches[i];
      if (a.id === v.id || a.speed < 2.5) continue;
      if (a.ring && !conn.onRing) return true;
      if (a.group !== conn.signalGroup) {
        const d = Math.hypot(a.x - v.x, a.z - v.z);
        if (d < 16 && a.speed > 4) return true;
      }
    }
    return false;
  }

  private junctionPermission(v: Vehicle, lane: Lane, conn: LaneConnector, tick: number): { allowed: boolean; reason: number } {
    const node = this.graph.nodes.get(conn.nodeId);
    if (!node || node.edges.length < 3) return { allowed: true, reason: 0 };
    const emergency = isEmergency(v.kind);
    const isPed = v.kind === 'pedestrian';
    const isBike = v.kind === 'bicycle';

    if (node.control === 'signals') {
      const sig = signalStateAt(node, tick, this.preempt.get(node.id) ?? null);
      if (isPed) {
        if (sig.pedWalk || sig.greenGroup === conn.signalGroup) return { allowed: true, reason: 0 };
        return { allowed: false, reason: 1 };
      }
      if (emergency) return { allowed: true, reason: 0 };
      if (sig.greenGroup === conn.signalGroup && !sig.amber) return { allowed: true, reason: 0 };
      if (sig.amber && lane.stopS - v.s < 8 && v.speed > 4) return { allowed: true, reason: 0 };
      // Right turn on red after a complete stop when no close conflicting stream.
      if (conn.rightTurn && !isBike && v.stoppedTicks >= 1 && !this.hasConflictingBoxUser(conn, v)) {
        return { allowed: true, reason: 0 };
      }
      return { allowed: false, reason: 1 };
    }

    if (conn.yieldToRing) {
      if (this.ringBusy(conn.nodeId, v)) return { allowed: false, reason: 2 };
      return { allowed: true, reason: 0 };
    }

    if (isPed) {
      return this.hasConflictingBoxUser(conn, v) && v.stoppedTicks < 2 ? { allowed: false, reason: 2 } : { allowed: true, reason: 0 };
    }

    if (node.control === 'stop' || node.control === 'priority' || node.control === 'custom') {
      const minor = this.isMinorApproach(lane, conn);
      if (node.control === 'stop' || minor) {
        if (!emergency && v.stoppedTicks < 1 && lane.stopS - v.s < 6) return { allowed: false, reason: 3 };
        if (!emergency && this.conflictingStreamNear(conn.nodeId, conn, v)) return { allowed: false, reason: 2 };
      }
    }
    return { allowed: true, reason: 0 };
  }

  private isMinorApproach(lane: Lane, conn: LaneConnector): boolean {
    const e = this.graph.edges.get(lane.edgeId);
    if (!e) return false;
    const def = ROAD_DEFS[e.roadClass];
    if (def.highwayOnly || def.id === 'ramp') return false;
    const node = this.graph.nodes.get(conn.nodeId);
    if (!node) return false;
    const myRank = def.lanesFwd + def.lanesBack + def.speedKmh / 40;
    let maxOther = myRank;
    for (const eid of node.edges) {
      if (eid === e.id) continue;
      const oe = this.graph.edges.get(eid);
      if (!oe) continue;
      const od = ROAD_DEFS[oe.roadClass];
      maxOther = Math.max(maxOther, od.lanesFwd + od.lanesBack + od.speedKmh / 40);
    }
    if (myRank < maxOther - 0.5) return true;
    // Equal-rank uncontrolled T/X: turning left across opposing through traffic yields.
    return conn.kind === 'left';
  }

  private getNodeApproaches(nodeId: Id) {
    let list = this.nodeApproaches.get(nodeId);
    if (list) return list;
    list = [];
    const net = this.net;
    const g = this.graph;
    for (let i = 0; i < this.activeIds.length; i++) {
      const id = this.activeIds[i];
      const v = this.vehicles.get(id)!;
      if (!v.active) continue;
      const lane = net.lanes[v.laneId];
      if (!lane) continue;
      const nearCurrent = lane.toNode === nodeId && lane.stopS - v.s < 48;
      const insideBox = v.boxNodeId === nodeId && v.lastAdvance > 0.2;
      if (!nearCurrent && !insideBox) continue;
      const e = g.edges.get(lane.edgeId);
      const def = e ? ROAD_DEFS[e.roadClass] : ROAD_DEFS.two_lane;
      const conn = v.routePos < v.connectors.length ? net.connectors[v.connectors[v.routePos]] : undefined;
      list.push({
        x: v.x,
        z: v.z,
        speed: v.speed,
        group: conn?.signalGroup ?? (Math.abs(v.x - (g.nodes.get(nodeId)?.x ?? v.x)) > Math.abs(v.z - (g.nodes.get(nodeId)?.z ?? v.z)) ? 0 : 1),
        major: def.lanesFwd + def.lanesBack >= 4 || def.highwayOnly,
        ring: !!e?.roundaboutId || !!conn?.onRing,
        id: v.id,
      });
    }
    this.nodeApproaches.set(nodeId, list);
    return list;
  }

  private ringBusy(nodeId: Id, self: Vehicle): boolean {
    const approaches = this.getNodeApproaches(nodeId);
    for (let i = 0; i < approaches.length; i++) {
      const a = approaches[i];
      if (a.id === self.id) continue;
      if (a.ring && (a.speed > 0.8 || Math.hypot(a.x - self.x, a.z - self.z) < 18)) return true;
    }
    return false;
  }

  private conflictingStreamNear(nodeId: Id, conn: LaneConnector, self: Vehicle): boolean {
    const approaches = this.getNodeApproaches(nodeId);
    for (let i = 0; i < approaches.length; i++) {
      const a = approaches[i];
      if (a.id === self.id) continue;
      if (conn.kind === 'right' && a.group === conn.signalGroup && !a.ring) continue;
      const d = Math.hypot(a.x - self.x, a.z - self.z);
      if (d < Math.max(14, a.speed * 2.6) && (a.speed > 1.2 || d < 9)) return true;
    }
    return false;
  }

  private integrateVehicle(v: Vehicle, tick: number): void {
    if (v.docked) {
      v.speed = 0;
      v.lastAdvance = 0;
      return;
    }
    const net = this.net;
    const g = this.graph;
    const spec = VEHICLE_SPECS[v.kind];
    let remain = v._planAdvance;
    v.speed = v._planSpeed;
    let moved = 0;
    let links = 0;
    let arrived = false;

    while (links < MAX_LINKS_PER_TICK && v.active) {
      const lane = net.lanes[v.laneId];
      const edge = lane ? g.edges.get(lane.edgeId) : undefined;
      if (!lane || !edge) {
        this.cancelVehicle(v, 'demolished');
        return;
      }
      const isLast = v.routePos >= v.route.length - 1;
      const endS = isLast ? Math.min(v.targetS, lane.stopS) : lane.stopS;
      const available = Math.max(0, endS - v.s);

      if (remain <= available + 1e-6) {
        const step = Math.min(remain, available);
        v.s += step;
        moved += step;
        remain -= step;
        if (isLast && v.s >= endS - 0.05 && v.routePos === v.route.length - 1) {
          arrived = true;
        }
        break;
      }

      if (isLast) {
        v.s = endS;
        moved += available;
        arrived = true;
        break;
      }

      // Reaching stop line: only cross if plan allowed reaching it without a stop cap.
      if (v._stopReason !== 0 && v._stopReason !== 5) {
        const step = Math.min(remain, available);
        v.s += step;
        moved += step;
        break;
      }

      if (v.routePos >= v.connectors.length || v.routePos + 1 >= v.route.length) {
        // Route requires revalidation.
        v.s = Math.max(v.s, endS - VEHICLE_SPECS[v.kind].lengthM * 0.5 - 0.4);
        v.netVersion = -1;
        break;
      }

      const conn = net.connectors[v.connectors[v.routePos]];
      const nextLane = net.lanes[v.route[v.routePos + 1]];
      if (!conn || !nextLane || conn.fromLane !== lane.id || conn.toLane !== nextLane.id) {
        v.netVersion = -1;
        break;
      }
      // Spend distance to stop line + junction connector length, then continue on next lane.
      const toLine = available;
      remain -= toLine;
      moved += toLine;
      const mid = conn._pts[Math.floor((conn._pts.length - 1) * 0.5)];
      v.viaX = mid.x;
      v.viaY = mid.y;
      v.viaZ = mid.z;
      v.hasVia = true;
      const connCost = connectorTravelCost(conn);
      if (remain < connCost) {
        remain = 0;
      } else {
        remain -= connCost;
        moved += connCost;
      }
      v.laneId = nextLane.id;
      v.routePos++;
      // Apply leftover movement along the outgoing lane so actual position matches planVehicle's claim,
      // then stop: the next junction requires a fresh permission & gap plan next tick.
      const nextIsLast = v.routePos >= v.route.length - 1;
      const nextEnd = nextIsLast ? Math.min(v.targetS, nextLane.stopS) : nextLane.stopS;
      const onNext = Math.min(remain, Math.max(0, nextEnd - nextLane.startS));
      v.s = nextLane.startS + onNext;
      moved += onNext;
      remain -= onNext;
      v.boxNodeId = conn.nodeId;
      links++;
      break;
    }

    const lane = net.lanes[v.laneId];
    const edge = g.edges.get(lane.edgeId)!;
    const pt = lanePointAt(lane, edge, v.s);
    const hd = laneHeadingAt(lane, edge, v.s);
    v.x = pt.x;
    v.y = pt.y;
    v.z = pt.z;
    // Smooth heading wrap-around.
    let da = hd.angle - v.angle;
    while (da > Math.PI) da -= Math.PI * 2;
    while (da < -Math.PI) da += Math.PI * 2;
    v.angle += da;
    v.lastAdvance = moved;
    v.totalDistanceM += moved;
    v.speed = moved > 0.05 ? Math.min(v.speed, Math.max(v.speed * 0.4, moved / lane.moveSeconds)) : Math.min(v.speed, 0.5);

    if (moved < 0.25) {
      v.stoppedTicks++;
      if (v.desiredSpeed > 1.5 && tick - v.spawnTick > 4) v.noProgressTicks++;
    } else {
      v.stoppedTicks = 0;
      v.noProgressTicks = Math.max(0, v.noProgressTicks - 2);
    }
    if (v.noProgressTicks > this.stats.maxNoProgressSeen) this.stats.maxNoProgressSeen = v.noProgressTicks;

    if (v.boxNodeId && v.s > lane.startS + spec.lengthM + 2) v.boxNodeId = 0;

    if (arrived) {
      this.arriveVehicle(v);
      return;
    }

    if (v.noProgressTicks === 36 || v.noProgressTicks === 80) {
      v.reroutes++;
      this.stats.reroutesTotal++;
      const ok = this.hooks.requestReroute(v, true);
      if (ok) v.noProgressTicks = Math.min(v.noProgressTicks, 20);
    } else if (v.noProgressTicks > 150) {
      // Never teleport: only cancel trips that have been immobile for 15 game hours,
      // returning passengers to trip management for re-planning at their current curb.
      this.stats.watchdogRecoveries++;
      this.cancelVehicle(v, 'watchdog');
    }
  }

  private accumulateEdge(v: Vehicle): void {
    const lane = this.net.lanes[v.laneId];
    if (!lane || lane.kind !== 'road') return;
    let acc = this.edgeCounts.get(lane.edgeId);
    if (!acc) {
      const e = this.graph.edges.get(lane.edgeId);
      const def = e ? ROAD_DEFS[e.roadClass] : ROAD_DEFS.two_lane;
      const lanes = Math.max(1, def.lanesFwd + def.lanesBack);
      // Reference vehicles simultaneously occupying segment comfortably at ~12m spacing.
      acc = { count: 0, speedSum: 0, queued: 0, cap: Math.max(4, ((e?.length ?? 100) / 11) * lanes) };
      this.edgeCounts.set(lane.edgeId, acc);
    }
    acc.count += v.kind === 'truck' || v.kind === 'bus' ? 1.6 : 1;
    acc.speedSum += v.speed;
    if (v.speed < 1.5) acc.queued++;
  }

  private updateEdgeMetrics(tick: number): void {
    let congested = 0;
    let blocked = 0;
    let congSum = 0;
    let roadEdges = 0;
    for (const e of this.graph.edges.values()) {
      const def = ROAD_DEFS[e.roadClass];
      if (def.id === 'ped_path' || def.id === 'cycle_path') {
        e.vehicleCount = 0;
        continue;
      }
      roadEdges++;
      const acc = this.edgeCounts.get(e.id);
      const count = acc?.count ?? 0;
      e.vehicleCount = Math.round(count);
      if (e.blockages.length > 0) blocked++;
      if (!acc || acc.count === 0) {
        e.avgSpeedKmh = e.avgSpeedKmh * 0.85 + Math.min(e.rules.speedKmh, def.speedKmh) * 0.15;
        e.congestion = e.congestion * 0.85;
      } else {
        const avgMps = acc.speedSum / Math.max(1, acc.count);
        e.avgSpeedKmh = e.avgSpeedKmh * 0.7 + avgMps * 3.6 * 0.3;
        const density = clamp01(acc.count / Math.max(1, acc.cap));
        const queueRatio = clamp01(acc.queued / Math.max(1, acc.count));
        const slowRatio = clamp01(1 - avgMps / Math.max(2, laneSpeedRef(e)));
        const target = clamp01(density * 0.55 + queueRatio * 0.65 + slowRatio * 0.35 + (e.blockages.length ? 0.25 : 0));
        e.congestion = e.congestion * 0.75 + target * 0.25;
      }
      congSum += e.congestion;
      if (e.congestion > 0.62) congested++;
    }
    this.stats.congestedEdges = congested;
    this.stats.blockedEdges = blocked;
    this.stats.congestionIndex = roadEdges ? congSum / roadEdges : 0;
    void tick;
  }

  private arriveVehicle(v: Vehicle): void {
    if (!v.active) return;
    v.state = 'arrived';
    this.stats.arrivedTotal++;
    this.hooks.onArrive(v);
    // onArrive may continue a multi-stop service/shuttle journey by assigning a new route (state -> 'driving').
    if (v.state === 'arrived') this.recycle(v);
  }

  cancelVehicle(v: Vehicle, reason: 'demolished' | 'unreachable' | 'watchdog'): void {
    if (!v.active) return;
    this.stats.cancelledTotal++;
    this.hooks.onCancel(v, reason);
    this.recycle(v);
  }

  private recycle(v: Vehicle): void {
    v.active = false;
    if (v.boxNodeId) {
      const r = this.boxReservations.get(v.boxNodeId);
      if (r && r.vehicleId === v.id) this.boxReservations.delete(v.boxNodeId);
      v.boxNodeId = 0;
    }
    this.vehicles.delete(v.id);
    v.passengers.length = 0;
    v.route.length = 0;
    v.connectors.length = 0;
    if (this.pool.length < 4096) this.pool.push(v);
  }

  clear(): void {
    for (const v of this.vehicles.values()) {
      v.active = false;
      if (this.pool.length < 4096) this.pool.push(v);
    }
    this.vehicles.clear();
    this.activeIds.length = 0;
    this.boxReservations.clear();
  }

  serializeCounters(): Pick<TrafficStats, 'spawnedTotal' | 'arrivedTotal' | 'cancelledTotal' | 'reroutesTotal' | 'watchdogRecoveries' | 'maxNoProgressSeen'> {
    return {
      spawnedTotal: this.stats.spawnedTotal,
      arrivedTotal: this.stats.arrivedTotal,
      cancelledTotal: this.stats.cancelledTotal,
      reroutesTotal: this.stats.reroutesTotal,
      watchdogRecoveries: this.stats.watchdogRecoveries,
      maxNoProgressSeen: this.stats.maxNoProgressSeen,
    };
  }

  restoreCounters(c: Partial<TrafficStats> | undefined): void {
    if (!c) return;
    this.stats.spawnedTotal = c.spawnedTotal ?? 0;
    this.stats.arrivedTotal = c.arrivedTotal ?? 0;
    this.stats.cancelledTotal = c.cancelledTotal ?? 0;
    this.stats.reroutesTotal = c.reroutesTotal ?? 0;
    this.stats.watchdogRecoveries = c.watchdogRecoveries ?? 0;
    this.stats.maxNoProgressSeen = c.maxNoProgressSeen ?? 0;
  }

  /** Snapshot minimal active vehicles for save/resume (re-linked to trips on load). */
  serializeVehicles(): Array<{
    id: Id;
    kind: VehicleKind;
    edgeId: Id;
    dir: 0 | 1;
    laneKind: string;
    laneIndex: number;
    s: number;
    speed: number;
    tripId: Id;
    lineId: Id;
    homeBuildingId: Id;
    destBuildingId: Id;
    serviceTaskId: Id;
    passengers: Id[];
    cargoTonnes: number;
    spawnTick: number;
    colorIdx: number;
  }> {
    const out: ReturnType<TrafficSimulator['serializeVehicles']> = [];
    for (const id of this.activeIds) {
      const v = this.vehicles.get(id)!;
      if (!v.active) continue;
      const lane = this.net.lanes[v.laneId];
      if (!lane) continue;
      out.push({
        id: v.id,
        kind: v.kind,
        edgeId: lane.edgeId,
        dir: lane.dir,
        laneKind: lane.kind,
        laneIndex: lane.index,
        s: Math.round(v.s * 100) / 100,
        speed: Math.round(v.speed * 100) / 100,
        tripId: v.tripId,
        lineId: v.lineId,
        homeBuildingId: v.homeBuildingId,
        destBuildingId: v.destBuildingId,
        serviceTaskId: v.serviceTaskId,
        passengers: v.passengers.slice(),
        cargoTonnes: v.cargoTonnes,
        spawnTick: v.spawnTick,
        colorIdx: v.colorIdx,
      });
    }
    return out;
  }
}

function connectorTravelCost(conn: LaneConnector): number {
  return Math.min(conn.length, Math.max(2, conn.length * 0.65));
}

function laneSpeedRef(e: RoadEdge): number {
  return Math.min(e.rules.speedKmh, ROAD_DEFS[e.roadClass].speedKmh) / 3.6;
}

/** Helper for tests & placement: find a lane key matching saved vehicle position. */
export function savedLaneKey(edgeId: Id, dir: 0 | 1, kind: string, index: number): string {
  return laneKey(edgeId, dir, kind as 'road' | 'tram' | 'bike' | 'ped', index);
}
