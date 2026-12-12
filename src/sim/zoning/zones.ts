import {
  CELL_SIZE,
  MAP_CELLS,
  ZONE,
  type GameMode,
  type Id,
  type ValidationIssue,
  type Vec2,
  type ZonePaintTool,
  type ZoneType,
  type IndustrySpecialization,
  type ServiceDepartment,
} from '../core/types';
import { clamp, clamp01 } from '../core/math';
import {
  MODE_CONFIGS,
  ZONE_DEFS,
  dollarsToCents,
  getBuildingDef,
  growableDefsFor,
  type BuildingDef,
} from '../config/catalog';
import { Rng } from '../core/rng';
import { decodeFloat32, decodeUint8, decodeUint16, encodeTypedArray } from '../core/hash';
import {
  cellCenterX,
  cellCenterZ,
  cellIndex,
  inCellBounds,
  isWorldUnlocked,
  worldToCellX,
  worldToCellZ,
  type TerrainState,
} from '../world/terrain';
import { ROAD_DEFS } from '../config/catalog';
import type { RoadGraph } from '../roads/graph';
import { specializationSuitability } from '../world/resources';
import { BuildingManager, type BuildingInstance, type BuildingPatch } from '../buildings/manager';

export interface District {
  id: Id;
  name: string;
  color: string;
  /** Local tax overrides; initialized from city defaults and persisted per district. */
  taxRates: { res: number; com: number; ind: number; off: number };
  /** Local service budget multipliers (50..150); 0 suspends discretionary local service. */
  serviceBudgets: Partial<Record<ServiceDepartment, number>>;
  specialization: IndustrySpecialization;
  policies: {
    recycling: boolean;
    bikeFriendly: boolean;
    greenEnergy: boolean;
    smokeBan: boolean;
    freeTransit: boolean;
    trafficCalming: boolean;
    smallBusiness: boolean;
    highriseBan: boolean;
  };
}

export interface DistrictPatch {
  label: string;
  id: Id;
  before: District | null;
  after: District | null;
}

export function cloneDistrict(d: District): District {
  return { ...d, policies: { ...d.policies }, taxRates: { ...d.taxRates }, serviceBudgets: { ...(d.serviceBudgets ?? {}) } };
}

export const DEFAULT_DISTRICT_TAXES = { res: 10, com: 10, ind: 10, off: 10 } as const;

export function defaultDistrictPolicies(): District['policies'] {
  return {
    recycling: false,
    bikeFriendly: false,
    greenEnergy: false,
    smokeBan: false,
    freeTransit: false,
    trafficCalming: false,
    smallBusiness: false,
    highriseBan: false,
  };
}

export interface ZoneBrushInput {
  tool: ZonePaintTool;
  zone: ZoneType;
  x: number;
  z: number;
  endX?: number;
  endZ?: number;
  size?: number; // radius cells for circle / half-side for square / half-width for line
  districtId?: Id; // when painting districts instead of zoning
  mode?: 'zone' | 'district';
}

export interface ZonePatch {
  label: string;
  kind: 'zone' | 'district';
  indices: number[];
  before: number[];
  after: number[];
  costCents: number;
}

export interface ZonePreview {
  ok: boolean;
  cellCount: number;
  costCents: number;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  patch: ZonePatch | null;
}

export interface DemandInputs {
  population: number;
  workforce: number;
  employed: number;
  resCapacity: number;
  comJobs: number;
  comWorkers: number;
  indJobs: number;
  indWorkers: number;
  offJobs: number;
  offWorkers: number;
  avgHappiness: number;
  avgLandValue: number;
  poweredRatio: number;
  wateredRatio: number;
  educatedShare: number; // secondary+ among workforce
  universityShare: number;
  taxRes: number;
  taxCom: number;
  taxInd: number;
  taxOff: number;
  unemployment: number;
  goodsBalance: number; // industrial+import supply minus commercial demand (-1..1)
  mode: GameMode;
}

export interface DemandState {
  res: number; // -1..1
  com: number;
  ind: number;
  off: number;
  resLow: number;
  resMed: number;
  resHigh: number;
  updatedTick: number;
}

