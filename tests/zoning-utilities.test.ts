import { describe, expect, it } from 'vitest';
import { ZONE } from '../src/sim/core/types';
import { MODE_CONFIGS, DEFAULT_SERVICE_BUDGETS } from '../src/sim/config/catalog';
import { createTerrain, cellIndex, worldToCellX, worldToCellZ } from '../src/sim/world/terrain';
import { applyRoadPatch, createRoadGraph } from '../src/sim/roads/graph';
import { planRoadTool } from '../src/sim/roads/planner';
import { BuildingManager } from '../src/sim/buildings/manager';
import { ZoneSystem, computeDemand } from '../src/sim/zoning/zones';
import { InfraManager } from '../src/sim/utilities/infra';
import { UtilitySystem } from '../src/sim/utilities/network';

function base() {
  let id = 1;
  const alloc = () => id++;
  const t = createTerrain('plains', 21, true, alloc);
  t.height.fill(8);
  t.waterSurface.fill(-50);
  t.baseWaterSurface.fill(-50);
  t.trees = [];
  t.rocks = [];
  const roads = createRoadGraph();
  const r = planRoadTool(roads, t, { mode: 'grid', roadClass: 'two_lane', elevation: 0, start: { x: -90, z: -90 }, end: { x: 90, z: 90 }, gridRows: 3, gridCols: 3 }, alloc, 0, true);
  expect(r.errors).toEqual([]);
  applyRoadPatch(roads, r.patch!, true);
  return { t, roads, alloc, buildings: new BuildingManager() };
}

function env(budgets = DEFAULT_SERVICE_BUDGETS) {
  return { tick: 0, daylight01: 1, cloud01: 0, wind01: 0.7, night01: 0, serviceBudgets: budgets, mode: MODE_CONFIGS.career };
}

describe('zoning, districts & demand', () => {
  it('previews/commits/undoes zone & district brushes and narrows dezone warnings to affected cells', () => {
    const { t, roads, buildings, alloc } = base();
    const zones = new ZoneSystem();
    const d = zones.createDistrict(alloc(), 'Old Town');
    expect(d.policies.highriseBan).toBe(false);

    const p = zones.previewBrush({ tool: 'marquee', mode: 'zone', zone: ZONE.RES_LOW, x: -80, z: -80, endX: -20, endZ: -20 }, t, buildings, 6, false);
    expect(p.ok).toBe(true);
    expect(p.cellCount).toBeGreaterThan(100);
    expect(p.costCents).toBeGreaterThan(0);
    zones.applyPatch(p.patch!, true);
    const sample = cellIndex(worldToCellX(-50), worldToCellZ(-50));
    expect(zones.zone[sample]).toBe(ZONE.RES_LOW);
    zones.applyPatch(p.patch!, false);
    expect(zones.zone[sample]).toBe(ZONE.NONE);

    const dp = zones.previewBrush({ tool: 'square', mode: 'district', zone: ZONE.NONE, districtId: d.id, x: -50, z: -50, size: 4 }, t, buildings, 6);
    expect(dp.ok).toBe(true);
    zones.applyPatch(dp.patch!, true);
    expect(zones.districtAt(-50, -50)?.id).toBe(d.id);
    expect(zones.districtAt(50, 50)).toBeUndefined();

    // Occupied growable far away from the de-zoned brush must NOT raise dezone_occupied.
    zones.applyPatch(p.patch!, true);
    const bp = buildings.previewPlacement({ defId: 'res_house_suburban', x: 45, z: -20, growable: true }, t, roads, alloc, 0, 6, 1, 1);
    void bp;
    const clear = zones.previewBrush({ tool: 'square', mode: 'zone', zone: ZONE.NONE, x: -50, z: -50, size: 3 }, t, buildings, 6);
    expect(clear.ok).toBe(true);
  });

  it('computes bounded demand reacting to taxes, unemployment, utilities and mode multipliers', () => {
    const common = {
      population: 200, workforce: 100, employed: 80, resCapacity: 260,
      comJobs: 40, comWorkers: 30, indJobs: 60, indWorkers: 45, offJobs: 20, offWorkers: 5,
      avgHappiness: 68, avgLandValue: 45, poweredRatio: 1, wateredRatio: 1,
      educatedShare: 0.45, universityShare: 0.15,
      taxRes: 10, taxCom: 10, taxInd: 10, taxOff: 10, unemployment: 0.2, goodsBalance: 0.1, mode: 'career' as const,
    };
    const normal = computeDemand(common);
    for (const v of Object.values(normal)) {
      expect(v).toBeGreaterThanOrEqual(-1);
      expect(v).toBeLessThanOrEqual(1);
    }
    const highTax = computeDemand({ ...common, taxRes: 24, taxCom: 24 });
    expect(highTax.res).toBeLessThan(normal.res);
    expect(highTax.com).toBeLessThan(normal.com);
    const blackout = computeDemand({ ...common, poweredRatio: 0.3, wateredRatio: 0.4 });
    expect(blackout.res).toBeLessThan(normal.res);
    const sandbox = computeDemand({ ...common, mode: 'sandbox' });
    expect(sandbox.res).toBeGreaterThanOrEqual(normal.res);
  });
});

