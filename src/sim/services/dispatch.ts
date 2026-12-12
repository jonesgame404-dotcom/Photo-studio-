import type { Id, ServiceDepartment, VehicleKind } from '../core/types';
import { clamp } from '../core/math';
import { getBuildingDef } from '../config/catalog';
import { isOperational } from '../utilities/network';
import type { BuildingInstance, BuildingManager } from '../buildings/manager';
import type { RoadGraph } from '../roads/graph';
import type { MobilityRouter } from '../world/routing';
import type { DisasterSystem, EmergencyHost } from '../disasters/system';
import type { PopulationSystem } from '../citizens/population';

export type ServiceTaskKind = 'fire' | 'health' | 'police' | 'waste' | 'recycling' | 'hearse' | 'maintenance' | 'repair';
export type ServicePhase = 'outbound' | 'working' | 'returning';

export interface ServiceTask {
  id: Id;
  kind: ServiceTaskKind;
  phase: ServicePhase;
  facilityId: Id;
  vehicleId: Id;
  targetBuildingId: Id;
  targetEdgeId: Id;
  disasterId: Id;
  x: number;
  z: number;
  worldS: number;
  dir: 0 | 1;
  dwellTicks: number;
  createdTick: number;
  loadKg: number;
  stopsVisited: Id[];
}

export interface DeathRecord {
  buildingId: Id;
  count: number;
  tick: number;
}

export interface ServiceHostDeps {
  buildings: BuildingManager;
  roads: RoadGraph;
  router: MobilityRouter;
  disasters: DisasterSystem;
  population: PopulationSystem;
  alloc: () => Id;
  budgetFor?: (b: BuildingInstance, dept: ServiceDepartment) => number;
}

const TRUCK_CAPACITY_KG = 9000;
const RECYCLING_CAPACITY_KG = 7500;

export class ServiceDispatcher implements EmergencyHost {
  readonly tasks = new Map<Id, ServiceTask>();
  readonly byVehicle = new Map<Id, Id>();
  readonly deaths: DeathRecord[] = [];
  private nextScanTick = 0;
  private assignedBuildings = new Map<Id, Id>(); // target building -> task id (for waste/health/hearse/police/repair)
  readonly stats = {
    dispatched: 0,
    completed: 0,
    failed: 0,
    wasteCollectedKg: 0,
    recyclingCollectedKg: 0,
    firesResponded: 0,
    patientsTreated: 0,
    bodiesCollected: 0,
    repairsCompleted: 0,
    roadCleared: 0,
  };

  constructor(private deps: ServiceHostDeps) {}

  recordDeath(buildingId: Id, tick: number): void {
    if (!buildingId || !this.deps.buildings.buildings.has(buildingId)) return;
    const existing = this.deaths.find((d) => d.buildingId === buildingId);
    if (existing) { existing.count++; existing.tick = tick; }
    else this.deaths.push({ buildingId, count: 1, tick });
  }

  dispatchEmergency(
    kind: 'fire' | 'health' | 'police' | 'maintenance',
    target: { buildingId?: Id; edgeId?: Id; x: number; z: number; s?: number; dir?: 0 | 1 },
    disasterId: Id,
  ): Id | null {
    // Avoid duplicate in-flight responders for the same incident unless major fire.
    for (const t of this.tasks.values()) {
      if (t.disasterId === disasterId && t.phase !== 'returning') return t.vehicleId || null;
    }
    const taskKind: ServiceTaskKind = kind === 'fire' ? 'fire' : kind === 'health' ? 'health' : kind === 'police' ? 'police' : 'maintenance';
    const fleet = this.findFacility(taskKind, target.x, target.z);
    if (!fleet) return null;
    const tid = this.deps.alloc();
    const task: ServiceTask = {
      id: tid,
      kind: taskKind,
      phase: 'outbound',
      facilityId: fleet.id,
      vehicleId: 0,
      targetBuildingId: target.buildingId ?? 0,
      targetEdgeId: target.edgeId ?? 0,
      disasterId,
      x: target.x,
      z: target.z,
      worldS: target.s ?? 0,
      dir: target.dir ?? 0,
      dwellTicks: 0,
      createdTick: this.lastTick,
      loadKg: 0,
      stopsVisited: [],
    };
    this.tasks.set(tid, task);
    const vKind = fleetKindFor(task.kind);
    const to = this.targetCurb(task);
    if (!to) { this.tasks.delete(tid); return null; }
    const ok = this.deps.router.request({
      kind: vKind,
      from: { edgeId: fleet.accessEdgeId, worldS: fleet.accessS, side: fleet.accessSide || -1 },
      to,
      homeBuildingId: fleet.id,
      destBuildingId: task.targetBuildingId,
      serviceTaskId: tid,
      priority: 0,
      onSpawned: (vid) => {
        task.vehicleId = vid;
        this.byVehicle.set(vid, tid);
        this.stats.dispatched++;
        if (task.kind === 'fire') this.stats.firesResponded++;
      },
      onFailed: () => {
        this.tasks.delete(tid);
        this.stats.failed++;
      },
    }, this.lastTick);
    if (!ok && task.vehicleId === 0) return null;
    return task.vehicleId || null;
  }

