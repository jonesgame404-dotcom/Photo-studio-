import {
  MAP_CELLS,
  VEH_MASK,
  type Id,
  type TransitMode,
  type ValidationIssue,
  type VehicleKind,
  type Vec3,
} from '../core/types';
import { clamp, polylineLengths, projectOnPolyline, samplePolyline, sampleQuadBezier } from '../core/math';
import { ROAD_DEFS, getBuildingDef } from '../config/catalog';
import type { BuildingManager } from '../buildings/manager';
import type { RoadGraph } from '../roads/graph';
import { cellCenterX, cellCenterZ, cellIndex, waterDepthAtCell, worldToCellX, worldToCellZ, type TerrainState } from '../world/terrain';
import type { InfraManager, InfraLine } from '../utilities/infra';
import type { ZoneSystem } from '../zoning/zones';
import type { TripPurpose } from '../citizens/population';

export const TRANSIT_MODE_DEFS: Record<TransitMode, {
  name: string;
  vehicle: VehicleKind;
  capacity: number;
  speedMps: number;
  baseUpkeepMonth: number;
  vehicleUpkeepMonth: number;
  defaultFareCents: number;
  color: string;
  guided: boolean;
}> = {
  bus: { name: 'Bus', vehicle: 'bus', capacity: 40, speedMps: 9, baseUpkeepMonth: 180, vehicleUpkeepMonth: 140, defaultFareCents: 180, color: '#4fc3f7', guided: false },
  tram: { name: 'Tram', vehicle: 'tram', capacity: 140, speedMps: 12, baseUpkeepMonth: 420, vehicleUpkeepMonth: 320, defaultFareCents: 200, color: '#ffb74d', guided: false },
  metro: { name: 'Metro', vehicle: 'metro_train', capacity: 320, speedMps: 21, baseUpkeepMonth: 950, vehicleUpkeepMonth: 520, defaultFareCents: 240, color: '#ba68c8', guided: true },
  train: { name: 'Passenger Rail', vehicle: 'passenger_train', capacity: 420, speedMps: 27, baseUpkeepMonth: 1200, vehicleUpkeepMonth: 680, defaultFareCents: 320, color: '#81c784', guided: true },
  cargoTrain: { name: 'Cargo Rail', vehicle: 'cargo_train', capacity: 0, speedMps: 20, baseUpkeepMonth: 1100, vehicleUpkeepMonth: 620, defaultFareCents: 0, color: '#a1887f', guided: true },
  ferry: { name: 'Harbor Ferry / Ship', vehicle: 'ship', capacity: 240, speedMps: 9, baseUpkeepMonth: 700, vehicleUpkeepMonth: 450, defaultFareCents: 260, color: '#4dd0e1', guided: true },
  flight: { name: 'Regional Flight', vehicle: 'airplane', capacity: 160, speedMps: 75, baseUpkeepMonth: 2400, vehicleUpkeepMonth: 1600, defaultFareCents: 4800, color: '#e57373', guided: true },
  taxi: { name: 'Taxi', vehicle: 'taxi', capacity: 3, speedMps: 11, baseUpkeepMonth: 90, vehicleUpkeepMonth: 60, defaultFareCents: 420, color: '#fff176', guided: false },
};

export interface TransitLine {
  id: Id;
  name: string;
  mode: TransitMode;
  color: string;
  stops: Id[]; // stop building IDs in travel order; regional gateway = -1 allowed for flight/rail/ferry
  loop: boolean;
  active: boolean;
  fareCents: number;
  maxVehicles: number;
  nextDispatchTick: number;
  headwayTicks: number;
  roadVehicleIds: Id[];
  guidedVehicleIds: Id[];
  onboard: number;
  waiting: number;
  totalBoardings: number;
  totalAlightings: number;
  revenueCents: number;
  createdTick: number;
}

export interface WaitingPassenger {
  citizenId: Id;
  originBuilding: Id;
  destBuilding: Id;
  purpose: TripPurpose;
  readyTick: number;
  lineId: Id;
  enqueuedTick: number;
}

export interface GuidedVehicle {
  id: Id;
  lineId: Id;
  kind: VehicleKind;
  leg: number; // travelling from stops[leg] toward stops[nextStopIndex]
  dir: 1 | -1;
  u: number; // 0..1 along leg geometry
  state: 'moving' | 'dwell' | 'turnaround';
  dwellTicks: number;
  path: Vec3[];
  cum: number[];
  length: number;
  x: number; y: number; z: number;
  prevX: number; prevY: number; prevZ: number;
  angle: number; prevAngle: number;
  passengers: Array<{ citizenId: Id; destBuilding: Id; purpose: TripPurpose }>;
  cargoTonnes: number;
  active: boolean;
}

export interface EgressWalk {
  citizenId: Id;
  destBuilding: Id;
  arriveTick: number;
  mode: TransitMode;
}

export interface RoadTransitAssignment {
  lineId: Id;
  fromStop: Id;
  toStop: Id;
  nextIndex: number;
  dir: 1 | -1;
}

export interface TransitHost {
  dispatchRoadShuttle(line: TransitLine, fromStop: Id, toStop: Id, nextIndex: number, dir: 1 | -1, kind: VehicleKind): Id | null;
  notifyRoadShuttleArrived(vehicleId: Id): void;
}

export interface TransitPreview {
  ok: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  maxVehicles: number;
  estimatedLegMeters: number[];
}

const LINE_COLORS = ['#4fc3f7', '#ffb74d', '#ba68c8', '#81c784', '#ff8a65', '#4dd0e1', '#f06292', '#aed581'];