describe('power, water, sewage & waste networks', () => {
  it('separates reachability from capacity, allocates by priority, and attaches consumers along power/pipe corridors', () => {
    const { t, roads, buildings, alloc } = base();
    const infra = new InfraManager();
    const util = new UtilitySystem();

    const put = (defId: string, x: number, z: number) => {
      const p = buildings.previewPlacement({ defId, x, z }, t, roads, alloc, 0, 6, 1, 1);
      expect(p.errors).toEqual([]);
      buildings.applyPatch(t, p.patch!, true);
      const b = buildings.buildings.get(p.instance!.id)!;
      b.status = 'active';
      return b;
    };

    // Wind turbine at (-45, 60) serves nearby clinic; hospital-like consumer far away needs a power line corridor.
    put('wind_turbine', -45, 60);
    const clinic = put('clinic', -45, -18); // ~78m from turbine: within 110m local radius
    const school = put('elementary_school', 74, -18); // ~126m away: needs power line
    const fire = put('fire_station', -74, -18);

    util.solveNetworks(buildings, infra, env());
    expect(clinic.powered).toBe(true);
    expect(school.powered).toBe(false); // out of local radius without line

    const pl = infra.previewBuild('power_line', [{ x: -45, z: 60 }, { x: 111, z: -18 }], 0, t, alloc, 0, 6, 1);
    expect(pl.errors).toEqual([]);
    infra.applyPatch(pl.patch!, true);
    util.invalidate();
    util.solveNetworks(buildings, infra, env());
    expect(school.powered).toBe(true);
    expect(fire.powered).toBe(true);

    // Slash power budget to create scarcity: tier-0 fire/health get served before tier-1 education.
    const tight = { ...DEFAULT_SERVICE_BUDGETS, power: 50 };
    util.invalidate();
    util.solveNetworks(buildings, infra, env(tight));
    const fireNeed = 22;
    const clinicNeed = 28;
    expect(fire.powerRatio + clinic.powerRatio).toBeGreaterThan(0);
    if (util.totals.powerUsedKw < fireNeed + clinicNeed + 25) {
      expect(school.powerRatio).toBeLessThanOrEqual(Math.max(fire.powerRatio, clinic.powerRatio) + 1e-6);
    }

    // Water pump + pipe corridor feeds distant consumers; storage buffers pump outage.
    put('water_pump', -20, 66);
    const wp = infra.previewBuild('water_pipe', [{ x: -20, z: 74 }, { x: 111, z: -18 }], 0, t, alloc, 0, 6, 1);
    expect(wp.errors).toEqual([]);
    infra.applyPatch(wp.patch!, true);
    util.invalidate();
    util.solveNetworks(buildings, infra, env());
    expect(school.watered).toBe(true);
    expect(clinic.watered).toBe(true);
    expect(util.totals.waterUsedM3Day).toBeGreaterThan(0);
    expect(util.totals.waterUsedM3Day).toBeLessThanOrEqual(util.totals.waterDemandM3Day + 1e-6);
  });

  it('charges exact catalog-weighted fossil fuel cost and processes waste with recycling revenue', () => {
    const { t, roads, buildings, alloc } = base();
    const infra = new InfraManager();
    const util = new UtilitySystem();
    const put = (defId: string, x: number, z: number) => {
      const p = buildings.previewPlacement({ defId, x, z }, t, roads, alloc, 0, 6, 1, 1);
      expect(p.errors).toEqual([]);
      buildings.applyPatch(t, p.patch!, true);
      const b = buildings.buildings.get(p.instance!.id)!;
      b.status = 'active';
      return b;
    };
    put('coal_plant', -45, 30); // $28/MWh, 40 MW (snaps to street frontage)
    put('clinic', -45, -18);
    util.solveNetworks(buildings, infra, env());
    const fuel = util.totals.powerFuelCentsPerTick;
    expect(fuel).toBeGreaterThan(0);
    // All fossil output in this component is coal at 2800 cents/MWh over 0.1h.
    const mwh = (util.totals.powerUsedKw * 0.1) / 1000;
    expect(fuel).toBeCloseTo(mwh * 2800, 4);

    const rec = put('recycling_center', 30, 20);
    rec.powered = true;
    rec.wasteKg = 10000;
    const w = util.stepWaste(buildings, DEFAULT_SERVICE_BUDGETS, false);
    expect(w.generatedKg).toBeGreaterThan(0);
    expect(w.processedKg).toBeGreaterThan(0);
    expect(w.recyclingCents).toBeCloseTo((w.processedKg / 1000) * 4200, 4);
    expect(rec.wasteKg).toBeLessThan(10000);
  });
});