  private lastTick = 0;

  step(tick: number, serviceBudgets: Record<string, number>): void {
    this.lastTick = tick;
    if (tick < this.nextScanTick) return;
    this.nextScanTick = tick + 8;
    const { buildings } = this.deps;

    // Count active fleet per facility.
    const busyByFacility = new Map<Id, number>();
    for (const t of this.tasks.values()) {
      busyByFacility.set(t.facilityId, (busyByFacility.get(t.facilityId) ?? 0) + 1);
    }

    // Build prioritized routine work list.
    const candidates: Array<{ kind: ServiceTaskKind; b?: BuildingInstance; edgeId?: Id; s?: number; dir?: 0 | 1; x: number; z: number; urgency: number }> = [];
    const wasteFacilities: BuildingInstance[] = [];
    for (const f of buildings.buildings.values()) {
      const def = getBuildingDef(f.defId);
      if (!def.fleetKind || def.fleetSize <= 0) continue;
      if (!isOperational(f) || (def.powerKw < -4 && !f.powered)) continue;
      if (def.fleetKind === 'garbage_truck' || def.fleetKind === 'recycling_truck') wasteFacilities.push(f);
    }
    if (!wasteFacilities.length) {
      // Still allow emergency facilities to run below.
    }

    for (const b of buildings.buildings.values()) {
      if (b.status === 'rubble' || !b.accessEdgeId || !this.deps.roads.edges.has(b.accessEdgeId)) continue;
      const def = getBuildingDef(b.defId);
      const already = this.assignedBuildings.get(b.id);
      if (already && this.tasks.has(already)) continue;
      this.assignedBuildings.delete(b.id);

      if (b.fire > 5) {
        // Disasters handle primary ignition; ensure a responder even if ignited externally.
        const existingDis = this.deps.disasters.active.find((d) => d.kind === 'fire' && d.buildingId === b.id);
        if (!existingDis) candidates.push({ kind: 'fire', b, x: b.x, z: b.z, urgency: 1000 + b.fire });
      }
      const wasteThreshold = Math.max(120, def.garbageKgDay * 2.2);
      if (def.garbageKgDay > 0 && b.wasteKg >= wasteThreshold && wasteFacilities.length) {
        const ratio = b.wasteKg / wasteThreshold;
        candidates.push({ kind: 'waste', b, x: b.x, z: b.z, urgency: 200 + ratio * 120 });
      }
      if (b.damage >= 22 && b.fire <= 0 && b.status !== 'abandoned') {
        candidates.push({ kind: 'repair', b, x: b.x, z: b.z, urgency: 80 + b.damage * 2 });
      }
      if (b.condition < 55 && b.fire <= 0) {
        candidates.push({ kind: 'maintenance', b, x: b.x, z: b.z, urgency: 60 + (60 - b.condition) * 2 });
      }
      if (def.category === 'health' && b.occupancy === 0) {
        // Healthcare buildings themselves don't generate patients; citizens in homes below do.
      }
    }

    // Sick households & crime hotspots from population stats.
    const pop = this.deps.population;
    const sickByHome = new Map<Id, number>();
    const crimeByHome = new Map<Id, number>();
    for (let i = 0; i < pop.count; i++) {
      if (!pop.active[i]) continue;
      const hid = pop.home[i];
      if (!hid) continue;
      if (pop.health[i] < 56 && pop.currentBuilding[i] === hid) sickByHome.set(hid, (sickByHome.get(hid) ?? 0) + (60 - pop.health[i]));
    }
    for (const [hid, sev] of sickByHome) {
      const b = buildings.buildings.get(hid);
      if (b && !this.assignedBuildings.has(hid)) candidates.push({ kind: 'health', b, x: b.x, z: b.z, urgency: 150 + sev });
    }
    for (const b of buildings.buildings.values()) {
      if (b.crime > 0.45 && b.accessEdgeId && !this.assignedBuildings.has(b.id)) {
        crimeByHome.set(b.id, b.crime);
        candidates.push({ kind: 'police', b, x: b.x, z: b.z, urgency: 90 + b.crime * 160 });
      }
    }
    for (const d of this.deaths) {
      const b = buildings.buildings.get(d.buildingId);
      if (b && !this.assignedBuildings.has(b.id)) candidates.push({ kind: 'hearse', b, x: b.x, z: b.z, urgency: 180 + d.count * 25 });
    }

    candidates.sort((a, b) => b.urgency - a.urgency || (a.b?.id ?? 0) - (b.b?.id ?? 0));

    for (const c of candidates.slice(0, 14)) {
      const fleet = this.findFacility(c.kind, c.x, c.z, busyByFacility, serviceBudgets);
      if (!fleet) continue;
      const def = getBuildingDef(fleet.defId);
      const dept = def.department ?? 'gov';
      const budgetScale = clamp((this.deps.budgetFor?.(fleet, dept) ?? serviceBudgets[dept] ?? 100) / 100, 0, 1.25);
      const maxOut = Math.floor(def.fleetSize * budgetScale);
      const busy = busyByFacility.get(fleet.id) ?? 0;
      if (busy >= maxOut) continue;

      let kind = c.kind;
      if (kind === 'waste' && def.id === 'recycling_center') kind = 'recycling';
      const tid = this.deps.alloc();
      const task: ServiceTask = {
        id: tid, kind, phase: 'outbound', facilityId: fleet.id, vehicleId: 0,
        targetBuildingId: c.b?.id ?? 0, targetEdgeId: c.edgeId ?? 0, disasterId: 0,
        x: c.x, z: c.z, worldS: c.s ?? 0, dir: c.dir ?? 0,
        dwellTicks: 0, createdTick: tick, loadKg: 0, stopsVisited: [],
      };
      const to = this.targetCurb(task);
      if (!to) continue;
      this.tasks.set(tid, task);
      if (c.b) this.assignedBuildings.set(c.b.id, tid);
      const ok = this.deps.router.request({
        kind: fleetKindFor(kind),
        from: { edgeId: fleet.accessEdgeId, worldS: fleet.accessS, side: fleet.accessSide || -1 },
        to,
        homeBuildingId: fleet.id,
        destBuildingId: task.targetBuildingId,
        serviceTaskId: tid,
        priority: kind === 'fire' || kind === 'health' ? 0 : 1,
        onSpawned: (vid) => {
          task.vehicleId = vid;
          this.byVehicle.set(vid, tid);
          this.stats.dispatched++;
          busyByFacility.set(fleet.id, (busyByFacility.get(fleet.id) ?? 0) + 1);
          if (kind === 'fire') this.stats.firesResponded++;
        },
        onFailed: () => {
          this.tasks.delete(tid);
          if (c.b) this.assignedBuildings.delete(c.b.id);
          this.stats.failed++;
        },
      }, tick);
      if (!ok && task.vehicleId === 0) {
        this.tasks.delete(tid);
        if (c.b) this.assignedBuildings.delete(c.b.id);
      }
    }
  }

