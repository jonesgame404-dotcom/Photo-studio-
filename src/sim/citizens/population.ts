import {
  TICKS_PER_DAY,
  TICKS_PER_HOUR,
  TICKS_PER_YEAR,
  ZONE,
  type AgeGroup,
  type EducationLevel,
  type Id,
  type VehicleKind,
} from '../core/types';
import { clamp, clamp01 } from '../core/math';
import { getBuildingDef } from '../config/catalog';
import { Rng } from '../core/rng';
import {
  BuildingManager,
  jobSlotsByEducation,
  parkingCapacity,
  residentCapacity,
  type BuildingInstance,
} from '../buildings/manager';
import { isOperational } from '../utilities/network';

export type TripPurpose = 0 | 1 | 2 | 3 | 4; // home, work/school, shopping, leisure, healthcare
export type PreferredMode = 0 | 1 | 2 | 3 | 4; // walk, bike, car, transit, motorcycle/taxi

export interface TripRequest {
  citizenIds: Id[];
  fromBuilding: Id;
  toBuilding: Id;
  purpose: TripPurpose;
  preferred: PreferredMode;
  kind: VehicleKind;
  allowWalk: boolean;
  allowBike: boolean;
  allowCar: boolean;
  maxWalkMeters: number;
}

export interface MobilityHost {
  distanceBetween(a: Id, b: Id): number;
  hasTransitOption(from: Id, to: Id): boolean;
  requestTransit(citizenId: Id, from: Id, to: Id, purpose: TripPurpose): boolean;
  dispatchRoadTrip(req: TripRequest): boolean;
  parkingAvailableAt(buildingId: Id): boolean;
}

export interface PopulationTotals {
  citizens: number;
  households: number;
  children: number;
  students: number;
  adults: number;
  seniors: number;
  workforce: number;
  employed: number;
  unemployed: number;
  unemploymentRate: number;
  enrolled: number;
  edu0: number;
  edu1: number;
  edu2: number;
  edu3: number;
  avgHappiness: number;
  avgHealth: number;
  avgIncomeCentsMonth: number;
  carOwners: number;
  tripsDispatched: number;
  tripsCompleted: number;
  tripsFailed: number;
  transitTrips: number;
  walkBikeTrips: number;
  arrivalsByMode: Record<string, number>;
  births: number;
  moveIns: number;
  moveOuts: number;
  deaths: number;
}

const WAGE_BY_EDU_CENTS = [1800_00, 2600_00, 3800_00, 5600_00];

export class PopulationSystem {
  capacity: number;
  count = 0;
  active: Uint8Array;
  home: Int32Array;
  work: Int32Array;
  workKind: Uint8Array; // 0 none, 1 job, 2 school
  ageGroup: Uint8Array;
  ageYears: Uint8Array;
  education: Uint8Array;
  eduProgress: Float32Array;
  incomeCents: Int32Array;
  happiness: Float32Array;
  health: Float32Array;
  prefMode: Uint8Array;
  ownsCar: Uint8Array;
  currentBuilding: Int32Array;
  inVehicle: Int32Array;
  waitingStop: Int32Array;
  destBuilding: Int32Array;
  purpose: Uint8Array;
  nextActionTick: Int32Array;
  needShop: Float32Array;
  needLeisure: Float32Array;
  needHealth: Float32Array;
  freeIds: Id[] = [];

  onDeath?: (homeBuildingId: Id) => void;
  private matchCursor = 0;
  private scheduleCursor = 0;
  private homeOccupants = new Map<Id, Set<Id>>();
  private workOccupants = new Map<Id, Set<Id>>();

  readonly totals: PopulationTotals = {
    citizens: 0,
    households: 0,
    children: 0,
    students: 0,
    adults: 0,
    seniors: 0,
    workforce: 0,
    employed: 0,
    unemployed: 0,
    unemploymentRate: 0,
    enrolled: 0,
    edu0: 0,
    edu1: 0,
    edu2: 0,
    edu3: 0,
    avgHappiness: 62,
    avgHealth: 78,
    avgIncomeCentsMonth: 0,
    carOwners: 0,
    tripsDispatched: 0,
    tripsCompleted: 0,
    tripsFailed: 0,
    transitTrips: 0,
    walkBikeTrips: 0,
    arrivalsByMode: {},
    births: 0,
    moveIns: 0,
    moveOuts: 0,
    deaths: 0,
  };

  constructor(initialCapacity = 4096) {
    this.capacity = initialCapacity;
    this.active = new Uint8Array(initialCapacity);
    this.home = new Int32Array(initialCapacity);
    this.work = new Int32Array(initialCapacity);
    this.workKind = new Uint8Array(initialCapacity);
    this.ageGroup = new Uint8Array(initialCapacity);
    this.ageYears = new Uint8Array(initialCapacity);
    this.education = new Uint8Array(initialCapacity);
    this.eduProgress = new Float32Array(initialCapacity);
    this.incomeCents = new Int32Array(initialCapacity);
    this.happiness = new Float32Array(initialCapacity);
    this.health = new Float32Array(initialCapacity);
    this.prefMode = new Uint8Array(initialCapacity);
    this.ownsCar = new Uint8Array(initialCapacity);
    this.currentBuilding = new Int32Array(initialCapacity);
    this.inVehicle = new Int32Array(initialCapacity);
    this.waitingStop = new Int32Array(initialCapacity);
    this.destBuilding = new Int32Array(initialCapacity);
    this.purpose = new Uint8Array(initialCapacity);
    this.nextActionTick = new Int32Array(initialCapacity);
    this.needShop = new Float32Array(initialCapacity);
    this.needLeisure = new Float32Array(initialCapacity);
    this.needHealth = new Float32Array(initialCapacity);
  }