export function computeDemand(d: DemandInputs): Omit<DemandState, 'updatedTick'> {
  const mc = MODE_CONFIGS[d.mode];
  const mult = mc.demandMult;
  const el = mc.taxElasticity;
  const vacancy = d.population < 20 ? 0.25 : clamp01((d.resCapacity - d.population) / Math.max(12, d.population * 0.25 + 12));
  const taxPen = (rate: number) => Math.max(-0.75, (10 - rate) * 0.055 * el);
  const happyTerm = (d.avgHappiness - 55) / 120;
  const utilTerm = (d.poweredRatio + d.wateredRatio - 1.6) * 0.6;

  let res = 0.35 + vacancy * 1.1 - clamp01(d.unemployment) * 0.9 + happyTerm + utilTerm + taxPen(d.taxRes);
  if (d.population === 0) res = Math.max(res, 0.72);
  res = clamp(res * mult, -1, 1);

  const shoppersPerComJob = d.comWorkers > 0 ? d.population / d.comWorkers : d.population > 10 ? 30 : 0;
  let com = clamp((shoppersPerComJob - 13) / 18 + (d.goodsBalance < -0.2 ? -0.15 : 0.1) + taxPen(d.taxCom) + (d.poweredRatio - 0.85) * 0.5, -1, 1) * mult;
  if (d.population > 0 && d.population < 35 && d.comJobs === 0) com = Math.max(com, 0.35 * mult);

  const unempPush = clamp(d.unemployment * 2.2 - 0.08, -0.5, 0.65);
  let ind = clamp(0.25 + unempPush - d.goodsBalance * 0.45 + (1 - d.educatedShare) * 0.2 + taxPen(d.taxInd) + utilTerm * 0.5, -1, 1) * mult;
  if (d.population === 0) ind = Math.max(ind, 0.45 * mult);

  let off = clamp(
    -0.22 +
      unempPush * 0.7 +
      d.universityShare * 0.85 +
      d.educatedShare * 0.35 +
      (d.avgLandValue - 45) / 160 +
      taxPen(d.taxOff) +
      (d.population > 400 ? 0.18 : -0.15),
    -1,
    1,
  ) * mult;

  const lv = d.avgLandValue / 100;
  return {
    res,
    com: clamp(com, -1, 1),
    ind: clamp(ind, -1, 1),
    off: clamp(off, -1, 1),
    resLow: clamp(res * (1.15 - lv * 0.5), -1, 1),
    resMed: clamp(res * (0.55 + lv * 0.65) - (d.population < 150 ? 0.25 : 0), -1, 1),
    resHigh: clamp(res * (0.2 + lv * 0.95) - (d.population < 600 ? 0.45 : 0.05), -1, 1),
  };
}

const DISTRICT_PALETTE = ['#5cc8ff', '#ffb45c', '#c792ff', '#7de39b', '#ff7d9c', '#f2e36b', '#70e1d4', '#ffa171'];

export class ZoneSystem {
  readonly zone = new Uint8Array(MAP_CELLS * MAP_CELLS);
  readonly districtOf = new Uint16Array(MAP_CELLS * MAP_CELLS);
  readonly landValue = new Float32Array(MAP_CELLS * MAP_CELLS);
  readonly pollution = new Float32Array(MAP_CELLS * MAP_CELLS);
  readonly noise = new Float32Array(MAP_CELLS * MAP_CELLS);
  readonly districts = new Map<Id, District>();
  version = 1;
  demand: DemandState = {
    res: 0.7, com: 0.2, ind: 0.4, off: -0.2, resLow: 0.7, resMed: 0.2, resHigh: -0.2, updatedTick: 0,
  };
  private fieldCursor = 0;
  private growthCursor = 0;
  private _dirtyMin = -1;
  private _dirtyMax = -1;
  private growablesByZone = new Set<Id>();

  constructor() {
    this.landValue.fill(28);
  }

  makeDistrict(id: Id, name?: string): District {
    const idx = this.districts.size;
    return {
      id,
      name: name ?? `District ${idx + 1}`,
      color: DISTRICT_PALETTE[idx % DISTRICT_PALETTE.length],
      policies: defaultDistrictPolicies(),
      taxRates: { ...DEFAULT_DISTRICT_TAXES },
      serviceBudgets: {},
      specialization: 'none',
    };
  }

  createDistrict(id: Id, name?: string): District {
    const d = this.makeDistrict(id, name);
    this.districts.set(id, d);
    this.version++;
    return d;
  }