  /** Advance on-scene work timers after traffic step. */
  stepWorking(tick: number, serviceBudgets: Record<string, number>): void {
    this.lastTick = tick;
    for (const t of Array.from(this.tasks.values())) {
      if (t.phase !== 'working') continue;
      t.dwellTicks--;
      this.applySceneWork(t, tick);
      if (t.dwellTicks > 0) continue;
      if (t.kind === 'waste' || t.kind === 'recycling') {
        // Multi-stop collection: chain up to 4 nearby refuse producers before returning to facility.
        const cap = t.kind === 'recycling' ? RECYCLING_CAPACITY_KG : TRUCK_CAPACITY_KG;
        if (t.loadKg < cap * 0.82 && t.stopsVisited.length < 4) {
          const next = this.nextWasteStop(t);
          if (next) {
            const fleet = this.deps.buildings.buildings.get(t.facilityId);
            if (!fleet) { this.finishTask(t); continue; }
            t.targetBuildingId = next.id;
            t.x = next.x; t.z = next.z;
            t.phase = 'outbound';
            this.assignedBuildings.set(next.id, t.id);
            const ok = this.deps.router.reroute(t.vehicleId, { edgeId: next.accessEdgeId, worldS: next.accessS, side: next.accessSide || -1 }, tick);
            if (ok) continue;
          }
        }
      }
      this.sendHome(t, tick, serviceBudgets);
    }
  }

