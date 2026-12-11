import { describe, expect, it } from 'vitest';
import { START_TICK, TICKS_PER_MONTH, ZONE } from '../src/sim/core/types';
import { GameWorld } from '../src/sim/world/world';
import { BuildingManager } from '../src/sim/buildings/manager';
import { TransitSystem } from '../src/sim/transit/system';
import { buildTown } from './helpers/town';

function flatWorld(mode: 'sandbox' | 'career' = 'career') {
  const w = new GameWorld({ mapId: 'plains', seed: 77, mode, disasters: 'off', cityName: 'Regression Bay' });
  w.terrain.height.fill(8);
  w.terrain.waterSurface.fill(-50);
  w.terrain.baseWaterSurface.fill(-50);
  w.terrain.trees = [];
  w.terrain.rocks = [];
  return w;
}

function commitRoad(w: GameWorld, x0: number, z0: number, x1: number, z1: number) {
  const r = w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: x0, z: z0 }, end: { x: x1, z: z1 } });
  expect(r.committed).toBe(true);
}

function placeActive(w: GameWorld, defId: string, x: number, z: number) {
  const r = w.placeBuilding({ defId, x, z, snapToRoad: true });
  expect(r.committed, `${defId}@${x},${z}: ${JSON.stringify(r.errors)}`).toBe(true);
  const b = w.buildings.buildings.get(r.buildingId!)!;
  expect(b).toBeDefined();
  b.status = 'active';
  b.progressTicks = 9999;
  return b;
}

describe('start clock & economy month-boundary regressions', () => {
  it('boots at 08:00 on Y1 M1 D1 while keeping budget month start aligned to calendar M1 D1 00:00', () => {
    const w = flatWorld('career');
    expect(w.tick).toBe(START_TICK);
    expect(w.weather.hourOfDay).toBeCloseTo(8, 5);
    expect(w.weather.day).toBe(1);
    expect(w.weather.month).toBe(1);
    expect(w.economy.currentMonthStartTick).toBe(0);

    w.step(TICKS_PER_MONTH - w.tick);
    expect(w.tick).toBe(TICKS_PER_MONTH);
    expect(w.weather.month).toBe(2);
    expect(w.weather.day).toBe(1);
    expect(w.weather.hourOfDay).toBeCloseTo(0, 5);
    expect(w.economy.history.length).toBe(1);
    expect(w.economy.currentMonthStartTick).toBe(TICKS_PER_MONTH);
  });

  it('preserves unflushed sub-hour ledger accruals and residuals across snapshot/restore deterministically', () => {
    const control = flatWorld('career');
    commitRoad(control, -80, 0, 80, 0);
    control.applyZoneBrush({ tool: 'marquee', zone: ZONE.RES_LOW, x: -72, z: -28, endX: 72, endZ: -10 });
    placeActive(control, 'wind_turbine', -16, -16);
    control.step(260);
    // Land on a non-hour-boundary tick with pending fractional tax/upkeep accruals.
    control.step(3);
    expect(control.tick % 10).not.toBe(0);
    const snap = JSON.parse(JSON.stringify(control.createSnapshot()));

    const restored = flatWorld('career');
    restored.restoreSnapshot(snap);
    expect(restored.tick).toBe(control.tick);
    expect(restored.economy.balanceCents).toBe(control.economy.balanceCents);
    expect(restored.economy.ledger.sumSince(0)).toBe(control.economy.ledger.sumSince(0));
    expect(restored.digest()).toBe(control.digest());

    control.step(90);
    restored.step(90);
    expect(restored.economy.balanceCents).toBe(control.economy.balanceCents);
    expect(restored.population.totals.citizens).toBe(control.population.totals.citizens);
    expect(restored.digest()).toBe(control.digest());
  });
});

