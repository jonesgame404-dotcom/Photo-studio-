import {
  TICKS_PER_DAY,
  type Id,
  type ServiceDepartment,
} from '../core/types';
import { clamp, clamp01, projectOnPolyline } from '../core/math';
import { getBuildingDef, type BuildingDef, type ModeConfig } from '../config/catalog';
import { BuildingManager, levelCapacityMult, type BuildingInstance } from '../buildings/manager';
import { InfraManager, type InfraLine } from './infra';

export interface UtilityEnvironment {
  tick: number;
  daylight01: number; // 0..1 sun elevation factor
  cloud01: number; // 0..1
  wind01: number; // 0..1
  night01: number; // 0..1
  serviceBudgets: Record<ServiceDepartment, number>;
  budgetFor?: (b: BuildingInstance, dept: ServiceDepartment) => number;
  mode: ModeConfig;
}

export interface UtilityTotals {
  powerCapacityKw: number;
  powerProducedKw: number;
  powerDemandKw: number;
  powerUsedKw: number;
  powerFuelCentsPerTick: number;
  greenPowerKw: number;
  waterCapacityM3Day: number;
  waterProducedM3Day: number;
  waterDemandM3Day: number;
  waterUsedM3Day: number;
  waterStoredM3: number;
  waterStorageCapM3: number;
  sewageLoadM3Day: number;
  sewageCapacityM3Day: number;
  sewageTreatedM3Day: number;
  sewageUntreatedM3Day: number;
  wasteGeneratedKgDay: number;
  wasteStoredTonnes: number;
  wasteCapacityTonnes: number;
  wasteProcessedKgDay: number;
  recyclingCentsPerTick: number;
  consumerBuildings: number;
  poweredBuildings: number;
  wateredBuildings: number;
  sewagedBuildings: number;
  brownoutBuildings: number;
  telecomCapacity: number;
  avgInternet: number;
  avgEducation: number;
  avgHealth: number;
  avgPolice: number;
  avgFire: number;
  avgParks: number;
  updatedTick: number;
}

interface NetNode {
  key: string;
  kind: 'facility' | 'line';
  refId: Id;
  x: number;
  z: number;
  radius: number; // local distribution radius (facility) or attach corridor (line)
  parent: number;
  supplyKw: number;
  fuelPerMwh: number;
  source: BuildingDef['powerSource'];
  demandKw: number;
  priority: number;
  building?: BuildingInstance;
}

class UnionFind {
  parent: Int32Array;
  constructor(n: number) {
    this.parent = new Int32Array(n);
    for (let i = 0; i < n; i++) this.parent[i] = i;
  }
  find(x: number): number {
    let r = x;
    while (this.parent[r] !== r) r = this.parent[r];
    while (this.parent[x] !== r) {
      const n = this.parent[x];
      this.parent[x] = r;
      x = n;
    }
    return r;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    if (ra < rb) this.parent[rb] = ra;
    else this.parent[ra] = rb;
  }
}

function activityFactor(b: BuildingInstance): number {
  if (b.status === 'constructing') return 0.15;
  if (b.status === 'abandoned' || b.status === 'rubble') return 0;
  if (b.status === 'damaged') return 0.4;
  const def = getBuildingDef(b.defId);
  const m = levelCapacityMult(b.level);
  if (def.residents > 0) return clamp(0.25 + 0.75 * (b.occupancy / Math.max(1, def.residents * m)), 0.2, 1.15);
  const jobs = (def.jobs[0] + def.jobs[1] + def.jobs[2] + def.jobs[3]) * m;
  if (jobs > 0) return clamp(0.25 + 0.75 * (b.workers / Math.max(1, jobs)), 0.2, 1.15);
  return 1;
}

export function isOperational(b: BuildingInstance): boolean {
  return b.status === 'active' || b.status === 'damaged';
}

export function facilityEfficiency(b: BuildingInstance, needsPower = true): number {
  if (!isOperational(b)) return 0;
  const cond = clamp(b.condition / 100, 0.25, 1) * (b.status === 'damaged' ? 0.55 : 1);
  const p = needsPower && getBuildingDef(b.defId).powerKw < -5 ? (b.powered ? 1 : clamp01(b.powerRatio) * 0.6) : 1;
  return cond * p;
}

function distPointToLine(x: number, z: number, l: InfraLine): number {
  return projectOnPolyline({ x, z }, l.points, l.cum).dist;
}