export class TransitSystem {
  readonly lines = new Map<Id, TransitLine>();
  readonly guided = new Map<Id, GuidedVehicle>();
  readonly stopQueues = new Map<Id, WaitingPassenger[]>(); // stop building id -> waiting riders
  /** Stop building id assigned by the most recent successful requestRide call. */
  lastRideStopId: Id | null = null;
  readonly roadAssignments = new Map<Id, RoadTransitAssignment>();
  readonly egress: EgressWalk[] = [];
  private nextGuidedPool: GuidedVehicle[] = [];
  private geoCache = new Map<string, Vec3[] | null>();
  totalFareCentsAccrued = 0;
  totalCargoTonnesMoved = 0;

  getStopCandidates(buildings: BuildingManager, mode: TransitMode): Id[] {
    const out: Id[] = [];
    for (const b of buildings.buildings.values()) {
      const def = getBuildingDef(b.defId);
      if (b.status === 'rubble') continue;
      if (def.transitModes.includes(mode) || (mode === 'bus' && def.id === 'bus_stop')) out.push(b.id);
    }
    return out.sort((a, b) => a - b);
  }

  nearestStop(buildings: BuildingManager, x: number, z: number, mode?: TransitMode, maxDist = 240): { buildingId: Id; dist: number } | null {
    let best: { buildingId: Id; dist: number } | null = null;
    for (const b of buildings.buildings.values()) {
      if (b.status === 'rubble' || b.status === 'abandoned') continue;
      const def = getBuildingDef(b.defId);
      if (def.category !== 'transport') continue;
      if (mode && !def.transitModes.includes(mode)) continue;
      if (!mode && def.transitModes.length === 0) continue;
      if (def.powerKw < -4 && !b.powered && def.id !== 'bus_stop' && def.id !== 'tram_stop') continue;
      const d = Math.hypot(b.x - x, b.z - z) * 1.15;
      if (d <= maxDist && (!best || d < best.dist)) best = { buildingId: b.id, dist: d };
    }
    return best;
  }

  hasOption(buildings: BuildingManager, fromBuilding: Id, toBuilding: Id): boolean {
    const a = buildings.buildings.get(fromBuilding);
    const b = buildings.buildings.get(toBuilding);
    if (!a || !b) return false;
    for (const line of this.lines.values()) {
      if (!line.active || line.mode === 'taxi' || line.mode === 'cargoTrain') continue;
      let hit = false;
      for (const sid of line.stops) {
        const s = buildings.buildings.get(sid);
        if (!s) continue;
        if (Math.hypot(s.x - a.x, s.z - a.z) <= 230 && this.lineConnectsBuildings(buildings, line, b)) { hit = true; break; }
      }
      if (hit) return true;
    }
    return false;
  }

  private lineConnectsBuildings(buildings: BuildingManager, line: TransitLine, dest: { x: number; z: number }): boolean {
    return line.stops.some((sid) => {
      const s = buildings.buildings.get(sid);
      return !!s && Math.hypot(s.x - dest.x, s.z - dest.z) <= 230;
    });
  }

  validateLine(
    input: { id?: Id; mode: TransitMode; stops: Id[]; loop?: boolean; name?: string; fareCents?: number },
    ctx: { buildings: BuildingManager; roads: RoadGraph; terrain: TerrainState; infra: InfraManager; tick: number },
  ): TransitPreview {
    const errors: ValidationIssue[] = [];
    const warnings: ValidationIssue[] = [];
    const { buildings } = ctx;
    const md = TRANSIT_MODE_DEFS[input.mode];
    const stops = input.stops.filter((v, i, arr) => arr.indexOf(v) === i);
    const minStops = input.mode === 'flight' || input.mode === 'taxi' ? 1 : 2;
    if (stops.length < minStops) {
      errors.push({ code: 'too_few_stops', message: `${md.name} line needs at least ${minStops} ${minStops === 1 ? 'facility' : 'distinct stops'}.` });
      return { ok: false, errors, warnings, maxVehicles: 0, estimatedLegMeters: [] };
    }

    let fleetCap = 0;
    for (const sid of stops) {
      if (sid === -1) continue;
      const b = buildings.buildings.get(sid);
      if (!b) {
        errors.push({ code: 'missing_stop', message: `Stop #${sid} no longer exists.` });
        continue;
      }
      const def = getBuildingDef(b.defId);
      if (!def.transitModes.includes(input.mode)) {
        errors.push({ code: 'incompatible_stop', message: `${def.name} does not serve ${md.name}.`, x: b.x, z: b.z });
      }
      if (def.serviceCapacity > 0) fleetCap += def.serviceCapacity;
      if (def.powerKw < -4 && !b.powered) warnings.push({ code: 'stop_unpowered', message: `${def.name} has no electricity; service runs reduced until powered.`, x: b.x, z: b.z });
      if (input.mode === 'bus' || input.mode === 'tram') {
        if (!b.accessEdgeId || !ctx.roads.edges.has(b.accessEdgeId)) {
          errors.push({ code: 'stop_needs_road', message: `${def.name} needs road access.`, x: b.x, z: b.z });
        } else if (input.mode === 'tram') {
          const e = ctx.roads.edges.get(b.accessEdgeId)!;
          if (!ROAD_DEFS[e.roadClass].hasTram) {
            errors.push({ code: 'needs_tram_track', message: `${def.name} must front a Tram Avenue.`, x: b.x, z: b.z });
          }
        }
      }
    }
    if (fleetCap === 0) fleetCap = input.mode === 'bus' ? 6 : 3;
    const maxVehicles = clamp(fleetCap, 1, 24);

    const legMeters: number[] = [];
    if (errors.length === 0 && md.guided && input.mode !== 'flight') {
      for (let i = 0; i < stops.length - 1; i++) {
        const geo = this.computeLegGeometry(input.mode, stops[i], stops[i + 1], ctx);
        if (!geo) {
          const a = buildings.buildings.get(stops[i]);
          const b = buildings.buildings.get(stops[i + 1]);
          const msg = input.mode === 'train' || input.mode === 'cargoTrain'
            ? 'Rail stations are not linked by a continuous Surface Rail Track.'
            : input.mode === 'ferry'
              ? 'Harbors are not linked by navigable water (≥1.2m depth) or a Dredged Ship Channel.'
              : 'Unable to align metro tunnel between stations.';
          errors.push({ code: 'disconnected_leg', message: msg, x: (a?.x ?? 0 + (b?.x ?? 0)) / 2, z: (a?.z ?? 0 + (b?.z ?? 0)) / 2 });
          break;
        }
        const cum = polylineLengths(geo);
        legMeters.push(cum[cum.length - 1]);
      }
    } else if (input.mode === 'flight') {
      legMeters.push(1400);
    }

    return { ok: errors.length === 0, errors, warnings, maxVehicles, estimatedLegMeters: legMeters };
  }