  private ensureCapacity(min: number): void {
    if (min <= this.capacity) return;
    let cap = this.capacity * 2;
    while (cap < min) cap *= 2;
    const growI32 = (a: Int32Array) => { const n = new Int32Array(cap); n.set(a); return n; };
    const growU8 = (a: Uint8Array) => { const n = new Uint8Array(cap); n.set(a); return n; };
    const growF32 = (a: Float32Array) => { const n = new Float32Array(cap); n.set(a); return n; };
    this.active = growU8(this.active);
    this.home = growI32(this.home);
    this.work = growI32(this.work);
    this.workKind = growU8(this.workKind);
    this.ageGroup = growU8(this.ageGroup);
    this.ageYears = growU8(this.ageYears);
    this.education = growU8(this.education);
    this.eduProgress = growF32(this.eduProgress);
    this.incomeCents = growI32(this.incomeCents);
    this.happiness = growF32(this.happiness);
    this.health = growF32(this.health);
    this.prefMode = growU8(this.prefMode);
    this.ownsCar = growU8(this.ownsCar);
    this.currentBuilding = growI32(this.currentBuilding);
    this.inVehicle = growI32(this.inVehicle);
    this.waitingStop = growI32(this.waitingStop);
    this.destBuilding = growI32(this.destBuilding);
    this.purpose = growU8(this.purpose);
    this.nextActionTick = growI32(this.nextActionTick);
    this.needShop = growF32(this.needShop);
    this.needLeisure = growF32(this.needLeisure);
    this.needHealth = growF32(this.needHealth);
    this.capacity = cap;
  }

  private createCitizen(homeId: Id, rng: Rng, tick: number, initialAge?: AgeGroup): Id {
    let idx: number;
    const reused = this.freeIds.pop();
    if (reused !== undefined) {
      idx = reused - 1;
    } else {
      this.ensureCapacity(this.count + 2);
      idx = this.count++;
    }
    const id = idx + 1;
    const ag: AgeGroup = initialAge ?? (rng.float() < 0.2 ? 0 : rng.float() < 0.14 ? 1 : rng.float() < 0.82 ? 2 : 3);
    const age = ag === 0 ? rng.int(0, 11) : ag === 1 ? rng.int(12, 19) : ag === 2 ? rng.int(20, 64) : rng.int(65, 86);
    const edu: EducationLevel = ag === 0 ? 0 : ag === 1 ? (age >= 15 ? 1 : 0) : (rng.pick([0, 1, 1, 2, 2, 3]) as EducationLevel);
    this.active[idx] = 1;
    this.home[idx] = homeId;
    this.work[idx] = 0;
    this.workKind[idx] = 0;
    this.ageGroup[idx] = ag;
    this.ageYears[idx] = age;
    this.education[idx] = edu;
    this.eduProgress[idx] = edu * 0.5;
    this.incomeCents[idx] = ag === 2 ? Math.round(WAGE_BY_EDU_CENTS[edu] * rng.range(0.85, 1.15)) : ag === 3 ? 1500_00 : 0;
    this.happiness[idx] = rng.range(58, 72);
    this.health[idx] = ag === 3 ? rng.range(62, 80) : rng.range(75, 92);
    const roll = rng.float();
    this.prefMode[idx] = (roll < 0.18 ? 0 : roll < 0.32 ? 1 : roll < 0.62 ? 2 : roll < 0.9 ? 3 : 4) as PreferredMode;
    this.ownsCar[idx] = ag >= 2 && rng.chance(0.58) ? 1 : 0;
    this.currentBuilding[idx] = homeId;
    this.inVehicle[idx] = 0;
    this.waitingStop[idx] = 0;
    this.destBuilding[idx] = 0;
    this.purpose[idx] = 0;
    this.nextActionTick[idx] = tick + rng.int(10, 80);
    this.needShop[idx] = rng.range(0.2, 0.6);
    this.needLeisure[idx] = rng.range(0.2, 0.6);
    this.needHealth[idx] = rng.range(0, 0.25);
    let set = this.homeOccupants.get(homeId);
    if (!set) { set = new Set(); this.homeOccupants.set(homeId, set); }
    set.add(id);
    return id;
  }

  private unlinkWork(id: Id): void {
    const idx = id - 1;
    const w = this.work[idx];
    if (w) {
      this.workOccupants.get(w)?.delete(id);
      this.work[idx] = 0;
      this.workKind[idx] = 0;
    }
  }