  previewDistrictUpdate(id: Id, change: Partial<Omit<District, 'id'>>, label = 'Update district'): DistrictPatch | null {
    const before = this.districts.get(id);
    if (!before) return null;
    const after: District = {
      ...cloneDistrict(before),
      ...change,
      policies: { ...before.policies, ...(change.policies ?? {}) },
      taxRates: { ...before.taxRates, ...(change.taxRates ?? {}) },
      serviceBudgets: { ...before.serviceBudgets, ...(change.serviceBudgets ?? {}) },
    };
    if (JSON.stringify(before) === JSON.stringify(after)) return null;
    return { label, id, before: cloneDistrict(before), after };
  }

  applyDistrictPatch(p: DistrictPatch, forward: boolean): void {
    const rec = forward ? p.after : p.before;
    if (rec) this.districts.set(p.id, cloneDistrict(rec));
    else this.districts.delete(p.id);
    this.version++;
    this.markAllDirty();
  }

  previewDeleteDistrict(id: Id): { zone: ZonePatch; district: DistrictPatch } | null {
    const d = this.districts.get(id);
    if (!d) return null;
    const indices: number[] = [];
    const before: number[] = [];
    const after: number[] = [];
    for (let i = 0; i < this.districtOf.length; i++) {
      if (this.districtOf[i] === id) { indices.push(i); before.push(id); after.push(0); }
    }
    return {
      zone: { label: `Clear ${d.name} boundaries`, kind: 'district', indices, before, after, costCents: 0 },
      district: { label: `Delete ${d.name}`, id, before: cloneDistrict(d), after: null },
    };
  }