  onVehicleArrived(vehicleId: Id, tick: number, serviceBudgets: Record<string, number>): boolean {
    const tid = this.byVehicle.get(vehicleId);
    if (!tid) return false;
    const t = this.tasks.get(tid);
    if (!t) { this.byVehicle.delete(vehicleId); return false; }
    if (t.phase === 'outbound') {
      t.phase = 'working';
      t.dwellTicks = t.kind === 'fire' ? 12 : t.kind === 'waste' || t.kind === 'recycling' ? 3 : t.kind === 'health' ? 6 : 5;
      this.applySceneWork(t, tick);
      return true;
    }
    // Returned to facility: unload waste / bodies and release vehicle.
    const fac = this.deps.buildings.buildings.get(t.facilityId);
    if (fac) {
      if ((t.kind === 'waste' || t.kind === 'recycling') && t.loadKg > 0) {
        fac.wasteKg = (fac.wasteKg ?? 0) + t.loadKg;
        this.deps.buildings.markDirty(fac.id);
        if (t.kind === 'recycling') this.stats.recyclingCollectedKg += t.loadKg;
        else this.stats.wasteCollectedKg += t.loadKg;
      }
    }
    this.stats.completed++;
    this.finishTask(t);
    return false; // allow TrafficSimulator to recycle vehicle after onArrive
  }

  onVehicleCancelled(vehicleId: Id, reason: string): void {
    const tid = this.byVehicle.get(vehicleId);
    if (!tid) return;
    const t = this.tasks.get(tid);
    if (!t) { this.byVehicle.delete(vehicleId); return; }
    if (t.kind === 'waste' || t.kind === 'recycling') {
      // Partial load still returns to facility storage if reachable later; otherwise counts as uncollected loss avoided by keeping at facility.
      const fac = this.deps.buildings.buildings.get(t.facilityId);
      if (fac && t.loadKg > 0) fac.wasteKg = (fac.wasteKg ?? 0) + t.loadKg * 0.8;
    }
    void reason;
    this.stats.failed++;
    this.finishTask(t);
  }