  private linkWork(id: Id, buildingId: Id, kind: 1 | 2): void {
    this.unlinkWork(id);
    const idx = id - 1;
    this.work[idx] = buildingId;
    this.workKind[idx] = kind;
    let set = this.workOccupants.get(buildingId);
    if (!set) { set = new Set(); this.workOccupants.set(buildingId, set); }
    set.add(id);
  }

  removeFromBuilding(buildingId: Id): Id[] {
    const affected: Id[] = [];
    const homes = Array.from(this.homeOccupants.get(buildingId) ?? []).sort((a, b) => a - b);
    for (const id of homes) {
      const idx = id - 1;
      this.unlinkWork(id);
      this.active[idx] = 0;
      this.home[idx] = 0;
      this.currentBuilding[idx] = 0;
      this.inVehicle[idx] = 0;
      this.waitingStop[idx] = 0;
      this.freeIds.push(id);
      affected.push(id);
      this.totals.moveOuts++;
    }
    this.homeOccupants.delete(buildingId);
    const workers = Array.from(this.workOccupants.get(buildingId) ?? []).sort((a, b) => a - b);
    for (const id of workers) {
      if (this.active[id - 1]) this.unlinkWork(id);
    }
    this.workOccupants.delete(buildingId);
    return affected;
  }