  upsertLine(
    input: { id?: Id; mode: TransitMode; stops: Id[]; loop?: boolean; name?: string; fareCents?: number; active?: boolean },
    ctx: { buildings: BuildingManager; roads: RoadGraph; terrain: TerrainState; infra: InfraManager; tick: number },
    alloc: () => Id,
  ): { preview: TransitPreview; line: TransitLine | null } {
    const preview = this.validateLine(input, ctx);
    if (!preview.ok) return { preview, line: null };
    const md = TRANSIT_MODE_DEFS[input.mode];
    const existing = input.id !== undefined ? this.lines.get(input.id) : undefined;
    const id = existing?.id ?? alloc();
    const line: TransitLine = existing
      ? {
          ...existing,
          name: input.name ?? existing.name,
          stops: input.stops.filter((v, i, arr) => arr.indexOf(v) === i),
          loop: input.loop ?? existing.loop,
          active: input.active ?? existing.active,
          fareCents: Math.max(0, Math.round(input.fareCents ?? existing.fareCents)),
          maxVehicles: preview.maxVehicles,
        }
      : {
          id,
          name: input.name ?? `${md.name} Line ${this.lines.size + 1}`,
          mode: input.mode,
          color: LINE_COLORS[this.lines.size % LINE_COLORS.length],
          stops: input.stops.filter((v, i, arr) => arr.indexOf(v) === i),
          loop: input.loop ?? (input.mode === 'bus'),
          active: input.active ?? true,
          fareCents: Math.max(0, Math.round(input.fareCents ?? md.defaultFareCents)),
          maxVehicles: preview.maxVehicles,
          nextDispatchTick: ctx.tick + 4,
          headwayTicks: input.mode === 'flight' ? 120 : input.mode === 'train' || input.mode === 'cargoTrain' ? 60 : 28,
          roadVehicleIds: [],
          guidedVehicleIds: [],
          onboard: 0,
          waiting: 0,
          totalBoardings: 0,
          totalAlightings: 0,
          revenueCents: 0,
          createdTick: ctx.tick,
        };
    this.lines.set(line.id, line);
    // Rebuild guided fleet geometry on edit; road shuttles keep current leg then follow new stops.
    for (const gid of line.guidedVehicleIds) {
      const g = this.guided.get(gid);
      if (g) { g.active = false; this.nextGuidedPool.push(g); this.guided.delete(gid); }
    }
    line.guidedVehicleIds = [];
    this.geoCache.clear();
    return { preview, line };
  }

  deleteLine(id: Id): Id[] {
    const line = this.lines.get(id);
    if (!line) return [];
    this.lines.delete(id);
    for (const gid of line.guidedVehicleIds) this.guided.delete(gid);
    const roadIds = line.roadVehicleIds.slice();
    for (const rv of roadIds) this.roadAssignments.delete(rv);
    // Release waiting passengers assigned only to this line.
    for (const [sid, q] of this.stopQueues) {
      this.stopQueues.set(sid, q.filter((w) => w.lineId !== id));
    }
    return roadIds;
  }

  /** Enqueue a citizen onto the best active line; access walk time is modeled before boarding. */
  requestRide(citizenId: Id, fromBuilding: Id, toBuilding: Id, purpose: TripPurpose, buildings: BuildingManager, tick: number): boolean {
    const o = buildings.buildings.get(fromBuilding);
    const d = buildings.buildings.get(toBuilding);
    this.lastRideStopId = null;
    if (!o || !d) return false;
    let best: { line: TransitLine; fromStop: Id; walkA: number; walkB: number; score: number } | null = null;
    for (const line of this.lines.values()) {
      if (!line.active || line.mode === 'cargoTrain' || line.mode === 'taxi') continue;
      let fromStop = 0;
      let walkA = Infinity;
      let walkB = Infinity;
      for (const sid of line.stops) {
        const s = buildings.buildings.get(sid);
        if (!s) continue;
        const da = Math.hypot(s.x - o.x, s.z - o.z) * 1.15;
        const db = Math.hypot(s.x - d.x, s.z - d.z) * 1.15;
        if (da < walkA && da <= 230) { walkA = da; fromStop = sid; }
        if (db < walkB && db <= 230) walkB = db;
      }
      if (!fromStop || !Number.isFinite(walkB)) continue;
      const score = walkA + walkB - (line.mode === 'metro' || line.mode === 'train' ? 60 : 0) + line.waiting * 2;
      if (!best || score < best.score) best = { line, fromStop, walkA, walkB, score };
    }
    if (!best) return false;
    const walkTicks = Math.max(1, Math.ceil(best.walkA / 22)); // ~22m per tick walking access
    let q = this.stopQueues.get(best.fromStop);
    if (!q) { q = []; this.stopQueues.set(best.fromStop, q); }
    if (q.length >= 120) return false;
    q.push({ citizenId, originBuilding: fromBuilding, destBuilding: toBuilding, purpose, readyTick: tick + walkTicks, lineId: best.line.id, enqueuedTick: tick });
    best.line.waiting++;
    this.lastRideStopId = best.fromStop;
    return true;
  }

