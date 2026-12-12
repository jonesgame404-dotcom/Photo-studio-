import {
  MAP_CELLS,
  TICKS_PER_DAY,
  TICKS_PER_HOUR,
  START_TICK,
  TICKS_PER_MONTH,
  TICKS_PER_SECOND,
  ZONE,
  vehicleMaskFor,
  type ChallengeId,
  type DisasterFrequency,
  type DisasterKind,
  type ElevationLevel,
  type JunctionControl,
  type GameMode,
  type Id,
  type MapId,
  type OverlayId,
  type RoadClassId,
  type ServiceDepartment,
  type TransitMode,
  type ValidationIssue,
  type Vec2,
  type VehicleKind,
  type ZoneType,
} from '../core/types';
import { clamp, clamp01 } from '../core/math';
import { stableDigest } from '../core/hash';
import { Rng } from '../core/rng';
import { EventLog, type LedgerCategory, type SimEventType } from '../core/events';
import {
  BUILDING_DEFS,
  CHALLENGES,
  MODE_CONFIGS,
  ROAD_DEFS,
  ZONE_DEFS,
  dollarsToCents,
  getBuildingDef,
  type ModeConfig,
} from '../config/catalog';
import {
  applyTerrainPatch,
  canUnlockChunk,
  cellIndex,
  createTerrain,
  deserializeTerrain,
  previewTerrainBrush,
  sampleHeight,
  serializeTerrain,
  setChunkUnlocked,
  unlockCostDollars,
  unlockedChunkCount,
  worldToCellX,
  worldToCellZ,
  type CellBlocker,
  type TerrainBrushOptions,
  type TerrainBrushPreview,
  type TerrainState,
} from './terrain';
import { dominantResourceAtCell, resourceFields, specializationSuitability } from './resources';
import { solveConnection, type ConnectionContext, type ConnectionInput, type ConnectionMetrics } from './connectionPlanner';
import {
  adjustEdgesElevation,
  applyRoadPatch,
  createRoadGraph,
  deserializeRoadGraph,
  nearestRoadEdge,
  queryEdgeIds,
  remapEdgePosition,
  serializeRoadGraph,
  setEdgesRules,
  setJunctionConfig,
  updateEdgeEnvironmentBlocks,
  validateRoadGraphIntegrity,
  type RoadAddons,
  type RoadEdge,
  type RoadGraph,
  type RoadGraphPatch,
  type RoadRules,
} from '../roads/graph';
import { planRoadDemolition, planRoadTool, type RoadPlanResult, type RoadToolInput } from '../roads/planner';
import { buildLaneNetwork, type LaneNetwork } from '../traffic/lanes';
import { Pathfinder } from '../traffic/pathfinding';
import { TrafficSimulator, VEHICLE_SPECS, type Vehicle } from '../traffic/simulation';
import {
  BuildingManager,
  frontDoorPoint,
  parkingCapacity,
  levelCapacityMult,
  type BuildingInstance,
  type BuildingPatch,
  type PlacementPreview,
  type PlacementRequest,
} from '../buildings/manager';
import { ZoneSystem, computeDemand, cloneDistrict, type District, type DistrictPatch, type ZoneBrushInput, type ZonePreview } from '../zoning/zones';
import { InfraManager, INFRA_DEFS, type InfraKind, type InfraLine, type InfraPreview } from '../utilities/infra';
import { UtilitySystem, isOperational, type UtilityEnvironment } from '../utilities/network';
import { PopulationSystem, type MobilityHost, type TripPurpose, type TripRequest } from '../citizens/population';
import {
  TransitSystem,
  type RoadTransitAssignment,
  type TransitHost,
  type TransitLine,
  type TransitPreview,
} from '../transit/system';
import { EconomySystem, fmt, type EconomyEvent, type TaxRates } from '../economy/economy';
import { createWeather, serializeWeather, stepWeather, weatherSpeedMultiplier, type WeatherState } from './weather';
import { DisasterSystem } from '../disasters/system';
import { ServiceDispatcher } from '../services/dispatch';
import { MobilityRouter, sampleDist, selectCurbLane, type CurbTarget } from './routing';
import { CommandHistory, type ChunkToggle, type CommandRecord, type PatchBundle } from './commands';

export interface NewGameConfig {
  mapId: MapId;
  seed?: number;
  mode?: GameMode;
  challenge?: ChallengeId;
  disasters?: DisasterFrequency;
  cityName?: string;
  allowSnow?: boolean;
}

export interface BundlePreview {
  ok: boolean;
  costCents: number;
  refundCents: number;
  netCostCents: number;
  affordable: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  bundle: PatchBundle | null;
  roadPlan?: RoadPlanResult;
  buildingPreview?: PlacementPreview;
  zonePreview?: ZonePreview;
  terrainPreview?: TerrainBrushPreview;
  infraPreview?: InfraPreview;
  connection?: ConnectionMetrics;
}

interface ShuttlePassenger {
  citizenId: Id;
  destBuilding: Id;
  purpose: TripPurpose;
}

interface ActiveTripMeta {
  fromBuilding: Id;
  toBuilding: Id;
  kind: VehicleKind;
  reservedOriginParking: boolean;
  shuttle?: boolean;
}

const ISSUE = (code: string, message: string, x?: number, z?: number): ValidationIssue => ({ code, message, x, z });

import { CustomModelStore } from '../../realism/customModels';
import { cloneEnvironmentConfig, sanitizeEnvironmentConfig, DEFAULT_ENVIRONMENT, type EnvironmentConfig } from '../../tiles/environmentConfig';

export class GameWorld implements MobilityHost, TransitHost {
  readonly config: Required<Omit<NewGameConfig, 'seed' | 'cityName'>> & { seed: number; cityName: string };
  readonly mode: ModeConfig;
  tick = START_TICK;
  speedIndex = 1;
  pausedBeforeModal = false;
  activeOverlay: OverlayId = 'none';
  nextEntityId = 1;

  rng: Rng;
  terrain: TerrainState;
  roads: RoadGraph;
  net: LaneNetwork;
  buildings = new BuildingManager();
  zones = new ZoneSystem();
  infra = new InfraManager();
  utilities = new UtilitySystem();
  population = new PopulationSystem(4096);
  transit = new TransitSystem();
  economy: EconomySystem;
  weather: WeatherState;
  disasters: DisasterSystem;
  services: ServiceDispatcher;
  pathfinder: Pathfinder;
  traffic: TrafficSimulator;
  router: MobilityRouter;
  history = new CommandHistory(64);
  /** Player-placed editable 3D library assets (persisted with the city; never includes Google tiles). */
  customModels = new CustomModelStore();
  /** Read-only geographic backdrop configuration (no API keys or tile payloads are ever saved). */
  environment: EnvironmentConfig = cloneEnvironmentConfig(DEFAULT_ENVIRONMENT);
  events: EventLog = new EventLog(256);

  private roadChecker = this.buildings.makeCorridorChecker();
  private tripMeta = new Map<Id, ActiveTripMeta>();
  private shuttlePassengers = new Map<Id, ShuttlePassenger[]>();
  private parkedCarsByBuilding = new Map<Id, number>();
  private previewSeq = -1;
  private lastBuildingsVersion = -1;
  private lastInfraVersion = -1;
  private lastShortage = { power: false, water: false, sewage: false };
  private wasteThisTick = 0;
  private lastTransitUpkeepDollars = 0;
  private exportedTonnesThisTick = 0;
  private totalRoadMetersBuilt = 0;
  private goodsStock = 40;
  private freightReserved = new Map<Id, number>();
  version = 1;
  readonly cellBlocker: CellBlocker;

  constructor(cfg: NewGameConfig) {
    const seed = cfg.seed ?? 1337;
    const modeId = cfg.mode ?? 'career';
    this.mode = MODE_CONFIGS[modeId];
    const challenge = cfg.challenge ?? 'none';
    const chCfg = challenge !== 'none' ? CHALLENGES[challenge] : undefined;
    this.config = {
      mapId: cfg.mapId,
      seed,
      mode: modeId,
      challenge,
      disasters: cfg.disasters ?? chCfg?.disasters ?? this.mode.defaultDisasters,
      cityName: cfg.cityName ?? 'New Meridian',
      allowSnow: cfg.allowSnow ?? true,
    };
    const alloc = () => this.allocId();
    this.rng = new Rng(seed).fork('sim');
    this.terrain = createTerrain(cfg.mapId, seed, this.mode.allUnlocked, alloc);
    this.roads = createRoadGraph();
    this.net = buildLaneNetwork(this.roads);
    this.weather = createWeather(seed, this.tick, this.config.allowSnow);
    this.economy = new EconomySystem(this.mode, 0, challenge);
    this.economy.currentMonthStartTick = Math.floor(this.tick / TICKS_PER_MONTH) * TICKS_PER_MONTH;
    this.disasters = new DisasterSystem(this.config.disasters);
    this.pathfinder = new Pathfinder(this.net, { maxExpansionsPerSearch: 2600, maxExpansionsPerTick: 3200, cacheLimit: 1200 });
    this.traffic = new TrafficSimulator(this.roads, this.net, {
      onArrive: (v) => this.handleVehicleArrive(v),
      onCancel: (v, reason) => this.handleVehicleCancel(v, reason),
      requestReroute: (v, urgent) => this.handleReroute(v, urgent),
    });
    this.router = new MobilityRouter(this.net, this.roads, this.pathfinder, this.traffic, alloc);
    this.services = new ServiceDispatcher({
      buildings: this.buildings,
      roads: this.roads,
      router: this.router,
      disasters: this.disasters,
      population: this.population,
      alloc,
      budgetFor: (b, dept) => this.districtServiceBudget(b, dept),
    });
    this.population.onDeath = (homeId) => this.services.recordDeath(homeId, this.tick);
    this.cellBlocker = (cx, cz) => {
      const i = cellIndex(cx, cz);
      if (this.buildings.cellBuilding[i]) return 'building';
      const x = cx * 4 - (MAP_CELLS * 4) / 2 + 2;
      const z = cz * 4 - (MAP_CELLS * 4) / 2 + 2;
      for (const eid of queryEdgeIds(this.roads, x - 2, z - 2, x + 2, z + 2)) {
        const e = this.roads.edges.get(eid);
        if (!e || e.elevation > 0) continue;
        const half = ROAD_DEFS[e.roadClass].width * 0.5;
        if (pointDistToEdge(x, z, e) <= half + 0.8) return 'road';
      }
      return null;
    };
    this.roadChecker = this.buildings.makeCorridorChecker();
    this.utilities.solveNetworks(this.buildings, this.infra, this.utilityEnv());
    this.refreshDemand();
    this.pushEvent('build', 'info', `Welcome to ${this.config.cityName}`, `${this.mode.name} on ${cfg.mapId} · Treasury ${fmt(this.economy.balanceCents)}.`);
  }

  private allocId(): Id {
    return this.nextEntityId++;
  }

  private previewAlloc(start = -100000): () => Id {
    let n = start - (this.tick % 997) * 1000;
    return () => n--;
  }

  get maxMilestone(): number {
    return this.mode.allUnlocked ? 6 : this.economy.milestoneIndex;
  }

  get buildCostMult(): number {
    return this.mode.freeBuild || this.mode.unlimitedMoney ? 0 : 1;
  }

  private get costMult(): number { return this.buildCostMult; }

  private utilityEnv(): UtilityEnvironment {
    return {
      tick: this.tick,
      daylight01: this.weather.daylight01,
      cloud01: this.weather.cloud01,
      wind01: this.weather.wind01,
      night01: this.weather.night01,
      serviceBudgets: this.economy.serviceBudgets,
      budgetFor: (b, dept) => this.districtServiceBudget(b, dept),
      mode: this.mode,
    };
  }

  private pushEvent(
    type: SimEventType,
    severity: 'info' | 'success' | 'warning' | 'danger' | 'money',
    title: string,
    detail: string,
    extra: Partial<{ x: number; z: number; targetKind: 'building' | 'road' | 'junction' | 'vehicle' | 'transitLine' | 'district'; targetId: Id; amountCents: number; disaster: DisasterKind; buildingId?: Id; edgeId?: Id }> = {},
  ): void {
    const { buildingId, edgeId, ...rest } = extra;
    const derivedKind = rest.targetKind ?? (buildingId ? 'building' : edgeId ? 'road' : undefined);
    const derivedId = rest.targetId ?? (buildingId || edgeId || undefined);
    this.events.push({ tick: this.tick, type, severity, title, detail, ...rest, targetKind: derivedKind, targetId: derivedId });
  }

  // ============================ PREVIEWS & COMMANDS ============================

  private connectionContext(): ConnectionContext {
    return {
      roads: this.roads, terrain: this.terrain, buildings: this.buildings, infra: this.infra,
      checker: this.roadChecker, tick: this.tick, maxMilestone: this.maxMilestone, costMult: this.costMult,
    };
  }

  /** Obstacle-aware A→B preview backed by the exact authoritative road/infra patches. */
  previewConnection(input: ConnectionInput): BundlePreview {
    const sol = solveConnection(this.connectionContext(), input, this.previewAlloc(), false);
    if (!sol.ok) {
      return {
        ok: false, costCents: 0, refundCents: 0, netCostCents: 0, affordable: true,
        errors: sol.errors, warnings: sol.warnings, bundle: null, connection: sol.metrics,
      };
    }
    const roadPatch = sol.roadPlan?.patch;
    if (sol.roadPlan && roadPatch) {
      const plan = sol.roadPlan;
      const bundle: PatchBundle = {
        label: `Connect ${input.kind} A→B`, roads: [roadPatch],
        costCents: Math.round(plan.costCents * this.costMult), refundCents: plan.refundCents, category: 'construction',
      };
      const prev = this.makeBundlePreview(bundle, sol.errors, sol.warnings, { roadPlan: plan });
      return { ...prev, connection: { ...sol.metrics, costCents: bundle.costCents } };
    }
    const infraPatch = sol.infraPreview?.patch;
    if (sol.infraPreview && infraPatch) {
      const ip = sol.infraPreview;
      const bundle: PatchBundle = { label: infraPatch.label, infra: [infraPatch], costCents: ip.costCents, refundCents: 0, category: 'construction' };
      const prev = this.makeBundlePreview(bundle, sol.errors, sol.warnings, { infraPreview: ip });
      return { ...prev, connection: { ...sol.metrics, costCents: ip.costCents } };
    }
    return { ok: false, costCents: 0, refundCents: 0, netCostCents: 0, affordable: true, errors: [{ code: 'no_patch', message: 'Connection produced no construction patch.' }], warnings: [], bundle: null, connection: sol.metrics };
  }