  /** Populate new/underfilled homes, match jobs & schools, age/educate and update needs. */
  stepDemography(opts: {
    buildings: BuildingManager;
    rng: Rng;
    tick: number;
    resDemand: number;
    taxRes: number;
    maxCitizens?: number;
  }): void {
    const { buildings, rng, tick } = opts;
    const maxCitizens = opts.maxCitizens ?? 24000;

    // Reconcile building occupancy lists & fill vacant housing when residential demand is positive.
    const homes: BuildingInstance[] = [];
    const workplaces: BuildingInstance[] = [];
    const schools: Array<{ b: BuildingInstance; level: EducationLevel; cap: number }> = [];
    for (const b of buildings.buildings.values()) {
      const def = getBuildingDef(b.defId);
      if (b.status === 'rubble' || b.status === 'abandoned') {
        if (this.homeOccupants.has(b.id) || this.workOccupants.has(b.id)) this.removeFromBuilding(b.id);
        b.occupancy = 0;
        b.workers = 0;
        continue;
      }
      if (def.residents > 0 && isOperational(b)) {
        homes.push(b);
        const set = this.homeOccupants.get(b.id) ?? new Set<Id>();
        this.homeOccupants.set(b.id, set);
        // Prune stale IDs.
        for (const id of Array.from(set)) if (!this.active[id - 1] || this.home[id - 1] !== b.id) set.delete(id);
        b.occupancy = set.size;
        b.households = Array.from(set).sort((a, c) => a - c);
      }
      if ((def.jobs[0] + def.jobs[1] + def.jobs[2] + def.jobs[3]) > 0 && isOperational(b)) {
        workplaces.push(b);
        const set = this.workOccupants.get(b.id) ?? new Set<Id>();
        this.workOccupants.set(b.id, set);
        for (const id of Array.from(set)) if (!this.active[id - 1] || this.work[id - 1] !== b.id) set.delete(id);
        b.workers = set.size;
        b.employees = Array.from(set).sort((a, c) => a - c);
      }
      if (def.service === 'school' && isOperational(b) && b.powered) {
        const lvl: EducationLevel = def.id === 'elementary_school' ? 1 : def.id === 'high_school' ? 2 : def.id === 'university' ? 3 : 2;
        schools.push({ b, level: lvl, cap: Math.round(def.serviceCapacity * clamp(b.eduCoverage + 0.55, 0.4, 1.1)) });
      }
    }

    // Move-ins: vacancy-driven, gated by city attractiveness & demand; initial settlers arrive if powered/watered or very early.
    if (tick % 24 === 0 && opts.resDemand > -0.15) {
      for (const h of homes) {
        if (this.totals.citizens >= maxCitizens) break;
        const cap = residentCapacity(h);
        const set = this.homeOccupants.get(h.id)!;
        if (set.size >= cap) continue;
        const def = getBuildingDef(h.defId);
        const earlyTown = this.totals.citizens < 40;
        const habitable = h.status === 'active' && (earlyTown || (h.powered && h.watered)) && h.fire <= 0;
        if (!habitable) continue;
        const attract = clamp01(0.25 + opts.resDemand * 0.6 + (h.happiness - 50) / 140 - Math.max(0, opts.taxRes - 11) * 0.05 + (earlyTown ? 0.45 : 0));
        if (!rng.chance(attract)) continue;
        const group = Math.min(cap - set.size, def.growableZone === ZONE.RES_LOW ? rng.int(2, 4) : rng.int(2, 6));
        for (let k = 0; k < group && this.totals.citizens < maxCitizens; k++) {
          const ag: AgeGroup = k === 0 ? 2 : k === 1 && rng.chance(0.7) ? 2 : rng.chance(0.65) ? 0 : 1;
          this.createCitizen(h.id, rng, tick, ag);
          this.totals.moveIns++;
        }
        h.occupancy = set.size;
        h.households = Array.from(set).sort((a, c) => a - c);
      }
    }

    // Time-sliced job & school matching for unmatched residents.
    const activeIds = this.activeIdList();
    if (activeIds.length > 0) {
      const checks = Math.min(activeIds.length, 320);
      for (let k = 0; k < checks; k++) {
        const id = activeIds[(this.matchCursor + k) % activeIds.length];
        const idx = id - 1;
        if (this.work[idx]) continue;
        const ag = this.ageGroup[idx] as AgeGroup;
        const edu = this.education[idx] as EducationLevel;
        if (ag === 2) {
          // Find workplace with open slot at or below citizen education (prefer exact/closest level & near home).
          const homeB = buildings.buildings.get(this.home[idx]);
          let best: { b: BuildingInstance; score: number } | null = null;
          for (const w of workplaces) {
            if (!w.powered && getBuildingDef(w.defId).powerKw < -5) continue;
            const slots = jobSlotsByEducation(w);
            const cur = this.workOccupants.get(w.id)!;
            const totalSlots = slots[0] + slots[1] + slots[2] + slots[3];
            if (cur.size >= totalSlots) continue;
            let slotOk = false;
            for (let lv = Math.min(3, edu + 1); lv >= 0; lv--) if (slots[lv] > 0) { slotOk = true; break; }
            if (!slotOk) continue;
            const d = homeB ? Math.hypot(w.x - homeB.x, w.z - homeB.z) : 200;
            const eduFit = 1 - Math.abs((getBuildingDef(w.defId).jobs[edu] > 0 ? edu : Math.max(0, edu - 1)) - edu) * 0.2;
            const score = eduFit * 2 - d / 500 + w.happiness / 200;
            if (!best || score > best.score) best = { b: w, score };
          }
          if (best) {
            this.linkWork(id, best.b.id, 1);
            const wDef = getBuildingDef(best.b.defId);
            const slotEdu = wDef.jobs[edu] > 0 ? edu : Math.max(0, edu - 1);
            this.incomeCents[idx] = Math.round(WAGE_BY_EDU_CENTS[slotEdu] * (wDef.taxClass === 'off' ? 1.12 : wDef.taxClass === 'com' ? 0.95 : 1));
            best.b.workers = this.workOccupants.get(best.b.id)!.size;
          }
        } else if ((Number(ag) === 0 || Number(ag) === 1 || (Number(ag) === 2 && Number(edu) < 3 && rng.chance(0.25))) && Number(edu) < 3) {
          const want = (Number(ag) === 0 ? 1 : Number(ag) === 1 ? (Number(edu) < 1 ? 1 : 2) : Math.min(3, Number(edu) + 1)) as EducationLevel;
          const homeB = buildings.buildings.get(this.home[idx]);
          let best: { b: BuildingInstance; d: number } | null = null;
          for (const sc of schools) {
            if (sc.level !== want) continue;
            const cur = this.workOccupants.get(sc.b.id)?.size ?? 0;
            if (cur >= sc.cap) continue;
            const d = homeB ? Math.hypot(sc.b.x - homeB.x, sc.b.z - homeB.z) : 200;
            if (d > getBuildingDef(sc.b.defId).radius * 1.6) continue;
            if (!best || d < best.d) best = { b: sc.b, d };
          }
          if (best) this.linkWork(id, best.b.id, 2);
        }
      }
      this.matchCursor = (this.matchCursor + checks) % activeIds.length;
    }

    // Daily needs, health, education progression, move-outs & annual aging.
    if (tick % TICKS_PER_HOUR === 0) {
      for (let k = 0; k < activeIds.length; k++) {
        const id = activeIds[k];
        const idx = id - 1;
        this.needShop[idx] = clamp01(this.needShop[idx] + 0.012);
        this.needLeisure[idx] = clamp01(this.needLeisure[idx] + 0.01);
        const h = buildings.buildings.get(this.home[idx]);
        if (!h) continue;
        const sewageBad = !h.sewaged && getBuildingDef(h.defId).sewageM3Day < -1;
        const wasteBad = h.wasteKg > Math.max(150, getBuildingDef(h.defId).garbageKgDay * 5);
        const healthTarget = clamp(58 + h.healthCoverage * 28 + h.parkCoverage * 8 - (sewageBad ? 22 : 0) - (wasteBad ? 12 : 0) - h.pollution * 0.12 - (this.ageGroup[idx] === 3 ? 10 : 0), 10, 98);
        this.health[idx] += (healthTarget - this.health[idx]) * 0.025;
        if (this.health[idx] < 58) this.needHealth[idx] = clamp01(this.needHealth[idx] + 0.03);
        if (this.workKind[idx] === 2 && this.work[idx]) {
          const sc = buildings.buildings.get(this.work[idx]);
          if (sc && sc.powered) {
            this.eduProgress[idx] += 0.0045 * (0.6 + sc.eduCoverage * 0.6 + h.internet * 0.25);
            const curEdu = this.education[idx];
            if (this.eduProgress[idx] >= curEdu + 1 && curEdu < 3) {
              const sDef = getBuildingDef(sc.defId);
              const grant: EducationLevel = sDef.id === 'elementary_school' ? 1 : sDef.id === 'high_school' ? 2 : 3;
              if (grant > curEdu) {
                this.education[idx] = grant;
                if (this.ageGroup[idx] === 2 && this.workKind[idx] === 2) this.unlinkWork(id);
              }
            }
          }
        }
      }
    }

    if (tick % TICKS_PER_DAY === 0) {
      // Misery-driven move-outs & births/deaths at plausible annual rates.
      for (let k = 0; k < activeIds.length; k++) {
        const id = activeIds[k];
        const idx = id - 1;
        const h = buildings.buildings.get(this.home[idx]);
        if (!h) continue;
        if (this.happiness[idx] < 26 && rng.chance(0.012)) {
          this.homeOccupants.get(h.id)?.delete(id);
          this.unlinkWork(id);
          this.active[idx] = 0;
          this.home[idx] = 0;
          this.freeIds.push(id);
          this.totals.moveOuts++;
          h.occupancy = this.homeOccupants.get(h.id)?.size ?? 0;
          continue;
        }
        const annualP = 1 / 365;
        if (this.ageGroup[idx] === 3 && rng.chance(annualP * (this.health[idx] < 50 ? 0.12 : 0.045))) {
          this.homeOccupants.get(h.id)?.delete(id);
          this.unlinkWork(id);
          this.active[idx] = 0;
          this.home[idx] = 0;
          this.freeIds.push(id);
          this.totals.deaths++;
          this.onDeath?.(h.id);
          h.occupancy = this.homeOccupants.get(h.id)?.size ?? 0;
        } else if (this.ageGroup[idx] === 2 && this.ageYears[idx] < 40 && h.happiness > 65 && rng.chance(annualP * 0.016)) {
          const cap = residentCapacity(h);
          const set = this.homeOccupants.get(h.id)!;
          if (set.size < cap && this.totals.citizens < maxCitizens) {
            this.createCitizen(h.id, rng, tick, 0);
            this.totals.births++;
            h.occupancy = set.size;
          }
        }
      }
    }

    if (tick % (TICKS_PER_YEAR / 12) === 0) {
      // Monthly cohort aging (1/12 year per month): track fractionally via deterministic lottery.
      for (let k = 0; k < activeIds.length; k += 12) {
        const idx = activeIds[k] - 1;
        if (this.ageYears[idx] < 95) this.ageYears[idx]++;
        const age = this.ageYears[idx];
        const nextAg: AgeGroup = age < 12 ? 0 : age < 20 ? 1 : age < 65 ? 2 : 3;
        if (nextAg !== this.ageGroup[idx]) {
          this.ageGroup[idx] = nextAg;
          if (nextAg === 2 || nextAg === 3) {
            if (this.workKind[idx] === 2) this.unlinkWork(idOrIdx(idx));
            if (nextAg === 3) {
              if (this.workKind[idx] === 1) this.unlinkWork(idOrIdx(idx));
              this.incomeCents[idx] = 1500_00;
            }
          }
        }
      }
    }

    this.refreshTotals(buildings);
  }