  private applySceneWork(t: ServiceTask, tick: number): void {
    const { buildings, disasters, population } = this.deps;
    if (t.disasterId) {
      const done = disasters.applyResponderWork(t.disasterId, tick, buildings, this.deps.roads, 1);
      if (done) {
        t.dwellTicks = 0;
        if (t.kind === 'maintenance' || t.kind === 'police' || t.kind === 'health') this.stats.roadCleared++;
      }
      return;
    }
    const b = buildings.buildings.get(t.targetBuildingId);
    if (!b) { t.dwellTicks = 0; return; }
    switch (t.kind) {
      case 'fire':
        b.fire = Math.max(0, b.fire - 18);
        if (b.fire <= 0.5) { b.fire = 0; t.dwellTicks = 0; this.deps.disasters.totalExtinguished++; }
        buildings.markDirty(b.id);
        break;
      case 'waste':
      case 'recycling': {
        const cap = t.kind === 'recycling' ? RECYCLING_CAPACITY_KG : TRUCK_CAPACITY_KG;
        const take = Math.min(b.wasteKg, cap - t.loadKg);
        b.wasteKg -= take;
        t.loadKg += take;
        b.lastCollectedTick = tick;
        if (!t.stopsVisited.includes(b.id)) t.stopsVisited.push(b.id);
        buildings.markDirty(b.id);
        break;
      }
      case 'health': {
        let treated = false;
        for (let i = 0; i < population.count; i++) {
          if (!population.active[i] || population.home[i] !== b.id) continue;
          if (population.health[i] < 68) {
            population.health[i] = clamp(population.health[i] + 14, 0, 96);
            population.needHealth[i] = 0;
            treated = true;
          }
        }
        if (treated && t.dwellTicks <= 1) this.stats.patientsTreated++;
        break;
      }
      case 'police':
        b.crime = Math.max(0, b.crime - 0.18);
        b.happiness = clamp(b.happiness + 0.8, 0, 100);
        break;
      case 'hearse': {
        const idx = this.deaths.findIndex((d) => d.buildingId === b.id);
        if (idx >= 0) {
          this.stats.bodiesCollected += this.deaths[idx].count;
          this.deaths.splice(idx, 1);
        }
        t.dwellTicks = 0;
        break;
      }
      case 'repair':
        buildings.repairBuilding(b.id, 9);
        if (b.damage < 5 && t.dwellTicks <= 1) this.stats.repairsCompleted++;
        break;
      case 'maintenance':
        b.condition = clamp(b.condition + 8, 0, 100);
        buildings.markDirty(b.id);
        break;
    }
  }

  private sendHome(t: ServiceTask, tick: number, _budgets: Record<string, number>): void {
    const fleet = this.deps.buildings.buildings.get(t.facilityId);
    if (!fleet || !this.deps.roads.edges.has(fleet.accessEdgeId)) {
      this.finishTask(t);
      return;
    }
    if (t.targetBuildingId) this.assignedBuildings.delete(t.targetBuildingId);
    t.phase = 'returning';
    t.targetBuildingId = t.facilityId;
    const v = this.deps.router.reroute(t.vehicleId, { edgeId: fleet.accessEdgeId, worldS: fleet.accessS, side: fleet.accessSide || -1 }, tick);
    if (!v) {
      // Still deliver collected load to facility (vehicle is already back at curb or edge missing).
      if (t.loadKg > 0) fleet.wasteKg = (fleet.wasteKg ?? 0) + t.loadKg;
      this.finishTask(t);
    }
  }

  private finishTask(t: ServiceTask): void {
    this.tasks.delete(t.id);
    if (t.vehicleId) this.byVehicle.delete(t.vehicleId);
    for (const bid of t.stopsVisited) {
      if (this.assignedBuildings.get(bid) === t.id) this.assignedBuildings.delete(bid);
    }
    if (this.assignedBuildings.get(t.targetBuildingId) === t.id) this.assignedBuildings.delete(t.targetBuildingId);
  }

  private nextWasteStop(t: ServiceTask): BuildingInstance | null {
    let best: BuildingInstance | null = null;
    let bestScore = -Infinity;
    for (const b of this.deps.buildings.queryAabb(t.x - 110, t.z - 110, t.x + 110, t.z + 110)) {
      const def = getBuildingDef(b.defId);
      const threshold = Math.max(100, def.garbageKgDay * 1.6);
      if (def.garbageKgDay <= 0 || b.wasteKg < threshold || !b.accessEdgeId) continue;
      if (t.stopsVisited.includes(b.id)) continue;
      const asg = this.assignedBuildings.get(b.id);
      if (asg && asg !== t.id && this.tasks.has(asg)) continue;
      const d = Math.hypot(b.x - t.x, b.z - t.z);
      const score = b.wasteKg / threshold - d / 90;
      if (score > bestScore) { bestScore = score; best = b; }
    }
    return best;
  }