  commitConnection(input: ConnectionInput): BundlePreview & { committed: boolean } {
    const dry = solveConnection(this.connectionContext(), input, this.previewAlloc(), false);
    if (!dry.ok) return { ...this.previewConnection(input), committed: false };
    if (dry.roadInput) {
      const plan = planRoadTool(this.roads, this.terrain, dry.roadInput, () => this.allocId(), this.tick, true, this.roadChecker, this.maxMilestone);
      if (!plan.ok || !plan.patch) return { ...this.wrapSingle(plan, plan.costCents, 0, null, 'construction', plan), committed: false };
      const bundle: PatchBundle = {
        label: `Connect ${input.kind} A→B`, roads: [plan.patch],
        costCents: Math.round(plan.costCents * this.costMult), refundCents: plan.refundCents, category: 'construction',
      };
      const prev = this.makeBundlePreview(bundle, plan.errors, plan.warnings, { roadPlan: plan });
      if (!prev.affordable) return { ...prev, committed: false };
      this.commitBundle(prev);
      return { ...prev, connection: { ...dry.metrics, costCents: bundle.costCents }, committed: true };
    }
    if (dry.infraRequest) {
      const r = dry.infraRequest;
      const ip = this.infra.previewBuild(r.kind, r.points, r.elevation, this.terrain, () => this.allocId(), this.tick, this.maxMilestone, this.costMult, r.aBuilding, r.bBuilding, this.roadChecker);
      if (!ip.ok || !ip.patch) return { ...this.wrapSingle(ip, ip.costCents, 0, null, 'construction', undefined, undefined, undefined, undefined, ip), committed: false };
      const prev = this.makeBundlePreview({ label: ip.patch.label, infra: [ip.patch], costCents: ip.costCents, refundCents: 0, category: 'construction' }, ip.errors, ip.warnings, { infraPreview: ip });
      if (!prev.affordable) return { ...prev, committed: false };
      this.commitBundle(prev);
      return { ...prev, connection: { ...dry.metrics, costCents: ip.costCents }, committed: true };
    }
    return { ...this.previewConnection(input), committed: false };
  }

  constructionHistory(): ReadonlyArray<{ seq: number; tick: number; label: string; costCents: number; refundCents: number; undone?: boolean }> {
    const done = this.history.executed().map((r) => ({ seq: r.seq, tick: r.tick, label: r.bundle.label, costCents: r.bundle.costCents, refundCents: r.bundle.refundCents }));
    const redo = this.history.redoable().slice().reverse().map((r) => ({ seq: r.seq, tick: r.tick, label: r.bundle.label, costCents: r.bundle.costCents, refundCents: r.bundle.refundCents, undone: true }));
    return [...done, ...redo];
  }

  previewRoad(input: RoadToolInput): BundlePreview {
    const plan = planRoadTool(
      this.roads, this.terrain, input, this.previewAlloc(), this.tick, false, this.roadChecker, this.maxMilestone,
    );
    if (!plan.ok || !plan.patch) return this.wrapSingle(plan, plan.costCents, plan.refundCents, null, 'construction', plan);
    const bundle: PatchBundle = {
      label: plan.patch.label,
      roads: [plan.patch],
      costCents: Math.round(plan.costCents * this.costMult),
      refundCents: plan.refundCents,
      category: 'construction',
    };
    return this.makeBundlePreview(bundle, plan.errors, plan.warnings, { roadPlan: plan });
  }

  commitRoad(input: RoadToolInput): BundlePreview & { committed: boolean } {
    // Validate & allocate real IDs inside one transaction; affordability is checked before apply.
    const dry = planRoadTool(this.roads, this.terrain, input, this.previewAlloc(), this.tick, false, this.roadChecker, this.maxMilestone);
    if (!dry.ok) return { ...this.wrapSingle(dry, 0, 0, null, 'construction', dry), committed: false };
    const plan = planRoadTool(this.roads, this.terrain, input, () => this.allocId(), this.tick, true, this.roadChecker, this.maxMilestone);
    if (!plan.ok || !plan.patch) return { ...this.wrapSingle(plan, plan.costCents, plan.refundCents, null, 'construction', plan), committed: false };
    const bundle: PatchBundle = {
      label: plan.patch.label,
      roads: [plan.patch],
      costCents: Math.round(plan.costCents * this.costMult),
      refundCents: plan.refundCents,
      category: 'construction',
    };
    const prev = this.makeBundlePreview(bundle, plan.errors, plan.warnings, { roadPlan: plan });
    if (!prev.ok || !prev.affordable) return { ...prev, committed: false };
    this.commitBundle(prev);
    this.totalRoadMetersBuilt += plan.lengthMeters;
    return { ...prev, committed: true };
  }

  previewRoadDemolition(edgeIds: Id[]): BundlePreview {
    const plan = planRoadDemolition(this.roads, edgeIds, this.tick);
    if (!plan.ok || !plan.patch) return this.wrapSingle(plan, plan.costCents, plan.refundCents, null, 'demolition', plan);
    const bundle: PatchBundle = {
      label: plan.patch.label,
      roads: [plan.patch],
      costCents: 0,
      refundCents: plan.refundCents,
      category: 'demolition',
    };
    return this.makeBundlePreview(bundle, plan.errors, plan.warnings, { roadPlan: plan });
  }

  commitRoadDemolition(edgeIds: Id[]): BundlePreview & { committed: boolean } {
    const prev = this.previewRoadDemolition(edgeIds);
    if (!prev.ok || !prev.affordable) return { ...prev, committed: false };
    this.commitBundle(prev);
    return { ...prev, committed: true };
  }

  updateRoadRules(edgeIds: Id[], rules: Partial<RoadRules>, addons?: Partial<RoadAddons>): { ok: boolean; error?: string } {
    const valid = edgeIds.filter((id) => this.roads.edges.has(id));
    const patch = setEdgesRules(this.roads, valid, rules, addons);
    if (!patch) return { ok: false, error: 'No changes to apply.' };
    const cost = Math.round(patch.costCents * this.costMult);
    const bundle: PatchBundle = { label: patch.label, roads: [patch], costCents: cost, refundCents: patch.refundCents, category: 'construction' };
    const prev = this.makeBundlePreview(bundle, [], []);
    if (!prev.ok || !prev.affordable) return { ok: false, error: 'Insufficient funds.' };
    this.commitBundle(prev);
    return { ok: true };
  }

  updateJunction(nodeId: Id, control: JunctionControl, crosswalks = true): { ok: boolean; error?: string } {
    if (!this.roads.nodes.has(nodeId)) return { ok: false, error: 'Junction not found.' };
    const patch = setJunctionConfig(this.roads, nodeId, { control, crosswalks });
    if (!patch) return { ok: false, error: 'No junction change needed.' };
    const bundle: PatchBundle = { label: patch.label, roads: [patch], costCents: Math.round(patch.costCents * this.costMult), refundCents: patch.refundCents, category: 'construction' };
    const prev = this.makeBundlePreview(bundle, [], []);
    if (!prev.affordable) return { ok: false, error: 'Insufficient funds.' };
    this.commitBundle(prev);
    return { ok: true };
  }

  changeRoadElevation(edgeIds: Id[], target: ElevationLevel): { ok: boolean; errors: ValidationIssue[]; committed: boolean } {
    const r = adjustEdgesElevation(this.roads, this.terrain, edgeIds, target);
    if (!r.ok || !r.patch) return { ok: false, errors: r.errors, committed: false };
    const bundle: PatchBundle = { label: r.patch.label, roads: [r.patch], costCents: Math.round(r.costCents * this.costMult), refundCents: 0, category: 'construction' };
    const prev = this.makeBundlePreview(bundle, r.errors, []);
    if (!prev.affordable) return { ok: false, errors: [ISSUE('funds', 'Insufficient funds.')], committed: false };
    this.commitBundle(prev);
    return { ok: true, errors: [], committed: true };
  }

  previewBuilding(req: PlacementRequest): BundlePreview {
    const bp = this.buildings.previewPlacement(
      req, this.terrain, this.roads, this.previewAlloc(), this.tick, this.maxMilestone, this.costMult, this.mode.buildTimeMult,
    );
    if (!bp.ok || !bp.patch) return this.wrapSingle(bp, bp.costCents, bp.refundCents, null, 'construction', undefined, bp);
    const bundle: PatchBundle = { label: bp.patch.label, buildings: [bp.patch], costCents: bp.costCents, refundCents: bp.refundCents, category: 'construction' };
    return this.makeBundlePreview(bundle, bp.errors, bp.warnings, { buildingPreview: bp });
  }

  placeBuilding(req: PlacementRequest): BundlePreview & { committed: boolean; buildingId?: Id } {
    const bp = this.buildings.previewPlacement(
      req, this.terrain, this.roads, () => this.allocId(), this.tick, this.maxMilestone, this.costMult, this.mode.buildTimeMult,
    );
    if (!bp.ok || !bp.patch) {
      return { ...this.wrapSingle(bp, bp.costCents, bp.refundCents, null, 'construction', undefined, bp), committed: false };
    }
    const bundle: PatchBundle = { label: bp.patch.label, buildings: [bp.patch], costCents: bp.costCents, refundCents: bp.refundCents, category: 'construction' };
    const prev = this.makeBundlePreview(bundle, bp.errors, bp.warnings, { buildingPreview: bp });
    if (!prev.affordable) return { ...prev, committed: false };
    this.commitBundle(prev);
    const id = bp.patch.after.find((b) => b !== null)?.id;
    return { ...prev, committed: true, buildingId: id };
  }

  upgradeBuilding(id: Id): { ok: boolean; error?: string } {
    const up = this.buildings.previewUpgrade(id, this.terrain, this.roads, this.maxMilestone, this.costMult);
    if (!up.ok || !up.patch) return { ok: false, error: up.errors[0]?.message ?? 'Cannot upgrade.' };
    const bundle: PatchBundle = { label: up.patch.label, buildings: [up.patch], costCents: up.costCents, refundCents: up.refundCents, category: 'construction' };
    const prev = this.makeBundlePreview(bundle, up.errors, up.warnings);
    if (!prev.affordable) return { ok: false, error: 'Insufficient funds.' };
    this.commitBundle(prev);
    return { ok: true };
  }

  rotateBuilding(id: Id, angle: number): { ok: boolean; error?: string } {
    const rp = this.buildings.previewRotate(id, angle, this.terrain, this.roads);
    if (!rp.ok || !rp.patch) return { ok: false, error: rp.errors[0]?.message ?? 'Cannot rotate.' };
    const bundle: PatchBundle = { label: rp.patch.label, buildings: [rp.patch], costCents: Math.round(rp.costCents * this.costMult), refundCents: rp.refundCents, category: 'construction' };
    const prev = this.makeBundlePreview(bundle, rp.errors, rp.warnings);
    if (!prev.affordable) return { ok: false, error: 'Insufficient funds.' };
    this.commitBundle(prev);
    return { ok: true };
  }

  previewBuildingEdit(id: Id, mode: 'move' | 'duplicate' | 'replace', req: { defId?: string; x?: number; z?: number; angle?: number; snapToRoad?: boolean }): BundlePreview {
    return this.buildingEditPreview(id, mode, req, this.previewAlloc());
  }

  private buildingEditPreview(id: Id, mode: 'move' | 'duplicate' | 'replace', req: { defId?: string; x?: number; z?: number; angle?: number; snapToRoad?: boolean }, alloc: () => Id): BundlePreview {
    const before = this.buildings.buildings.get(id);
    if (!before) return { ok: false, costCents: 0, refundCents: 0, netCostCents: 0, affordable: true, errors: [ISSUE('missing', 'Building not found.')], warnings: [], bundle: null };
    const ep = this.buildings.previewEdit(id, mode, { ...req, x: req.x ?? before.x, z: req.z ?? before.z, defId: req.defId ?? before.defId }, this.terrain, this.roads, mode === 'move' ? alloc : alloc, this.tick, this.maxMilestone, this.costMult, this.mode.buildTimeMult);
    if (!ep.ok || !ep.patch) return this.wrapSingle(ep, ep.costCents, ep.refundCents, null, 'construction', undefined, ep);
    const bundle: PatchBundle = { label: ep.patch.label, buildings: [ep.patch], costCents: ep.costCents, refundCents: ep.refundCents, category: 'construction' };
    return this.makeBundlePreview(bundle, ep.errors, ep.warnings, { buildingPreview: ep });
  }

  commitBuildingEdit(id: Id, mode: 'move' | 'duplicate' | 'replace', req: { defId?: string; x?: number; z?: number; angle?: number; snapToRoad?: boolean }): BundlePreview & { committed: boolean } {
    const prev = this.buildingEditPreview(id, mode, req, () => this.allocId());
    if (!prev.ok || !prev.affordable) return { ...prev, committed: false };
    this.commitBundle(prev);
    return { ...prev, committed: true };
  }

  previewDemolishBuildings(ids: Id[]): BundlePreview {
    const dp = this.buildings.previewDemolish(ids, this.tick);
    if (!dp.ok || !dp.patch) return this.wrapSingle(dp, dp.costCents, dp.refundCents, null, 'demolition', undefined, dp);
    const bundle: PatchBundle = { label: dp.patch.label, buildings: [dp.patch], costCents: dp.costCents, refundCents: dp.refundCents, category: 'demolition' };
    return this.makeBundlePreview(bundle, dp.errors, dp.warnings, { buildingPreview: dp });
  }

  demolishBuildings(ids: Id[]): BundlePreview & { committed: boolean } {
    const prev = this.previewDemolishBuildings(ids);
    if (!prev.ok || !prev.affordable) return { ...prev, committed: false };
    this.commitBundle(prev);
    return { ...prev, committed: true };
  }

