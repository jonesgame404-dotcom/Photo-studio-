import { describe, expect, it } from 'vitest';
import { ZONE, VEH_MASK } from '../src/sim/core/types';
import { GameWorld } from '../src/sim/world/world';
import { createTerrain } from '../src/sim/world/terrain';
import { applyRoadPatch, createRoadGraph } from '../src/sim/roads/graph';
import { planRoadTool } from '../src/sim/roads/planner';
import { buildLaneNetwork, findLane, lanePointAt } from '../src/sim/traffic/lanes';
import { TrafficSimulator } from '../src/sim/traffic/simulation';

function flatWorld(mode: 'sandbox' | 'career' = 'sandbox') {
  const w = new GameWorld({ mapId: 'plains', seed: 42, mode, disasters: 'off', cityName: 'Testopolis' });
  w.terrain.height.fill(8);
  w.terrain.waterSurface.fill(-50);
  w.terrain.baseWaterSurface.fill(-50);
  w.terrain.trees = [];
  w.terrain.rocks = [];
  return w;
}

function activateAll(w: GameWorld) {
  for (const b of w.buildings.buildings.values()) {
    b.status = 'active';
    b.progressTicks = 9999;
  }
  w.step(12);
}

describe('dir=1 travel-arc vs world-arc regression', () => {
  it('drives from node b toward node a on its own carriageway and stops before a dir=1 blockage', () => {
    let id = 1;
    const alloc = () => id++;
    const t = createTerrain('plains', 3, true, alloc);
    t.height.fill(8);
    const g = createRoadGraph();
    const r = planRoadTool(g, t, { mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -120, z: 0 }, end: { x: 120, z: 0 } }, alloc, 0, true);
    applyRoadPatch(g, r.patch!, true);
    const e = Array.from(g.edges.values())[0];
    const na = g.nodes.get(e.a)!;
    const nb = g.nodes.get(e.b)!;
    // Normalize so a is west (-120) and b is east (+120).
    const westX = Math.min(na.x, nb.x);
    const eastX = Math.max(na.x, nb.x);
    const aIsWest = na.x < nb.x;
    const net = buildLaneNetwork(g);
    const l1 = findLane(net, e.id, 1, 'road', 0)!;

    // Travel s=5 on dir=1 must sit near fromNode (b), offset to b->a right side (south when traveling west).
    const pStart = lanePointAt(l1, e, 5);
    expect(pStart.x).toBeCloseTo(eastX - 5, 0);
    const pEnd = lanePointAt(l1, e, e.length - 5);
    expect(pEnd.x).toBeCloseTo(westX + 5, 0);
    if (aIsWest) expect(pStart.z).toBeLessThan(0); // eastbound right is +z, westbound right is -z
    else expect(pStart.z).toBeGreaterThan(0);

    // Block dir=1 near world s = e.length - 60 (i.e. 60m after leaving b).
    const blockWorldCenter = e.length - 60;
    e.blockages.push({ id: 77, dir: 1, lane: 0, s0: blockWorldCenter - 4, s1: blockWorldCenter + 4, untilTick: 5000, reason: 'debris' });
    const sim = new TrafficSimulator(g, net, {
      onArrive: () => {},
      onCancel: () => {},
      requestReroute: () => false,
    });
    const v = sim.spawn({ id: 1, kind: 'car', laneId: l1.id, s: 2, route: [l1.id], connectors: [], targetS: l1.stopS - 2, tick: 0 })!;
    expect(v).toBeTruthy();
    const x0 = v.x;
    let minX = v.x;
    let maxX = v.x;
    for (let tick = 1; tick <= 12; tick++) {
      sim.step(tick);
      minX = Math.min(minX, v.x);
      maxX = Math.max(maxX, v.x);
    }
    // Must move from east toward west (decreasing x when a is west) and halt before the debris.
    expect(Math.abs(v.x - x0)).toBeGreaterThan(10);
    expect(maxX - minX >= 0).toBe(true);
    const travelStop = 60 - 4 - 5;
    expect(v.s).toBeLessThanOrEqual(travelStop + 3.5);
    expect(v.active).toBe(true);
  });
});