  previewBrush(input: ZoneBrushInput, t: TerrainState, buildings: BuildingManager, maxMilestone: number, sandbox = false): ZonePreview {
    const errors: ValidationIssue[] = [];
    const warnings: ValidationIssue[] = [];
    const kind = input.mode ?? 'zone';
    const size = clamp(Math.round(input.size ?? 3), 0, 24);
    const cx = worldToCellX(input.x);
    const cz = worldToCellZ(input.z);
    const ex = worldToCellX(input.endX ?? input.x);
    const ez = worldToCellZ(input.endZ ?? input.z);
    const target = kind === 'district' ? input.districtId ?? 0 : input.zone;

    if (kind === 'zone' && target !== ZONE.NONE) {
      const zd = ZONE_DEFS[target];
      if (!zd) return { ok: false, cellCount: 0, costCents: 0, errors: [{ code: 'bad_zone', message: 'Unknown zone type.' }], warnings, patch: null };
      if (!sandbox && zd.milestone > maxMilestone) {
        return { ok: false, cellCount: 0, costCents: 0, errors: [{ code: 'locked', message: `${zd.name} unlocks at milestone ${zd.milestone}.` }], warnings, patch: null };
      }
    }
    if (kind === 'district' && target !== 0 && !this.districts.has(target)) {
      return { ok: false, cellCount: 0, costCents: 0, errors: [{ code: 'bad_district', message: 'District does not exist.' }], warnings, patch: null };
    }

    const candidates = new Set<number>();
    const addCell = (x: number, z: number) => {
      if (inCellBounds(x, z)) candidates.add(cellIndex(x, z));
    };

    if (input.tool === 'circle') {
      for (let dz = -size; dz <= size; dz++) {
        for (let dx = -size; dx <= size; dx++) {
          if (dx * dx + dz * dz <= (size + 0.35) * (size + 0.35)) addCell(cx + dx, cz + dz);
        }
      }
    } else if (input.tool === 'square') {
      for (let dz = -size; dz <= size; dz++) for (let dx = -size; dx <= size; dx++) addCell(cx + dx, cz + dz);
    } else if (input.tool === 'marquee') {
      for (let z = Math.min(cz, ez); z <= Math.max(cz, ez); z++) {
        for (let x = Math.min(cx, ex); x <= Math.max(cx, ex); x++) addCell(x, z);
      }
    } else if (input.tool === 'line') {
      const steps = Math.max(Math.abs(ex - cx), Math.abs(ez - cz), 1);
      for (let s = 0; s <= steps; s++) {
        const x = Math.round(cx + ((ex - cx) * s) / steps);
        const z = Math.round(cz + ((ez - cz) * s) / steps);
        for (let dz = -size; dz <= size; dz++) for (let dx = -size; dx <= size; dx++) addCell(x + dx, z + dz);
      }
    } else if (input.tool === 'fill') {
      const seed = cellIndex(cx, cz);
      const arr = kind === 'district' ? this.districtOf : this.zone;
      const match = arr[seed];
      if (match === target) warnings.push({ code: 'no_change', message: 'Area already has this designation.' });
      const queue = [seed];
      const seen = new Uint8Array(this.zone.length);
      seen[seed] = 1;
      while (queue.length > 0 && candidates.size < 6000) {
        const cur = queue.shift()!;
        if (arr[cur] !== match) continue;
        candidates.add(cur);
        const x = cur % MAP_CELLS;
        const z = Math.floor(cur / MAP_CELLS);
        const nb = [x > 0 ? cur - 1 : -1, x < MAP_CELLS - 1 ? cur + 1 : -1, z > 0 ? cur - MAP_CELLS : -1, z < MAP_CELLS - 1 ? cur + MAP_CELLS : -1];
        for (const ni of nb) {
          if (ni >= 0 && !seen[ni] && arr[ni] === match && isWorldUnlocked(t, cellCenterX(ni % MAP_CELLS), cellCenterZ(Math.floor(ni / MAP_CELLS)))) {
            seen[ni] = 1;
            queue.push(ni);
          }
        }
      }
    }

    const arr = kind === 'district' ? this.districtOf : this.zone;
    const indices: number[] = [];
    const before: number[] = [];
    const after: number[] = [];
    let locked = 0;
    let costDollars = 0;
    for (const i of Array.from(candidates).sort((a, b) => a - b)) {
      const x = cellCenterX(i % MAP_CELLS);
      const z = cellCenterZ(Math.floor(i / MAP_CELLS));
      if (!isWorldUnlocked(t, x, z)) {
        locked++;
        continue;
      }
      if (arr[i] === target) continue;
      indices.push(i);
      before.push(arr[i]);
      after.push(target);
      if (kind === 'zone') costDollars += target === ZONE.NONE ? 0 : ZONE_DEFS[target]?.paintCostPerCell ?? 0;
    }

    if (locked > candidates.size * 0.6 && candidates.size > 0) {
      errors.push({ code: 'area_locked', message: 'Brush mostly covers locked city areas.', x: input.x, z: input.z });
    }
    if (kind === 'zone' && target === ZONE.NONE) {
      let occupied = 0;
      const dezoned = new Set(indices);
      for (const b of buildings.buildings.values()) {
        const ci = cellIndex(worldToCellX(b.x), worldToCellZ(b.z));
        if (b.growable && dezoned.has(ci) && this.zone[ci] !== ZONE.NONE) occupied++;
      }
      if (occupied > 0 && indices.length > 0) warnings.push({ code: 'dezone_occupied', message: 'Existing buildings stay until redeveloped or bulldozed; no new buildings will grow on cleared cells.' });
    }
    if (indices.length === 0 && errors.length === 0) {
      if (!warnings.some((w) => w.code === 'no_change')) warnings.push({ code: 'no_change', message: 'No cells would change.' });
    }

    const costCents = dollarsToCents(costDollars);
    const label = kind === 'district'
      ? target === 0 ? 'Clear district paint' : `Paint ${this.districts.get(target)?.name ?? 'district'}`
      : target === ZONE.NONE ? 'De-zone cells' : `Zone ${ZONE_DEFS[target]?.short ?? target} (${indices.length} cells)`;
    return {
      ok: errors.length === 0 && indices.length > 0,
      cellCount: indices.length,
      costCents,
      errors,
      warnings,
      patch: indices.length > 0 && errors.length === 0 ? { label, kind, indices, before, after, costCents } : null,
    };
  }

  applyPatch(p: ZonePatch, forward: boolean): void {
    const vals = forward ? p.after : p.before;
    const arr = p.kind === 'district' ? this.districtOf : this.zone;
    for (let k = 0; k < p.indices.length; k++) {
      const i = p.indices[k];
      arr[i] = vals[k];
      if (this._dirtyMin < 0 || i < this._dirtyMin) this._dirtyMin = i;
      if (i > this._dirtyMax) this._dirtyMax = i;
    }
    this.version++;
  }

  drainDirtyRange(): { min: number; max: number; version: number } | null {
    if (this._dirtyMin < 0) return null;
    const r = { min: this._dirtyMin, max: this._dirtyMax, version: this.version };
    this._dirtyMin = -1;
    this._dirtyMax = -1;
    return r;
  }

  markAllDirty(): void {
    this._dirtyMin = 0;
    this._dirtyMax = this.zone.length - 1;
    this.version++;
  }