  previewDemolishSelection(selection: { buildingIds?: Id[]; roadIds?: Id[]; infraIds?: Id[] }): BundlePreview {
    const buildingIds = Array.from(new Set(selection.buildingIds ?? []));
    const roadIds = Array.from(new Set(selection.roadIds ?? []));
    const infraIds = Array.from(new Set(selection.infraIds ?? []));
    const count = buildingIds.length + roadIds.length + infraIds.length;
    if (!count) return { ok: false, costCents: 0, refundCents: 0, netCostCents: 0, affordable: true, errors: [ISSUE('empty_selection', 'Nothing removable is selected.')], warnings: [], bundle: null };
    const bp = buildingIds.length ? this.buildings.previewDemolish(buildingIds, this.tick) : null;
    const rp = roadIds.length ? planRoadDemolition(this.roads, roadIds, this.tick) : null;
    const ip = infraIds.length ? this.infra.previewDemolish(infraIds, this.tick) : null;
    const errors = [...(bp?.errors ?? []), ...(rp?.errors ?? []), ...(ip?.errors ?? [])];
    const warnings = [...(bp?.warnings ?? []), ...(rp?.warnings ?? []), ...(ip?.warnings ?? [])];
    const costCents = Math.round(((bp?.costCents ?? 0) + (rp?.costCents ?? 0) + (ip?.costCents ?? 0)) * this.costMult);
    const refundCents = (bp?.refundCents ?? 0) + (rp?.refundCents ?? 0) + (ip?.refundCents ?? 0);
    if (errors.length || (bp && !bp.patch) || (rp && !rp.patch) || (ip && !ip.patch)) {
      return { ok: false, costCents, refundCents, netCostCents: costCents - refundCents, affordable: this.economy.canAfford(costCents), errors, warnings, bundle: null };
    }
    const bundle: PatchBundle = {
      label: `Demolish selection (${count} item${count === 1 ? '' : 's'})`,
      buildings: bp?.patch ? [bp.patch] : undefined,
      roads: rp?.patch ? [rp.patch] : undefined,
      infra: ip?.patch ? [ip.patch] : undefined,
      costCents, refundCents, category: 'demolition',
    };
    return this.makeBundlePreview(bundle, [], warnings);
  }

  demolishSelection(selection: { buildingIds?: Id[]; roadIds?: Id[]; infraIds?: Id[] }): BundlePreview & { committed: boolean } {
    const prev = this.previewDemolishSelection(selection);
    if (!prev.ok || !prev.affordable) return { ...prev, committed: false };
    this.commitBundle(prev);
    return { ...prev, committed: true };
  }

  repairBuilding(id: Id): { ok: boolean; error?: string } {
    const b = this.buildings.buildings.get(id);
    if (!b) return { ok: false, error: 'Building not found.' };
    if (b.status === 'rubble') return { ok: false, error: 'Rubble must be cleared and rebuilt.' };
    const need = Math.max(b.damage, 100 - b.condition);
    if (need < 1) return { ok: false, error: 'Building is already in good condition.' };
    const def = getBuildingDef(b.defId);
    const cost = Math.round(dollarsToCents(Math.max(50, def.cost * (need / 100) * 0.35)) * this.costMult);
    if (!this.economy.canAfford(cost)) return { ok: false, error: `Repairs cost ${fmt(cost)}.` };
    const before = { ...b, problems: b.problems.slice(), households: b.households.slice(), employees: b.employees.slice() };
    const after: BuildingInstance = {
      ...before,
      damage: 0,
      condition: Math.max(before.condition, 92),
      fire: 0,
      status: before.status === 'abandoned' && before.growable ? before.status : 'active',
    };
    const patch: BuildingPatch = { label: `Repair ${def.name}`, before: [before], after: [after], removedTrees: [], costCents: cost, refundCents: 0 };
    const prev = this.makeBundlePreview({ label: patch.label, buildings: [patch], costCents: cost, refundCents: 0, category: 'repair' }, [], []);
    this.commitBundle(prev);
    return { ok: true };
  }

  previewZones(input: ZoneBrushInput): BundlePreview {
    const zp = this.zones.previewBrush(input, this.terrain, this.buildings, this.maxMilestone, this.mode.allUnlocked);
    if (!zp.ok || !zp.patch) return this.wrapSingle(zp, zp.costCents, 0, null, 'construction', undefined, undefined, zp);
    const cost = Math.round(zp.costCents * this.costMult);
    const bundle: PatchBundle = { label: zp.patch.label, zones: [zp.patch], costCents: cost, refundCents: 0, category: 'construction' };
    return this.makeBundlePreview(bundle, zp.errors, zp.warnings, { zonePreview: zp });
  }

  applyZoneBrush(input: ZoneBrushInput): BundlePreview & { committed: boolean } {
    const prev = this.previewZones(input);
    if (!prev.ok || !prev.affordable) return { ...prev, committed: false };
    this.commitBundle(prev);
    return { ...prev, committed: true };
  }

  createDistrict(name?: string): District {
    const d = this.zones.makeDistrict(this.allocId(), name);
    const patch: DistrictPatch = { label: `Create ${d.name}`, id: d.id, before: null, after: cloneDistrict(d) };
    this.commitBundle(this.makeBundlePreview({ label: patch.label, districts: [patch], costCents: 0, refundCents: 0, category: 'construction' }, [], []));
    this.pushEvent('policy', 'info', 'District created', `${d.name} is ready to paint with the District brush.`, { targetKind: 'district', targetId: d.id });
    return d;
  }

  updateDistrict(id: Id, change: Partial<Omit<District, 'id'>>, label = 'Update district'): { ok: boolean; error?: string } {
    const patch = this.zones.previewDistrictUpdate(id, change, label);
    if (!patch) return { ok: false, error: this.zones.districts.has(id) ? 'No district changes to apply.' : 'District not found.' };
    this.commitBundle(this.makeBundlePreview({ label: patch.label, districts: [patch], costCents: 0, refundCents: 0, category: 'construction' }, [], []));
    this.refreshDemand();
    return { ok: true };
  }

  setDistrictPolicy(id: Id, key: keyof District['policies'], value: boolean): { ok: boolean; error?: string } {
    const d = this.zones.districts.get(id);
    if (!d) return { ok: false, error: 'District not found.' };
    const r = this.updateDistrict(id, { policies: { ...d.policies, [key]: value } }, `${d.name}: ${key}`);
    if (r.ok) this.pushEvent('policy', 'info', `${d.name}: ${key}`, value ? 'Policy enabled.' : 'Policy disabled.', { targetKind: 'district', targetId: id });
    return r;
  }

  districtTaxRate(b: BuildingInstance, key: keyof TaxRates): number {
    const d = b.districtId ? this.zones.districts.get(b.districtId) : undefined;
    return d?.taxRates[key] ?? this.economy.taxRates[key];
  }

  districtServiceBudget(b: BuildingInstance, dept: ServiceDepartment): number {
    const d = b.districtId ? this.zones.districts.get(b.districtId) : undefined;
    return d?.serviceBudgets[dept] ?? this.economy.serviceBudgets[dept];
  }

  deleteDistrict(id: Id): { ok: boolean; error?: string } {
    const p = this.zones.previewDeleteDistrict(id);
    if (!p) return { ok: false, error: 'District not found.' };
    const prev = this.makeBundlePreview({ label: p.district.label, zones: [p.zone], districts: [p.district], costCents: 0, refundCents: 0, category: 'construction' }, [], []);
    this.commitBundle(prev);
    this.refreshDemand();
    return { ok: true };
  }

  districtStats(id: Id): { cells: number; buildings: number; population: number; workers: number; happiness: number; landValue: number; monthlyTaxCents: number; powerRatio: number; waterRatio: number } | null {
    const d = this.zones.districts.get(id);
    if (!d) return null;
    let cells = 0;
    for (let i = 0; i < this.zones.districtOf.length; i++) if (this.zones.districtOf[i] === id) cells++;
    let buildings = 0, population = 0, workers = 0, happy = 0, lv = 0, tax = 0, power = 0, water = 0, serviced = 0;
    for (const b of this.buildings.buildings.values()) {
      if (b.districtId !== id || b.status === 'rubble') continue;
      const def = getBuildingDef(b.defId);
      buildings++; population += b.occupancy; workers += b.workers; happy += b.happiness; lv += b.landValue;
      if (def.taxClass !== 'none') {
        const units = def.residents > 0 ? b.occupancy : b.workers;
        const cap = Math.max(1, def.residents > 0 ? def.residents : def.jobs.reduce((a, v) => a + v, 0));
        tax += dollarsToCents(def.baseTaxPerUnit * (units / cap) * (this.districtTaxRate(b, def.taxClass) / 10));
      }
      if (def.powerKw < -2 || def.waterM3Day < -1) { serviced++; power += b.powerRatio; water += b.waterRatio; }
    }
    return {
      cells, buildings, population, workers,
      happiness: buildings ? happy / buildings : 0,
      landValue: buildings ? lv / buildings : 0,
      monthlyTaxCents: Math.round(tax),
      powerRatio: serviced ? power / serviced : 1,
      waterRatio: serviced ? water / serviced : 1,
    };
  }

  previewTerrain(opts: TerrainBrushOptions): BundlePreview {
    const tp = previewTerrainBrush(this.terrain, opts, this.cellBlocker, this.previewAlloc());
    if (!tp.ok || !tp.patch) return this.wrapSingle(tp, tp.costCents, 0, null, 'landscaping', undefined, undefined, undefined, tp);
    const cost = Math.round(tp.costCents * this.costMult);
    const bundle: PatchBundle = { label: `Terrain: ${opts.tool}`, terrain: [tp.patch], costCents: cost, refundCents: 0, category: 'landscaping' };
    return this.makeBundlePreview(bundle, tp.errors, tp.warnings, { terrainPreview: tp });
  }

  applyTerrain(opts: TerrainBrushOptions): BundlePreview & { committed: boolean } {
    const tp = previewTerrainBrush(this.terrain, opts, this.cellBlocker, () => this.allocId());
    if (!tp.ok || !tp.patch) return { ...this.wrapSingle(tp, tp.costCents, 0, null, 'landscaping', undefined, undefined, undefined, tp), committed: false };
    const cost = Math.round(tp.costCents * this.costMult);
    const prev = this.makeBundlePreview({ label: `Terrain: ${opts.tool}`, terrain: [tp.patch], costCents: cost, refundCents: 0, category: 'landscaping' }, tp.errors, tp.warnings, { terrainPreview: tp });
    if (!prev.affordable) return { ...prev, committed: false };
    this.commitBundle(prev);
    return { ...prev, committed: true };
  }

  previewInfra(kind: InfraKind, points: readonly Vec2[], elevation: ElevationLevel = 0, aBuilding = 0, bBuilding = 0): BundlePreview {
    const ip = this.infra.previewBuild(kind, points, elevation, this.terrain, this.previewAlloc(), this.tick, this.maxMilestone, this.costMult, aBuilding, bBuilding, this.roadChecker);
    if (!ip.ok || !ip.patch) return this.wrapSingle(ip, ip.costCents, ip.refundCents, null, 'construction', undefined, undefined, undefined, undefined, ip);
    const bundle: PatchBundle = { label: ip.patch.label, infra: [ip.patch], costCents: ip.costCents, refundCents: ip.refundCents, category: 'construction' };
    return this.makeBundlePreview(bundle, ip.errors, ip.warnings, { infraPreview: ip });
  }

  buildInfra(kind: InfraKind, points: readonly Vec2[], elevation: ElevationLevel = 0, aBuilding = 0, bBuilding = 0): BundlePreview & { committed: boolean } {
    const ip = this.infra.previewBuild(kind, points, elevation, this.terrain, () => this.allocId(), this.tick, this.maxMilestone, this.costMult, aBuilding, bBuilding, this.roadChecker);
    if (!ip.ok || !ip.patch) return { ...this.wrapSingle(ip, ip.costCents, ip.refundCents, null, 'construction', undefined, undefined, undefined, undefined, ip), committed: false };
    const prev = this.makeBundlePreview({ label: ip.patch.label, infra: [ip.patch], costCents: ip.costCents, refundCents: ip.refundCents, category: 'construction' }, ip.errors, ip.warnings, { infraPreview: ip });
    if (!prev.affordable) return { ...prev, committed: false };
    this.commitBundle(prev);
    return { ...prev, committed: true };
  }

  demolishInfra(ids: Id[]): BundlePreview & { committed: boolean } {
    const ip = this.infra.previewDemolish(ids, this.tick);
    if (!ip.ok || !ip.patch) return { ...this.wrapSingle(ip, ip.costCents, ip.refundCents, null, 'demolition', undefined, undefined, undefined, undefined, ip), committed: false };
    const prev = this.makeBundlePreview({ label: ip.patch.label, infra: [ip.patch], costCents: ip.costCents, refundCents: ip.refundCents, category: 'demolition' }, ip.errors, ip.warnings, { infraPreview: ip });
    if (!prev.affordable) return { ...prev, committed: false };
    this.commitBundle(prev);
    return { ...prev, committed: true };
  }

  previewUnlockChunk(index: number): BundlePreview {
    const chk = canUnlockChunk(this.terrain, index);
    const cost = Math.round(dollarsToCents(unlockCostDollars(this.terrain, index)) * (this.mode.unlimitedMoney ? 0 : 1));
    const errors = chk.ok ? [] : [ISSUE('locked', chk.reason ?? 'Cannot unlock area.')];
    const toggle: ChunkToggle = { index, before: false, after: true };
    const bundle: PatchBundle | null = chk.ok ? { label: 'Purchase city expansion', chunks: [toggle], costCents: cost, refundCents: 0, category: 'construction' } : null;
    return this.makeBundlePreview(bundle, errors, []);
  }

  unlockChunk(index: number): BundlePreview & { committed: boolean } {
    const prev = this.previewUnlockChunk(index);
    if (!prev.ok || !prev.affordable) return { ...prev, committed: false };
    this.commitBundle(prev);
    this.pushEvent('area_unlocked', 'success', 'City area unlocked', `${unlockedChunkCount(this.terrain)} of ${this.terrain.unlocked.length} tiles available.`, { amountCents: -prev.netCostCents });
    return { ...prev, committed: true };
  }