describe('construction step clock regressions', () => {
  it('finishes construction on the identical tick across BuildingManager serialize/deserialize', () => {
    const w = flatWorld('sandbox');
    commitRoad(w, -80, 0, 80, 0);
    const placed = w.placeBuilding({ defId: 'pocket_park', x: 0, z: -26, snapToRoad: true });
    expect(placed.committed).toBe(true);
    const b = Array.from(w.buildings.buildings.values())[0];
    expect(b.status).toBe('constructing');

    w.buildings.stepConstruction(w.tick + 1, 1);
    w.buildings.stepConstruction(w.tick + 2, 1);
    const midTick = w.tick + 2;
    const saved = JSON.parse(JSON.stringify(w.buildings.serialize())) as { lastStepTick?: number };
    expect(saved.lastStepTick).toBe(midTick);

    const uninterrupted = new BuildingManager();
    uninterrupted.deserialize(JSON.parse(JSON.stringify(saved)));
    const loaded = new BuildingManager();
    loaded.deserialize(saved);

    let doneA = -1;
    let doneB = -1;
    for (let t = midTick + 1; t < midTick + 400; t++) {
      if (doneA < 0 && uninterrupted.stepConstruction(t, 1).some((e) => e.kind === 'completed')) doneA = t;
      if (doneB < 0 && loaded.stepConstruction(t, 1).some((e) => e.kind === 'completed')) doneB = t;
      if (doneA > 0 && doneB > 0) break;
    }
    expect(doneA).toBeGreaterThan(midTick);
    expect(doneB).toBe(doneA);
  });

  it('restores world construction without a dt jump from pre-load state', () => {
    const w = flatWorld('sandbox');
    commitRoad(w, -80, 0, 80, 0);
    w.placeBuilding({ defId: 'pocket_park', x: 0, z: -26, snapToRoad: true });
    w.step(17);
    const snap = JSON.parse(JSON.stringify(w.createSnapshot()));

    w.step(300); // completed & clock advanced far ahead
    w.restoreSnapshot(snap);
    const control = flatWorld('sandbox');
    control.restoreSnapshot(JSON.parse(JSON.stringify(snap)));
    w.step(150);
    control.step(150);
    const bw = Array.from(w.buildings.buildings.values())[0];
    const bc = Array.from(control.buildings.buildings.values())[0];
    expect(bw.status).toBe(bc.status);
    expect(bw.progressTicks).toBeCloseTo(bc.progressTicks, 8);
  });
});

