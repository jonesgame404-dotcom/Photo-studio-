import { describe, expect, it } from 'vitest';
import { GameWorld } from '../src/sim/world/world';
import { INFO_OVERLAYS, ROAD_DEFS } from '../src/sim/config/catalog';
import { cellIndex, worldToCellX, worldToCellZ } from '../src/sim/world/terrain';
import { ZONE } from '../src/sim/core/types';
import { resourceAt } from '../src/sim/world/resources';

function flatWorld(mode: 'sandbox' | 'career' = 'sandbox') {
  const w = new GameWorld({ mapId: 'plains', seed: 7331, mode, disasters: 'off', cityName: 'Master Tools' });
  w.terrain.height.fill(8);
  w.terrain.waterSurface.fill(-50);
  w.terrain.baseWaterSurface.fill(-50);
  w.terrain.unlocked.fill(1);
  w.terrain.trees = [];
  w.terrain.rocks = [];
  w.terrain.version++;
  return w;
}

describe('master update: authoritative point-to-point tools', () => {
  it('commits a direct A→B road into the real graph with metrics and undo/redo', () => {
    const w = flatWorld();
    const preview = w.previewConnection({ kind: 'road', start: { x: -110, z: -25 }, end: { x: 110, z: -25 } });
    expect(preview.ok).toBe(true);
    expect(preview.connection!.lengthMeters).toBeCloseTo(220, 0);
    expect(preview.connection!.maxSlopePct).toBeLessThan(0.1);
    expect(w.roads.edges.size).toBe(0); // preview is side-effect free
    const done = w.commitConnection({ kind: 'road', start: { x: -110, z: -25 }, end: { x: 110, z: -25 } });
    expect(done.committed).toBe(true);
    expect(w.roads.edges.size).toBe(1);
    expect(w.validateIntegrity()).toEqual([]);
    expect(w.constructionHistory().some((h) => h.label.includes('A→B'))).toBe(true);
    expect(w.undo().ok).toBe(true);
    expect(w.roads.edges.size).toBe(0);
    expect(w.redo().ok).toBe(true);
    expect(w.roads.edges.size).toBe(1);
  });

  it('routes around a real building and creates a genuine crossing junction', () => {
    const w = flatWorld();
    expect(w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -130, z: 0 }, end: { x: 130, z: 0 } }).committed).toBe(true);
    const placed = w.placeBuilding({ defId: 'ind_heavy', x: 12, z: 28, snapToRoad: true });
    expect(placed.committed).toBe(true);
    const b = w.buildings.buildings.get(placed.buildingId!)!;
    b.status = 'active';
    const input = { kind: 'road' as const, start: { x: b.x, z: -110 }, end: { x: b.x, z: 115 } };
    const straight = w.previewConnection({ ...input, style: 'straight' });
    expect(straight.ok).toBe(false);
    const auto = w.previewConnection({ ...input, style: 'shortest' });
    expect(auto.ok).toBe(true);
    expect(auto.connection!.lengthMeters).toBeGreaterThan(225);
    const committed = w.commitConnection({ ...input, style: 'shortest' });
    expect(committed.committed).toBe(true);
    expect(w.validateIntegrity()).toEqual([]);
    expect(Array.from(w.roads.nodes.values()).some((n) => n.edges.length >= 3)).toBe(true);
    // No new centerline segment may pass through the obstacle footprint vertically at road level.
    for (const e of w.roads.edges.values()) {
      if (Math.abs(e.points[0].z) < 1 && Math.abs(e.points[e.points.length - 1].z) < 1) continue;
      for (const p of e.points) {
        if (Math.abs(p.z - b.z) < 20) expect(Math.abs(p.x - b.x)).toBeGreaterThan(20);
      }
    }
  });

  it('connects snapped utility endpoints through the actual infrastructure network', () => {
    const w = flatWorld();
    expect(w.commitRoad({ mode: 'grid', roadClass: 'two_lane', elevation: 0, start: { x: -100, z: -100 }, end: { x: 100, z: 100 }, gridRows: 2, gridCols: 2 }).committed).toBe(true);
    const a = w.placeBuilding({ defId: 'wind_turbine', x: -62, z: -62, snapToRoad: true });
    const b = w.placeBuilding({ defId: 'substation', x: 62, z: 62, snapToRoad: true });
    expect(a.committed && b.committed).toBe(true);
    const ba = w.buildings.buildings.get(a.buildingId!)!, bb = w.buildings.buildings.get(b.buildingId!)!;
    ba.status = bb.status = 'active';
    const done = w.commitConnection({ kind: 'power_line', start: { x: ba.x, z: ba.z }, end: { x: bb.x, z: bb.z } });
    expect(done.committed).toBe(true);
    const line = Array.from(w.infra.lines.values()).at(-1)!;
    expect(line.aBuilding).toBe(ba.id);
    expect(line.bBuilding).toBe(bb.id);
    w.utilities.invalidate();
    w.step(2);
    expect(bb.powerRatio).toBeGreaterThan(0);
  });

  it('inserts real ramps when an automatic highway meets a city street', () => {
    const w = flatWorld();
    expect(w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -180, z: -100 }, end: { x: 180, z: -100 } }).committed).toBe(true);
    expect(w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -180, z: 100 }, end: { x: 180, z: 100 } }).committed).toBe(true);
    const done = w.commitConnection({ kind: 'highway', start: { x: -80, z: -100 }, end: { x: 80, z: 100 } });
    expect(done.errors).toEqual([]);
    expect(done.committed).toBe(true);
    expect(Array.from(w.roads.edges.values()).filter((e) => e.roadClass === 'ramp').length).toBeGreaterThanOrEqual(2);
    expect(w.validateIntegrity()).toEqual([]);
  });
});