  private wrapSingle(
    src: { ok: boolean; costCents: number; errors: ValidationIssue[]; warnings: ValidationIssue[] },
    costCents: number,
    refundCents: number,
    bundle: PatchBundle | null,
    category: PatchBundle['category'],
    roadPlan?: RoadPlanResult,
    buildingPreview?: PlacementPreview,
    zonePreview?: ZonePreview,
    terrainPreview?: TerrainBrushPreview,
    infraPreview?: InfraPreview,
  ): BundlePreview {
    void category;
    const net = Math.max(0, costCents - refundCents);
    const affordable = this.economy.canAfford(net);
    const errors = src.errors.slice();
    if (src.ok && !affordable) errors.push(ISSUE('insufficient_funds', `Need ${fmt(net)} (treasury ${fmt(this.economy.balanceCents)}).`));
    return {
      ok: src.ok && affordable,
      costCents,
      refundCents,
      netCostCents: net,
      affordable,
      errors,
      warnings: src.warnings,
      bundle,
      roadPlan,
      buildingPreview,
      zonePreview,
      terrainPreview,
      infraPreview,
    };
  }

  private makeBundlePreview(
    bundle: PatchBundle | null,
    errors: ValidationIssue[],
    warnings: ValidationIssue[],
    extra: Partial<Pick<BundlePreview, 'roadPlan' | 'buildingPreview' | 'zonePreview' | 'terrainPreview' | 'infraPreview'>> = {},
  ): BundlePreview {
    if (!bundle) {
      return { ok: false, costCents: 0, refundCents: 0, netCostCents: 0, affordable: true, errors, warnings, bundle: null, ...extra };
    }
    const netCost = Math.max(0, bundle.costCents - bundle.refundCents);
    const affordable = this.economy.canAfford(netCost);
    const errs = errors.slice();
    if (!affordable) errs.push(ISSUE('insufficient_funds', `Need ${fmt(netCost)} (treasury ${fmt(this.economy.balanceCents)}).`));
    return {
      ok: errs.length === 0,
      costCents: bundle.costCents,
      refundCents: bundle.refundCents,
      netCostCents: netCost,
      affordable,
      errors: errs,
      warnings,
      bundle,
      ...extra,
    };
  }

  private commitBundle(prev: BundlePreview): CommandRecord | null {
    if (!prev.bundle || !prev.ok || !prev.affordable) return null;
    const b = prev.bundle;
    if (!this.economy.chargeConstruction(this.tick, b.costCents, b.refundCents, b.category, b.label)) return null;
    const netCash = this.mode.unlimitedMoney ? 0 : (b.refundCents - (this.mode.freeBuild ? 0 : b.costCents));
    this.applyBundle(b, true);
    const rec = this.history.push(this.tick, b, netCash);
    const type: SimEventType = b.category === 'demolition' ? 'demolish' : b.category === 'landscaping' ? 'terrain' : b.zones ? 'zone' : b.roads && b.label.toLowerCase().includes('upgrade') ? 'upgrade' : 'build';
    this.pushEvent(type, b.category === 'demolition' ? 'info' : 'success', b.label, netCash < 0 ? `Cost ${fmt(-netCash)}` : netCash > 0 ? `Refund ${fmt(netCash)}` : 'No city cost', { amountCents: netCash });
    this.version++;
    return rec;
  }

  private applyBundle(b: PatchBundle, forward: boolean): void {
    if (b.chunks) {
      for (const c of b.chunks) setChunkUnlocked(this.terrain, c.index, forward ? c.after : c.before);
    }
    if (b.terrain?.length) {
      for (const p of forward ? b.terrain : b.terrain.slice().reverse()) applyTerrainPatch(this.terrain, p, forward);
      this.roadChecker = this.buildings.makeCorridorChecker();
      updateEdgeEnvironmentBlocks(this.roads, this.terrain, this.tick);
    }
    if (b.buildings?.length) {
      for (const p of forward ? b.buildings : b.buildings.slice().reverse()) {
        if (forward) {
          for (const after of p.after) if (after === null) { /* handled per before below */ }
          for (let i = 0; i < p.before.length; i++) {
            if (p.after[i] === null || p.after[i]?.defId !== p.before[i].defId) this.population.removeFromBuilding(p.before[i].id);
          }
        } else {
          for (const after of p.after) if (after && !p.before.some((bf) => bf.id === after.id)) this.population.removeFromBuilding(after.id);
        }
        this.buildings.applyPatch(this.terrain, p, forward);
      }
    }
    if (b.roads?.length) {
      for (const p of forward ? b.roads : b.roads.slice().reverse()) this.applyRoadChange(p, forward);
    }
    if (b.infra?.length) {
      for (const p of forward ? b.infra : b.infra.slice().reverse()) this.infra.applyPatch(p, forward);
    }
    if (b.zones?.length) {
      for (const p of forward ? b.zones : b.zones.slice().reverse()) this.zones.applyPatch(p, forward);
    }
    if (b.districts?.length) {
      for (const p of forward ? b.districts : b.districts.slice().reverse()) this.zones.applyDistrictPatch(p, forward);
    }
    this.utilities.invalidate();
    this.solveUtilitiesNow();
  }

  private applyRoadChange(patch: RoadGraphPatch, forward: boolean): void {
    this.traffic.prepareGraphPatch(patch);
    applyRoadPatch(this.roads, patch, forward);
    this.remapBuildingAccess();
    this.net = buildLaneNetwork(this.roads);
    // Swap router & pathfinder networks BEFORE handleGraphPatch(): it synchronously
    // calls hooks.requestReroute() -> MobilityRouter.findRoute(net, graph), and the
    // road graph has already been patched above. A stale lane network there makes
    // A* dereference edgeIds that no longer exist in the graph (undo/redo crash).
    this.router.setNetwork(this.net);
    this.pathfinder.ensureNetwork(this.net);
    this.traffic.handleGraphPatch(this.net);
    this.roadChecker = this.buildings.makeCorridorChecker();
  }

  private remapBuildingAccess(): void {
    const byOrigin = new Map<Id, RoadEdge[]>();
    for (const e of this.roads.edges.values()) {
      if (!e.origin) continue;
      let list = byOrigin.get(e.origin.edgeId);
      if (!list) { list = []; byOrigin.set(e.origin.edgeId, list); }
      list.push(e);
    }
    for (const b of this.buildings.buildings.values()) {
      if (!b.accessEdgeId) continue;
      const direct = this.roads.edges.get(b.accessEdgeId);
      if (direct && !direct.origin) {
        b.accessS = clamp(b.accessS, 0, direct.length);
        continue;
      }
      const list = byOrigin.get(b.accessEdgeId);
      let hit: { edge: RoadEdge; s: number; span: number } | null = null;
      if (list) {
        for (const e of list) {
          const o = e.origin!;
          if (b.accessS >= o.s0 - 0.1 && b.accessS <= o.s1 + 0.1) {
            const span = o.s1 - o.s0;
            if (!hit || span < hit.span) {
              hit = { edge: e, s: clamp(((b.accessS - o.s0) / Math.max(0.001, span)) * e.length, 0, e.length), span };
            }
          }
        }
      }
      if (hit) {
        b.accessEdgeId = hit.edge.id;
        b.accessS = hit.s;
      } else {
        const near = nearestRoadEdge(this.roads, { x: b.x, z: b.z }, 42, (e) => !ROAD_DEFS[e.roadClass].highwayOnly && e.roadClass !== 'ramp');
        if (near) {
          b.accessEdgeId = near.edge.id;
          b.accessS = near.s;
        } else {
          b.accessEdgeId = 0;
          b.accessS = 0;
        }
      }
    }
  }

  undo(): { ok: boolean; label?: string; error?: string } {
    const rec = this.history.peekUndo();
    if (this.customModels.canUndo && (!rec || this.customModels.undoMs > (rec.ms ?? -1))) {
      const label = this.customModels.undo();
      this.version++;
      return { ok: true, label: label ?? 'Edit model' };
    }
    if (!rec) return { ok: false, error: 'Nothing to undo.' };
    if (rec.netCashCents < 0 && !this.economy.canAfford(-rec.netCashCents)) {
      return { ok: false, error: `Undo requires ${fmt(-rec.netCashCents)} cash to reverse the refund.` };
    }
    const taken = this.history.takeUndo()!;
    this.applyBundle(taken.bundle, false);
    if (!this.mode.unlimitedMoney && taken.netCashCents !== 0) {
      this.economy.ledger.postImmediate(this.tick, taken.ledgerCategory, -taken.netCashCents, `Undo: ${taken.bundle.label}`);
    }
    this.version++;
    this.pushEvent('build', 'info', `Undid: ${taken.bundle.label}`, 'Previous state restored.');
    return { ok: true, label: taken.bundle.label };
  }

  redo(): { ok: boolean; label?: string; error?: string } {
    const rec = this.history.peekRedo();
    if (this.customModels.canRedo && (!rec || this.customModels.redoMs > (rec.ms ?? -1))) {
      const label = this.customModels.redo();
      this.version++;
      return { ok: true, label: label ?? 'Edit model' };
    }
    if (!rec) return { ok: false, error: 'Nothing to redo.' };
    if (rec.netCashCents > 0 && !this.economy.canAfford(rec.netCashCents)) {
      return { ok: false, error: `Redo requires ${fmt(rec.netCashCents)} cash.` };
    }
    const taken = this.history.takeRedo()!;
    this.applyBundle(taken.bundle, true);
    if (!this.mode.unlimitedMoney && taken.netCashCents !== 0) {
      this.economy.ledger.postImmediate(this.tick, taken.ledgerCategory, taken.netCashCents, `Redo: ${taken.bundle.label}`);
    }
    this.version++;
    this.pushEvent('build', 'info', `Redid: ${taken.bundle.label}`, 'Command reapplied.');
    return { ok: true, label: taken.bundle.label };
  }

  // ============================ TRANSIT / ECONOMY / POLICIES ============================

  validateTransitLine(input: { id?: Id; mode: TransitMode; stops: Id[]; loop?: boolean; name?: string; fareCents?: number }): TransitPreview {
    return this.transit.validateLine(input, { buildings: this.buildings, roads: this.roads, terrain: this.terrain, infra: this.infra, tick: this.tick });
  }

  saveTransitLine(input: { id?: Id; mode: TransitMode; stops: Id[]; loop?: boolean; name?: string; fareCents?: number; active?: boolean }): { ok: boolean; preview: TransitPreview; line: TransitLine | null } {
    const { preview, line } = this.transit.upsertLine(
      input,
      { buildings: this.buildings, roads: this.roads, terrain: this.terrain, infra: this.infra, tick: this.tick },
      () => this.allocId(),
    );
    if (line) {
      this.pushEvent('transit', 'success', `${line.name} ${input.id ? 'updated' : 'opened'}`, `${line.stops.length} stops · up to ${line.maxVehicles} vehicles · fare ${fmt(line.fareCents)}.`, { targetKind: 'transitLine', targetId: line.id });
      this.version++;
    }
    return { ok: preview.ok, preview, line };
  }

  removeTransitLine(id: Id): { ok: boolean } {
    const line = this.transit.lines.get(id);
    if (!line) return { ok: false };
    // Recover affected riders BEFORE deleteLine discards queues and guided consists;
    // otherwise waitingStop stays set forever and citizens can never plan another trip.
    const recovered = new Map<Id, Id>();
    const fallback = (preferred: Id): Id => {
      if (preferred > 0 && this.buildings.buildings.has(preferred)) return preferred;
      return line.stops.find((sid) => sid > 0 && this.buildings.buildings.has(sid)) ?? 0;
    };
    for (const [sid, q] of this.transit.stopQueues) {
      for (const w of q) if (w.lineId === id) recovered.set(w.citizenId, fallback(sid > 0 ? sid : w.originBuilding));
    }
    for (const g of this.transit.guided.values()) {
      if (g.lineId !== id) continue;
      const legStop = line.stops[g.leg] ?? 0;
      for (const p of g.passengers) recovered.set(p.citizenId, fallback(legStop));
      g.passengers.length = 0;
      g.active = false;
    }
    const roadIds = this.transit.deleteLine(id);
    for (const vid of roadIds) {
      const v = this.traffic.vehicles.get(vid);
      if (v) this.traffic.cancelVehicle(v, 'demolished');
    }
    for (const [cid, fb] of recovered) {
      if (this.population.active[cid - 1]) this.population.abortTrip([cid], fb, this.tick);
    }
    this.pushEvent('transit', 'info', `${line.name} closed`, `${recovered.size} rider${recovered.size === 1 ? '' : 's'} returned to a stop to replan; road vehicles retired.`);
    this.version++;
    return { ok: true };
  }

  setTaxRate(key: keyof TaxRates, pct: number): void {
    this.economy.taxRates[key] = clamp(Math.round(pct * 10) / 10, 0, 30);
    this.refreshDemand();
    this.pushEvent('budget', 'info', 'Tax rate updated', `${key.toUpperCase()} tax set to ${this.economy.taxRates[key].toFixed(1)}%.`);
  }

  setServiceBudget(dept: ServiceDepartment, pct: number): void {
    this.economy.serviceBudgets[dept] = clamp(Math.round(pct), 50, 150);
    this.utilities.invalidate();
    this.solveUtilitiesNow();
    this.pushEvent('budget', 'info', 'Service budget updated', `${dept} budget set to ${this.economy.serviceBudgets[dept]}%.`);
  }

  takeLoan(tierIndex: number): { ok: boolean; error?: string } {
    const r = this.economy.takeLoan(tierIndex, this.allocId(), this.tick);
    if (!r.ok || !r.event) return { ok: false, error: r.error };
    this.emitEconomyEvent(r.event);
    return { ok: true };
  }

  repayLoan(id: Id): { ok: boolean; error?: string } {
    const r = this.economy.repayLoanEarly(id, this.tick);
    if (!r.ok) return r;
    this.pushEvent('loan', 'success', 'Loan repaid early', `Loan #${id} settled with no early-repayment penalty.`);
    return { ok: true };
  }