describe('transit stop progression & host adapter regressions', () => {
  it('advances non-loop lines 0->1->2->1->0->1 and loops 0->1->2->0 without terminus oscillation', () => {
    const ts = new TransitSystem();
    const nonLoop = { stops: [101, 102, 103], loop: false };
    let idx = 0;
    let dir: 1 | -1 = 1;
    const seen = [idx];
    for (let i = 0; i < 6; i++) {
      const a = ts.advanceStop(nonLoop, idx, dir);
      idx = a.nextIdx;
      dir = a.nextDir;
      seen.push(idx);
    }
    expect(seen).toEqual([0, 1, 2, 1, 0, 1, 2]);

    const fromEnd = ts.advanceStop(nonLoop, 2, -1);
    expect(fromEnd).toEqual({ nextIdx: 1, nextDir: -1 });

    const loop = { stops: [101, 102, 103], loop: true };
    expect(ts.advanceStop(loop, 2, 1)).toEqual({ nextIdx: 0, nextDir: 1 });
    expect(ts.advanceStop({ stops: [101], loop: false }, 0, 1)).toEqual({ nextIdx: 0, nextDir: 1 });
  });

  it('flips road-shuttle direction at both termini via handleRoadShuttleArrival', () => {
    const w = flatWorld('sandbox');
    commitRoad(w, -100, 0, 100, 0);
    const s1 = placeActive(w, 'bus_stop', -80, -10);
    const s2 = placeActive(w, 'bus_stop', 0, -10);
    const s3 = placeActive(w, 'bus_stop', 80, -10);
    const up = w.transit.upsertLine(
      { id: 500, mode: 'bus', stops: [s1.id, s2.id, s3.id], loop: false, active: true },
      { buildings: w.buildings, roads: w.roads, terrain: w.terrain, infra: w.infra, tick: w.tick },
      () => 900,
    );
    expect(up.line, JSON.stringify(up.preview.errors)).not.toBeNull();
    w.transit.roadAssignments.set(42, { lineId: up.line!.id, fromStop: s1.id, toStop: s2.id, nextIndex: 1, dir: 1 });

    const ctx = { tick: w.tick, buildings: w.buildings, roads: w.roads, terrain: w.terrain, infra: w.infra, zones: w.zones };
    const host = {
      dispatchRoadShuttle: () => null,
      distanceBetween: () => 10,
      hasTransitOption: () => false,
      requestTransit: () => false,
      parkingAvailableAt: () => true,
      dispatchRoadTrip: () => false,
      dispatchEmergency: () => null,
    };
    const deliver = () => {};
    const visited: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = w.transit.handleRoadShuttleArrival(42, [], ctx, host as never, deliver);
      visited.push(w.transit.roadAssignments.get(42)!.nextIndex);
      expect(r.keepVehicle).toBe(true);
    }
    expect(visited).toEqual([2, 1, 0, 1, 2]);
    expect(w.transit.roadAssignments.get(42)!.dir).toBe(-1);
  });

  it('assigns the real boarding stop id to population.waitingStop (never synthetic negative ids)', () => {
    const w = flatWorld('sandbox');
    commitRoad(w, -100, 0, 100, 0);
    const home = placeActive(w, 'pocket_park', -60, -26);
    const work = placeActive(w, 'playground', 60, -26);
    const stopA = placeActive(w, 'bus_stop', -60, -8);
    const stopB = placeActive(w, 'bus_stop', 60, -8);
    const up = w.transit.upsertLine(
      { id: 501, mode: 'bus', stops: [stopA.id, stopB.id], loop: false, active: true },
      { buildings: w.buildings, roads: w.roads, terrain: w.terrain, infra: w.infra, tick: w.tick },
      () => 901,
    );
    expect(up.line, JSON.stringify(up.preview.errors)).not.toBeNull();

    w.applyZoneBrush({ tool: 'marquee', zone: ZONE.RES_LOW, x: -76, z: -32, endX: -52, endZ: -12 });
    placeActive(w, 'wind_turbine', -40, -24);
    placeActive(w, 'water_tower', -88, -24);
    let cid = 0;
    for (let i = 0; i < 1800 && !cid; i++) {
      w.step(1);
      if (w.population.totals.citizens > 0) {
        for (let k = 0; k < w.population.capacity; k++) {
          if (w.population.active[k] && w.population.currentBuilding[k] !== 0 && w.population.inVehicle[k] === 0) { cid = k + 1; break; }
        }
      }
    }
    expect(cid, `citizens=${w.population.totals.citizens} buildings=${w.buildings.buildings.size}`).toBeGreaterThan(0);
    const ok = w.requestTransit(cid, home.id, work.id, 3);
    expect(ok).toBe(true);
    expect(w.transit.lastRideStopId).toBe(stopA.id);
    expect(w.population.waitingStop[cid - 1]).toBe(stopA.id);
    expect(w.population.waitingStop[cid - 1]).toBeGreaterThan(0);
  });

  it('falls back to Euclidean distance when curb road edges were demolished (no fake origin edge)', () => {
    const w = flatWorld('sandbox');
    commitRoad(w, -100, 200, 100, 200);
    const a = placeActive(w, 'clinic', -58, 182);
    const b = placeActive(w, 'clinic', 58, 182);
    expect(a.accessEdgeId).not.toBe(0);
    // Simulate stale accessEdgeId after demolition.
    a.accessEdgeId = 999991;
    b.accessEdgeId = 999992;
    const d = w.distanceBetween(a.id, b.id);
    expect(Number.isFinite(d)).toBe(true);
    expect(d).toBeCloseTo(Math.hypot(a.x - b.x, a.z - b.z), 5);
  });
});

describe('road patch / undo-redo with live traffic', () => {
  it('swaps lane network into MobilityRouter before synchronous reroutes during undo/redo', () => {
    const { world: w } = buildTown('plains', 2026, 'sandbox');
    w.step(500);
    expect(w.traffic.stats.activeVehicles).toBeGreaterThan(0);
    const digestBefore = w.persistentDigest();
    const r = w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -28, z: -76 }, end: { x: 28, z: -76 } });
    expect(r.committed).toBe(true);
    w.step(20);
    expect(w.undo().ok).toBe(true);
    w.step(20);
    expect(w.redo().ok).toBe(true);
    w.step(20);
    expect(w.undo().ok).toBe(true);
    w.step(60);
    expect(w.validateIntegrity()).toEqual([]);
    for (const v of w.traffic.vehicles.values()) {
      if (!v.active) continue;
      expect(w.net.lanes[v.laneId]).toBeDefined();
      expect(w.roads.edges.has(w.net.lanes[v.laneId].edgeId)).toBe(true);
    }
    expect(w.persistentDigest()).not.toBe(digestBefore);
  });
});