  step(opts: {
    tick: number;
    buildings: BuildingManager;
    roads: RoadGraph;
    terrain: TerrainState;
    infra: InfraManager;
    zones: ZoneSystem;
    host: TransitHost;
    alloc: () => Id;
    deliverCitizens: (citizenIds: Id[], buildingId: Id, tick: number, mode: string) => void;
  }): { fareCents: number; upkeepCentsPerMonth: number } {
    const { tick, buildings, roads, terrain, infra, zones, host, alloc } = opts;
    let fares = 0;
    let upkeep = 0;

    // Process completed walk egress first.
    for (let i = this.egress.length - 1; i >= 0; i--) {
      const e = this.egress[i];
      if (tick >= e.arriveTick) {
        opts.deliverCitizens([e.citizenId], e.destBuilding, tick, e.mode);
        this.egress.splice(i, 1);
      }
    }

    const ctx = { buildings, roads, terrain, infra, tick };
    for (const line of Array.from(this.lines.values()).sort((a, b) => a.id - b.id)) {
      const md = TRANSIT_MODE_DEFS[line.mode];
      upkeep += md.baseUpkeepMonth;
      // Prune demolished stops.
      const validStops = line.stops.filter((sid) => sid === -1 || buildings.buildings.has(sid));
      if (validStops.length !== line.stops.length) {
        line.stops = validStops;
        this.geoCache.clear();
      }
      if (line.stops.length < (line.mode === 'flight' || line.mode === 'taxi' ? 1 : 2)) {
        line.active = false;
        continue;
      }
      if (!line.active) continue;

      // Waiting count & abandonment of very stale queues (>1.5 game days).
      let waitingOnLine = 0;
      for (const sid of line.stops) {
        const q = this.stopQueues.get(sid);
        if (!q) continue;
        for (let i = q.length - 1; i >= 0; i--) {
          const w = q[i];
          if (tick - w.enqueuedTick > 360 || !buildings.buildings.has(w.destBuilding)) {
            this.egress.push({ citizenId: w.citizenId, destBuilding: w.originBuilding, arriveTick: tick + 2, mode: line.mode });
            q.splice(i, 1);
          }
        }
        waitingOnLine += q.length;
      }
      line.waiting = waitingOnLine;

      const activeCount = line.guidedVehicleIds.length + line.roadVehicleIds.length;
      if (tick >= line.nextDispatchTick && activeCount < line.maxVehicles) {
        line.nextDispatchTick = tick + line.headwayTicks;
        if (md.guided) {
          if (this.spawnGuided(line, ctx, alloc)) upkeep += md.vehicleUpkeepMonth;
        } else if (line.mode === 'bus' || line.mode === 'tram') {
          // Dispatch toward stop with longest queue (or next stop cyclically).
          const startIdx = this.chooseStartStop(line);
          const startDir: 1 | -1 = !line.loop && startIdx >= line.stops.length - 1 ? -1 : 1;
          const adv0 = this.advanceStop(line, startIdx, startDir);
          const fromStop = line.stops[startIdx];
          const toStop = line.stops[adv0.nextIdx];
          const vid = host.dispatchRoadShuttle(line, fromStop, toStop, adv0.nextIdx, adv0.nextDir, md.vehicle);
          if (vid !== null) {
            line.roadVehicleIds.push(vid);
            this.roadAssignments.set(vid, { lineId: line.id, fromStop, toStop, nextIndex: adv0.nextIdx, dir: adv0.nextDir });
          }
        }
      }
      upkeep += activeCount * md.vehicleUpkeepMonth;
    }

    // Advance guided fleets (metro, rail, ferry, flights).
    for (const g of Array.from(this.guided.values()).sort((a, b) => a.id - b.id)) {
      if (!g.active) continue;
      const line = this.lines.get(g.lineId);
      if (!line || !line.active) { g.active = false; this.guided.delete(g.id); continue; }
      g.prevX = g.x; g.prevY = g.y; g.prevZ = g.z; g.prevAngle = g.angle;
      if (g.state === 'dwell') {
        g.dwellTicks--;
        if (g.dwellTicks <= 0) {
          const adv = this.advanceStop(line, g.leg, g.dir);
          const nextIdx = adv.nextIdx;
          const from = line.stops[g.leg];
          const to = line.stops[nextIdx];
          const path = this.computeLegGeometry(line.mode, from, to, ctx);
          if (!path) {
            g.state = 'dwell';
            g.dwellTicks = 20;
          } else {
            g.path = path;
            g.cum = polylineLengths(path);
            g.length = Math.max(1, g.cum[g.cum.length - 1]);
            g.u = 0;
            g.state = 'moving';
            // g.dir is travel direction along line.stops (geometry itself is always oriented forward).
            g.dir = adv.nextDir;
            g.leg = nextIdx; // target stop index while moving; current index on arrival
          }
        }
      } else {
        const md = TRANSIT_MODE_DEFS[line.mode];
        const stepU = (md.speedMps * 15) / Math.max(1, g.length);
        g.u = Math.min(1, g.u + stepU);
        const smp = samplePolyline(g.path, g.cum, g.u * g.length);
        g.x = smp.point.x; g.y = smp.point.y; g.z = smp.point.z;
        const ang = Math.atan2(smp.tx, smp.tz);
        let da = ang - g.angle;
        while (da > Math.PI) da -= Math.PI * 2;
        while (da < -Math.PI) da += Math.PI * 2;
        g.angle += da;
        if (g.u >= 1) {
          const stopId = line.stops[g.leg] ?? -1;
          fares += this.serveStop(line, stopId, g.passengers, g.cargoTonnes > 0, g, buildings, zones, tick, opts.deliverCitizens);
          if (line.mode === 'cargoTrain') {
            this.totalCargoTonnesMoved += g.cargoTonnes;
            g.cargoTonnes = g.cargoTonnes > 0 ? 0 : 24; // export leg then import return leg
          }
          g.state = 'dwell';
          g.dwellTicks = line.mode === 'flight' ? 16 : 6;
        }
      }
      line.onboard = this.countLineOnboard(line);
    }

    return { fareCents: fares, upkeepCentsPerMonth: upkeep };
  }