export class UtilitySystem {
  readonly waterStored = new Map<Id, number>(); // m3 per water tower / storage asset
  readonly totals: UtilityTotals = {
    powerCapacityKw: 0,
    powerProducedKw: 0,
    powerDemandKw: 0,
    powerUsedKw: 0,
    powerFuelCentsPerTick: 0,
    greenPowerKw: 0,
    waterCapacityM3Day: 0,
    waterProducedM3Day: 0,
    waterDemandM3Day: 0,
    waterUsedM3Day: 0,
    waterStoredM3: 0,
    waterStorageCapM3: 0,
    sewageLoadM3Day: 0,
    sewageCapacityM3Day: 0,
    sewageTreatedM3Day: 0,
    sewageUntreatedM3Day: 0,
    wasteGeneratedKgDay: 0,
    wasteStoredTonnes: 0,
    wasteCapacityTonnes: 0,
    wasteProcessedKgDay: 0,
    recyclingCentsPerTick: 0,
    consumerBuildings: 0,
    poweredBuildings: 0,
    wateredBuildings: 0,
    sewagedBuildings: 0,
    brownoutBuildings: 0,
    telecomCapacity: 0,
    avgInternet: 0,
    avgEducation: 0,
    avgHealth: 0,
    avgPolice: 0,
    avgFire: 0,
    avgParks: 0,
    updatedTick: 0,
  };
  private netVersionKey = '';

  invalidate(): void {
    this.netVersionKey = '';
  }
  private powerAdj: Array<Array<{ to: number; dist: number }>> = [];
  private waterAdj: Array<Array<{ to: number; dist: number }>> = [];
  private powerNodes: NetNode[] = [];
  private waterNodes: NetNode[] = [];
  private coverageCursor = 0;

  /** Solve power + water/sewage reachability and capacity (call hourly or after topology changes). */
  solveNetworks(buildings: BuildingManager, infra: InfraManager, env: UtilityEnvironment): void {
    const key = `${buildings.version}:${infra.version}:${env.serviceBudgets.power}:${env.serviceBudgets.water}`;
    const all = Array.from(buildings.buildings.values()).sort((a, b) => a.id - b.id);
    const powerLines = Array.from(infra.lines.values()).filter((l) => l.kind === 'power_line').sort((a, b) => a.id - b.id);
    const waterLines = Array.from(infra.lines.values()).filter((l) => l.kind === 'water_pipe').sort((a, b) => a.id - b.id);

    if (key !== this.netVersionKey) {
      this.netVersionKey = key;
      this.buildPowerTopology(all, powerLines);
      this.buildWaterTopology(all, waterLines);
    }
    this._powerLines = powerLines;
    this._powerRoots.clear();
    for (let i = 0; i < this.powerNodes.length; i++) {
      const n = this.powerNodes[i];
      if (n.kind === 'line') this._powerRoots.set(n.refId, this.powerAdj[i][0].to);
    }
    this.registerPipes(waterLines);

    this.solvePower(all, env);
    this.solveWater(all, env);
    this.totals.updatedTick = env.tick;
  }