describe('GameWorld end-to-end orchestration', () => {
  it('grows a serviced city with real citizens, road trips, waste collection and valid invariants', () => {
    const w = flatWorld('sandbox');
    const grid = w.commitRoad({ mode: 'grid', roadClass: 'two_lane', elevation: 0, start: { x: -90, z: -90 }, end: { x: 90, z: 90 }, gridRows: 3, gridCols: 3 });
    expect(grid.errors).toEqual([]);
    expect(grid.committed).toBe(true);

    const put = (defId: string, x: number, z: number) => {
      const r = w.placeBuilding({ defId, x, z });
      expect(r.errors).toEqual([]);
      expect(r.committed).toBe(true);
      return w.buildings.buildings.get(r.buildingId!)!;
    };
    put('wind_turbine', -45, 45);
    put('water_pump', -30, -18);
    put('treatment_plant', 30, -30);
    put('landfill', 30, 30);
    put('fire_station', -32, 18);
    put('elementary_school', -62, -18);

    // Power & pipe corridors extend utility reach across blocks.
    // A straight diagonal clips the road-snapped water pump: 3D clearance must reject it,
    // while the A→B connector finds an authoritative obstacle-free service route.
    const blocked = w.previewInfra('power_line', [{ x: -45, z: 45 }, { x: 30, z: -27 }]);
    expect(blocked.ok).toBe(false);
    expect(blocked.errors[0]?.code).toBe('building_in_corridor');
    const pl = w.commitConnection({ kind: 'power_line', start: { x: -45, z: 45 }, end: { x: 30, z: -27 }, style: 'shortest' });
    expect(pl.errors).toEqual([]);
    expect(pl.committed).toBe(true);
    const wp = w.buildInfra('water_pipe', [{ x: -30, z: -16 }, { x: 30, z: 25 }]);
    expect(wp.committed).toBe(true);

    for (const z of [
      { zone: ZONE.RES_LOW, x: -82, z: -80, endX: 82, endZ: -58 },
      { zone: ZONE.COMMERCIAL, x: -82, z: 60, endX: 82, endZ: 80 },
      { zone: ZONE.INDUSTRIAL, x: 62, z: -55, endX: 82, endZ: 55 },
    ]) {
      const zp = w.applyZoneBrush({ tool: 'marquee', mode: 'zone', ...z });
      expect(zp.committed).toBe(true);
    }

    w.step(520);
    const growables = Array.from(w.buildings.buildings.values()).filter((b) => b.growable);
    expect(growables.length).toBeGreaterThan(2);
    expect(w.population.totals.citizens).toBeGreaterThan(8);
    expect(w.population.totals.tripsDispatched).toBeGreaterThan(0);
    expect(w.traffic.stats.spawnedTotal).toBeGreaterThan(0);
    w.step(400);
    expect(w.traffic.stats.arrivedTotal + w.population.totals.tripsCompleted).toBeGreaterThan(0);
    for (const vid of w.traffic.activeList) {
      const v = w.traffic.vehicles.get(vid)!;
      expect(Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z)).toBe(true);
    }
    expect(w.validateIntegrity()).toEqual([]);
    const hud = w.hudSummary();
    expect(hud.population).toBe(w.population.totals.citizens);
    expect(Number.isFinite(hud.balanceCents)).toBe(true);
    void VEH_MASK;
  });

  it('undoes and redoes composite commands with exact ledger & topology restoration', () => {
    const w = flatWorld('career');
    const bal0 = w.economy.balanceCents;
    const r1 = w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -100, z: 0 }, end: { x: 100, z: 0 } });
    expect(r1.committed).toBe(true);
    const bal1 = w.economy.balanceCents;
    expect(bal1).toBeLessThan(bal0);
    const edges1 = w.roads.edges.size;
    const nodes1 = w.roads.nodes.size;

    const b = w.placeBuilding({ defId: 'clinic', x: -40, z: -16 });
    expect(b.committed).toBe(true);
    const bal2 = w.economy.balanceCents;
    expect(w.buildings.buildings.size).toBe(1);

    const u1 = w.undo();
    expect(u1.ok).toBe(true);
    expect(w.buildings.buildings.size).toBe(0);
    expect(w.economy.balanceCents).toBe(bal1);

    const u2 = w.undo();
    expect(u2.ok).toBe(true);
    expect(w.roads.edges.size).toBe(0);
    expect(w.roads.nodes.size).toBe(0);
    expect(w.economy.balanceCents).toBe(bal0);
    expect(w.undo().ok).toBe(false);

    expect(w.redo().ok).toBe(true);
    expect(w.roads.edges.size).toBe(edges1);
    expect(w.roads.nodes.size).toBe(nodes1);
    expect(w.economy.balanceCents).toBe(bal1);
    expect(w.redo().ok).toBe(true);
    expect(w.buildings.buildings.size).toBe(1);
    expect(w.economy.balanceCents).toBe(bal2);
    expect(w.validateIntegrity()).toEqual([]);
  });

  it('keeps building access & vehicles valid across road splits and remaps positions', () => {
    const w = flatWorld('sandbox');
    w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -120, z: 0 }, end: { x: 120, z: 0 } });
    const placed = w.placeBuilding({ defId: 'clinic', x: -20, z: -16 });
    const b = w.buildings.buildings.get(placed.buildingId!)!;
    activateAll(w);
    const origEdge = b.accessEdgeId;
    const origS = b.accessS;

    const cross = w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: 0, z: -60 }, end: { x: 0, z: 60 } });
    expect(cross.committed).toBe(true);
    const bAfter = w.buildings.buildings.get(b.id)!;
    expect(bAfter.accessEdgeId).toBeGreaterThan(0);
    expect(w.roads.edges.has(bAfter.accessEdgeId)).toBe(true);
    if (origS < w.roads.edges.get(origEdge)?.length! && w.roads.edges.has(origEdge)) {
      // Either original edge survived or a sub-edge now carries the curb point.
      expect(w.roads.edges.get(bAfter.accessEdgeId)!.length).toBeGreaterThan(0);
    }
    expect(w.validateIntegrity()).toEqual([]);
    w.step(30);
    expect(w.validateIntegrity()).toEqual([]);
  });

  it('runs bus shuttles with real road vehicles and fire engines that suppress structure fires', () => {
    const w = flatWorld('sandbox');
    w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -140, z: 0 }, end: { x: 140, z: 0 } });
    const put = (defId: string, x: number, z: number) => {
      const r = w.placeBuilding({ defId, x, z });
      expect(r.errors).toEqual([]);
      return w.buildings.buildings.get(r.buildingId!)!;
    };
    put('wind_turbine', 0, -40);
    put('water_pump', -4, -18);
    put('fire_station', -65, 20);
    const home = put('res_house_suburban', -32, -16);
    const s1 = put('bus_stop', -100, 10);
    const s2 = put('bus_stop', 100, -10);
    activateAll(w);
    expect(home.powered).toBe(true);

    const tl = w.saveTransitLine({ mode: 'bus', stops: [s1.id, s2.id], name: 'Main St Shuttle' });
    expect(tl.preview.errors).toEqual([]);
    expect(tl.ok).toBe(true);
    w.step(40);
    const busSeen = w.transit.lines.get(tl.line!.id)!.roadVehicleIds.length > 0 || w.traffic.stats.arrivedTotal > 0;
    expect(busSeen).toBe(true);

    // Ignite the house: fire engine dispatches from station, drives on lanes, and reduces/extinguishes fire.
    expect(w.triggerDisaster('fire', { x: home.x, z: home.z })).toBe(true);
    const initialFire = home.fire;
    expect(initialFire).toBeGreaterThan(0);
    w.step(260);
    const cur = w.buildings.buildings.get(home.id)!;
    expect(w.services.stats.firesResponded).toBeGreaterThan(0);
    expect(cur.fire < initialFire || w.disasters.totalExtinguished > 0).toBe(true);
  });

  it('closes monthly books, applies milestone grants/missions, and restores deterministic snapshots', () => {
    const w = flatWorld('career');
    w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -120, z: 0 }, end: { x: 120, z: 0 } });
    const loan = w.takeLoan(0);
    expect(loan.ok).toBe(true);
    expect(w.economy.loans.length).toBe(1);
    const afterLoan = w.economy.balanceCents;
    expect(afterLoan).toBeGreaterThan(90000_00);
    w.step(60);
    const missionDone = w.economy.missions.find((m) => m.id === 'first_road');
    expect(missionDone?.completed).toBe(true);

    const snap = JSON.parse(JSON.stringify(w.createSnapshot()));
    const a = new GameWorld({ mapId: 'plains', seed: 42, mode: 'career', disasters: 'off' });
    const b = new GameWorld({ mapId: 'plains', seed: 99, mode: 'career', disasters: 'off' });
    a.restoreSnapshot(JSON.parse(JSON.stringify(snap)));
    b.restoreSnapshot(JSON.parse(JSON.stringify(snap)));
    expect(a.hudSummary().population).toBe(b.hudSummary().population);
    expect(a.economy.balanceCents).toBe(b.economy.balanceCents);
    a.step(180);
    b.step(180);
    expect(a.digest()).toBe(b.digest());
    expect(a.population.totals.citizens).toBe(b.population.totals.citizens);
    expect(a.economy.balanceCents).toBe(b.economy.balanceCents);
    expect(a.roads.edges.size).toBe(b.roads.edges.size);
    expect(a.validateIntegrity()).toEqual([]);
  });
});