  setSpeed(index: number): void {
    this.speedIndex = clamp(Math.round(index), 0, TICKS_PER_SECOND.length - 1);
  }

  togglePause(): void {
    this.speedIndex = this.speedIndex === 0 ? 1 : 0;
  }

  setOverlay(id: OverlayId): void {
    this.activeOverlay = id;
  }

  setDisasterFrequency(freq: DisasterFrequency): void {
    this.disasters.frequency = freq;
    this.config.disasters = freq;
  }

  triggerDisaster(kind: DisasterKind, at?: { x: number; z: number }): boolean {
    if (!this.mode.allUnlocked && this.mode.id !== 'career' && kind !== 'fire') {
      // Still allow manual emergency drill in career for fire; sandbox/creative allow all.
    }
    const d = this.disasters.trigger(kind, {
      tick: this.tick, buildings: this.buildings, roads: this.roads, terrain: this.terrain,
      weather: this.weather, rng: this.rng, alloc: () => this.allocId(), host: this.services,
    }, at);
    if (d) {
      this.pushEvent(kind === 'fire' ? 'fire_started' : kind === 'accident' ? 'accident' : 'disaster', 'danger', d.label, 'Manual trigger.', { x: d.x, z: d.z, buildingId: d.buildingId || undefined, edgeId: d.edgeId || undefined, disaster: kind });
      return true;
    }
    return false;
  }

  // ============================ FIXED-TICK SIMULATION ============================

  advanceRealSeconds(dtSeconds: number, maxTicks = 16): number {
    const tps = TICKS_PER_SECOND[this.speedIndex] ?? 0;
    if (tps <= 0 || dtSeconds <= 0) return 0;
    this._tickAcc = Math.min(this._tickAcc + dtSeconds * tps, maxTicks);
    const n = Math.min(maxTicks, Math.floor(this._tickAcc));
    if (n > 0) {
      this._tickAcc -= n;
      this.step(n);
    }
    return n;
  }

  private _tickAcc = 0;

  /** Fractional progress toward the next fixed tick (for render interpolation). */
  get tickAlpha(): number {
    return (TICKS_PER_SECOND[this.speedIndex] ?? 0) > 0 ? Math.min(1, Math.max(0, this._tickAcc)) : 1;
  }

  step(count = 1): void {
    for (let k = 0; k < count; k++) this.stepOne();
  }

  private stepOne(): void {
    this.tick++;
    const tick = this.tick;
    this.traffic.surfaceSpeedMult = weatherSpeedMultiplier(this.weather);

    // 1. Calendar & atmosphere.
    const wChange = stepWeather(this.weather, this.rng, tick, this.config.seed);
    if (wChange.changed && tick % 30 === 0) {
      this.pushEvent('weather', 'info', `Weather: ${this.weather.kind}`, `${Math.round(this.weather.temperatureC)}°C · wind ${Math.round(this.weather.wind01 * 100)}%.`);
    }

    // 2. Utilities & waste (network solve every 6 ticks or after edits; waste each tick).
    if (tick % 6 === 0) this.solveUtilitiesNow();
    this.wasteThisTick = this.utilities.stepWaste(this.buildings, this.economy.serviceBudgets, this.mode.freeUpkeep, (b, dept) => this.districtServiceBudget(b, dept)).recyclingCents;
    this.utilities.updateServiceCoverageSlice(this.buildings, this.economy.serviceBudgets, this.weather.night01, this.population.totals.unemploymentRate, (b, dept) => this.districtServiceBudget(b, dept));

    // 3. Environment fields, demand & private growable development.
    this.zones.updateFieldsSlice(this.buildings, this.roads, this.terrain);
    if (tick % 24 === 0) {
      this.refreshDemand();
      const dev = this.zones.stepGrowth({
        t: this.terrain,
        roads: this.roads,
        buildings: this.buildings,
        rng: this.rng,
        tick,
        alloc: () => this.allocId(),
        maxMilestone: this.maxMilestone,
        mode: this.mode.id,
        attempts: 6,
        buildTimeMult: this.mode.buildTimeMult,
      });
      for (const p of dev.spawned) this.buildings.applyPatch(this.terrain, p, true);
      for (const p of dev.upgraded) this.buildings.applyPatch(this.terrain, p, true);
      if (dev.spawned.length || dev.upgraded.length) this.utilities.invalidate();
    }

    // 4. Construction, wear, abandonment & collapse.
    if (tick % 6 === 0) {
      for (const ev of this.buildings.stepConstruction(tick, this.mode.buildTimeMult)) {
        const b = this.buildings.buildings.get(ev.id);
        if (!b) continue;
        const def = getBuildingDef(b.defId);
        if (ev.kind === 'abandoned') {
          this.pushEvent('building_abandoned', 'warning', `${def.name} abandoned`, 'Restore utilities, lower local taxes or improve services to attract occupants back.', { x: b.x, z: b.z, targetKind: 'building', targetId: b.id });
        } else if (ev.kind === 'collapsed') {
          this.population.removeFromBuilding(b.id);
          this.pushEvent('building_damaged', 'danger', `${def.name} collapsed`, 'Structural damage reached 100%. Clear the rubble or rebuild.', { x: b.x, z: b.z, targetKind: 'building', targetId: b.id });
        }
      }
    }

    // 5. Demography, employment, education & happiness.
    if (tick % 12 === 0) {
      const prevDeaths = this.population.totals.deaths;
      this.population.stepDemography({
        buildings: this.buildings,
        rng: this.rng,
        tick,
        resDemand: this.zones.demand.res,
        taxRes: this.economy.taxRates.res,
      });
      void prevDeaths;
      this.population.updateHappiness(this.buildings, this.economy.taxRates.res, (this.economy.taxRates.com + this.economy.taxRates.ind + this.economy.taxRates.off) / 3, this.population.totals.unemploymentRate);
      this.applyBuildingProblems();
    }

    // 6. Citizen schedules & transit.
    this.population.stepSchedules({
      buildings: this.buildings,
      host: this,
      rng: this.rng,
      tick,
      hourOfDay: this.weather.hourOfDay,
      checksPerTick: Math.min(96, Math.max(24, Math.ceil(this.population.totals.citizens / 40))),
    });
    const tr = this.transit.step({
      tick,
      buildings: this.buildings,
      roads: this.roads,
      terrain: this.terrain,
      infra: this.infra,
      zones: this.zones,
      host: this,
      alloc: () => this.allocId(),
      deliverCitizens: (ids, bid, t, mode) => this.population.completeTrip(ids, bid, t, mode),
    });
    if (tr.fareCents > 0) this.economy.accrue('fares', 'fares', tr.fareCents, 'Transit fares', 'transit');
    this.lastTransitUpkeepDollars = tr.upkeepCentsPerMonth / 100;
    if (this.transit.totalCargoTonnesMoved > 0) {
      this.exportedTonnesThisTick = this.transit.totalCargoTonnesMoved;
      this.transit.totalCargoTonnesMoved = 0;
    } else {
      this.exportedTonnesThisTick = 0;
    }

    // 7. Disasters & emergency/routine service fleets.
    let shelterCap = 0;
    for (const b of this.buildings.buildings.values()) {
      const def = getBuildingDef(b.defId);
      if (def.service === 'shelter' && isOperational(b) && b.powered) shelterCap++;
    }
    for (const note of this.disasters.step({
      tick,
      buildings: this.buildings,
      roads: this.roads,
      terrain: this.terrain,
      weather: this.weather,
      rng: this.rng,
      host: this.services,
      alloc: () => this.allocId(),
      shelters: shelterCap,
    })) {
      if (note.type === 'building_damaged' && note.buildingId) this.population.removeFromBuilding(note.buildingId);
      this.pushEvent(note.type, note.severity, note.title, note.detail, {
        x: note.x, z: note.z,
        targetKind: note.buildingId ? 'building' : note.edgeId ? 'road' : undefined,
        targetId: note.buildingId || note.edgeId || undefined,
        disaster: note.disaster,
      });
    }
    this.services.step(tick, this.economy.serviceBudgets);

    // 8. Route planning & gap-safe traffic movement.
    this.pathfinder.processQueue(this.net, this.roads, tick);
    this.traffic.step(tick);
    this.services.stepWorking(tick, this.economy.serviceBudgets);

    this.stepGoodsLogistics(tick);

    // 9. Economy, monthly close & missions.
    let parked = 0;
    for (const n of this.parkedCarsByBuilding.values()) parked += n;
    this.economy.accrueTickFlows({
      tick,
      buildings: this.buildings,
      roads: this.roads,
      infra: this.infra,
      utilities: this.utilities.totals,
      pop: this.population.totals,
      transitUpkeepDollarsMonth: this.lastTransitUpkeepDollars,
      parkedVehicles: parked,
      exportedTonnes: this.exportedTonnesThisTick,
      taxRateFor: (b, key) => this.districtTaxRate(b, key),
      serviceBudgetFor: (b, dept) => this.districtServiceBudget(b, dept),
    });
    if (tick % TICKS_PER_HOUR === 0) {
      this.economy.flushHourly(tick);
      this.checkUtilityAlerts();
    }
    if (tick % TICKS_PER_MONTH === 0) {
      const u = this.utilities.totals;
      this.economy.lastGreenShare = u.powerUsedKw > 0 ? clamp01(u.greenPowerKw / Math.max(1, u.powerUsedKw)) : 1;
      this.economy.lastPollution = this.zones.pollution.reduce((s, v) => s + v, 0) / this.zones.pollution.length;
      for (const ev of this.economy.closeMonth(tick, this.population.totals, this.weather.month, this.weather.year)) this.emitEconomyEvent(ev);
    }
    if (tick % 60 === 0) {
      let zoned = 0;
      for (let i = 0; i < this.zones.zone.length; i++) if (this.zones.zone[i] !== ZONE.NONE) zoned++;
      const u = this.utilities.totals;
      const cov = u.consumerBuildings > 0 ? (Math.min(u.poweredBuildings, u.wateredBuildings) / u.consumerBuildings) * 100 : 0;
      let busStops = 0;
      for (const l of this.transit.lines.values()) if (l.active && l.mode === 'bus') busStops = Math.max(busStops, l.stops.length);
      for (const ev of this.economy.evaluateMissions({
        tick, roadMeters: this.currentRoadMeters(), zonedCells: zoned, utilCoveragePct: cov, pop: this.population.totals, busStopsOnActiveLines: busStops,
      })) this.emitEconomyEvent(ev);
    }

    if (tick % 30 === 0) updateEdgeEnvironmentBlocks(this.roads, this.terrain, tick);
  }

  /** Resource-scaled production and genuine road freight from factories/warehouses to shops. */
  private stepGoodsLogistics(tick: number): void {
    const producers: BuildingInstance[] = [];
    const consumers: BuildingInstance[] = [];
    let totalStock = 0;
    for (const b of this.buildings.buildings.values()) {
      b.visitors *= 0.9995;
      if (!isOperational(b)) continue;
      const def = getBuildingDef(b.defId);
      if (def.taxClass === 'ind' && def.growableZone === ZONE.INDUSTRIAL) {
        const spec = def.specialization && def.specialization !== 'tourism' ? def.specialization : undefined;
        const districtSpec = b.districtId ? this.zones.districts.get(b.districtId)?.specialization : undefined;
        const richness = spec ? specializationSuitability(this.terrain, b.x, b.z, spec) : 1;
        const policy = b.districtId ? this.zones.districts.get(b.districtId)?.policies : undefined;
        const policyMult = (spec === 'oil' || spec === 'ore') && policy?.smokeBan ? 0.82 : 1;
        const match = spec ? (districtSpec === spec ? 1 : 0.35) : 1;
        const output = b.workers * 0.00135 * (0.25 + richness * 1.35) * policyMult * match * (0.65 + 0.35 * b.happiness / 100);
        b.goodsTonnes = Math.min(80, b.goodsTonnes + output);
        producers.push(b);
      } else if (def.taxClass === 'com' || def.growableZone === ZONE.MIXED || def.id === 'cargo_terminal') {
        if (def.id !== 'cargo_terminal') {
          const use = b.workers * 0.00042;
          const sold = Math.min(b.goodsTonnes, use);
          b.goodsTonnes -= sold;
          if (sold + 1e-8 < use && b.workers > 0) b.goodsShortageTicks++;
          else b.goodsShortageTicks = Math.max(0, b.goodsShortageTicks - 3);
          if (b.goodsShortageTicks > 120) b.happiness = clamp(b.happiness - 0.018, 0, 100);
        }
        consumers.push(b);
      }
      totalStock += b.goodsTonnes;
    }
    this.goodsStock = totalStock;
    if (tick % 24 !== 0) return;
    const reserved = (id: Id) => this.freightReserved.get(id) ?? 0;
    let dispatched = 0;
    producers.sort((a, b) => (b.goodsTonnes - reserved(b.id)) - (a.goodsTonnes - reserved(a.id)) || a.id - b.id);
    consumers.sort((a, b) => (a.goodsTonnes + reserved(a.id)) - (b.goodsTonnes + reserved(b.id)) || a.id - b.id);
    for (const from of producers) {
      if (dispatched >= 4) break;
      const available = Math.min(8, from.goodsTonnes - reserved(from.id));
      if (available < 1.5 || !from.accessEdgeId) continue;
      let best: BuildingInstance | undefined;
      let bestScore = Infinity;
      for (const to of consumers) {
        if (to.id === from.id || !to.accessEdgeId) continue;
        const cap = getBuildingDef(to.defId).id === 'cargo_terminal' ? 120 : 36;
        const room = cap - to.goodsTonnes - reserved(to.id);
        if (room < 1.5) continue;
        const score = Math.hypot(to.x - from.x, to.z - from.z) + (to.goodsTonnes + reserved(to.id)) * 90;
        if (score < bestScore) { bestScore = score; best = to; }
      }
      if (!best) continue;
      const amount = Math.min(available, getBuildingDef(best.defId).id === 'cargo_terminal' ? 120 : 36 - best.goodsTonnes - reserved(best.id));
      this.freightReserved.set(from.id, reserved(from.id) + amount);
      this.freightReserved.set(best.id, reserved(best.id) + amount);
      this.router.request({
        kind: 'truck', from: { edgeId: from.accessEdgeId, worldS: from.accessS, side: from.accessSide || -1 },
        to: { edgeId: best.accessEdgeId, worldS: best.accessS, side: best.accessSide || -1 },
        homeBuildingId: from.id, destBuildingId: best.id, cargoTonnes: amount, priority: 0,
        onSpawned: (vid) => {
          from.goodsTonnes = Math.max(0, from.goodsTonnes - amount);
          this.freightReserved.set(from.id, Math.max(0, (this.freightReserved.get(from.id) ?? 0) - amount));
          this.tripMeta.set(vid, { fromBuilding: from.id, toBuilding: best!.id, kind: 'truck', reservedOriginParking: false });
        },
        onFailed: () => {
          // Unreachable/full network: release both holds so production and shelf space never deadlock.
          this.freightReserved.set(from.id, Math.max(0, (this.freightReserved.get(from.id) ?? 0) - amount));
          this.freightReserved.set(best!.id, Math.max(0, (this.freightReserved.get(best!.id) ?? 0) - amount));
        },
      }, tick);
      dispatched++;
    }
  }