  /** Called by world when a road bus/tram arrives at its next stop curb. */
  handleRoadShuttleArrival(
    vehicleId: Id,
    passengers: Array<{ citizenId: Id; destBuilding: Id; purpose: TripPurpose }>,
    ctx: { tick: number; buildings: BuildingManager; roads: RoadGraph; terrain: TerrainState; infra: InfraManager; zones: ZoneSystem },
    host: TransitHost,
    deliverCitizens: (ids: Id[], buildingId: Id, tick: number, mode: string) => void,
  ): { fareCents: number; keepVehicle: boolean; nextStop?: Id } {
    const asg = this.roadAssignments.get(vehicleId);
    if (!asg) return { fareCents: 0, keepVehicle: false };
    const line = this.lines.get(asg.lineId);
    if (!line || !line.active) {
      this.roadAssignments.delete(vehicleId);
      return { fareCents: 0, keepVehicle: false };
    }
    const fare = this.serveStop(line, asg.toStop, passengers, false, null, ctx.buildings, ctx.zones, ctx.tick, deliverCitizens);
    const curIdx = asg.nextIndex;
    const { nextIdx: nIdx, nextDir } = this.advanceStop(line, curIdx, asg.dir);
    const toStop = line.stops[nIdx];
    asg.fromStop = asg.toStop;
    asg.toStop = toStop;
    asg.nextIndex = nIdx;
    asg.dir = nextDir;
    line.onboard = passengers.length + this.countGuidedOnboard(line);
    return { fareCents: fare, keepVehicle: true, nextStop: toStop };
  }

  private serveStop(
    line: TransitLine,
    stopId: Id,
    onboard: Array<{ citizenId: Id; destBuilding: Id; purpose: TripPurpose }>,
    _isCargo: boolean,
    guided: GuidedVehicle | null,
    buildings: BuildingManager,
    zones: ZoneSystem,
    tick: number,
    deliver: (ids: Id[], buildingId: Id, tick: number, mode: string) => void,
  ): number {
    if (stopId === -1) {
      // A regional gateway is a through/turnaround point, NOT a city destination.
      // Only genuine external trips (destBuilding === -1) terminate here, each to its own
      // recorded destination. City-bound riders stay onboard and alight at their real stop;
      // riders whose destination was demolished alight via the normal !dest branch at the
      // next physical stop. Previously every rider was teleported to onboard[0].destBuilding.
      for (let i = onboard.length - 1; i >= 0; i--) {
        const p = onboard[i];
        if (p.destBuilding !== -1) continue;
        onboard.splice(i, 1);
        line.totalAlightings++;
        deliver([p.citizenId], p.destBuilding, tick, line.mode);
      }
      return 0;
    }
    const stopB = buildings.buildings.get(stopId);
    if (!stopB) return 0;
    let fare = 0;
    const md = TRANSIT_MODE_DEFS[line.mode];

    // Alight riders whose destination is near this stop OR who must transfer here.
    for (let i = onboard.length - 1; i >= 0; i--) {
      const p = onboard[i];
      const dest = buildings.buildings.get(p.destBuilding);
      const near = dest && Math.hypot(dest.x - stopB.x, dest.z - stopB.z) <= 240;
      if (near || !dest) {
        onboard.splice(i, 1);
        line.totalAlightings++;
        if (near) {
          const walkTicks = Math.max(1, Math.ceil(Math.hypot(dest!.x - stopB.x, dest!.z - stopB.z) / 24));
          this.egress.push({ citizenId: p.citizenId, destBuilding: p.destBuilding, arriveTick: tick + walkTicks, mode: line.mode });
        } else {
          deliver([p.citizenId], stopId, tick, line.mode);
        }
      }
    }

    // Board waiting passengers headed toward stops reachable on this line.
    const q = this.stopQueues.get(stopId);
    if (q && md.capacity > 0) {
      const freeDistrict = zones.districtAt(stopB.x, stopB.z)?.policies.freeTransit ?? false;
      for (let i = 0; i < q.length && onboard.length < md.capacity; ) {
        const w = q[i];
        if (tick < w.readyTick) { i++; continue; }
        const dest = buildings.buildings.get(w.destBuilding);
        if (!dest) { q.splice(i, 1); continue; }
        // Ensure some other stop on this line is within walking distance of destination.
        const reachable = line.stops.some((sid) => {
          if (sid === stopId || sid === -1) return false;
          const sb = buildings.buildings.get(sid);
          return !!sb && Math.hypot(sb.x - dest.x, sb.z - dest.z) <= 240;
        }) || (line.mode === 'flight' && line.stops.length === 1);
        if (!reachable) { i++; continue; }
        q.splice(i, 1);
        onboard.push({ citizenId: w.citizenId, destBuilding: w.destBuilding, purpose: w.purpose });
        line.totalBoardings++;
        if (!freeDistrict) {
          fare += line.fareCents;
          line.revenueCents += line.fareCents;
        }
      }
    }
    void guided;
    this.totalFareCentsAccrued += fare;
    return fare;
  }