  private targetCurb(t: ServiceTask): { edgeId: Id; worldS: number; side: 1 | -1 } | null {
    if (t.targetBuildingId) {
      const b = this.deps.buildings.buildings.get(t.targetBuildingId);
      if (b && b.accessEdgeId && this.deps.roads.edges.has(b.accessEdgeId)) {
        return { edgeId: b.accessEdgeId, worldS: b.accessS, side: b.accessSide || -1 };
      }
    }
    if (t.targetEdgeId && this.deps.roads.edges.has(t.targetEdgeId)) {
      const e = this.deps.roads.edges.get(t.targetEdgeId)!;
      return { edgeId: e.id, worldS: clamp(t.worldS, 0, e.length), side: t.dir === 0 ? -1 : 1 };
    }
    return null;
  }

  private findFacility(
    kind: ServiceTaskKind,
    x: number,
    z: number,
    busy?: Map<Id, number>,
    budgets?: Record<string, number>,
  ): BuildingInstance | null {
    const wantFleet = fleetKindFor(kind);
    const altFleet: VehicleKind | null =
      kind === 'waste' ? 'recycling_truck'
      : kind === 'recycling' ? 'garbage_truck'
      : kind === 'repair' ? 'maintenance'
      : kind === 'hearse' ? 'ambulance' // hospital/clinic morgue fallback when no cemetery exists
      : null;
    let best: BuildingInstance | null = null;
    let bestScore = Infinity;
    for (const f of this.deps.buildings.buildings.values()) {
      const def = getBuildingDef(f.defId);
      if (def.fleetKind !== wantFleet && def.fleetKind !== altFleet) continue;
      if (def.fleetKind === 'recycling_truck' && kind === 'recycling') { /* exact */ }
      if (kind === 'recycling' && def.fleetKind !== 'recycling_truck') continue;
      if (!isOperational(f) || !f.accessEdgeId || !this.deps.roads.edges.has(f.accessEdgeId)) continue;
      if (def.powerKw < -4 && !f.powered) continue;
      if (kind === 'waste' && def.wasteStoreTonnes > 0 && (f.wasteKg ?? 0) / 1000 >= def.wasteStoreTonnes * 0.98) continue;
      if (busy && budgets) {
        const bud = clamp((this.deps.budgetFor?.(f, def.department ?? 'gov') ?? budgets[def.department ?? 'gov'] ?? 100) / 100, 0, 1.25);
        if (bud <= 0.01) continue;
        const maxOut = Math.max(1, Math.floor(def.fleetSize * bud));
        if ((busy.get(f.id) ?? 0) >= maxOut) continue;
      }
      const d = Math.hypot(f.x - x, f.z - z);
      const exactBonus = def.fleetKind === wantFleet ? 0 : 150;
      const loadPen = (busy?.get(f.id) ?? 0) * 80;
      const score = d + exactBonus + loadPen;
      if (score < bestScore) { bestScore = score; best = f; }
    }
    return best;
  }

  serialize(): unknown {
    return {
      deaths: this.deaths,
      stats: this.stats,
    };
  }

  deserialize(raw: any): void {
    this.tasks.clear();
    this.byVehicle.clear();
    this.assignedBuildings.clear();
    this.deaths.length = 0;
    for (const d of raw?.deaths ?? []) this.deaths.push({ ...d });
    if (raw?.stats) Object.assign(this.stats, raw.stats);
  }
}

export function fleetKindFor(kind: ServiceTaskKind): VehicleKind {
  switch (kind) {
    case 'fire': return 'fire_engine';
    case 'health': return 'ambulance';
    case 'police': return 'police';
    case 'waste': return 'garbage_truck';
    case 'recycling': return 'recycling_truck';
    case 'hearse': return 'hearse';
    case 'maintenance':
    case 'repair': return 'maintenance';
  }
}