  private solveUtilitiesNow(): void {
    this.lastBuildingsVersion = this.buildings.version;
    this.lastInfraVersion = this.infra.version;
    this.utilities.solveNetworks(this.buildings, this.infra, this.utilityEnv());
  }

  private emitEconomyEvent(ev: EconomyEvent): void {
    const type: SimEventType = ev.kind === 'milestone' ? 'milestone' : ev.kind === 'loan' ? 'loan' : ev.kind === 'mission' ? 'mission' : 'budget';
    const sev = ev.kind === 'milestone' || ev.kind === 'mission' || ev.kind === 'challenge' ? 'success' : ev.kind === 'loan' ? 'money' : 'info';
    this.pushEvent(type, sev, ev.title, ev.detail, { amountCents: ev.amountCents });
  }

  private checkUtilityAlerts(): void {
    const u = this.utilities.totals;
    const powShort = u.powerDemandKw > 1 && u.powerUsedKw < u.powerDemandKw * 0.9;
    const watShort = u.waterDemandM3Day > 1 && u.waterUsedM3Day < u.waterDemandM3Day * 0.9;
    const sewShort = u.sewageLoadM3Day > 1 && u.sewageTreatedM3Day < u.sewageLoadM3Day * 0.88;
    const check = (key: 'power' | 'water' | 'sewage', short: boolean, msg: string) => {
      if (short && !this.lastShortage[key]) this.pushEvent('utility_shortage', 'warning', `${msg} shortage`, 'Add capacity or connect disconnected facilities.');
      else if (!short && this.lastShortage[key]) this.pushEvent('utility_restored', 'success', `${msg} supply restored`, 'Demand is now being met.');
      this.lastShortage[key] = short;
    };
    check('power', powShort, 'Electricity');
    check('water', watShort, 'Water');
    check('sewage', sewShort, 'Sewage treatment');
  }

  private applyBuildingProblems(): void {
    for (const b of this.buildings.buildings.values()) {
      this.buildings.clearProblems(b);
      if (b.status === 'rubble') { this.buildings.addProblem(b, 'rubble'); continue; }
      const def = getBuildingDef(b.defId);
      if (b.status === 'abandoned') this.buildings.addProblem(b, 'abandoned');
      if (b.fire > 0) this.buildings.addProblem(b, 'fire');
      if (b.damage >= 65) this.buildings.addProblem(b, 'damaged');
      if (def.requiresRoad && (!b.accessEdgeId || !this.roads.edges.has(b.accessEdgeId))) this.buildings.addProblem(b, 'no_road');
      if (def.powerKw < -2 && !b.powered) this.buildings.addProblem(b, b.powerRatio > 0.08 ? 'brownout' : 'no_power');
      if (def.waterM3Day < -1 && !b.watered) this.buildings.addProblem(b, 'no_water');
      if (def.sewageM3Day < -1 && !b.sewaged) this.buildings.addProblem(b, 'sewage_backup');
      if (def.garbageKgDay > 0 && b.wasteKg > Math.max(150, def.garbageKgDay * 5)) this.buildings.addProblem(b, 'garbage');
      if (b.crime > 0.55) this.buildings.addProblem(b, 'crime');
      if (b.pollution > 55 && def.taxClass === 'res') this.buildings.addProblem(b, 'pollution');
      if (def.taxClass === 'com' && b.goodsShortageTicks > 120) this.buildings.addProblem(b, 'no_goods');
      if (def.growableZone === ZONE.INDUSTRIAL && b.goodsTonnes >= 79) this.buildings.addProblem(b, 'storage_full');
      if (def.jobs.some((j) => j > 0) && b.workers < 2 && this.population.totals.citizens > 20) this.buildings.addProblem(b, 'no_workers');
    }
  }

  private refreshDemand(): void {
    const p = this.population.totals;
    let resCap = 0, comJobs = 0, comW = 0, indJobs = 0, indW = 0, offJobs = 0, offW = 0;
    let powered = 0, watered = 0, cons = 0;
    for (const b of this.buildings.buildings.values()) {
      if (b.status === 'rubble') continue;
      const def = getBuildingDef(b.defId);
      const m = b.level === 3 ? 2.5 : b.level === 2 ? 1.65 : 1;
      if (def.residents > 0) resCap += def.residents * m;
      const jm = def.jobs.map((x) => x * m);
      const jt = jm[0] + jm[1] + jm[2] + jm[3];
      if (def.taxClass === 'com') { comJobs += jt; comW += b.workers; }
      else if (def.taxClass === 'ind') { indJobs += jt; indW += b.workers; }
      else if (def.taxClass === 'off') { offJobs += jt; offW += b.workers; }
      if (def.powerKw < -2) {
        cons++;
        if (b.powered) powered++;
        if (b.watered || def.waterM3Day >= 0) watered++;
      }
    }
    const edu2plus = p.workforce > 0 ? clamp01((p.edu2 + p.edu3) / Math.max(1, p.adults + p.seniors)) : 0.25;
    const edu3 = p.workforce > 0 ? clamp01(p.edu3 / Math.max(1, p.adults + p.seniors)) : 0.1;
    const goods = clamp((indW * 1.4 + (comJobs === 0 ? 20 : 0) - comW * 0.9) / Math.max(20, comW + 10), -1, 1);
    const d = computeDemand({
      population: p.citizens,
      workforce: p.workforce,
      employed: p.employed,
      resCapacity: Math.round(resCap),
      comJobs: Math.round(comJobs),
      comWorkers: comW,
      indJobs: Math.round(indJobs),
      indWorkers: indW,
      offJobs: Math.round(offJobs),
      offWorkers: offW,
      avgHappiness: p.avgHappiness,
      avgLandValue: this.zones.landValueAvg(),
      poweredRatio: cons ? powered / cons : 1,
      wateredRatio: cons ? watered / cons : 1,
      educatedShare: edu2plus,
      universityShare: edu3,
      taxRes: this.economy.taxRates.res,
      taxCom: this.economy.taxRates.com,
      taxInd: this.economy.taxRates.ind,
      taxOff: this.economy.taxRates.off,
      unemployment: p.unemploymentRate,
      goodsBalance: goods,
      mode: this.mode.id,
    });
    this.zones.demand = { ...d, updatedTick: this.tick };
  }

  currentRoadMeters(): number {
    let m = 0;
    for (const e of this.roads.edges.values()) m += e.length;
    return m;
  }

  // ============================ HOST ADAPTERS ============================

  distanceBetween(a: Id, b: Id): number {
    const ba = this.buildings.buildings.get(a);
    const bb = this.buildings.buildings.get(b);
    if (!ba || !bb) return 400;
    if (ba.accessEdgeId && bb.accessEdgeId) {
      const ea = this.roads.edges.get(ba.accessEdgeId);
      const eb = this.roads.edges.get(bb.accessEdgeId);
      if (ea && eb) return sampleDist(ea, ba.accessS, eb, bb.accessS);
    }
    // Dangling curb reference (e.g. road just demolished): Euclidean distance, never a fake origin edge.
    return Math.hypot(ba.x - bb.x, ba.z - bb.z);
  }

  hasTransitOption(from: Id, to: Id): boolean {
    return this.transit.hasOption(this.buildings, from, to);
  }

  requestTransit(citizenId: Id, from: Id, to: Id, purpose: TripPurpose): boolean {
    const ok = this.transit.requestRide(citizenId, from, to, purpose, this.buildings, this.tick);
    if (ok) {
      // Citizen is walking to the real assigned stop; mark queued so scheduler doesn't double-book.
      const stopId = this.transit.lastRideStopId ?? 0;
      this.population.onTripDispatched([citizenId], 0, stopId, from, to, purpose);
    }
    return ok;
  }

  parkingAvailableAt(buildingId: Id): boolean {
    const b = this.buildings.buildings.get(buildingId);
    if (!b) return false;
    const used = this.parkedCarsByBuilding.get(buildingId) ?? 0;
    return used < Math.max(2, parkingCapacity(b));
  }

  dispatchRoadTrip(req: TripRequest): boolean {
    const fromB = this.buildings.buildings.get(req.fromBuilding);
    const toB = this.buildings.buildings.get(req.toBuilding);
    if (!fromB || !toB || !fromB.accessEdgeId || !toB.accessEdgeId) return false;
    if (!this.roads.edges.has(fromB.accessEdgeId) || !this.roads.edges.has(toB.accessEdgeId)) return false;
    const usesParking = req.kind === 'car' || req.kind === 'motorcycle';
    if (usesParking && (!this.parkingAvailableAt(req.fromBuilding) || !this.parkingAvailableAt(req.toBuilding)) && req.kind === 'car') return false;

    const fromCurb: CurbTarget = { edgeId: fromB.accessEdgeId, worldS: fromB.accessS, side: fromB.accessSide || -1 };
    const toCurb: CurbTarget = { edgeId: toB.accessEdgeId, worldS: toB.accessS, side: toB.accessSide || -1 };
    let spawned = false;
    const ok = this.router.request({
      kind: req.kind,
      from: fromCurb,
      to: toCurb,
      homeBuildingId: req.fromBuilding,
      destBuildingId: req.toBuilding,
      passengers: req.citizenIds.slice(),
      priority: 2,
      onSpawned: (vid) => {
        spawned = true;
        this.population.onTripDispatched(req.citizenIds, vid, 0, req.fromBuilding, req.toBuilding, req.purpose);
        if (usesParking) {
          this.parkedCarsByBuilding.set(req.fromBuilding, (this.parkedCarsByBuilding.get(req.fromBuilding) ?? 0) + 1);
          this.parkedCarsByBuilding.set(req.toBuilding, (this.parkedCarsByBuilding.get(req.toBuilding) ?? 0) + 1);
          fromB.parkingUsed = this.parkedCarsByBuilding.get(req.fromBuilding) ?? 0;
          toB.parkingUsed = this.parkedCarsByBuilding.get(req.toBuilding) ?? 0;
        }
        this.tripMeta.set(vid, { fromBuilding: req.fromBuilding, toBuilding: req.toBuilding, kind: req.kind, reservedOriginParking: usesParking });
      },
    }, this.tick);
    return ok && spawned;
  }

  dispatchRoadShuttle(line: TransitLine, fromStop: Id, toStop: Id, nextIndex: number, dir: 1 | -1, kind: VehicleKind): Id | null {
    void nextIndex;
    void dir;
    const a = this.buildings.buildings.get(fromStop);
    const b = this.buildings.buildings.get(toStop);
    if (!a || !b || !a.accessEdgeId || !b.accessEdgeId) return null;
    let spawnedId: Id | null = null;
    this.router.request({
      kind,
      from: { edgeId: a.accessEdgeId, worldS: a.accessS, side: a.accessSide || -1 },
      to: { edgeId: b.accessEdgeId, worldS: b.accessS, side: b.accessSide || -1 },
      lineId: line.id,
      homeBuildingId: fromStop,
      destBuildingId: toStop,
      priority: 1,
      onSpawned: (vid) => {
        spawnedId = vid;
        this.shuttlePassengers.set(vid, []);
        this.tripMeta.set(vid, { fromBuilding: fromStop, toBuilding: toStop, kind, reservedOriginParking: false, shuttle: true });
      },
    }, this.tick);
    return spawnedId;
  }

  notifyRoadShuttleArrived(_vehicleId: Id): void {
    // Handled synchronously in handleVehicleArrive.
  }

  private handleVehicleArrive(v: Vehicle): void {
    // 1. Service fleet task?
    if (v.serviceTaskId) {
      const keep = this.services.onVehicleArrived(v.id, this.tick, this.economy.serviceBudgets);
      if (keep) { v.active = true; v.docked = true; v.speed = 0; } // parked on scene until stepWorking re-routes home/next stop.
      return;
    }

    // 2. Transit shuttle (bus / tram).
    const list = this.shuttlePassengers.get(v.id);
    if (v.lineId && list) {
      const res = this.transit.handleRoadShuttleArrival(
        v.id,
        list,
        { tick: this.tick, buildings: this.buildings, roads: this.roads, terrain: this.terrain, infra: this.infra, zones: this.zones },
        this,
        (ids, bid, t, mode) => this.population.completeTrip(ids, bid, t, mode),
      );
      if (res.fareCents > 0) this.economy.accrue('fares', 'fares', res.fareCents, 'Transit fares', 'transit');
      const line = this.transit.lines.get(v.lineId);
      if (res.keepVehicle && line && res.nextStop) {
        const dest = this.buildings.buildings.get(res.nextStop);
        if (dest && dest.accessEdgeId && this.router.reroute(v.id, { edgeId: dest.accessEdgeId, worldS: dest.accessS, side: dest.accessSide || -1 }, this.tick)) {
          v.active = true;
          v.state = 'driving';
          v.destBuildingId = res.nextStop;
          return;
        }
      }
      if (line) line.roadVehicleIds = line.roadVehicleIds.filter((x) => x !== v.id);
      this.transit.roadAssignments.delete(v.id);
      this.shuttlePassengers.delete(v.id);
      if (list.length) this.population.completeTrip(list.map((p) => p.citizenId), v.destBuildingId, this.tick, v.kind);
      this.tripMeta.delete(v.id);
      return;
    }

    // 3. Freight delivery: the vehicle carries inventory removed from its producer at spawn.
    const meta = this.tripMeta.get(v.id);
    if (meta?.kind === 'truck') {
      const dest = this.buildings.buildings.get(meta.toBuilding);
      if (dest && v.cargoTonnes > 0) dest.goodsTonnes = Math.min(getBuildingDef(dest.defId).id === 'cargo_terminal' ? 120 : 36, dest.goodsTonnes + v.cargoTonnes);
      this.freightReserved.set(meta.toBuilding, Math.max(0, (this.freightReserved.get(meta.toBuilding) ?? 0) - v.cargoTonnes));
      this.tripMeta.delete(v.id);
      v.cargoTonnes = 0;
      return;
    }
    if (v.passengers.length) {
      this.population.completeTrip(v.passengers, v.destBuildingId, this.tick, v.kind);
      this.applyTripSideEffects(v.passengers, v.destBuildingId);
    }
    if (meta) {
      if (meta.reservedOriginParking) {
        const fromB = this.buildings.buildings.get(meta.fromBuilding);
        if (fromB) {
          const n = Math.max(0, (this.parkedCarsByBuilding.get(fromB.id) ?? 0) - 1);
          this.parkedCarsByBuilding.set(fromB.id, n);
          fromB.parkingUsed = n;
        }
      }
      this.tripMeta.delete(v.id);
    }
  }