  private spawnGuided(line: TransitLine, ctx: { buildings: BuildingManager; roads: RoadGraph; terrain: TerrainState; infra: InfraManager; tick: number }, alloc: () => Id): boolean {
    const startIdx = this.chooseStartStop(line);
    const startStop = line.stops[startIdx];
    const sb = ctx.buildings.buildings.get(startStop);
    if (!sb) return false;
    const startDir: 1 | -1 = !line.loop && startIdx >= line.stops.length - 1 ? -1 : 1;
    const adv = this.advanceStop(line, startIdx, startDir);
    const nextIdx = adv.nextIdx;
    const path = this.computeLegGeometry(line.mode, startStop, line.stops[nextIdx], ctx);
    if (!path) return false;
    const md = TRANSIT_MODE_DEFS[line.mode];
    const g = this.nextGuidedPool.pop() ?? {
      id: 0, lineId: 0, kind: md.vehicle, leg: 0, dir: 1, u: 0, state: 'moving' as const, dwellTicks: 0,
      path: [], cum: [], length: 1, x: 0, y: 0, z: 0, prevX: 0, prevY: 0, prevZ: 0, angle: 0, prevAngle: 0,
      passengers: [], cargoTonnes: 0, active: true,
    };
    g.id = alloc();
    g.lineId = line.id;
    g.kind = md.vehicle;
    g.leg = nextIdx; // heading toward nextIdx
    g.dir = adv.nextDir;
    g.u = 0;
    g.state = 'moving';
    g.dwellTicks = 0;
    g.path = path;
    g.cum = polylineLengths(path);
    g.length = Math.max(1, g.cum[g.cum.length - 1]);
    const p0 = path[0];
    g.x = g.prevX = p0.x; g.y = g.prevY = p0.y; g.z = g.prevZ = p0.z;
    g.angle = g.prevAngle = Math.atan2(path[1].x - p0.x, path[1].z - p0.z);
    g.passengers.length = 0;
    g.cargoTonnes = line.mode === 'cargoTrain' ? 18 : 0;
    g.active = true;
    this.guided.set(g.id, g);
    line.guidedVehicleIds.push(g.id);
    return true;
  }

  private chooseStartStop(line: TransitLine): number {
    let best = 0;
    let bestQ = -1;
    for (let i = 0; i < line.stops.length; i++) {
      const q = this.stopQueues.get(line.stops[i])?.length ?? 0;
      if (q > bestQ) { bestQ = q; best = i; }
    }
    return best;
  }

  /**
   * Single source of truth for stop progression on loop and ping-pong lines.
   * On non-loop lines `dir` flips AT the terminus so 0->1->2->1->0->1 never gets stuck
   * oscillating between the last two stops.
   */
  advanceStop(line: Pick<TransitLine, 'stops' | 'loop'>, cur: number, dir: 1 | -1): { nextIdx: number; nextDir: 1 | -1 } {
    const n = line.stops.length;
    if (n <= 1) return { nextIdx: 0, nextDir: 1 };
    const c = Math.max(0, Math.min(n - 1, Math.floor(cur)));
    if (line.loop) return { nextIdx: (c + 1) % n, nextDir: 1 };
    if (c >= n - 1) return { nextIdx: n - 2, nextDir: -1 };
    if (c <= 0 && dir === -1) return { nextIdx: 1, nextDir: 1 };
    const cand = c + dir;
    if (cand >= n - 1) return { nextIdx: n - 1, nextDir: -1 };
    if (cand <= 0) return { nextIdx: 0, nextDir: 1 };
    return { nextIdx: cand, nextDir: dir };
  }

  private countGuidedOnboard(line: TransitLine): number {
    let n = 0;
    for (const id of line.guidedVehicleIds) n += this.guided.get(id)?.passengers.length ?? 0;
    return n;
  }

  private countLineOnboard(line: TransitLine): number {
    return this.countGuidedOnboard(line);
  }