  private activeIdList(): Id[] {
    const out: Id[] = [];
    for (let i = 0; i < this.count; i++) if (this.active[i]) out.push(i + 1);
    return out;
  }

  /** Time-sliced schedule evaluation: emits real trip requests through MobilityHost. */
  stepSchedules(opts: {
    buildings: BuildingManager;
    host: MobilityHost;
    rng: Rng;
    tick: number;
    hourOfDay: number;
    checksPerTick?: number;
  }): void {
    const { buildings, host, rng, tick, hourOfDay } = opts;
    const activeIds = this.activeIdList();
    if (activeIds.length === 0) return;
    const checks = Math.min(activeIds.length, opts.checksPerTick ?? 48);

    for (let k = 0; k < checks; k++) {
      const id = activeIds[(this.scheduleCursor + k) % activeIds.length];
      this.scheduleOne(id, buildings, host, rng, tick, hourOfDay);
    }
    this.scheduleCursor = (this.scheduleCursor + checks) % activeIds.length;
  }

  private scheduleOne(id: Id, buildings: BuildingManager, host: MobilityHost, rng: Rng, tick: number, hour: number): void {
    const idx = id - 1;
    if (!this.active[idx] || this.inVehicle[idx] || this.waitingStop[idx]) return;
    if (tick < this.nextActionTick[idx]) return;

    const here = this.currentBuilding[idx];
    const homeId = this.home[idx];
    const workId = this.work[idx];
    const ag = this.ageGroup[idx] as AgeGroup;

    let target = 0;
    let purpose: TripPurpose = 0;
    if (ag === 3 && rng.chance(0.45)) {
      // Seniors keep flexible daytime schedules.
    } else if (hour >= 6.5 && hour < 9.2 && workId && here !== workId && (ag === 2 || ag === 1 || ag === 0)) {
      target = workId;
      purpose = 1;
    } else if (hour >= 14.8 && hour < 18.2 && here === workId && homeId) {
      target = homeId;
      purpose = 0;
    }

    if (!target && here !== homeId && (hour >= 20.5 || hour < 6)) {
      target = homeId;
      purpose = 0;
    }
    if (!target && here === homeId && hour >= 9.5 && hour < 20) {
      if (this.needHealth[idx] > 0.55 || this.health[idx] < 52) {
        target = this.findNearestCategory(buildings, here, ['health'], host);
        purpose = 4;
      } else if (this.needShop[idx] > 0.6) {
        target = this.findNearestTaxClass(buildings, here, 'com', host);
        purpose = 2;
      } else if (this.needLeisure[idx] > 0.68) {
        target = this.findNearestCategory(buildings, here, ['park', 'landmark'], host) || this.findNearestTaxClass(buildings, here, 'com', host);
        purpose = 3;
      }
    }
    if (!target || target === here) {
      this.nextActionTick[idx] = tick + rng.int(18, 36);
      return;
    }
    const dest = buildings.buildings.get(target);
    const origin = buildings.buildings.get(here);
    if (!dest || !origin || !isOperational(dest)) {
      this.nextActionTick[idx] = tick + 40;
      return;
    }

    const dist = host.distanceBetween(here, target);
    const pref = this.prefMode[idx] as PreferredMode;
    const transitCov = Math.min(origin.transitCoverage, dest.transitCoverage);
    const wantsTransit = (pref === 3 || (dist > 260 && transitCov > 0.35 && rng.chance(transitCov * 0.7))) && host.hasTransitOption(here, target);
    if (wantsTransit) {
      if (host.requestTransit(id, here, target, purpose)) {
        this.totals.tripsDispatched++;
        this.totals.transitTrips++;
        return;
      }
    }

    let kind: VehicleKind = 'car';
    if (dist <= 320 && (pref === 0 || !this.ownsCar[idx] || dist < 130)) kind = 'pedestrian';
    else if (dist <= 1400 && (pref === 1 || (!this.ownsCar[idx] && dist < 700))) kind = 'bicycle';
    else if (!this.ownsCar[idx] || !host.parkingAvailableAt(here) || !host.parkingAvailableAt(target)) {
      kind = rng.chance(0.55) ? 'taxi' : 'motorcycle';
    } else if (pref === 4 && dist < 900) kind = 'motorcycle';

    // Carpool family member heading to same destination when travelling by car.
    const passengers: Id[] = [id];
    if (kind === 'car' || kind === 'taxi') {
      const family = this.homeOccupants.get(here);
      if (family) {
        for (const other of Array.from(family).sort((a, b) => a - b)) {
          if (passengers.length >= 3) break;
          const oi = other - 1;
          if (other !== id && this.active[oi] && !this.inVehicle[oi] && !this.waitingStop[oi] && this.currentBuilding[oi] === here && this.destBuilding[oi] === target) {
            passengers.push(other);
          }
        }
      }
    }

    const ok = host.dispatchRoadTrip({
      citizenIds: passengers,
      fromBuilding: here,
      toBuilding: target,
      purpose,
      preferred: pref,
      kind,
      allowWalk: dist <= 420,
      allowBike: dist <= 1800,
      allowCar: kind !== 'pedestrian' && kind !== 'bicycle',
      maxWalkMeters: 420,
    });
    if (ok) {
      this.totals.tripsDispatched++;
      if (kind === 'pedestrian' || kind === 'bicycle') this.totals.walkBikeTrips++;
    } else {
      this.totals.tripsFailed++;
      this.happiness[idx] = clamp(this.happiness[idx] - 0.6, 0, 100);
      this.nextActionTick[idx] = tick + rng.int(30, 70);
    }
  }