  districtAt(x: number, z: number): District | undefined {
    const id = this.districtOf[cellIndex(worldToCellX(x), worldToCellZ(z))];
    return id ? this.districts.get(id) : undefined;
  }

  landValueAt(x: number, z: number): number {
    return this.landValue[cellIndex(worldToCellX(x), worldToCellZ(z))];
  }

  pollutionAt(x: number, z: number): number {
    return this.pollution[cellIndex(worldToCellX(x), worldToCellZ(z))];
  }

  noiseAt(x: number, z: number): number {
    return this.noise[cellIndex(worldToCellX(x), worldToCellZ(z))];
  }

  /** Time-sliced environmental field update (1/8th of map per call). */
  updateFieldsSlice(buildings: BuildingManager, roads: RoadGraph, t: TerrainState): void {
    const total = this.zone.length;
    const slice = Math.ceil(total / 8);
    const start = this.fieldCursor;
    const end = Math.min(total, start + slice);

    // Emitters sorted by ID for determinism.
    const emitters: Array<{ x: number; z: number; pol: number; noi: number; lv: number; r: number }> = [];
    for (const b of buildings.buildings.values()) {
      if (b.status === 'rubble' || b.status === 'abandoned') continue;
      const def = getBuildingDef(b.defId);
      const scale = b.status === 'constructing' ? 0.2 : levelScale(b);
      const pol = def.pollution * scale * (b.powered || def.powerKw > 0 ? 1 : 0.6);
      const noi = def.noise * scale;
      const lv = def.landValue * (def.category === 'park' || def.category === 'landmark' ? clamp01(b.parkCoverage + 0.55) : 1);
      if (pol > 0.1 || noi > 0.1 || Math.abs(lv) > 0.1) {
        emitters.push({ x: b.x, z: b.z, pol, noi, lv, r: Math.max(30, def.radius || 70) });
      }
    }
    const roadEmit: Array<{ x: number; z: number; noi: number; pol: number }> = [];
    for (const e of roads.edges.values()) {
      const def = ROAD_DEFS[e.roadClass];
      if (def.id === 'ped_path' || def.id === 'cycle_path' || e.elevation < 0) continue;
      const load = clamp01(e.vehicleCount / Math.max(4, e.length / 10));
      const base = def.highwayOnly ? 8 : def.lanesFwd + def.lanesBack >= 4 ? 4 : 1.5;
      const barrier = e.addons.barrier ? 0.45 : 1;
      const mid = e.points[Math.floor(e.points.length / 2)];
      roadEmit.push({ x: mid.x, z: mid.z, noi: (base * (0.3 + load * 1.4)) * barrier, pol: base * load * 0.35 });
    }

    for (let i = start; i < end; i++) {
      const x = cellCenterX(i % MAP_CELLS);
      const z = cellCenterZ(Math.floor(i / MAP_CELLS));
      let pol = 0;
      let noi = 0;
      let lv = 24;
      const ground = t.height[i];
      const water = Math.max(0, Math.max(t.baseWaterSurface[i], t.waterSurface[i]) - ground);
      if (water > 0.1) {
        lv += 9;
        pol *= 0.5;
      }
      if (t.surface[i] === 2) lv -= 2;
      for (let k = 0; k < emitters.length; k++) {
        const em = emitters[k];
        const d2 = (em.x - x) * (em.x - x) + (em.z - z) * (em.z - z);
        const r2 = em.r * em.r;
        if (d2 > r2 * 2.25) continue;
        const fall = Math.exp(-d2 / (r2 * 0.45));
        pol += em.pol * fall;
        noi += em.noi * fall;
        lv += em.lv * fall;
      }
      for (let k = 0; k < roadEmit.length; k++) {
        const re = roadEmit[k];
        const d2 = (re.x - x) * (re.x - x) + (re.z - z) * (re.z - z);
        if (d2 > 55 * 55) continue;
        const fall = Math.exp(-d2 / (2 * 24 * 24));
        noi += re.noi * fall;
        pol += re.pol * fall;
      }
      pol = clamp(pol, 0, 100);
      noi = clamp(noi, 0, 100);
      lv = clamp(lv - pol * 0.32 - Math.max(0, noi - 12) * 0.22 + Math.min(8, ground * 0.12), 2, 98);
      this.pollution[i] = this.pollution[i] * 0.65 + pol * 0.35;
      this.noise[i] = this.noise[i] * 0.65 + noi * 0.35;
      this.landValue[i] = this.landValue[i] * 0.8 + lv * 0.2;
    }
    this.fieldCursor = end >= total ? 0 : end;
  }