  private applyTripSideEffects(citizenIds: readonly Id[], destId: Id): void {
    const b = this.buildings.buildings.get(destId);
    if (!b) return;
    const def = getBuildingDef(b.defId);
    if (def.taxClass === 'com') {
      // Shoppers buy from the destination shop's actual inventory, not a city-wide magic pool.
      const purchased = Math.min(b.goodsTonnes, citizenIds.length * 0.05);
      b.goodsTonnes -= purchased;
      b.visitors = Math.min(200, b.visitors + citizenIds.length);
      const fulfilled = citizenIds.length ? purchased / (citizenIds.length * 0.05) : 1;
      b.happiness = clamp(b.happiness + Math.min(2, citizenIds.length * 0.3) * fulfilled - (1 - fulfilled) * 0.8, 0, 100);
      this.goodsStock = Math.max(0, this.goodsStock - purchased);
    } else if (def.category === 'health') {
      for (const cid of citizenIds) {
        const i = cid - 1;
        if (this.population.active[i]) this.population.health[i] = clamp(this.population.health[i] + 10, 0, 100);
      }
    }
  }

  private handleVehicleCancel(v: Vehicle, reason: 'demolished' | 'unreachable' | 'watchdog'): void {
    const freight = this.tripMeta.get(v.id);
    if (freight?.kind === 'truck') {
      const origin = this.buildings.buildings.get(freight.fromBuilding);
      if (origin && v.cargoTonnes > 0) origin.goodsTonnes = Math.min(80, origin.goodsTonnes + v.cargoTonnes);
      // Reservations are keyed by destination building ID, never by vehicle ID.
      this.freightReserved.set(freight.toBuilding, Math.max(0, (this.freightReserved.get(freight.toBuilding) ?? 0) - v.cargoTonnes));
      this.tripMeta.delete(v.id);
    }
    if (v.serviceTaskId) this.services.onVehicleCancelled(v.id, reason);
    const list = this.shuttlePassengers.get(v.id);
    if (list) {
      if (list.length) {
        const fallback = this.nearestCurbBuilding(v.x, v.z) || v.homeBuildingId;
        this.population.completeTrip(list.map((p) => p.citizenId), fallback, this.tick, v.kind);
      }
      this.shuttlePassengers.delete(v.id);
      const line = this.transit.lines.get(v.lineId);
      if (line) line.roadVehicleIds = line.roadVehicleIds.filter((x) => x !== v.id);
      this.transit.roadAssignments.delete(v.id);
    } else if (v.passengers.length) {
      const fallback = this.nearestCurbBuilding(v.x, v.z) || v.homeBuildingId;
      this.population.abortTrip(v.passengers, fallback, this.tick);
    }
    const meta = this.tripMeta.get(v.id);
    if (meta) {
      if (meta.reservedOriginParking) {
        for (const bid of [meta.fromBuilding, meta.toBuilding]) {
          const n = Math.max(0, (this.parkedCarsByBuilding.get(bid) ?? 0) - 1);
          this.parkedCarsByBuilding.set(bid, n);
          const b = this.buildings.buildings.get(bid);
          if (b) b.parkingUsed = n;
        }
      }
      this.tripMeta.delete(v.id);
    }
  }

  private handleReroute(v: Vehicle, urgent: boolean): boolean {
    void urgent;
    let curb: CurbTarget | null = null;
    if (v.serviceTaskId) {
      const tid = this.services.byVehicle.get(v.id);
      const t = tid ? this.services.tasks.get(tid) : undefined;
      const targetB = t ? this.buildings.buildings.get(t.targetBuildingId) : undefined;
      if (targetB && targetB.accessEdgeId) curb = { edgeId: targetB.accessEdgeId, worldS: targetB.accessS, side: targetB.accessSide || -1 };
      else if (t?.targetEdgeId && this.roads.edges.has(t.targetEdgeId)) curb = { edgeId: t.targetEdgeId, worldS: t.worldS, side: t.dir === 0 ? -1 : 1 };
    } else if (v.lineId && this.shuttlePassengers.has(v.id)) {
      const asg = this.transit.roadAssignments.get(v.id);
      const sb = asg ? this.buildings.buildings.get(asg.toStop) : undefined;
      if (sb && sb.accessEdgeId) curb = { edgeId: sb.accessEdgeId, worldS: sb.accessS, side: sb.accessSide || -1 };
    } else {
      const db = this.buildings.buildings.get(v.destBuildingId);
      if (db && db.accessEdgeId) curb = { edgeId: db.accessEdgeId, worldS: db.accessS, side: db.accessSide || -1 };
    }
    if (!curb) {
      // Try last lane on current route if still present.
      const last = v.route.length ? this.net.lanes[v.route[v.route.length - 1]] : undefined;
      if (last) return this.router.reroute(v.id, { edgeId: last.edgeId, worldS: v.targetS, side: -1 }, this.tick);
      return false;
    }
    return this.router.reroute(v.id, curb, this.tick);
  }

  private nearestCurbBuilding(x: number, z: number): Id {
    let best: Id = 0;
    let bd = 90;
    for (const b of this.buildings.queryAabb(x - 90, z - 90, x + 90, z + 90)) {
      if (!b.accessEdgeId || b.status === 'rubble') continue;
      const d = Math.hypot(b.x - x, b.z - z);
      if (d < bd) { bd = d; best = b.id; }
    }
    return best;
  }

  // ============================ QUERIES / HUD / INSPECTORS ============================

  hudSummary() {
    const p = this.population.totals;
    const u = this.utilities.totals;
    const proj = this.economy.monthlyProjectionCents();
    return {
      cityName: this.config.cityName,
      tick: this.tick,
      day: this.weather.day,
      month: this.weather.month,
      year: this.weather.year,
      hourOfDay: this.weather.hourOfDay,
      season: this.weather.season,
      weather: this.weather.kind,
      temperatureC: this.weather.temperatureC,
      speedIndex: this.speedIndex,
      balanceCents: this.economy.balanceCents,
      monthlyNetCents: this.economy.history.length ? this.economy.lastMonthNetCents : proj.net,
      population: p.citizens,
      households: p.households,
      happiness: p.avgHappiness,
      unemployment: p.unemploymentRate,
      milestoneIndex: this.economy.milestoneIndex,
      demand: this.zones.demand,
      power: { usedKw: u.powerUsedKw, demandKw: u.powerDemandKw, capKw: u.powerCapacityKw },
      water: { used: u.waterUsedM3Day, demand: u.waterDemandM3Day, cap: u.waterCapacityM3Day },
      sewage: { treated: u.sewageTreatedM3Day, load: u.sewageLoadM3Day, cap: u.sewageCapacityM3Day },
      waste: { storedTonnes: u.wasteStoredTonnes, capTonnes: u.wasteCapacityTonnes, generatedKgDay: u.wasteGeneratedKgDay },
      traffic: {
        vehicles: this.traffic.stats.activeRoadVehicles,
        pedestrians: this.traffic.stats.activePedestrians,
        congestion: this.traffic.stats.congestionIndex,
        avgSpeedKmh: this.traffic.stats.avgSpeedKmh,
      },
      alerts: this.events.unreadAlerts,
      activeDisasters: this.disasters.active.length,
      unlockedChunks: unlockedChunkCount(this.terrain),
      totalChunks: this.terrain.unlocked.length,
      canUndo: this.history.canUndo,
      canRedo: this.history.canRedo,
      debtCents: this.economy.totalDebtCents,
      mode: this.mode.id,
      challenge: this.economy.challenge,
    };
  }

  inspectBuilding(id: Id): Record<string, unknown> | null {
    const b = this.buildings.buildings.get(id);
    if (!b) return null;
    const def = getBuildingDef(b.defId);
    const door = frontDoorPoint(b);
    return {
      id: b.id, defId: b.defId, x: b.x, y: b.y, z: b.z, angle: b.angle, goodsTonnes: b.goodsTonnes, visitors: b.visitors, name: def.name, category: def.category, description: def.description,
      level: b.level, status: b.status, growable: b.growable, condition: b.condition, damage: b.damage, fire: b.fire,
      occupants: b.occupancy, residentCap: def.residents, workers: b.workers,
      jobCap: def.jobs.reduce((s, j) => s + j, 0),
      powered: b.powered, powerRatio: b.powerRatio, watered: b.watered, sewaged: b.sewaged,
      wasteKg: b.wasteKg, happiness: b.happiness, crime: b.crime, landValue: b.landValue,
      coverage: { education: b.eduCoverage, health: b.healthCoverage, police: b.policeCoverage, fire: b.fireCoverage, parks: b.parkCoverage, transit: b.transitCoverage, internet: b.internet },
      problems: b.problems.slice(),
      door,
      district: this.zones.districts.get(b.districtId)?.name ?? 'None',
      upkeepPerMonth: def.upkeep,
    };
  }

  inspectRoad(id: Id): Record<string, unknown> | null {
    const e = this.roads.edges.get(id);
    if (!e) return null;
    const def = ROAD_DEFS[e.roadClass];
    return {
      id: e.id, name: def.name, roadClass: e.roadClass, lengthM: e.length, elevation: e.elevation,
      lanes: `${def.lanesFwd} / ${def.lanesBack}`, speedKmh: e.rules.speedKmh, condition: e.condition,
      vehicles: e.vehicleCount, avgSpeedKmh: e.avgSpeedKmh, congestion: e.congestion,
      blockages: e.blockages.map((b) => ({ reason: b.reason, dir: b.dir, lane: b.lane, untilTick: b.untilTick })),
      rules: e.rules, addons: e.addons, spans: e.spans.map((s) => s.kind),
    };
  }

  inspectVehicle(id: Id): Record<string, unknown> | null {
    const v = this.traffic.vehicles.get(id);
    if (!v) return null;
    return {
      id: v.id, kind: v.kind, speedMps: v.speed, desiredSpeed: v.desiredSpeed,
      passengers: v.passengers.length, capacity: v.capacity, state: v.state,
      stoppedTicks: v.stoppedTicks, noProgressTicks: v.noProgressTicks,
      distanceM: v.totalDistanceM, lineId: v.lineId, serviceTaskId: v.serviceTaskId,
    };
  }

  pickAt(x: number, z: number): { kind: 'vehicle' | 'building' | 'road' | 'infra' | 'none'; id: Id } {
    let bestV: Id = 0;
    let bestVD = 9;
    for (const vid of this.traffic.activeList) {
      const v = this.traffic.vehicles.get(vid)!;
      if (!v.active || v.kind === 'pedestrian') continue;
      const d = Math.hypot(v.x - x, v.z - z);
      if (d < bestVD) { bestVD = d; bestV = v.id; }
    }
    if (bestV) return { kind: 'vehicle', id: bestV };
    const ci = cellIndex(worldToCellX(x), worldToCellZ(z));
    if (ci >= 0 && ci < this.buildings.cellBuilding.length) {
      const bid = this.buildings.cellBuilding[ci];
      if (bid && this.buildings.buildings.has(bid)) return { kind: 'building', id: bid };
    }
    for (const b of this.buildings.queryAabb(x - 12, z - 12, x + 12, z + 12)) {
      const def = getBuildingDef(b.defId);
      const c = Math.cos(-b.angle), s = Math.sin(-b.angle);
      const lx = (x - b.x) * c - (z - b.z) * s;
      const lz = (x - b.x) * s + (z - b.z) * c;
      if (Math.abs(lx) <= def.width * 0.5 && Math.abs(lz) <= def.depth * 0.5) return { kind: 'building', id: b.id };
    }
    const r = nearestRoadEdge(this.roads, { x, z }, 14);
    if (r) return { kind: 'road', id: r.edge.id };
    for (const l of this.infra.lines.values()) {
      for (let i = 0; i < l.points.length - 1; i++) {
        if (segDist(x, z, l.points[i].x, l.points[i].z, l.points[i + 1].x, l.points[i + 1].z) <= INFRA_DEFS[l.kind].attachRadius * 0.6) return { kind: 'infra', id: l.id };
      }
    }
    return { kind: 'none', id: 0 };
  }