  /** Called when a trip starts: reserve destination & mark passenger state. */
  onTripDispatched(citizenIds: readonly Id[], vehicleId: Id, stopId: Id, from: Id, to: Id, purpose: TripPurpose): void {
    for (const id of citizenIds) {
      const idx = id - 1;
      if (!this.active[idx]) continue;
      this.currentBuilding[idx] = 0;
      this.inVehicle[idx] = vehicleId;
      this.waitingStop[idx] = stopId;
      this.destBuilding[idx] = to;
      this.purpose[idx] = purpose;
      if (this.currentBuilding[idx] === from) this.currentBuilding[idx] = 0;
    }
  }

  /** Called on vehicle/train arrival or transit delivery. */
  completeTrip(citizenIds: readonly Id[], arrivedBuilding: Id, tick: number, mode: string): void {
    for (const id of citizenIds) {
      const idx = id - 1;
      if (!this.active[idx]) continue;
      const purpose = this.purpose[idx] as TripPurpose;
      const dest = this.destBuilding[idx] || arrivedBuilding;
      this.currentBuilding[idx] = dest;
      this.inVehicle[idx] = 0;
      this.waitingStop[idx] = 0;
      this.destBuilding[idx] = 0;
      if (purpose === 2) this.needShop[idx] = clamp01(this.needShop[idx] - 0.55);
      else if (purpose === 3) this.needLeisure[idx] = clamp01(this.needLeisure[idx] - 0.6);
      else if (purpose === 4) {
        this.needHealth[idx] = 0;
        this.health[idx] = clamp(this.health[idx] + 18, 0, 100);
      }
      this.nextActionTick[idx] = tick + (purpose === 1 ? 80 : purpose === 0 ? 50 : 35);
      this.totals.tripsCompleted++;
      this.totals.arrivalsByMode[mode] = (this.totals.arrivalsByMode[mode] ?? 0) + 1;
    }
  }