  /**
   * Time-sliced growable development: evaluates up to `attempts` candidate zoned road-frontage sites.
   * Private developers finance growables (returned patches carry building value, city ledger charge = 0).
   */
  stepGrowth(opts: {
    t: TerrainState;
    roads: RoadGraph;
    buildings: BuildingManager;
    rng: Rng;
    tick: number;
    alloc: () => Id;
    maxMilestone: number;
    mode: GameMode;
    attempts?: number;
    buildTimeMult: number;
  }): { spawned: BuildingPatch[]; upgraded: BuildingPatch[] } {
    const { t, roads, buildings, rng, tick, alloc, maxMilestone, mode } = opts;
    const spawned: BuildingPatch[] = [];
    const upgraded: BuildingPatch[] = [];
    if (roads.edges.size === 0) return { spawned, upgraded };

    // Maintain set of growable IDs periodically.
    if (tick % 40 === 0 || this.growablesByZone.size === 0) {
      this.growablesByZone.clear();
      for (const b of buildings.buildings.values()) if (b.growable) this.growablesByZone.add(b.id);
    }

    // Upgrade / downgrade / abandonment evaluation on a slice of growables.
    const grown = Array.from(this.growablesByZone).sort((a, b) => a - b);
    for (let k = 0; k < grown.length; k++) {
      if (k % 6 !== tick % 6) continue;
      const b = buildings.buildings.get(grown[k]);
      if (!b || b.status === 'rubble') continue;
      const def = getBuildingDef(b.defId);
      const zi = cellIndex(worldToCellX(b.x), worldToCellZ(b.z));
      const zoneNow = this.zone[zi] as ZoneType;
      const dist = this.districts.get(this.districtOf[zi]);
      const lv = this.landValue[zi];
      const pol = this.pollution[zi];
      const noWorkers = jobTotal(def) > 0 && b.workers < Math.max(1, jobTotal(def) * 0.2) && tick - b.builtTick > 600;
      const noUtilities = (!b.powered && def.powerKw < -2) || (!b.watered && def.waterM3Day < -2);
      const dezoned = zoneNow === ZONE.NONE;
      const highPol = isResidential(def) && pol > 55;
      if (noUtilities || dezoned || highPol || b.crime > 0.75 || b.fire > 5) b.abandonmentTicks += 40;
      else if (noWorkers && this.demandFor(def) < -0.1) b.abandonmentTicks += 20;
      else b.abandonmentTicks = Math.max(0, b.abandonmentTicks - 30);

      if (
        b.status === 'active' &&
        b.level < 3 &&
        !dist?.policies.highriseBan &&
        tick - b.builtTick > 360 &&
        this.demandFor(def) > 0.25 &&
        b.powered &&
        b.watered &&
        b.happiness > 58
      ) {
        const wantLevel = lv > 64 && maxMilestone >= 5 ? 3 : lv > 44 && maxMilestone >= 2 ? 2 : 1;
        if (wantLevel > b.level && rng.chance(0.12)) {
          const up = buildings.previewUpgrade(b.id, t, roads, maxMilestone, 1);
          if (up.ok && up.patch) {
            // Private redevelopment finances growable upgrades.
            up.patch.costCents = 0;
            upgraded.push(up.patch);
          }
        }
      }
    }

    // Candidate road-frontage search using shuffled-deterministic road cursor.
    const roadList = Array.from(roads.edges.values()).filter((e) => {
      const rd = ROAD_DEFS[e.roadClass];
      return !rd.highwayOnly && rd.id !== 'ramp' && rd.id !== 'ped_path' && e.elevation >= 0;
    });
    if (roadList.length === 0) return { spawned, upgraded };
    const attempts = opts.attempts ?? 18;
    for (let a = 0; a < attempts; a++) {
      const e = roadList[this.growthCursor % roadList.length];
      this.growthCursor++;
      const s = rng.range(6, Math.max(7, e.length - 6));
      const segIdx = Math.min(e.points.length - 2, Math.max(0, Math.floor((s / Math.max(1, e.length)) * (e.points.length - 1))));
      const p0 = e.points[segIdx];
      const p1 = e.points[segIdx + 1];
      const f = clamp01((s - e.cum[segIdx]) / Math.max(0.5, e.cum[segIdx + 1] - e.cum[segIdx]));
      const px = p0.x + (p1.x - p0.x) * f;
      const pz = p0.z + (p1.z - p0.z) * f;
      const tx = p1.x - p0.x;
      const tz = p1.z - p0.z;
      const tl = Math.hypot(tx, tz) || 1;
      const side: 1 | -1 = rng.chance(0.5) ? 1 : -1;
      const nx = (-tz / tl) * side;
      const nz = (tx / tl) * side;
      const rd = ROAD_DEFS[e.roadClass];
      const probeD = rd.width * 0.5 + 8;
      const zi = cellIndex(worldToCellX(px + nx * probeD), worldToCellZ(pz + nz * probeD));
      const zType = this.zone[zi] as ZoneType;
      if (zType === ZONE.NONE) continue;
      const zd = ZONE_DEFS[zType];
      if (!zd || (mode !== 'sandbox' && mode !== 'creative' && zd.milestone > maxMilestone)) continue;
      if (!isWorldUnlocked(t, px + nx * probeD, pz + nz * probeD)) continue;
      const dist = this.districts.get(this.districtOf[zi]);

      const dScore = this.demandForZone(zType);
      if (dScore < 0.05 || !rng.chance(clamp01(dScore * 0.85))) continue;

      const lv = this.landValue[zi];
      const pol = this.pollution[zi];
      if (isResidentialZone(zType) && pol > 48 && rng.chance(0.8)) continue;
      const desiredLevel = dist?.policies.highriseBan ? 1 : lv > 66 && maxMilestone >= 5 ? 3 : lv > 44 && maxMilestone >= 2 ? 2 : 1;
      const defs = growableDefsFor(zType);
      const spec = dist?.specialization ?? 'none';
      const fitting = defs.filter((d) => {
        if (!(d.growLevel <= desiredLevel && (desiredLevel === 1 ? d.growLevel === 1 : true) && d.milestone <= maxMilestone)) return false;
        if (zType === ZONE.INDUSTRIAL) {
          if (spec === 'none') return !d.specialization;
          if (spec === 'tourism') return false;
          return d.specialization === spec;
        }
        if (zType === ZONE.SPECIAL && spec !== 'none') return d.specialization === spec;
        return true;
      });
      if (fitting.length === 0) continue;
      // Prefer larger fitting footprint that stays on zoned cells.
      const ordered = fitting.slice().sort((a, b) => b.growLevel - a.growLevel || b.width * b.depth - a.width * a.depth);
      for (const def of ordered.slice(0, 4)) {
        const setback = rd.width * 0.5 + def.depth * 0.5 + 1.8;
        const bx = px + nx * setback;
        const bz = pz + nz * setback;
        if (!this.lotMostlyZoned(bx, bz, def, Math.atan2(-nx, -nz), zType)) continue;
        if (def.specialization && def.specialization !== 'tourism' && specializationSuitability(t, bx, bz, def.specialization) < 0.34) continue;
        const prev = buildings.previewPlacement(
          { defId: def.id, x: bx, z: bz, angle: Math.atan2(-nx, -nz), snapToRoad: true, growable: true, level: def.growLevel },
          t,
          roads,
          alloc,
          tick,
          maxMilestone,
          1,
          opts.buildTimeMult,
        );
        if (prev.ok && prev.patch && prev.instance) {
          // Growable construction is privately financed; keep costCents on instance for valuation.
          prev.patch.costCents = 0;
          const stored = prev.patch.after[0] ?? prev.instance;
          stored.districtId = this.districtOf[zi];
          stored.landValue = lv;
          spawned.push(prev.patch);
          break;
        }
      }
      if (spawned.length >= 3) break;
    }
    return { spawned, upgraded };
  }