  overlaySample(id: OverlayId, cellIdx: number): number {
    const cx = cellIdx % MAP_CELLS;
    const cz = Math.floor(cellIdx / MAP_CELLS);
    const x = cx * 4 - (MAP_CELLS * 4) / 2 + 2;
    const z = cz * 4 - (MAP_CELLS * 4) / 2 + 2;
    const bId = this.buildings.cellBuilding[cellIdx];
    const b = bId ? this.buildings.buildings.get(bId) : undefined;
    switch (id) {
      case 'none': return 0;
      case 'electricity': {
        if (b) { const d = getBuildingDef(b.defId); if (d.powerKw < -2) return b.powerRatio; if (d.powerKw > 0) return 1; }
        return this.utilities.totals.powerDemandKw > 0 ? clamp01(this.utilities.totals.powerUsedKw / this.utilities.totals.powerDemandKw) : 1;
      }
      case 'water': {
        if (b) { const d = getBuildingDef(b.defId); if (d.waterM3Day < -1) return b.waterRatio * (b.sewaged || d.sewageM3Day >= 0 ? 1 : 0.6); if (d.waterM3Day > 0) return 1; }
        return this.utilities.totals.waterDemandM3Day > 0 ? clamp01(this.utilities.totals.waterUsedM3Day / this.utilities.totals.waterDemandM3Day) : 1;
      }
      case 'landValue': return clamp01(this.zones.landValue[cellIdx] / 100);
      case 'pollution': return clamp01(this.zones.pollution[cellIdx] / 100);
      case 'noise': return clamp01(this.zones.noise[cellIdx] / 100);
      case 'population': return b ? clamp01(b.occupancy / 40) : 0;
      case 'traffic': {
        let c = 0;
        for (const eid of queryEdgeIds(this.roads, x - 10, z - 10, x + 10, z + 10)) c = Math.max(c, this.roads.edges.get(eid)?.congestion ?? 0);
        return c;
      }
      case 'zoning': return this.zones.zone[cellIdx] !== ZONE.NONE ? 1 : this.zones.districtOf[cellIdx] > 0 ? 0.5 : 0;
      case 'education': {
        if (b) return b.eduCoverage;
        const p = this.population.totals;
        return p.citizens > 0 ? clamp01((p.edu1 + p.edu2 * 2 + p.edu3 * 3) / (p.citizens * 3)) : 0;
      }
      case 'healthcare': return b ? b.healthCoverage : 0;
      case 'fire': return b ? (b.fire > 0 ? 0 : b.fireCoverage * (b.watered ? 1 : 0.7)) : 0;
      case 'crime': return b ? b.crime : 0;
      case 'transport': return b ? b.transitCoverage : 0;
      case 'employment': {
        if (!b) return 0;
        const d = getBuildingDef(b.defId);
        const cap = d.jobs.reduce((s, j) => s + j, 0);
        if (cap > 0) return clamp01(b.workers / cap);
        if (d.residents > 0) return 1 - this.population.totals.unemploymentRate;
        return 0;
      }
      case 'happiness': return b ? clamp01(b.happiness / 100) : 0;
      case 'density': {
        if (!b) return 0;
        const d = getBuildingDef(b.defId);
        const floors = Math.max(1, Math.round(d.height / 3.4)) * b.level;
        return clamp01((floors * d.width * d.depth) / Math.max(64, (d.width + 16) * (d.depth + 16) * 12));
      }
      case 'roadNetwork': {
        let best = 0;
        for (const eid of queryEdgeIds(this.roads, x - 5, z - 5, x + 5, z + 5)) {
          const e = this.roads.edges.get(eid);
          if (e) best = Math.max(best, e.elevation === -1 ? 0.35 : e.elevation > 0 ? 0.75 : 1);
        }
        return best;
      }
      case 'sewage': {
        if (b) {
          const d = getBuildingDef(b.defId);
          if (d.sewageM3Day < -0.5) return b.sewaged ? clamp01(1 - Math.max(0, this.zones.pollution[cellIdx]) / 160) : 0;
          if (d.sewageM3Day > 0) return 1;
        }
        const t = this.utilities.totals;
        return t.sewageLoadM3Day > 0 ? clamp01(t.sewageTreatedM3Day / t.sewageLoadM3Day) : 1;
      }
      case 'garbage': {
        if (b) {
          const d = getBuildingDef(b.defId);
          if (d.wasteProcessKgDay > 0 || d.wasteStoreTonnes > 0) {
            const cap = Math.max(1000, d.wasteStoreTonnes * 1000);
            return clamp01(1 - b.wasteKg / cap);
          }
          const cap = Math.max(250, d.garbageKgDay * 14 * (b.growable ? levelCapacityMult(b.level) : 1));
          return d.garbageKgDay > 0 ? clamp01(1 - b.wasteKg / cap) : 1;
        }
        const t = this.utilities.totals;
        return t.wasteGeneratedKgDay > 0 ? clamp01(t.wasteProcessedKgDay / t.wasteGeneratedKgDay + (t.wasteStoredTonnes < t.wasteCapacityTonnes * 0.9 ? 0.35 : 0)) : 1;
      }
      case 'police': return b ? clamp01(b.policeCoverage) : 0;
      case 'groundwater': return resourceFields(this.terrain).groundwater[cellIdx];
      case 'resources': return dominantResourceAtCell(this.terrain, cellIdx);
      case 'tourism': {
        if (!b) return 0;
        const d = getBuildingDef(b.defId);
        if (d.specialization === 'tourism' || d.service === 'landmark' || d.id === 'sp_hotel') return clamp01(0.55 + b.happiness / 220 + b.visitors / 80);
        if (d.growableZone === ZONE.COMMERCIAL || d.growableZone === ZONE.MIXED) return clamp01(b.visitors / 30 + b.landValue / 240);
        if (d.service === 'park') return clamp01(d.radius / 180 + b.landValue / 300);
        return 0;
      }
      case 'economy': {
        if (b) {
          const d = getBuildingDef(b.defId);
          if (d.taxClass === 'none') return 0;
          const res = d.residents > 0;
          const cap = Math.max(1, res ? d.residents : d.jobs.reduce((sum, j) => sum + j, 0));
          const occupied = res ? b.occupancy / cap : b.workers / cap;
          const rate = this.districtTaxRate(b, d.taxClass);
          return clamp01(occupied * 0.72 + b.happiness / 450 + clamp01((rate - 4) / 16) * 0.18);
        }
        const pop = this.population.totals.citizens;
        return pop > 0 ? clamp01((1 - this.population.totals.unemploymentRate) * 0.7 + (this.population.totals.workforce > 0 ? this.population.totals.employed / this.population.totals.workforce : 1) * 0.3) : 0;
      }
    }
  }

  validateIntegrity(): string[] {
    return [
      ...validateRoadGraphIntegrity(this.roads),
      ...this.buildings.validateIntegrity(),
    ];
  }

  // ============================ SNAPSHOT / RESTORE ============================

  createSnapshot(): Record<string, unknown> {
    return {
      format: 'cbp-world',
      schemaVersion: 1,
      config: this.config,
      tick: this.tick,
      speedIndex: this.speedIndex,
      activeOverlay: this.activeOverlay,
      nextEntityId: this.nextEntityId,
      version: this.version,
      rng: this.rng.getState(),
      terrain: serializeTerrain(this.terrain),
      roads: serializeRoadGraph(this.roads),
      buildings: this.buildings.serialize(),
      zones: this.zones.serialize(),
      infra: this.infra.serialize(),
      utilities: this.utilities.serialize(),
      population: this.population.serialize(),
      transit: this.transit.serialize(),
      economy: this.economy.serialize(),
      weather: serializeWeather(this.weather),
      disasters: this.disasters.serialize(),
      services: this.services.serialize(),
      trafficCounters: this.traffic.serializeCounters(),
      // In-flight road vehicles are re-dispatched from their trip endpoints on load so no vehicle ever teleports mid-save.
      events: this.events.toJSON(),
      goodsStock: this.goodsStock,
      customModels: this.customModels.serialize(),
      environment: this.environment,
    };
  }

  restoreSnapshot(raw: any): void {
    if (!raw || raw.format !== 'cbp-world') throw new Error('Not a City Builder Pro world snapshot.');
    Object.assign(this.config, raw.config ?? {});
    this.tick = raw.tick ?? 0;
    this.speedIndex = raw.speedIndex ?? 1;
    this.activeOverlay = raw.activeOverlay ?? 'none';
    this.nextEntityId = raw.nextEntityId ?? 1;
    this.version = (raw.version ?? 1) + 1;
    this.rng = new Rng(this.config.seed);
    if (raw.rng) this.rng.setState(raw.rng);
    this.terrain = deserializeTerrain(raw.terrain);
    this.roads = deserializeRoadGraph(raw.roads);
    this.net = buildLaneNetwork(this.roads);
    this.buildings.deserialize(raw.buildings);
    if (typeof (raw.buildings as { lastStepTick?: number })?.lastStepTick !== 'number') {
      this.buildings.setStepTick(this.tick - 1);
    }
    this.zones.deserialize(raw.zones);
    this.infra.deserialize(raw.infra);
    this.utilities.deserialize(raw.utilities);
    this.population.deserialize(raw.population);
    this.transit.deserialize(raw.transit);
    this.economy.deserialize(raw.economy);
    if (raw.weather) this.weather = { ...raw.weather };
    this.disasters.deserialize(raw.disasters);
    this.traffic.clear();
    this.traffic.setNetwork(this.net);
    this.traffic.restoreCounters(raw.trafficCounters);
    this.pathfinder = new Pathfinder(this.net, { maxExpansionsPerSearch: 2600, maxExpansionsPerTick: 3200, cacheLimit: 1200 });
    this.router = new MobilityRouter(this.net, this.roads, this.pathfinder, this.traffic, () => this.allocId());
    this.services = new ServiceDispatcher({
      buildings: this.buildings, roads: this.roads, router: this.router, disasters: this.disasters, population: this.population, alloc: () => this.allocId(),
    });
    this.services.deserialize(raw.services);
    this.population.onDeath = (homeId) => this.services.recordDeath(homeId, this.tick);
    this.events = EventLog.fromJSON(raw.events);
    this.history.clear();
    this.tripMeta.clear();
    this.shuttlePassengers.clear();
    this.parkedCarsByBuilding.clear();
    this.freightReserved.clear();
    this.goodsStock = raw.goodsStock ?? 40;
    this.customModels.restore(raw.customModels);
    this.environment = sanitizeEnvironmentConfig(raw.environment);
    this.roadChecker = this.buildings.makeCorridorChecker();
    // Re-bind transit stop queues as waiting passengers in population.
    const boundRiders = new Set<Id>();
    for (const [stopId, q] of this.transit.stopQueues) {
      for (const w of q) {
        boundRiders.add(w.citizenId);
        const idx = w.citizenId - 1;
        if (this.population.active[idx]) {
          this.population.currentBuilding[idx] = 0;
          this.population.waitingStop[idx] = stopId;
          this.population.destBuilding[idx] = w.destBuilding;
          this.population.purpose[idx] = w.purpose;
        }
      }
    }
    for (const e of this.transit.egress) boundRiders.add(e.citizenId);
    // Guided consists are intentionally not persisted. Riders who were onboard still carry
    // waitingStop but no queue entry: resume waiting at a served stop, or safely replan.
    for (let idx = 0; idx < this.population.active.length; idx++) {
      if (!this.population.active[idx]) continue;
      const cid = idx + 1;
      const sid = this.population.waitingStop[idx];
      if (!sid || boundRiders.has(cid)) continue;
      const dest = this.population.destBuilding[idx];
      const line = sid > 0 && this.buildings.buildings.has(sid)
        ? Array.from(this.transit.lines.values()).sort((a, b) => a.id - b.id)
          .find((l) => l.active && l.mode !== 'cargoTrain' && l.mode !== 'taxi' && l.stops.includes(sid))
        : undefined;
      if (line && dest > 0 && this.buildings.buildings.has(dest)) {
        const q = this.transit.stopQueues.get(sid) ?? [];
        q.push({
          citizenId: cid,
          originBuilding: this.population.home[idx] || sid,
          destBuilding: dest,
          purpose: this.population.purpose[idx] as TripPurpose,
          readyTick: this.tick,
          lineId: line.id,
          enqueuedTick: this.tick,
        });
        this.transit.stopQueues.set(sid, q);
      } else {
        this.population.abortTrip([cid], sid > 0 && this.buildings.buildings.has(sid) ? sid : 0, this.tick);
      }
    }
    this.population.refreshTotals(this.buildings);
    this.utilities.invalidate();
    this.solveUtilitiesNow();
    this.refreshDemand();
  }

  /**
   * Save/load-stable digest: excludes live in-flight road vehicles, which are intentionally
   * re-dispatched from trip endpoints after load while citizens & counters are preserved.
   */
  persistentDigest(): string {
    return stableDigest({
      tick: this.tick,
      nextId: this.nextEntityId,
      balance: this.economy.balanceCents,
      pop: this.population.totals.citizens,
      roads: this.roads.edges.size,
      nodes: this.roads.nodes.size,
      buildings: this.buildings.buildings.size,
      infra: this.infra.lines.size,
      arrived: this.traffic.stats.arrivedTotal,
      milestone: this.economy.milestoneIndex,
    });
  }

  digest(): string {
    return stableDigest({
      tick: this.tick,
      nextId: this.nextEntityId,
      balance: this.economy.balanceCents,
      pop: this.population.totals.citizens,
      roads: this.roads.edges.size,
      nodes: this.roads.nodes.size,
      buildings: this.buildings.buildings.size,
      infra: this.infra.lines.size,
      vehicles: this.traffic.stats.activeVehicles,
      arrived: this.traffic.stats.arrivedTotal,
      milestone: this.economy.milestoneIndex,
    });
  }
}

function pointDistToEdge(x: number, z: number, e: RoadEdge): number {
  let best = Infinity;
  for (let i = 0; i < e.points.length - 1; i++) {
    best = Math.min(best, segDist(x, z, e.points[i].x, e.points[i].z, e.points[i + 1].x, e.points[i + 1].z));
  }
  return best;
}

function segDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz;
  const t = l2 > 1e-9 ? clamp01(((px - ax) * dx + (pz - az) * dz) / l2) : 0;
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}


export {
  BUILDING_DEFS,
  ROAD_DEFS,
  ZONE_DEFS,
  VEHICLE_SPECS,
  selectCurbLane,
  vehicleMaskFor,
  isOperational,
  sampleHeight,
  worldToCellX,
  worldToCellZ,
  remapEdgePosition,
  clamp01,
  TICKS_PER_DAY,
  ZONE,
  type RoadTransitAssignment,
  type InfraLine,
};