  /** Return passengers to nearest valid curb building if their vehicle was cancelled after long immobility. */
  abortTrip(citizenIds: readonly Id[], fallbackBuilding: Id, tick: number): void {
    for (const id of citizenIds) {
      const idx = id - 1;
      if (!this.active[idx]) continue;
      this.currentBuilding[idx] = fallbackBuilding || this.home[idx];
      this.inVehicle[idx] = 0;
      this.waitingStop[idx] = 0;
      this.destBuilding[idx] = 0;
      this.happiness[idx] = clamp(this.happiness[idx] - 3, 0, 100);
      this.nextActionTick[idx] = tick + 60;
      this.totals.tripsFailed++;
    }
  }

  /** Update per-building & per-citizen happiness from real coverage, taxes, utilities and needs. */
  updateHappiness(buildings: BuildingManager, taxRes: number, taxWork: number, unemployment: number): void {
    for (const b of buildings.buildings.values()) {
      const def = getBuildingDef(b.defId);
      const powerPen = def.powerKw < -2 && !b.powered ? 22 : (1 - b.powerRatio) * 10;
      const waterPen = def.waterM3Day < -1 && !b.watered ? 20 : 0;
      const sewPen = def.sewageM3Day < -1 && !b.sewaged ? 14 : 0;
      const wastePen = def.garbageKgDay > 0 ? clamp01(b.wasteKg / Math.max(120, def.garbageKgDay * 5)) * 16 : 0;
      const taxPen = Math.max(0, (def.taxClass === 'res' ? taxRes : taxWork) - 10) * 1.8;
      const target = clamp(
        58 +
          b.parkCoverage * 12 +
          b.healthCoverage * 8 +
          b.eduCoverage * 6 +
          b.transitCoverage * 5 +
          b.internet * 5 -
          powerPen - waterPen - sewPen - wastePen - taxPen -
          b.crime * 18 -
          b.pollution * (def.taxClass === 'res' ? 0.18 : 0.05) -
          Math.max(0, b.damage - 30) * 0.2 -
          (def.jobs.some((j) => j > 0) ? unemployment * 10 : 0),
        4,
        98,
      );
      b.happiness += (target - b.happiness) * 0.2;
    }
    for (let i = 0; i < this.count; i++) {
      if (!this.active[i]) continue;
      const h = buildings.buildings.get(this.home[i]);
      if (!h) continue;
      const w = this.work[i] ? buildings.buildings.get(this.work[i]) : undefined;
      const personal = h.happiness
        - this.needShop[i] * 6
        - this.needLeisure[i] * 5
        + (this.health[i] - 70) * 0.18
        + (this.ageGroup[i] === 2 ? (this.workKind[i] === 1 ? 5 + (w ? (w.happiness - 55) * 0.15 : 0) : -unemployment * 18 - 4) : this.workKind[i] === 2 ? 3 : -1);
      this.happiness[i] += (clamp(personal, 3, 99) - this.happiness[i]) * 0.15;
    }
  }

  refreshTotals(buildings: BuildingManager): void {
    const t = this.totals;
    t.citizens = 0; t.children = 0; t.students = 0; t.adults = 0; t.seniors = 0;
    t.workforce = 0; t.employed = 0; t.enrolled = 0;
    t.edu0 = 0; t.edu1 = 0; t.edu2 = 0; t.edu3 = 0;
    t.carOwners = 0;
    let hap = 0, hea = 0, inc = 0, incN = 0;
    for (let i = 0; i < this.count; i++) {
      if (!this.active[i]) continue;
      t.citizens++;
      const ag = this.ageGroup[i];
      if (ag === 0) t.children++;
      else if (ag === 1) t.students++;
      else if (ag === 2) t.adults++;
      else t.seniors++;
      if (ag === 2 || (ag === 1 && this.ageYears[i] >= 16)) {
        t.workforce++;
        if (this.workKind[i] === 1) t.employed++;
      }
      if (this.workKind[i] === 2) t.enrolled++;
      const e = this.education[i];
      if (e === 0) t.edu0++; else if (e === 1) t.edu1++; else if (e === 2) t.edu2++; else t.edu3++;
      if (this.ownsCar[i]) t.carOwners++;
      hap += this.happiness[i];
      hea += this.health[i];
      if (ag >= 2) { inc += this.incomeCents[i]; incN++; }
    }
    t.unemployed = Math.max(0, t.workforce - t.employed);
    t.unemploymentRate = t.workforce > 0 ? t.unemployed / t.workforce : 0;
    t.avgHappiness = t.citizens ? hap / t.citizens : 62;
    t.avgHealth = t.citizens ? hea / t.citizens : 78;
    t.avgIncomeCentsMonth = incN ? inc / incN : 0;
    let hh = 0;
    for (const set of this.homeOccupants.values()) if (set.size > 0) hh += Math.max(1, Math.round(set.size / 2.4));
    t.households = hh;
    // Keep building occupancy/workers in sync for inspectors & economy.
    for (const [bid, set] of this.homeOccupants) {
      const b = buildings.buildings.get(bid);
      if (b) b.occupancy = set.size;
    }
    for (const [bid, set] of this.workOccupants) {
      const b = buildings.buildings.get(bid);
      if (b && this.workKindOfSet(set) === 1) b.workers = set.size;
    }
  }