  private lotMostlyZoned(x: number, z: number, def: BuildingDef, angle: number, zType: ZoneType): boolean {
    const c = Math.cos(angle);
    const sn = Math.sin(angle);
    let ok = 0;
    let tot = 0;
    for (let lz = -def.depth * 0.35; lz <= def.depth * 0.35 + 0.01; lz += Math.max(3, def.depth * 0.35)) {
      for (let lx = -def.width * 0.35; lx <= def.width * 0.35 + 0.01; lx += Math.max(3, def.width * 0.35)) {
        const wx = x + lx * c + lz * sn;
        const wz = z - lx * sn + lz * c;
        const zc = this.zone[cellIndex(worldToCellX(wx), worldToCellZ(wz))];
        tot++;
        if (zc === zType || (zType === ZONE.MIXED && (zc === ZONE.RES_MED || zc === ZONE.COMMERCIAL))) ok++;
      }
    }
    return ok >= Math.ceil(tot * 0.6);
  }

  private demandFor(def: BuildingDef): number {
    return def.growableZone ? this.demandForZone(def.growableZone) : 0;
  }

  demandForZone(z: ZoneType): number {
    switch (z) {
      case ZONE.RES_LOW: return this.demand.resLow;
      case ZONE.RES_MED: return this.demand.resMed;
      case ZONE.RES_HIGH: return this.demand.resHigh;
      case ZONE.COMMERCIAL: return this.demand.com;
      case ZONE.INDUSTRIAL: return this.demand.ind;
      case ZONE.OFFICE: return this.demand.off;
      case ZONE.MIXED: return Math.max(this.demand.resMed * 0.7, this.demand.com * 0.8);
      case ZONE.SPECIAL: return Math.max(this.demand.off, this.demand.com) * 0.85 + Math.min(0.3, this.landValueAvg() / 300);
      default: return -1;
    }
  }

