import { describe, expect, it } from 'vitest';
import { VEH_MASK } from '../src/sim/core/types';
import { createTerrain } from '../src/sim/world/terrain';
import { applyRoadPatch, createRoadGraph, type RoadGraph } from '../src/sim/roads/graph';
import { planRoadTool } from '../src/sim/roads/planner';
import { buildLaneNetwork, findLane, laneKey, type LaneNetwork } from '../src/sim/traffic/lanes';
import { Pathfinder } from '../src/sim/traffic/pathfinding';
import { TrafficSimulator, VEHICLE_SPECS, type Vehicle } from '../src/sim/traffic/simulation';

function gridWorld() {
  let id = 1;
  const alloc = () => id++;
  const t = createTerrain('plains', 4, true, alloc);
  t.height.fill(8);
  const g = createRoadGraph();
  const add = (mode: 'straight' | 'grid', opts: Record<string, unknown>) => {
    const r = planRoadTool(g, t, { mode, roadClass: 'two_lane', elevation: 0, ...opts } as never, alloc, 0, true);
    expect(r.errors).toEqual([]);
    applyRoadPatch(g, r.patch!, true);
  };
  add('grid', { start: { x: -100, z: -100 }, end: { x: 100, z: 100 }, gridRows: 3, gridCols: 3 });
  return { t, g, alloc };
}

function edgeBetween(g: RoadGraph, x0: number, z0: number, x1: number, z1: number) {
  const e = Array.from(g.edges.values()).find((edge) => {
    const a = g.nodes.get(edge.a)!;
    const b = g.nodes.get(edge.b)!;
    return (Math.abs(a.x - x0) < 2 && Math.abs(a.z - z0) < 2 && Math.abs(b.x - x1) < 2 && Math.abs(b.z - z1) < 2)
      || (Math.abs(b.x - x0) < 2 && Math.abs(b.z - z0) < 2 && Math.abs(a.x - x1) < 2 && Math.abs(a.z - z1) < 2);
  });
  expect(e).toBeDefined();
  return e!;
}

describe('lane network & A* pathfinding', () => {
  it('builds directed right-hand lanes and junction connectors on a grid', () => {
    const { g } = gridWorld();
    const net = buildLaneNetwork(g);
    expect(net.lanes.length).toBeGreaterThan(40);
    expect(net.connectors.length).toBeGreaterThan(60);
    const e = edgeBetween(g, -100, -100, 0, -100);
    const l0 = findLane(net, e.id, 0, 'road', 0)!;
    const l1 = findLane(net, e.id, 1, 'road', 0)!;
    expect(l0.rightOffset).toBeGreaterThan(0);
    expect(l1.rightOffset).toBeLessThan(0);
    expect((l0.mask & VEH_MASK.CAR) !== 0).toBe(true);
    expect(l0.outgoing.length).toBeGreaterThan(0);
  });

  it('routes across multiple turns deterministically and caches repeated queries', () => {
    const { g } = gridWorld();
    const net = buildLaneNetwork(g);
    const pf = new Pathfinder(net);
    const eStart = edgeBetween(g, -100, -100, 0, -100);
    const a = g.nodes.get(eStart.a)!;
    const dir: 0 | 1 = a.x < -50 ? 0 : 1;
    const start = findLane(net, eStart.id, dir)!;
    const eEnd = edgeBetween(g, 0, 100, 100, 100);
    const goal = findLane(net, eEnd.id, 0)!;
    const r1 = pf.findRoute(net, g, { fromLane: start.id, fromS: start.startS + 3, toLane: goal.id, toS: goal.length * 0.6, mask: VEH_MASK.CAR });
    expect(r1.status).toBe('ok');
    expect(r1.path!.lanes.length).toBeGreaterThanOrEqual(3);
    expect(r1.path!.connectors.length).toBe(r1.path!.lanes.length - 1);
    const r2 = pf.findRoute(net, g, { fromLane: start.id, fromS: start.startS + 3, toLane: goal.id, toS: goal.length * 0.6, mask: VEH_MASK.CAR });
    expect(r2.path!.lanes).toEqual(r1.path!.lanes);
    expect(pf.stats.cacheHits).toBeGreaterThan(0);
  });

  it('respects one-way direction and vehicle-class masks', () => {
    let id = 1;
    const alloc = () => id++;
    const t = createTerrain('plains', 1, true, alloc);
    t.height.fill(8);
    const g = createRoadGraph();
    const r = planRoadTool(g, t, { mode: 'straight', roadClass: 'one_way', elevation: 0, start: { x: -80, z: 0 }, end: { x: 80, z: 0 } }, alloc, 0, true);
    applyRoadPatch(g, r.patch!, true);
    const net = buildLaneNetwork(g);
    const e = Array.from(g.edges.values())[0];
    expect(findLane(net, e.id, 1, 'road', 0)).toBeUndefined();
    const fwd0 = findLane(net, e.id, 0, 'road', 0)!;
    const fwd1 = findLane(net, e.id, 0, 'road', 1)!;
    expect(fwd0).toBeDefined();
    expect(fwd1).toBeDefined();
    expect(findLane(net, e.id, 0, 'road', 0)!.key).toBe(laneKey(e.id, 0, 'road', 0));
  });

  it('defers work when per-tick expansion budget is exhausted', () => {
    const { g } = gridWorld();
    const net = buildLaneNetwork(g);
    const pf = new Pathfinder(net, { maxExpansionsPerTick: 500, maxExpansionsPerSearch: 300 });
    const lanes = net.lanes.filter((l) => l.kind === 'road');
    let resolved = 0;
    for (let i = 0; i < 20; i++) {
      pf.enqueue({ fromLane: lanes[i % lanes.length].id, fromS: 2, toLane: lanes[(i * 7 + 3) % lanes.length].id, toS: 10, mask: VEH_MASK.CAR }, 0, () => { resolved++; });
    }
    pf.processQueue(net, g, 0);
    expect(resolved).toBeGreaterThan(0);
    expect(resolved).toBeLessThan(20);
    for (let k = 0; k < 20 && pf.queueLength > 0; k++) pf.processQueue(net, g, k);
    expect(pf.queueLength).toBe(0);
    expect(resolved).toBe(20);
  });
});