describe('master update: terrain, districts, resources and freight', () => {
  it('supports true flatten plateaus, Gaussian soften, lake basins and selectable falloff', () => {
    const w = flatWorld();
    for (let i = 0; i < w.terrain.height.length; i++) w.terrain.height[i] = 8 + Math.sin(i * 0.13) * 5;
    const flat = w.applyTerrain({ tool: 'flatten', x: 0, z: 0, radius: 30, strength: 0.4, targetHeight: 14 });
    expect(flat.committed).toBe(true);
    for (let z = -3; z <= 3; z++) for (let x = -3; x <= 3; x++) expect(w.terrain.height[cellIndex(144 + x, 144 + z)]).toBeCloseTo(14, 4);
    expect(w.undo().ok).toBe(true);
    const constant = w.previewTerrain({ tool: 'raise', x: 80, z: 80, radius: 24, strength: 0.5, falloff: 'constant' });
    const linear = w.previewTerrain({ tool: 'raise', x: 80, z: 80, radius: 24, strength: 0.5, falloff: 'linear' });
    expect(constant.terrainPreview!.volumeM3).toBeGreaterThan(linear.terrainPreview!.volumeM3 * 1.8);
    const lake = w.applyTerrain({ tool: 'lake', x: -100, z: 100, radius: 22, strength: 0.8, targetHeight: 7.5 });
    expect(lake.committed).toBe(true);
    const ci = cellIndex(worldToCellX(-100), worldToCellZ(100));
    expect(w.terrain.waterSurface[ci]).toBeCloseTo(7.5, 3);
    expect(w.terrain.height[ci]).toBeLessThan(6);
    expect(w.undo().ok).toBe(true);
  });

  it('makes district naming, specialization, local taxes and deletion atomic undoable commands', () => {
    const w = flatWorld();
    const d = w.createDistrict('Ore Ward');
    expect(w.updateDistrict(d.id, { color: '#ff8800', specialization: 'ore', taxRates: { ...d.taxRates, ind: 14 } }).ok).toBe(true);
    expect(w.applyZoneBrush({ tool: 'marquee', mode: 'district', zone: ZONE.NONE, districtId: d.id, x: -20, z: -20, endX: 20, endZ: 20 }).committed).toBe(true);
    expect(w.zones.districts.get(d.id)!.specialization).toBe('ore');
    expect(w.zones.districts.get(d.id)!.taxRates.ind).toBe(14);
    expect(w.undo().ok).toBe(true); // unpaint
    expect(w.undo().ok).toBe(true); // update
    expect(w.zones.districts.get(d.id)!.specialization).toBe('none');
    expect(w.deleteDistrict(d.id).ok).toBe(true);
    expect(w.zones.districts.has(d.id)).toBe(false);
    expect(w.undo().ok).toBe(true);
    expect(w.zones.districts.get(d.id)!.name).toBe('Ore Ward');
  });

  it('provides deterministic finite resource fields and all 24 analytical overlays', () => {
    const w = flatWorld();
    const i = cellIndex(144, 144);
    expect(resourceAt(w.terrain, 0, 0, 'agriculture')).toBeGreaterThanOrEqual(0);
    expect(resourceAt(w.terrain, 0, 0, 'agriculture')).toBeLessThanOrEqual(1);
    expect(INFO_OVERLAYS).toHaveLength(24);
    for (const id of INFO_OVERLAYS) {
      const v = w.overlaySample(id, i);
      expect(Number.isFinite(v), id).toBe(true);
      expect(v, id).toBeGreaterThanOrEqual(0);
      expect(v, id).toBeLessThanOrEqual(1);
    }
  });

  it('produces resource-scaled goods and dispatches real freight trucks to shops', () => {
    const w = flatWorld();
    expect(w.commitRoad({ mode: 'straight', roadClass: 'four_lane', elevation: 0, start: { x: -150, z: 0 }, end: { x: 150, z: 0 } }).committed).toBe(true);
    const ir = w.placeBuilding({ defId: 'ind_workshop', x: -70, z: 22, snapToRoad: true });
    const cr = w.placeBuilding({ defId: 'com_corner_shop', x: 70, z: -22, snapToRoad: true });
    expect(ir.committed && cr.committed).toBe(true);
    const ind = w.buildings.buildings.get(ir.buildingId!)!, com = w.buildings.buildings.get(cr.buildingId!)!;
    for (const [x, z] of [[-70, 55], [70, -55]] as const) {
      const turbine = w.placeBuilding({ defId: 'wind_turbine', x, z, snapToRoad: false });
      expect(turbine.committed).toBe(true);
      w.buildings.buildings.get(turbine.buildingId!)!.status = 'active';
    }
    ind.status = com.status = 'active';
    for (const [x, z] of [[-115, -20], [-95, 20], [105, 20], [125, -20]] as const) {
      const home = w.placeBuilding({ defId: 'res_house_suburban', x, z, snapToRoad: true });
      expect(home.committed).toBe(true);
      w.buildings.buildings.get(home.buildingId!)!.status = 'active';
    }
    ind.workers = 16; com.workers = 8;
    ind.powered = com.powered = ind.watered = com.watered = true;
    w.step(420);
    const freightArrived = com.goodsTonnes > 0 || Array.from(w.traffic.vehicles.values()).some((v) => v.active && v.kind === 'truck' && v.cargoTonnes > 0);
    expect(freightArrived).toBe(true);
    expect(ind.goodsTonnes).toBeGreaterThanOrEqual(0);
    expect(ROAD_DEFS.asymmetric.lanesFwd).not.toEqual(ROAD_DEFS.asymmetric.lanesBack);
    expect(w.zones.zone[0] === ZONE.NONE).toBe(true);
  });
});