  computeLegGeometry(
    mode: TransitMode,
    aId: Id,
    bId: Id,
    ctx: { buildings: BuildingManager; terrain: TerrainState; infra: InfraManager },
  ): Vec3[] | null {
    const key = `${ctx.buildings.version}:${ctx.infra.version}:${ctx.terrain.version}:${mode}:${aId}>${bId}`;
    if (this.geoCache.has(key)) return this.geoCache.get(key) ?? null;
    const a = ctx.buildings.buildings.get(aId);
    const b = bId === -1 ? undefined : ctx.buildings.buildings.get(bId);
    if (!a) return null;
    let out: Vec3[] | null = null;

    if (mode === 'flight') {
      const y0 = a.y + 2;
      if (!b) {
        // Regional air corridor out past map edge and back.
        const ang = a.angle || 0;
        const dx = Math.sin(ang) || 0.3;
        const dz = Math.cos(ang) || -0.95;
        out = [
          { x: a.x, y: y0, z: a.z },
          { x: a.x + dx * 180, y: y0 + 35, z: a.z + dz * 180 },
          { x: a.x + dx * 520, y: y0 + 110, z: a.z + dz * 520 },
          { x: a.x + dx * 900, y: y0 + 150, z: a.z + dz * 900 },
        ];
      } else {
        const mid: Vec3 = { x: (a.x + b.x) * 0.5, y: Math.max(a.y, b.y) + 140, z: (a.z + b.z) * 0.5 };
        out = sampleQuadBezier({ x: a.x, y: y0, z: a.z }, mid, { x: b.x, y: b.y + 2, z: b.z }, 18);
      }
    } else if (b) {
      if (mode === 'metro') {
        const ya = Math.min(a.y, ctx.terrain.height[cellIndex(worldToCellX(a.x), worldToCellZ(a.z))]) - 10;
        const yb = Math.min(b.y, ctx.terrain.height[cellIndex(worldToCellX(b.x), worldToCellZ(b.z))]) - 10;
        // Prefer existing metro tunnel if both stations attach; otherwise bore a direct twin-track tunnel.
        const tunnel = this.findInfraPath(ctx.infra, 'metro_tunnel', a.x, a.z, b.x, b.z, 26);
        out = tunnel ?? sampleQuadBezier(
          { x: a.x, y: ya, z: a.z },
          { x: (a.x + b.x) * 0.5, y: Math.min(ya, yb) - 2, z: (a.z + b.z) * 0.5 },
          { x: b.x, y: yb, z: b.z },
          12,
        );
      } else if (mode === 'train' || mode === 'cargoTrain') {
        out = this.findInfraPath(ctx.infra, 'rail', a.x, a.z, b.x, b.z, 28);
      } else if (mode === 'ferry') {
        out = this.findWaterPath(ctx.terrain, ctx.infra, a.x, a.z, b.x, b.z);
      }
    }
    this.geoCache.set(key, out);
    return out;
  }

  private findInfraPath(infra: InfraManager, kind: 'rail' | 'metro_tunnel', ax: number, az: number, bx: number, bz: number, attach: number): Vec3[] | null {
    const lines = Array.from(infra.lines.values()).filter((l) => l.kind === kind).sort((x, y) => x.id - y.id);
    if (lines.length === 0) return null;
    // Direct single-line coverage first.
    for (const l of lines) {
      const pa = projectOnPolyline({ x: ax, z: az }, l.points, l.cum);
      const pb = projectOnPolyline({ x: bx, z: bz }, l.points, l.cum);
      if (pa.dist <= attach && pb.dist <= attach) {
        const s0 = Math.min(pa.s, pb.s);
        const s1 = Math.max(pa.s, pb.s);
        const seg = sliceLine(l, s0, s1);
        return pa.s <= pb.s ? seg : seg.reverse();
      }
    }
    // Multi-line chain BFS over touching endpoints.
    const starts: Array<{ idx: number; s: number }> = [];
    const goals: Array<{ idx: number; s: number }> = [];
    lines.forEach((l, idx) => {
      const pa = projectOnPolyline({ x: ax, z: az }, l.points, l.cum);
      if (pa.dist <= attach) starts.push({ idx, s: pa.s });
      const pb = projectOnPolyline({ x: bx, z: bz }, l.points, l.cum);
      if (pb.dist <= attach) goals.push({ idx, s: pb.s });
    });
    if (!starts.length || !goals.length) return null;
    const prev = new Map<number, { from: number; exitEnd: 0 | 1 }>();
    const visited = new Set<number>(starts.map((s) => s.idx));
    const queue = starts.map((s) => s.idx);
    let goalHit: { idx: number; s: number } | null = null;
    while (queue.length && !goalHit) {
      const cur = queue.shift()!;
      const g = goals.find((x) => x.idx === cur);
      if (g) { goalHit = g; break; }
      const lc = lines[cur];
      for (let ni = 0; ni < lines.length; ni++) {
        if (visited.has(ni)) continue;
        const ln = lines[ni];
        for (const end of [0, 1] as const) {
          const ep = end === 0 ? lc.points[0] : lc.points[lc.points.length - 1];
          const pr = projectOnPolyline({ x: ep.x, z: ep.z }, ln.points, ln.cum);
          if (pr.dist <= 12) {
            visited.add(ni);
            prev.set(ni, { from: cur, exitEnd: end });
            queue.push(ni);
          }
        }
      }
    }
    if (!goalHit) return null;
    // Reconstruct chain of lines from start to goal.
    const chain: number[] = [goalHit.idx];
    while (prev.has(chain[chain.length - 1])) chain.push(prev.get(chain[chain.length - 1])!.from);
    chain.reverse();
    const start = starts.find((s) => s.idx === chain[0])!;
    const pts: Vec3[] = [];
    for (let k = 0; k < chain.length; k++) {
      const l = lines[chain[k]];
      if (k === 0 && chain.length === 1) {
        pts.push(...sliceLine(l, Math.min(start.s, goalHit.s), Math.max(start.s, goalHit.s)));
        if (start.s > goalHit.s) pts.reverse();
      } else if (k === 0) {
        const p = projectOnPolyline({ x: start.s >= l.length / 2 ? l.points[l.points.length - 1].x : l.points[0].x, z: start.s >= l.length / 2 ? l.points[l.points.length - 1].z : l.points[0].z }, l.points, l.cum);
        void p;
        const towardEnd = start.s < l.length / 2;
        pts.push(...(towardEnd ? sliceLine(l, start.s, l.length) : sliceLine(l, 0, start.s).reverse()));
      } else if (k === chain.length - 1) {
        const fromStart = goalHit.s > l.length / 2 ? false : true;
        pts.push(...(fromStart ? sliceLine(l, 0, goalHit.s) : sliceLine(l, goalHit.s, l.length).reverse()));
      } else {
        pts.push(...l.points.map((pt) => ({ ...pt })));
      }
    }
    return pts.length >= 2 ? pts : null;
  }