describe('vehicle kinematics, signals and collision-free following', () => {
  function runTraffic(numCars: number, ticks: number) {
    const { g } = gridWorld();
    const net: LaneNetwork = buildLaneNetwork(g);
    const pf = new Pathfinder(net, { maxExpansionsPerTick: 100000 });
    const arrived: Vehicle[] = [];
    const pending: Array<{ v: Vehicle; goalLane: number; goalS: number }> = [];
    let sim!: TrafficSimulator;
    const routeFor = (v: Vehicle, goalLane: number, goalS: number) => {
      pf.enqueue({ fromLane: v.laneId, fromS: v.s, toLane: goalLane, toS: goalS, mask: v.mask, priority: 1 }, 0, (res) => {
        if (res.status === 'ok' && res.path && v.active) sim.assignRoute(v, res.path.lanes, res.path.connectors, goalS);
        else if (v.active) sim.cancelVehicle(v, 'unreachable');
      });
    };
    sim = new TrafficSimulator(g, net, {
      onArrive: (v) => arrived.push({ ...v }),
      onCancel: () => {},
      requestReroute: (v) => {
        const p = pending.find((x) => x.v.id === v.id);
        if (!p) return false;
        routeFor(v, p.goalLane, p.goalS);
        return true;
      },
    });

    const roadLanes = net.lanes.filter((l) => l.kind === 'road' && l.length > 40);
    for (let i = 0; i < numCars; i++) {
      const sl = roadLanes[(i * 5) % roadLanes.length];
      const gl = roadLanes[(i * 11 + 7) % roadLanes.length];
      const startS = sl.startS + 3 + Math.floor(i / roadLanes.length) * 9;
      const goalS = Math.min(gl.stopS - 4, gl.length * 0.6);
      const res = pf.findRoute(net, g, { fromLane: sl.id, fromS: startS, toLane: gl.id, toS: goalS, mask: VEH_MASK.CAR });
      if (res.status !== 'ok' || !res.path) continue;
      const v = sim.spawn({
        id: i + 1, kind: i % 5 === 0 ? 'truck' : 'car', laneId: sl.id, s: startS,
        route: res.path.lanes, connectors: res.path.connectors, targetS: goalS, tick: 0, tripId: i + 1,
      });
      if (v) pending.push({ v, goalLane: gl.id, goalS });
    }
    expect(sim.activeList.length).toBeGreaterThan(10);

    for (let tick = 1; tick <= ticks; tick++) {
      sim.step(tick);
      pf.processQueue(net, g, tick);
      // Hard non-overlap invariant on every lane.
      const byLane = new Map<number, Vehicle[]>();
      for (const id of sim.activeList) {
        const v = sim.vehicles.get(id)!;
        expect(Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z)).toBe(true);
        const l = net.lanes[v.laneId];
        const e = g.edges.get(l.edgeId)!;
        const defHalf = e.roadClass === 'two_lane' ? 6.2 : 14;
        // Lateral distance from centerline stays within corridor + junction transition margin.
        let minCenterDist = Infinity;
        for (let k = 0; k < e.points.length - 1; k++) {
          const a = e.points[k];
          const b = e.points[k + 1];
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const tt = Math.max(0, Math.min(1, ((v.x - a.x) * dx + (v.z - a.z) * dz) / Math.max(1e-6, dx * dx + dz * dz)));
          minCenterDist = Math.min(minCenterDist, Math.hypot(v.x - (a.x + dx * tt), v.z - (a.z + dz * tt)));
        }
        expect(minCenterDist).toBeLessThan(defHalf + 12);
        let arr = byLane.get(v.laneId);
        if (!arr) { arr = []; byLane.set(v.laneId, arr); }
        arr.push(v);
      }
      for (const arr of byLane.values()) {
        arr.sort((a, b) => b.s - a.s);
        for (let i = 0; i < arr.length - 1; i++) {
          const front = arr[i];
          const back = arr[i + 1];
          const centerGap = front.s - back.s;
          const needed = VEHICLE_SPECS[front.kind].lengthM * 0.5 + VEHICLE_SPECS[back.kind].lengthM * 0.5;
          expect(centerGap).toBeGreaterThanOrEqual(needed - 0.25);
        }
      }
    }
    return { sim, arrived };
  }

  it('moves platoons through signalled grid without overlap and completes trips', () => {
    const { sim, arrived } = runTraffic(24, 90);
    expect(arrived.length).toBeGreaterThan(8);
    expect(sim.stats.watchdogRecoveries).toBe(0);
    expect(sim.stats.maxNoProgressSeen).toBeLessThan(120);
    expect(sim.stats.avgSpeedKmh).toBeGreaterThanOrEqual(0);
  });
});