  private buildPowerTopology(all: BuildingInstance[], lines: InfraLine[]): void {
    const nodes: NetNode[] = [];
    for (const b of all) {
      const def = getBuildingDef(b.defId);
      const isGen = def.powerKw > 0;
      const isSub = def.service === 'power' || def.powerRadius > 0;
      if (!isGen && !isSub) continue;
      nodes.push({
        key: `b:${b.id}`, kind: 'facility', refId: b.id, x: b.x, z: b.z,
        radius: Math.max(def.powerRadius, def.radius, isGen ? 90 : 0), parent: 0,
        supplyKw: 0, fuelPerMwh: def.fuelCostPerMwh, source: def.powerSource, demandKw: 0, priority: 0, building: b,
      });
    }
    for (const l of lines) {
      const mid = l.points[Math.floor(l.points.length / 2)];
      nodes.push({
        key: `l:${l.id}`, kind: 'line', refId: l.id, x: mid.x, z: mid.z, radius: 16, parent: 0,
        supplyKw: 0, fuelPerMwh: 0, source: 'none', demandKw: 0, priority: 0,
      });
    }
    const uf = new UnionFind(nodes.length);
    // Facility <-> line attachment: any line vertex within facility radius OR facility within 20m of line.
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      if (a.kind !== 'facility') continue;
      const op = a.building && isOperational(a.building);
      for (let j = 0; j < nodes.length; j++) {
        const b = nodes[j];
        if (b.kind === 'line') {
          const line = lines.find((l) => l.id === b.refId)!;
          let connected = Math.hypot(a.x - line.points[0].x, a.z - line.points[0].z) <= a.radius + 18
            || Math.hypot(a.x - line.points[line.points.length - 1].x, a.z - line.points[line.points.length - 1].z) <= a.radius + 18;
          if (!connected && op) connected = distPointToLine(a.x, a.z, line) <= Math.max(20, a.radius * 0.35);
          if (connected) uf.union(i, j);
        } else if (j > i && op && a.building && b.building && isOperational(b.building)) {
          const d = Math.hypot(a.x - b.x, a.z - b.z);
          if (d <= Math.min(a.radius, b.radius) * 0.55) uf.union(i, j);
        }
      }
    }
    // Line <-> line: endpoints within 14m or crossing endpoints along another line.
    const lineIdx: number[] = [];
    for (let i = 0; i < nodes.length; i++) if (nodes[i].kind === 'line') lineIdx.push(i);
    for (let a = 0; a < lineIdx.length; a++) {
      const la = lines.find((l) => l.id === nodes[lineIdx[a]].refId)!;
      for (let b = a + 1; b < lineIdx.length; b++) {
        const lb = lines.find((l) => l.id === nodes[lineIdx[b]].refId)!;
        let touch = false;
        for (const p of [la.points[0], la.points[la.points.length - 1]]) {
          if (distPointToLine(p.x, p.z, lb) <= 14) { touch = true; break; }
        }
        if (!touch) {
          for (const p of [lb.points[0], lb.points[lb.points.length - 1]]) {
            if (distPointToLine(p.x, p.z, la) <= 14) { touch = true; break; }
          }
        }
        if (touch) uf.union(lineIdx[a], lineIdx[b]);
      }
    }
    this.powerNodes = nodes;
    this.powerAdj = nodes.map((_, i) => [{ to: uf.find(i), dist: 0 }]);
  }

  private buildWaterTopology(all: BuildingInstance[], lines: InfraLine[]): void {
    const nodes: NetNode[] = [];
    for (const b of all) {
      const def = getBuildingDef(b.defId);
      const participates = def.waterM3Day > 0 || def.waterStorage > 0 || def.sewageM3Day > 0 || def.service === 'water' || def.service === 'sewage';
      if (!participates) continue;
      nodes.push({
        key: `b:${b.id}`, kind: 'facility', refId: b.id, x: b.x, z: b.z,
        radius: Math.max(def.radius, def.waterM3Day > 0 ? 85 : def.sewageM3Day > 0 ? 75 : 0), parent: 0,
        supplyKw: 0, fuelPerMwh: 0, source: 'none', demandKw: 0, priority: 0, building: b,
      });
    }
    for (const l of lines) {
      const mid = l.points[Math.floor(l.points.length / 2)];
      nodes.push({
        key: `l:${l.id}`, kind: 'line', refId: l.id, x: mid.x, z: mid.z, radius: 15, parent: 0,
        supplyKw: 0, fuelPerMwh: 0, source: 'none', demandKw: 0, priority: 0,
      });
    }
    const uf = new UnionFind(nodes.length);
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i];
      if (a.kind !== 'facility') continue;
      for (let j = 0; j < nodes.length; j++) {
        const b = nodes[j];
        if (b.kind === 'line') {
          const line = lines.find((l) => l.id === b.refId)!;
          if (distPointToLine(a.x, a.z, line) <= Math.max(18, a.radius)) uf.union(i, j);
        } else if (j > i && a.radius > 0 && b.radius > 0) {
          if (Math.hypot(a.x - b.x, a.z - b.z) <= Math.min(a.radius, b.radius) * 0.6) uf.union(i, j);
        }
      }
    }
    const lineIdx: number[] = [];
    for (let i = 0; i < nodes.length; i++) if (nodes[i].kind === 'line') lineIdx.push(i);
    for (let x = 0; x < lineIdx.length; x++) {
      const la = lines.find((l) => l.id === nodes[lineIdx[x]].refId)!;
      for (let y = x + 1; y < lineIdx.length; y++) {
        const lb = lines.find((l) => l.id === nodes[lineIdx[y]].refId)!;
        let touch = false;
        for (const p of [la.points[0], la.points[la.points.length - 1]]) {
          if (distPointToLine(p.x, p.z, lb) <= 12) { touch = true; break; }
        }
        // Symmetric T-junction: a short service branch may terminate on the middle of a
        // long trunk whose own endpoints are far away from the branch.
        if (!touch) {
          for (const p of [lb.points[0], lb.points[lb.points.length - 1]]) {
            if (distPointToLine(p.x, p.z, la) <= 12) { touch = true; break; }
          }
        }
        if (touch) uf.union(lineIdx[x], lineIdx[y]);
      }
    }
    this.waterNodes = nodes;
    this.waterAdj = nodes.map((_, i) => [{ to: uf.find(i), dist: 0 }]);
  }

  private consumerPowerComponent(b: BuildingInstance): number {
    // Check facilities first, then lines (both mapped to UF root).
    for (let i = 0; i < this.powerNodes.length; i++) {
      const n = this.powerNodes[i];
      if (n.kind === 'facility' && n.building && isOperational(n.building)) {
        if (n.refId === b.id) return this.powerAdj[i][0].to;
        const d2 = (n.x - b.x) ** 2 + (n.z - b.z) ** 2;
        if (d2 <= n.radius * n.radius) return this.powerAdj[i][0].to;
      }
    }
    return -1;
  }

  private _powerLines: InfraLine[] = [];
  private _powerRoots = new Map<Id, number>();

  private consumerPowerWithLines(b: BuildingInstance): number {
    const direct = this.consumerPowerComponent(b);
    if (direct >= 0) return direct;
    for (const l of this._powerLines) {
      if (distPointToLine(b.x, b.z, l) <= 16) return this._powerRoots.get(l.id) ?? -1;
    }
    return -1;
  }

  private solvePower(all: BuildingInstance[], env: UtilityEnvironment): void {
    const roots = new Map<number, { supply: number; demand: number; used: number; fuelCents: number; green: number; cap: number; fossilKw: number; fuelCentsKw: number }>();
    const getRoot = (r: number) => {
      let c = roots.get(r);
      if (!c) {
        c = { supply: 0, demand: 0, used: 0, fuelCents: 0, green: 0, cap: 0, fossilKw: 0, fuelCentsKw: 0 };
        roots.set(r, c);
      }
      return c;
    };

    // Generator output.
    for (let i = 0; i < this.powerNodes.length; i++) {
      const n = this.powerNodes[i];
      if (n.kind !== 'facility' || !n.building) continue;
      const b = n.building;
      const def = getBuildingDef(b.defId);
      if (def.powerKw <= 0 || !isOperational(b)) continue;
      const root = getRoot(this.powerAdj[i][0].to);
      const eff = clamp(b.condition / 100, 0.25, 1) * (b.status === 'damaged' ? 0.55 : 1);
      const budget = clamp((env.budgetFor?.(b, 'power') ?? env.serviceBudgets.power) / 100, 0, 1.5);
      let avail = def.powerKw * eff;
      root.cap += def.powerKw;
      if (def.powerSource === 'wind') {
        avail *= (0.28 + 0.72 * env.wind01) * Math.min(1.08, budget);
        root.green += avail;
      } else if (def.powerSource === 'solar') {
        avail *= env.daylight01 * (1 - 0.68 * env.cloud01) * Math.min(1.08, budget);
        root.green += avail;
      } else if (def.powerSource === 'waste') {
        // Needs municipal waste burn (50 kg per MWh); falls back to 35% output without local stock.
        const burnCapKg = def.powerKw * 0.1 * 0.05; // per tick (0.1h)
        const hasWaste = b.wasteKg >= burnCapKg * 0.35;
        avail *= (hasWaste ? 1 : 0.35) * budget;
        root.green += avail * 0.5;
        root.fossilKw += avail * 0.5;
        root.fuelCentsKw += avail * 0.5 * def.fuelCostPerMwh * 100;
      } else {
        avail *= budget;
        root.fossilKw += avail;
        root.fuelCentsKw += avail * def.fuelCostPerMwh * 100;
      }
      root.supply += avail;
    }

    const consumers: Array<{ b: BuildingInstance; def: BuildingDef; root: number; need: number; prio: number }> = [];
    let totalDemand = 0;
    let consumerCount = 0;
    for (const b of all) {
      const def = getBuildingDef(b.defId);
      if (def.powerKw >= 0 || b.status === 'rubble' || b.status === 'abandoned') {
        if (def.powerKw >= -1) { b.powerRatio = 1; b.powered = true; }
        continue;
      }
      consumerCount++;
      const act = activityFactor(b);
      const need = -def.powerKw * (b.growable ? levelCapacityMult(b.level) * act : act);
      totalDemand += need;
      const direct = this.consumerPowerWithLines(b);
      const prio = def.category === 'health' || def.category === 'water' || def.category === 'fire' || def.category === 'police' ? 0 : def.category === 'education' ? 1 : 2;
      consumers.push({ b, def, root: direct, need, prio });
      if (direct >= 0) getRoot(direct).demand += need;
    }

    // Sort allocation deterministically: priority tier, then building ID.
    consumers.sort((a, b) => a.prio - b.prio || a.b.id - b.b.id);
    let totalUsed = 0;
    let fuelCents = 0;
    let greenUsed = 0;
    let poweredCount = 0;
    let brownouts = 0;
    for (const c of consumers) {
      let ratio = 0;
      if (c.root >= 0) {
        const r = getRoot(c.root);
        const remaining = Math.max(0, r.supply - r.used);
        if (remaining > 0) {
          const alloc = Math.min(c.need, remaining);
          ratio = c.need > 0 ? alloc / c.need : 1;
          r.used += alloc;
        }
      }
      c.b.powerRatio = clamp01(ratio);
      c.b.powered = c.b.powerRatio >= 0.82;
      if (c.b.powered) poweredCount++;
      else if (c.b.powerRatio > 0.08) brownouts++;
      totalUsed += c.need * c.b.powerRatio;
    }

    // Fuel & green share accounting based on actual energy served per component.
    const hoursPerTick = 24 / TICKS_PER_DAY; // 0.1 h
    for (const r of roots.values()) {
      if (r.supply <= 0 || r.used <= 0) continue;
      const renewFrac = clamp01(r.green / r.supply);
      const fossilKw = Math.max(0, r.used * (1 - renewFrac));
      greenUsed += r.used * renewFrac;
      // Exact catalog fuel cost ($/MWh -> cents/MWh) weighted by each fossil generator's output share.
      const mwh = (fossilKw * hoursPerTick) / 1000;
      const centsPerMwh = r.fossilKw > 0 ? r.fuelCentsKw / r.fossilKw : 0;
      r.fuelCents = mwh * centsPerMwh;
      fuelCents += r.fuelCents;
    }

    // Self-generating facilities report powered status for coverage logic.
    for (const n of this.powerNodes) {
      if (n.kind === 'facility' && n.building) {
        const def = getBuildingDef(n.building.defId);
        if (def.powerKw > 0) {
          n.building.powered = isOperational(n.building);
          n.building.powerRatio = n.building.powered ? 1 : 0;
        }
      }
    }

    this.totals.powerCapacityKw = Array.from(roots.values()).reduce((s, r) => s + r.cap, 0);
    this.totals.powerProducedKw = Array.from(roots.values()).reduce((s, r) => s + r.supply, 0);
    this.totals.powerDemandKw = totalDemand;
    this.totals.powerUsedKw = totalUsed;
    this.totals.greenPowerKw = greenUsed;
    this.totals.powerFuelCentsPerTick = env.mode.freeUpkeep ? 0 : fuelCents;
    this.totals.consumerBuildings = consumerCount;
    this.totals.poweredBuildings = poweredCount;
    this.totals.brownoutBuildings = brownouts;
  }

  private solveWater(all: BuildingInstance[], env: UtilityEnvironment): void {
    interface WRoot { prod: number; cap: number; demand: number; used: number; storage: number; storageCap: number; sewCap: number; sewLoad: number; sewTreated: number; treatsClean: boolean; }
    const roots = new Map<number, WRoot>();
    const getRoot = (r: number) => {
      let c = roots.get(r);
      if (!c) {
        c = { prod: 0, cap: 0, demand: 0, used: 0, storage: 0, storageCap: 0, sewCap: 0, sewLoad: 0, sewTreated: 0, treatsClean: false };
        roots.set(r, c);
      }
      return c;
    };

    let totalStored = 0;
    let totalStorageCap = 0;
    for (const i of this.waterStored.keys()) {
      if (!this.waterNodes.some((n) => n.refId === i)) this.waterStored.delete(i);
    }
    for (let i = 0; i < this.waterNodes.length; i++) {
      const n = this.waterNodes[i];
      if (n.kind !== 'facility' || !n.building) continue;
      const b = n.building;
      const def = getBuildingDef(b.defId);
      if (!isOperational(b)) continue;
      const r = getRoot(this.waterAdj[i][0].to);
      const budget = clamp((env.budgetFor?.(b, 'water') ?? env.serviceBudgets.water) / 100, 0, 1.5);
      const eff = facilityEfficiency(b, true) * budget;
      if (def.waterM3Day > 0) {
        r.cap += def.waterM3Day;
        r.prod += def.waterM3Day * eff;
      }
      if (def.waterStorage > 0) {
        const cur = clamp(this.waterStored.get(b.id) ?? def.waterStorage * 0.5, 0, def.waterStorage);
        this.waterStored.set(b.id, cur);
        r.storage += cur;
        r.storageCap += def.waterStorage;
        totalStored += cur;
        totalStorageCap += def.waterStorage;
      }
      if (def.sewageM3Day > 0) {
        r.sewCap += def.sewageM3Day * eff;
        if (def.treatsSewage) r.treatsClean = true;
      }
    }

    interface WCons { b: BuildingInstance; root: number; need: number; sew: number; prio: number; }
    const cons: WCons[] = [];
    let wDemand = 0;
    let sLoad = 0;
    for (const b of all) {
      const def = getBuildingDef(b.defId);
      const needW = def.waterM3Day < 0 ? -def.waterM3Day * (b.growable ? levelCapacityMult(b.level) : 1) * activityFactor(b) : 0;
      const needS = def.sewageM3Day < 0 ? -def.sewageM3Day * (b.growable ? levelCapacityMult(b.level) : 1) * activityFactor(b) : 0;
      if (b.status === 'rubble' || b.status === 'abandoned' || (needW <= 0 && needS <= 0)) {
        if (needW <= 0) { b.waterRatio = 1; b.watered = true; }
        if (needS <= 0) b.sewaged = true;
        continue;
      }
      const root = this.waterComponentWithPipes(b);
      const prio = def.category === 'health' || def.category === 'fire' ? 0 : def.category === 'power' || def.category === 'education' ? 1 : 2;
      cons.push({ b, root, need: needW, sew: needS, prio });
      wDemand += needW;
      sLoad += needS;
      if (root >= 0) {
        const r = getRoot(root);
        r.demand += needW;
        r.sewLoad += needS;
      }
    }

    cons.sort((a, b) => a.prio - b.prio || a.b.id - b.b.id);
    const tickDays = 1 / TICKS_PER_DAY;
    for (const c of cons) {
      let wRatio = 0;
      if (c.root >= 0) {
        const r = getRoot(c.root);
        const avail = Math.max(0, r.prod - r.used) + (r.storage > 0 ? r.storage / tickDays : 0);
        if (avail > 0 && c.need > 0) {
          const alloc = Math.min(c.need, avail);
          wRatio = alloc / c.need;
          const fromNet = Math.min(alloc, Math.max(0, r.prod - r.used));
          r.used += fromNet;
          const fromStore = alloc - fromNet;
          if (fromStore > 0) r.storage = Math.max(0, r.storage - fromStore * tickDays);
        } else if (c.need <= 0) {
          wRatio = 1;
        }
      }
      c.b.waterRatio = clamp01(wRatio);
      c.b.watered = c.need <= 0 || c.b.waterRatio >= 0.8;

      let sOk = false;
      if (c.sew <= 0) sOk = true;
      else if (c.root >= 0) {
        const r = getRoot(c.root);
        const rem = Math.max(0, r.sewCap - r.sewTreated);
        if (rem >= c.sew * 0.85) {
          r.sewTreated += c.sew;
          sOk = true;
        } else if (rem > 0) {
          r.sewTreated += rem;
          sOk = rem / c.sew >= 0.6;
        }
      }
      c.b.sewaged = sOk;
    }

    // Recharge storage with surplus production & persist per-tower levels.
    for (let i = 0; i < this.waterNodes.length; i++) {
      const n = this.waterNodes[i];
      if (n.kind !== 'facility' || !n.building) continue;
      const def = getBuildingDef(n.building.defId);
      if (def.waterStorage <= 0) continue;
      const r = roots.get(this.waterAdj[i][0].to);
      if (!r || r.storageCap <= 0) continue;
      const surplusM3 = Math.max(0, r.prod - r.used) * tickDays;
      const targetTotal = clamp(r.storage + surplusM3, 0, r.storageCap);
      // Share component storage proportionally across its towers.
      const share = def.waterStorage / r.storageCap;
      this.waterStored.set(n.building.id, clamp(targetTotal * share, 0, def.waterStorage));
      r.storage = targetTotal;
    }

    let sCapTotal = 0;
    let sTreatedTotal = 0;
    let cleanTreated = 0;
    let wProdTotal = 0;
    let wCapTotal = 0;
    let storedNow = 0;
    for (const r of roots.values()) {
      wCapTotal += r.cap;
      wProdTotal += r.prod;
      sCapTotal += r.sewCap;
      sTreatedTotal += Math.min(r.sewLoad, r.sewTreated);
      if (r.treatsClean) cleanTreated += Math.min(r.sewLoad, r.sewTreated);
    }
    for (const v of this.waterStored.values()) storedNow += v;

    this.totals.waterCapacityM3Day = wCapTotal;
    this.totals.waterProducedM3Day = wProdTotal;
    this.totals.waterDemandM3Day = wDemand;
    this.totals.waterUsedM3Day = cons.reduce((s, c) => s + c.need * c.b.waterRatio, 0);
    this.totals.waterStoredM3 = storedNow;
    this.totals.waterStorageCapM3 = totalStorageCap;
    this.totals.sewageLoadM3Day = sLoad;
    this.totals.sewageCapacityM3Day = sCapTotal;
    this.totals.sewageTreatedM3Day = cleanTreated;
    this.totals.sewageUntreatedM3Day = Math.max(0, sLoad - sTreatedTotal);
    let wCount = 0;
    let wOk = 0;
    let sCount = 0;
    let sOk = 0;
    for (const c of cons) {
      if (c.need > 0) { wCount++; if (c.b.watered) wOk++; }
      if (c.sew > 0) { sCount++; if (c.b.sewaged) sOk++; }
    }
    this.totals.wateredBuildings = wOk;
    this.totals.sewagedBuildings = sOk;
  }

  /** Pipe geometries registered each solveNetworks call for consumer corridor attachment. */
  private _pipes: InfraLine[] = [];
  private _pipeRoots = new Map<Id, number>();
  registerPipes(lines: InfraLine[]): void {
    this._pipes = lines;
    this._pipeRoots.clear();
    for (let i = 0; i < this.waterNodes.length; i++) {
      const n = this.waterNodes[i];
      if (n.kind === 'line') this._pipeRoots.set(n.refId, this.waterAdj[i][0].to);
    }
  }

  private waterComponentWithPipes(b: BuildingInstance): number {
    for (let i = 0; i < this.waterNodes.length; i++) {
      const n = this.waterNodes[i];
      if (n.kind === 'facility' && n.building && isOperational(n.building)) {
        if (n.refId === b.id) return this.waterAdj[i][0].to;
        if (n.radius > 0 && (n.x - b.x) ** 2 + (n.z - b.z) ** 2 <= n.radius * n.radius) return this.waterAdj[i][0].to;
      }
    }
    for (const l of this._pipes) {
      if (distPointToLine(b.x, b.z, l) <= 15) return this._pipeRoots.get(l.id) ?? -1;
    }
    return -1;
  }

  /** Per-tick waste generation & facility processing (exact kg & cents accrued by caller). */
  stepWaste(buildings: BuildingManager, budgets: Record<ServiceDepartment, number>, freeUpkeep: boolean, budgetFor?: (b: BuildingInstance, dept: ServiceDepartment) => number): { generatedKg: number; processedKg: number; recyclingCents: number } {
    const tickDays = 1 / TICKS_PER_DAY;
    let generated = 0;
    let processed = 0;
    let revenue = 0;
    let storedKg = 0;
    let capKg = 0;
    const all = Array.from(buildings.buildings.values()).sort((a, b) => a.id - b.id);
    for (const b of all) {
      const def = getBuildingDef(b.defId);
      if (b.status === 'rubble' || b.status === 'abandoned') continue;
      if (def.garbageKgDay > 0) {
        const m = b.growable ? levelCapacityMult(b.level) : 1;
        const kg = def.garbageKgDay * m * activityFactor(b) * tickDays;
        b.wasteKg += kg;
        generated += kg;
      }
      if (def.wasteStoreTonnes > 0) {
        const cap = def.wasteStoreTonnes * 1000;
        b.wasteKg = clamp(b.wasteKg, 0, cap);
        storedKg += b.wasteKg;
        capKg += cap;
      } else {
        // Buildings buffer up to 14 days of uncollected refuse before severe penalties.
        const localCap = Math.max(250, def.garbageKgDay * 14 * levelCapacityMult(b.level));
        b.wasteKg = clamp(b.wasteKg, 0, localCap);
      }
      if (def.wasteProcessKgDay > 0 && isOperational(b)) {
        const budget = clamp((budgetFor?.(b, 'waste') ?? budgets.waste) / 100, 0, 1.5);
        const eff = facilityEfficiency(b, true) * budget;
        const amt = Math.min(b.wasteKg, def.wasteProcessKgDay * eff * tickDays);
        if (amt > 0) {
          b.wasteKg -= amt;
          processed += amt;
          if (def.service === 'recycling' && def.powerSource !== 'waste') {
            // Recovered materials sold at $42/tonne.
            revenue += (amt / 1000) * 4200;
          }
        }
      }
    }
    this.totals.wasteGeneratedKgDay = generated * TICKS_PER_DAY;
    this.totals.wasteProcessedKgDay = processed * TICKS_PER_DAY;
    this.totals.wasteStoredTonnes = storedKg / 1000;
    this.totals.wasteCapacityTonnes = capKg / 1000;
    this.totals.recyclingCentsPerTick = freeUpkeep ? revenue : revenue;
    return { generatedKg: generated, processedKg: processed, recyclingCents: revenue };
  }

  /** Time-sliced service, telecom & crime coverage (1/5th of buildings per call). */
  updateServiceCoverageSlice(buildings: BuildingManager, budgets: Record<ServiceDepartment, number>, night01: number, unemployment: number, budgetFor?: (b: BuildingInstance, dept: ServiceDepartment) => number): void {
    const all = Array.from(buildings.buildings.values()).sort((a, b) => a.id - b.id);
    if (all.length === 0) return;

    interface Provider { id: Id; x: number; z: number; r: number; weight: number; kind: 'edu' | 'health' | 'police' | 'fire' | 'park' | 'transit' | 'internet'; }
    const providers: Provider[] = [];
    let telecomCap = 0;
    for (const b of all) {
      if (!isOperational(b)) continue;
      const def = getBuildingDef(b.defId);
      const dept = def.department;
      const bud = dept ? clamp((budgetFor?.(b, dept) ?? budgets[dept]) / 100, 0, 1.5) : 1;
      const eff = facilityEfficiency(b, def.powerKw < -4) * Math.min(1.25, bud);
      if (eff <= 0.05 || def.radius <= 0) continue;
      const r = def.radius * Math.sqrt(Math.min(1.15, eff));
      const capW = clamp(def.serviceCapacity > 0 ? Math.min(1.15, def.serviceCapacity / Math.max(80, def.serviceCapacity * 0.7)) * eff : eff, 0, 1.2);
      switch (def.service) {
        case 'school': providers.push({ id: b.id, x: b.x, z: b.z, r, weight: capW, kind: 'edu' }); break;
        case 'health': providers.push({ id: b.id, x: b.x, z: b.z, r, weight: capW, kind: 'health' }); break;
        case 'police': providers.push({ id: b.id, x: b.x, z: b.z, r, weight: capW, kind: 'police' }); break;
        case 'fire':
        case 'shelter': providers.push({ id: b.id, x: b.x, z: b.z, r, weight: capW, kind: 'fire' }); break;
        case 'park':
        case 'landmark': providers.push({ id: b.id, x: b.x, z: b.z, r, weight: capW, kind: 'park' }); break;
        case 'transit': providers.push({ id: b.id, x: b.x, z: b.z, r: Math.max(r, 140), weight: capW, kind: 'transit' }); break;
        case 'parking': providers.push({ id: b.id, x: b.x, z: b.z, r, weight: capW * 0.5, kind: 'transit' }); break;
        case 'telecom':
          telecomCap += def.serviceCapacity * eff;
          providers.push({ id: b.id, x: b.x, z: b.z, r, weight: eff, kind: 'internet' });
          break;
        default: break;
      }
      if (def.transitModes.length > 0 && def.category === 'transport' && def.radius <= 0) {
        providers.push({ id: b.id, x: b.x, z: b.z, r: 130, weight: eff, kind: 'transit' });
      }
    }
    this.totals.telecomCapacity = telecomCap;

    const start = this.coverageCursor;
    const count = Math.max(1, Math.ceil(all.length / 5));
    const end = Math.min(all.length, start + count);
    for (let i = start; i < end; i++) {
      const b = all[i];
      let edu = 0, hea = 0, pol = 0, fir = 0, par = 0, tra = 0, net = 0;
      for (let k = 0; k < providers.length; k++) {
        const p = providers[k];
        if (p.id === b.id) continue;
        // Approximate road travel distance (1.22x Euclidean) for service falloff.
        const d = Math.hypot(p.x - b.x, p.z - b.z) * 1.22;
        if (d >= p.r) continue;
        const fall = (1 - d / p.r) * p.weight;
        switch (p.kind) {
          case 'edu': edu += fall; break;
          case 'health': hea += fall; break;
          case 'police': pol += fall; break;
          case 'fire': fir += fall; break;
          case 'park': par += fall; break;
          case 'transit': tra += fall; break;
          case 'internet': net = Math.max(net, fall); break;
        }
      }
      b.eduCoverage = clamp01(edu);
      b.healthCoverage = clamp01(hea);
      b.policeCoverage = clamp01(pol);
      b.fireCoverage = clamp01(fir);
      b.parkCoverage = clamp01(par);
      b.transitCoverage = clamp01(tra);
      b.internet = clamp01(net * (telecomCap > 0 ? 1 : 0));
      const def = getBuildingDef(b.defId);
      const wasteRatio = def.garbageKgDay > 0 ? clamp01(b.wasteKg / Math.max(100, def.garbageKgDay * 7)) : 0;
      b.crime = clamp01(0.06 + unemployment * 0.4 + night01 * 0.08 + wasteRatio * 0.12 - b.policeCoverage * 0.38 - b.eduCoverage * 0.12 + (b.internet > 0.5 ? -0.02 : 0));
    }
    this.coverageCursor = end >= all.length ? 0 : end;
    if (this.coverageCursor === 0) {
      let n = 0, net = 0, edu = 0, hea = 0, pol = 0, fir = 0, par = 0;
      for (const b of all) {
        if (b.status === 'rubble') continue;
        n++;
        net += b.internet;
        edu += b.eduCoverage;
        hea += b.healthCoverage;
        pol += b.policeCoverage;
        fir += b.fireCoverage;
        par += b.parkCoverage;
      }
      const d = Math.max(1, n);
      this.totals.avgInternet = net / d;
      this.totals.avgEducation = edu / d;
      this.totals.avgHealth = hea / d;
      this.totals.avgPolice = pol / d;
      this.totals.avgFire = fir / d;
      this.totals.avgParks = par / d;
    }
  }

  serialize(): unknown {
    return { waterStored: Array.from(this.waterStored.entries()).sort((a, b) => a[0] - b[0]), totals: this.totals, coverageCursor: this.coverageCursor };
  }

  deserialize(raw: any): void {
    this.waterStored.clear();
    for (const [k, v] of raw?.waterStored ?? []) this.waterStored.set(Number(k), Number(v));
    if (raw?.totals) Object.assign(this.totals, raw.totals);
    this.coverageCursor = raw?.coverageCursor ?? 0;
    this.netVersionKey = '';
  }
}