describe('master update: editing, atomic demolition and tool confirmation', () => {
  it('moves, duplicates and replaces buildings through undoable patches without corrupting indexes', () => {
    const w = flatWorld();
    expect(w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -90, z: 0 }, end: { x: 90, z: 0 } }).committed).toBe(true);
    const clinic = w.placeBuilding({ defId: 'clinic', x: -40, z: 14 });
    expect(clinic.committed).toBe(true);
    const id = clinic.buildingId!;
    const original = w.buildings.buildings.get(id)!;

    const moved = w.commitBuildingEdit(id, 'move', { x: 40, z: 14 });
    expect(moved.committed).toBe(true);
    const afterMove = w.buildings.buildings.get(id)!;
    expect(afterMove.id).toBe(id);
    expect(Math.abs(afterMove.x - 40)).toBeLessThan(20);
    expect(w.buildings.buildings.size).toBe(1);
    expect(w.undo().ok).toBe(true);
    expect(w.buildings.buildings.get(id)!.x).toBe(original.x);
    expect(w.redo().ok).toBe(true);

    const blocker = w.placeBuilding({ defId: 'wind_turbine', x: -10, z: 60, snapToRoad: false });
    expect(blocker.committed).toBe(true);
    const rejected = w.commitBuildingEdit(id, 'move', { x: -10, z: 60, snapToRoad: false });
    expect(rejected.committed).toBe(false);
    // Failed preview temporarily hides the source; it must be fully restored.
    expect(w.buildings.buildings.get(id)).toBeTruthy();
    const live = w.buildings.buildings.get(id)!;
    expect(w.pickAt(live.x, live.z)).toMatchObject({ kind: 'building', id });

    const dup = w.commitBuildingEdit(id, 'duplicate', { x: -70, z: 14 });
    expect(dup.committed).toBe(true);
    expect(w.buildings.buildings.size).toBe(3);

    const replaced = w.commitBuildingEdit(id, 'replace', { defId: 'hospital' });
    expect(replaced.committed).toBe(true);
    expect(w.buildings.buildings.get(id)!.defId).toBe('hospital');
    expect(w.undo().ok).toBe(true);
    expect(w.buildings.buildings.get(id)!.defId).toBe('clinic');
  });

  it('demolishes a marquee selection as one atomic command with one undo step', () => {
    const w = flatWorld();
    w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -60, z: 0 }, end: { x: 60, z: 0 } });
    const b = w.placeBuilding({ defId: 'wind_turbine', x: 0, z: 25, snapToRoad: false });
    const infra = w.buildInfra('power_line', [{ x: -50, z: 45 }, { x: 50, z: 45 }]);
    expect(infra.committed).toBe(true);
    const roadId = w.roads.edges.keys().next().value!;
    const beforeHistory = w.history.executed().length;
    const res = w.demolishSelection({ buildingIds: [b.buildingId!], roadIds: [roadId], infraIds: [infra.infraPreview?.line?.id ?? w.infra.lines.keys().next().value!] });
    expect(res.committed).toBe(true);
    expect(w.history.executed().length).toBe(beforeHistory + 1);
    expect(w.roads.edges.size).toBe(0);
    expect(w.buildings.buildings.size).toBe(0);
    expect(w.infra.lines.size).toBe(0);
    expect(w.undo().ok).toBe(true);
    expect(w.roads.edges.size).toBe(1);
    expect(w.buildings.buildings.size).toBe(1);
    expect(w.infra.lines.size).toBe(1);

    const empty = w.demolishSelection({});
    expect(empty.committed).toBe(false);
    expect(w.history.executed().length).toBe(beforeHistory); // undo popped the demolition; empty selection adds nothing
  });

  it('holds A→B tool previews until explicit confirm and clears them on cancel', async () => {
    const { ToolController } = await import('../src/app/tools');
    const w = flatWorld();
    const t = new ToolController({
      world: () => w,
      renderer: () => ({ screenToGroundLocal: (lx: number, ly: number) => ({ x: lx, y: 8, z: ly }) }) as never,
      onFeedback: () => {},
      onChanged: () => {},
      dragIntentFor: () => 'tool',
    });
    t.activate({ kind: 'connection', group: 'connect', label: 'A→B Road', connectionKind: 'road', roadClass: 'two_lane', elevation: 0 });
    t.tap(-60, 0, false);
    expect(w.roads.edges.size).toBe(0);
    t.tap(60, 0, false);
    expect(t.pendingConnection?.preview.ok).toBe(true);
    expect(w.roads.edges.size).toBe(0);
    t.cancel();
    expect(t.pendingConnection).toBeNull();
    expect(w.roads.edges.size).toBe(0);

    t.strokeStart(-60, 0, false);
    t.strokeMove(0, 0);
    t.strokeEnd(60, 0);
    expect(t.pendingConnection?.preview.ok).toBe(true);
    expect(w.roads.edges.size).toBe(0);
    expect(t.confirmConnection()).toBe(true);
    expect(w.roads.edges.size).toBeGreaterThan(0);
    expect(t.pendingConnection).toBeNull();
  });
});