  landValueAvg(): number {
    let sum = 0;
    let n = 0;
    for (let i = 0; i < this.landValue.length; i += 17) {
      sum += this.landValue[i];
      n++;
    }
    return n ? sum / n : 30;
  }

  zonedCellCounts(): Record<number, number> {
    const out: Record<number, number> = {};
    for (let i = 0; i < this.zone.length; i++) {
      const z = this.zone[i];
      if (z) out[z] = (out[z] ?? 0) + 1;
    }
    return out;
  }

  serialize(): unknown {
    return {
      version: this.version,
      zone: encodeTypedArray(this.zone),
      districtOf: encodeTypedArray(new Uint16Array(this.districtOf)),
      landValue: encodeTypedArray(this.landValue),
      pollution: encodeTypedArray(this.pollution),
      noise: encodeTypedArray(this.noise),
      districts: Array.from(this.districts.values()).sort((a, b) => a.id - b.id),
      demand: this.demand,
      fieldCursor: this.fieldCursor,
      growthCursor: this.growthCursor,
    };
  }

  deserialize(raw: any): void {
    const n = this.zone.length;
    if (raw?.zone) {
      const z = decodeUint8(raw.zone);
      if (z.length === n) this.zone.set(z);
    }
    if (raw?.districtOf) {
      const d = decodeUint16(raw.districtOf);
      if (d.length === n) this.districtOf.set(d);
    }
    const f32 = (b64: string, dst: Float32Array) => {
      const arr = decodeFloat32(b64);
      if (arr.length === dst.length) dst.set(arr);
    };
    if (raw?.landValue) f32(raw.landValue, this.landValue);
    if (raw?.pollution) f32(raw.pollution, this.pollution);
    if (raw?.noise) f32(raw.noise, this.noise);
    this.districts.clear();
    for (const d of raw?.districts ?? []) {
      this.districts.set(d.id, { ...d, policies: { ...defaultDistrictPolicies(), ...(d.policies ?? {}) }, taxRates: { ...DEFAULT_DISTRICT_TAXES, ...(d.taxRates ?? {}) }, serviceBudgets: { ...(d.serviceBudgets ?? {}) }, specialization: d.specialization ?? 'none' });
    }
    if (raw?.demand) this.demand = { ...this.demand, ...raw.demand };
    this.fieldCursor = raw?.fieldCursor ?? 0;
    this.growthCursor = raw?.growthCursor ?? 0;
    this.version = (raw?.version ?? 1) + 1;
    this.markAllDirty();
  }
}

function levelScale(b: BuildingInstance): number {
  return b.level === 3 ? 2.1 : b.level === 2 ? 1.45 : 1;
}

function jobTotal(def: BuildingDef): number {
  return def.jobs[0] + def.jobs[1] + def.jobs[2] + def.jobs[3];
}

function isResidential(def: BuildingDef): boolean {
  return def.taxClass === 'res';
}

export function isResidentialZone(z: ZoneType): boolean {
  return z === ZONE.RES_LOW || z === ZONE.RES_MED || z === ZONE.RES_HIGH || z === ZONE.MIXED;
}

export type { Vec2 };