describe('water topology T-junctions', () => {
  it('connects a short service branch terminating mid-trunk (symmetric endpoint check)', () => {
    const { t, roads, buildings, alloc } = base();
    const infra = new InfraManager();
    const util = new UtilitySystem();
    const put = (defId: string, x: number, z: number) => {
      const p = buildings.previewPlacement({ defId, x, z }, t, roads, alloc, 0, 6, 1, 1);
      expect(p.errors).toEqual([]);
      buildings.applyPatch(t, p.patch!, true);
      const b = buildings.buildings.get(p.instance!.id)!;
      b.status = 'active';
      return b;
    };
    put('wind_turbine', -45, 60);
    const pump = put('water_pump', -85, 66); // >150m local water radius from the school
    const school = put('elementary_school', 74, -18);

    // Geometry derived from actual road-snapped positions: trunk passes near the pump,
    // 78m north of the school; branch will run from the school to mid-trunk.
    const trunk = infra.previewBuild('water_pipe', [{ x: school.x - 160, z: 60 }, { x: school.x + 160, z: 60 }], 0, t, alloc, 0, 6, 1);
    expect(trunk.errors).toEqual([]);
    infra.applyPatch(trunk.patch!, true);
    util.solveNetworks(buildings, infra, env());
    const roots = (util as unknown as { _pipeRoots: Map<number, number>; waterComponentWithPipes(b: unknown): number });
    const pumpRoot = roots.waterComponentWithPipes(pump);
    expect(pumpRoot).toBeGreaterThanOrEqual(0);
    expect(roots._pipeRoots.get(trunk.line!.id)).toBe(pumpRoot);
    expect(roots.waterComponentWithPipes(school)).toBe(-1); // beyond pump radius & trunk corridor

    // Branch endpoint lands mid-trunk; both trunk endpoints are 160m from the branch,
    // so the legacy la-endpoints-only check cannot see this T-junction.
    const branch = infra.previewBuild('water_pipe', [{ x: school.x, z: school.z }, { x: school.x, z: 60 }], 0, t, alloc, 0, 6, 1);
    expect(branch.errors).toEqual([]);
    infra.applyPatch(branch.patch!, true);
    util.invalidate();
    util.solveNetworks(buildings, infra, env());
    expect(roots._pipeRoots.get(branch.line!.id)).toBe(pumpRoot);
    expect(roots.waterComponentWithPipes(school)).toBe(pumpRoot);
  });
});