  private workKindOfSet(set: Set<Id>): number {
    for (const id of set) return this.workKind[id - 1];
    return 0;
  }

  private findNearestCategory(buildings: BuildingManager, from: Id, cats: string[], host: MobilityHost): Id {
    const o = buildings.buildings.get(from);
    if (!o) return 0;
    let best: Id = 0;
    let bestD = Infinity;
    for (const b of buildings.buildings.values()) {
      const def = getBuildingDef(b.defId);
      if (!cats.includes(def.category) || !isOperational(b) || b.id === from) continue;
      if (def.powerKw < -4 && !b.powered) continue;
      const d = host.distanceBetween(from, b.id);
      if (d < bestD) { bestD = d; best = b.id; }
    }
    return best;
  }

  private findNearestTaxClass(buildings: BuildingManager, from: Id, tax: string, host: MobilityHost): Id {
    const o = buildings.buildings.get(from);
    if (!o) return 0;
    let best: Id = 0;
    let bestD = Infinity;
    for (const b of buildings.buildings.values()) {
      const def = getBuildingDef(b.defId);
      if (def.taxClass !== tax || !isOperational(b) || b.id === from || !b.powered) continue;
      const d = host.distanceBetween(from, b.id);
      if (d < bestD) { bestD = d; best = b.id; }
    }
    return best;
  }

  serialize(): unknown {
    const ids: Id[] = [];
    for (let i = 0; i < this.count; i++) if (this.active[i]) ids.push(i + 1);
    const n = ids.length;
    const rec = ids.map((id) => {
      const i = id - 1;
      return [
        id, this.home[i], this.work[i], this.workKind[i], this.ageGroup[i], this.ageYears[i],
        this.education[i], Math.round(this.eduProgress[i] * 1000) / 1000, this.incomeCents[i],
        Math.round(this.happiness[i] * 10) / 10, Math.round(this.health[i] * 10) / 10,
        this.prefMode[i], this.ownsCar[i], this.currentBuilding[i], this.inVehicle[i], this.waitingStop[i],
        this.destBuilding[i], this.purpose[i], this.nextActionTick[i],
        Math.round(this.needShop[i] * 100) / 100, Math.round(this.needLeisure[i] * 100) / 100, Math.round(this.needHealth[i] * 100) / 100,
      ];
    });
    void n;
    return {
      count: this.count,
      freeIds: this.freeIds.slice(),
      matchCursor: this.matchCursor,
      scheduleCursor: this.scheduleCursor,
      totals: this.totals,
      citizens: rec,
    };
  }

  deserialize(raw: any): void {
    const maxCount = Math.max(4096, (raw?.count ?? 0) + 16);
    this.ensureCapacity(maxCount);
    this.active.fill(0);
    this.homeOccupants.clear();
    this.workOccupants.clear();
    this.count = raw?.count ?? 0;
    this.freeIds = (raw?.freeIds ?? []).slice();
    this.matchCursor = raw?.matchCursor ?? 0;
    this.scheduleCursor = raw?.scheduleCursor ?? 0;
    if (raw?.totals) Object.assign(this.totals, raw.totals, { arrivalsByMode: { ...(raw.totals.arrivalsByMode ?? {}) } });
    for (const r of raw?.citizens ?? []) {
      const i = r[0] - 1;
      if (i < 0 || i >= this.capacity) continue;
      this.active[i] = 1;
      this.home[i] = r[1]; this.work[i] = r[2]; this.workKind[i] = r[3];
      this.ageGroup[i] = r[4]; this.ageYears[i] = r[5]; this.education[i] = r[6];
      this.eduProgress[i] = r[7]; this.incomeCents[i] = r[8];
      this.happiness[i] = r[9]; this.health[i] = r[10];
      this.prefMode[i] = r[11]; this.ownsCar[i] = r[12];
      this.currentBuilding[i] = r[13];
      // Active in-flight vehicle links are re-bound by GameWorld on load; waiting at stop is preserved.
      this.inVehicle[i] = 0;
      this.waitingStop[i] = r[15] ?? 0;
      if (!this.waitingStop[i] && r[13] === 0) this.currentBuilding[i] = this.home[i];
      this.destBuilding[i] = r[16]; this.purpose[i] = r[17]; this.nextActionTick[i] = r[18];
      this.needShop[i] = r[19]; this.needLeisure[i] = r[20]; this.needHealth[i] = r[21];
      if (this.home[i]) {
        let s = this.homeOccupants.get(this.home[i]);
        if (!s) { s = new Set(); this.homeOccupants.set(this.home[i], s); }
        s.add(i + 1);
      }
      if (this.work[i]) {
        let s = this.workOccupants.get(this.work[i]);
        if (!s) { s = new Set(); this.workOccupants.set(this.work[i], s); }
        s.add(i + 1);
      }
    }
  }
}

function idOrIdx(idx: number): Id {
  return idx + 1;
}

export { parkingCapacity };