describe('master update: transit rider integrity', () => {
  function syntheticCitizen(w: GameWorld, cid: number, home: number) {
    (w.population as unknown as { ensureCapacity(n: number): void }).ensureCapacity(cid + 2);
    const i = cid - 1;
    w.population.active[i] = 1;
    w.population.home[i] = home;
    w.population.currentBuilding[i] = home;
    w.population.count = Math.max(w.population.count, cid);
  }

  it('does not teleport mixed-destination riders to the first rider’s destination at a regional gateway', async () => {
    const { TransitSystem } = await import('../src/sim/transit/system');
    const w = flatWorld();
    const a = w.placeBuilding({ defId: 'wind_turbine', x: -200, z: 0, snapToRoad: false }).buildingId!;
    const b = w.placeBuilding({ defId: 'wind_turbine', x: 200, z: 0, snapToRoad: false }).buildingId!;
    const c = w.placeBuilding({ defId: 'wind_turbine', x: -200, z: 320, snapToRoad: false }).buildingId!;
    const ts = new TransitSystem();
    const line = { id: 1, mode: 'train', stops: [a, -1, b, c], loop: false, totalAlightings: 0, totalBoardings: 0, revenueCents: 0, fareCents: 100 };
    const onboard = [
      { citizenId: 11, destBuilding: b, purpose: 0 },
      { citizenId: 12, destBuilding: c, purpose: 1 },
    ];
    const delivered: Array<{ ids: number[]; bid: number }> = [];
    const deliver = (ids: number[], bid: number) => delivered.push({ ids: [...ids], bid });
    // Passing the gateway must keep both city-bound riders onboard.
    (ts as unknown as { serveStop: (...args: unknown[]) => number }).serveStop(line, -1, onboard, false, null, w.buildings, w.zones, 10, deliver);
    expect(delivered).toEqual([]);
    expect(onboard.map((p) => p.citizenId)).toEqual([11, 12]);
    // At stop B only rider 11 alights, heading to their own destination B (never C).
    (ts as unknown as { serveStop: (...args: unknown[]) => number }).serveStop(line, b, onboard, false, null, w.buildings, w.zones, 20, deliver);
    expect(onboard.map((p) => p.citizenId)).toEqual([12]);
    expect(ts.egress.map((e) => [e.citizenId, e.destBuilding])).toEqual([[11, b]]);
    // At stop C the remaining rider alights to C as well.
    (ts as unknown as { serveStop: (...args: unknown[]) => number }).serveStop(line, c, onboard, false, null, w.buildings, w.zones, 30, deliver);
    expect(onboard).toEqual([]);
    expect(ts.egress.map((e) => [e.citizenId, e.destBuilding])).toEqual([[11, b], [12, c]]);
  });

  it('recovers waiting and guided riders when a transit line is deleted', () => {
    const w = flatWorld();
    w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -80, z: 0 }, end: { x: 80, z: 0 } });
    const home = w.placeBuilding({ defId: 'clinic', x: -40, z: 14 }).buildingId!;
    const stopA = w.placeBuilding({ defId: 'wind_turbine', x: -20, z: 40, snapToRoad: false }).buildingId!;
    const dest = w.placeBuilding({ defId: 'wind_turbine', x: 40, z: 40, snapToRoad: false }).buildingId!;
    syntheticCitizen(w, 1, home);
    syntheticCitizen(w, 2, home);
    w.population.onTripDispatched([1, 2], 0, stopA, home, dest, 2);
    const line = {
      id: 900, name: 'Test Metro', mode: 'metro' as const, color: '#fff', stops: [stopA, dest], loop: false, active: true,
      fareCents: 100, maxVehicles: 2, nextDispatchTick: 0, headwayTicks: 60, roadVehicleIds: [], guidedVehicleIds: [901],
      onboard: 1, waiting: 1, totalBoardings: 1, totalAlightings: 0, revenueCents: 0, createdTick: 0,
    };
    w.transit.lines.set(900, line);
    w.transit.stopQueues.set(stopA, [{ citizenId: 1, originBuilding: home, destBuilding: dest, purpose: 2, readyTick: 0, lineId: 900, enqueuedTick: 0 }]);
    w.transit.guided.set(901, { id: 901, lineId: 900, leg: 0, passengers: [{ citizenId: 2, destBuilding: dest, purpose: 2 }] } as never);
    expect(w.removeTransitLine(900).ok).toBe(true);
    for (const cid of [1, 2]) {
      expect(w.population.waitingStop[cid - 1]).toBe(0);
      expect(w.population.inVehicle[cid - 1]).toBe(0);
      expect(w.population.currentBuilding[cid - 1]).toBe(stopA);
    }
  });

  it('requeues guided onboard riders after save/load instead of stranding them', () => {
    const w = flatWorld();
    const home = w.placeBuilding({ defId: 'wind_turbine', x: -60, z: 40, snapToRoad: false }).buildingId!;
    const stopA = w.placeBuilding({ defId: 'wind_turbine', x: -20, z: 40, snapToRoad: false }).buildingId!;
    const dest = w.placeBuilding({ defId: 'wind_turbine', x: 40, z: 40, snapToRoad: false }).buildingId!;
    syntheticCitizen(w, 1, home);
    w.population.onTripDispatched([1], 0, stopA, home, dest, 0);
    w.transit.lines.set(900, {
      id: 900, name: 'Restored Metro', mode: 'metro' as const, color: '#fff', stops: [stopA, dest], loop: false, active: true,
      fareCents: 100, maxVehicles: 2, nextDispatchTick: 0, headwayTicks: 60, roadVehicleIds: [], guidedVehicleIds: [],
      onboard: 1, waiting: 0, totalBoardings: 1, totalAlightings: 0, revenueCents: 0, createdTick: 0,
    });
    // Citizen 1 is aboard a guided consist: waitingStop set, but absent from stopQueues.
    const snap = w.createSnapshot();
    const w2 = flatWorld();
    w2.restoreSnapshot(JSON.parse(JSON.stringify(snap)));
    const q = w2.transit.stopQueues.get(stopA) ?? [];
    expect(q.some((x) => x.citizenId === 1 && x.destBuilding === dest && x.lineId === 900)).toBe(true);
    expect(w2.population.waitingStop[0]).toBe(stopA);
    expect(w2.population.destBuilding[0]).toBe(dest);
  });
});