  private findWaterPath(t: TerrainState, infra: InfraManager, ax: number, az: number, bx: number, bz: number): Vec3[] | null {
    const channels = Array.from(infra.lines.values()).filter((l) => l.kind === 'ship_channel');
    const step = 2; // 8m navigation grid
    const gw = Math.ceil(MAP_CELLS / step);
    const toG = (x: number, z: number) => ({ gx: clamp(Math.floor(worldToCellX(x) / step), 0, gw - 1), gz: clamp(Math.floor(worldToCellZ(z) / step), 0, gw - 1) });
    const s = toG(ax, az);
    const g = toG(bx, bz);
    const navigable = (gx: number, gz: number): boolean => {
      let ok = false;
      for (let dz = 0; dz < step; dz++) {
        for (let dx = 0; dx < step; dx++) {
          const cx = Math.min(MAP_CELLS - 1, gx * step + dx);
          const cz = Math.min(MAP_CELLS - 1, gz * step + dx);
          const wx = cellCenterX(cx);
          const wz = cellCenterZ(cz);
          if (waterDepthAtCell(t, cellIndex(cx, cz)) >= 1.1) ok = true;
          else {
            for (const ch of channels) {
              if (projectOnPolyline({ x: wx, z: wz }, ch.points, ch.cum).dist <= 10) { ok = true; break; }
            }
          }
        }
      }
      return ok;
    };
    const sid = s.gz * gw + s.gx;
    const gid = g.gz * gw + g.gx;
    const came = new Int32Array(gw * gw).fill(-1);
    const seen = new Uint8Array(gw * gw);
    const q = [sid];
    seen[sid] = 1;
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
    while (q.length) {
      const cur = q.shift()!;
      if (cur === gid) break;
      const cx = cur % gw;
      const cz = Math.floor(cur / gw);
      for (const [dx, dz] of dirs) {
        const nx = cx + dx;
        const nz = cz + dz;
        if (nx < 0 || nz < 0 || nx >= gw || nz >= gw) continue;
        const ni = nz * gw + nx;
        if (seen[ni] || (ni !== gid && ni !== sid && !navigable(nx, nz))) continue;
        seen[ni] = 1;
        came[ni] = cur;
        q.push(ni);
      }
    }
    if (!seen[gid]) return null;
    const rev: Vec3[] = [{ x: bx, y: t.seaLevel + 0.2, z: bz }];
    let cur = gid;
    while (cur !== sid && cur >= 0) {
      const cx = cur % gw;
      const cz = Math.floor(cur / gw);
      const wx = (cx * step + step * 0.5) * 4 - (MAP_CELLS * 4) / 2;
      const wz = (cz * step + step * 0.5) * 4 - (MAP_CELLS * 4) / 2;
      rev.push({ x: wx, y: t.seaLevel + 0.2, z: wz });
      cur = came[cur];
    }
    rev.push({ x: ax, y: t.seaLevel + 0.2, z: az });
    rev.reverse();
    return simplifyNav(rev);
  }

  serialize(): unknown {
    return {
      lines: Array.from(this.lines.values()).sort((a, b) => a.id - b.id),
      stopQueues: Array.from(this.stopQueues.entries()).map(([k, v]) => [k, v]),
      egress: this.egress,
      totalFareCentsAccrued: this.totalFareCentsAccrued,
      totalCargoTonnesMoved: this.totalCargoTonnesMoved,
    };
  }

  deserialize(raw: any): void {
    this.lines.clear();
    this.guided.clear();
    this.roadAssignments.clear();
    this.stopQueues.clear();
    this.egress.length = 0;
    for (const l of raw?.lines ?? []) this.lines.set(l.id, { ...l, roadVehicleIds: [], guidedVehicleIds: [] });
    for (const [k, v] of raw?.stopQueues ?? []) this.stopQueues.set(Number(k), v);
    for (const e of raw?.egress ?? []) this.egress.push(e);
    this.totalFareCentsAccrued = raw?.totalFareCentsAccrued ?? 0;
    this.totalCargoTonnesMoved = raw?.totalCargoTonnesMoved ?? 0;
    this.geoCache.clear();
  }
}

function sliceLine(l: InfraLine, s0: number, s1: number): Vec3[] {
  const a = samplePolyline(l.points, l.cum, s0).point;
  const b = samplePolyline(l.points, l.cum, s1).point;
  const out: Vec3[] = [a];
  for (let i = 0; i < l.points.length; i++) if (l.cum[i] > s0 + 0.2 && l.cum[i] < s1 - 0.2) out.push({ ...l.points[i] });
  out.push(b);
  return out;
}

function simplifyNav(pts: Vec3[]): Vec3[] {
  if (pts.length <= 2) return pts;
  const out: Vec3[] = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = out[out.length - 1];
    const b = pts[i];
    const c = pts[i + 1];
    const cross = Math.abs((b.x - a.x) * (c.z - b.z) - (b.z - a.z) * (c.x - b.x));
    if (cross > 4) out.push(b);
  }
  out.push({ ...pts[pts.length - 1] });
  return out;
}

export { VEH_MASK };
