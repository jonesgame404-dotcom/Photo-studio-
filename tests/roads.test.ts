import { describe, expect, it } from 'vitest';
import { createTerrain } from '../src/sim/world/terrain';
import {
  applyRoadPatch,
  buildDemolishPatch,
  buildUpgradePatch,
  createRoadGraph,
  deserializeRoadGraph,
  findSnap,
  remapEdgePosition,
  serializeRoadGraph,
  setEdgesRules,
  setJunctionConfig,
  validateRoadGraphIntegrity,
  type RoadGraph,
} from '../src/sim/roads/graph';
import { planRoadTool } from '../src/sim/roads/planner';
import { stableDigest } from '../src/sim/core/hash';

function setup(allUnlocked = true) {
  let id = 1;
  const alloc = () => id++;
  const t = createTerrain('plains', 11, allUnlocked, alloc);
  // Flatten central build area so grade checks are predictable.
  for (let i = 0; i < t.height.length; i++) t.height[i] = 8;
  const g = createRoadGraph();
  return { t, g, alloc };
}

function commit(g: RoadGraph, r: ReturnType<typeof planRoadTool>) {
  expect(r.errors).toEqual([]);
  expect(r.ok).toBe(true);
  expect(r.patch).not.toBeNull();
  applyRoadPatch(g, r.patch!, true);
  expect(validateRoadGraphIntegrity(g)).toEqual([]);
  return r.patch!;
}

function digestGraph(g: RoadGraph): string {
  const raw = serializeRoadGraph(g) as { nodes: unknown[]; edges: unknown[] };
  return stableDigest({
    nodes: raw.nodes.slice().sort((a, b) => (a as { id: number }).id - (b as { id: number }).id),
    edges: raw.edges.slice().sort((a, b) => (a as { id: number }).id - (b as { id: number }).id),
  });
}

describe('road placement, snapping & splitting', () => {
  it('builds a straight road with shared preview/commit pricing', () => {
    const { t, g, alloc } = setup();
    const preview = planRoadTool(g, t, { mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -100, z: 0 }, end: { x: 100, z: 0 } }, alloc, 0, false);
    expect(preview.ok).toBe(true);
    expect(preview.costCents).toBeGreaterThan(0);
    expect(g.edges.size).toBe(0); // preview does not mutate graph
    let realId = 100;
    const real = planRoadTool(g, t, { mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -100, z: 0 }, end: { x: 100, z: 0 } }, () => realId++, 0, true);
    expect(real.costCents).toBe(preview.costCents);
    expect(real.lengthMeters).toBeCloseTo(200, 0);
    commit(g, real);
    expect(g.edges.size).toBe(1);
    expect(g.nodes.size).toBe(2);
  });

  it('snaps a crossing road to an existing edge, splits both into four edges and preserves arc mapping', () => {
    const { t, g, alloc } = setup();
    commit(g, planRoadTool(g, t, { mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -120, z: 0 }, end: { x: 120, z: 0 } }, alloc, 0, true));
    const [first] = Array.from(g.edges.values());
    const before80 = remapEdgePosition(g, first.id, 120 + 30);
    expect(before80?.edgeId).toBe(first.id);

    const snap = findSnap(g, t, { x: 3, z: 40 }, { snapNodes: true, snapEdges: true, angleSnap: false, gridSnap: false, elevation: 0 });
    expect(snap.kind).toBe('free');
    const snapOn = findSnap(g, t, { x: 2, z: 0 }, { snapNodes: true, snapEdges: true, angleSnap: false, gridSnap: false, elevation: 0 });
    expect(snapOn.kind).toBe('edge');

    const r = planRoadTool(g, t, { mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: 0, z: -80 }, end: { x: 0, z: 80 } }, alloc, 10, true);
    commit(g, r);
    expect(g.edges.size).toBe(4);
    const junctions = Array.from(g.nodes.values()).filter((n) => n.edges.length === 4);
    expect(junctions.length).toBe(1);
    expect(junctions[0].control).toBe('signals');
    const after = remapEdgePosition(g, first.id, 150);
    expect(after).not.toBeNull();
    const pt = g.edges.get(after!.edgeId)!.points;
    expect(pt[pt.length - 1].x - pt[0].x + after!.s).toBeCloseTo(150, 1);
  });

  it('lets a ground road pass beneath a viaduct without creating an at-grade node', () => {
    const { t, g, alloc } = setup();
    commit(g, planRoadTool(g, t, { mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -100, z: 0 }, end: { x: 100, z: 0 } }, alloc, 0, true));
    const over = planRoadTool(g, t, { mode: 'straight', roadClass: 'four_lane', elevation: 1, start: { x: 0, z: -100 }, end: { x: 0, z: 100 } }, alloc, 0, true);
    // Ramp-up/down is automatic: end segments stay at ground and middle rises to viaduct level.
    commit(g, over);
    const fourWay = Array.from(g.nodes.values()).filter((n) => n.edges.length === 4 && Math.abs(n.x) < 3 && Math.abs(n.z) < 3);
    expect(fourWay.length).toBe(0);
    const maxY = Math.max(...Array.from(g.edges.values()).flatMap((e) => e.points.map((p) => p.y)));
    expect(maxY).toBeGreaterThanOrEqual(13);
  });

  it('auto-lifts causeways/bridges above water instead of submerging ground decks', () => {
    const { t, g, alloc } = setup();
    for (let i = 0; i < t.height.length; i++) t.height[i] = -5;
    for (let i = 0; i < t.baseWaterSurface.length; i++) t.baseWaterSurface[i] = 2;
    for (let i = 0; i < t.waterSurface.length; i++) t.waterSurface[i] = 2;
    const causeway = planRoadTool(g, t, { mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -160, z: 0 }, end: { x: 160, z: 0 } }, alloc, 0, true);
    commit(g, causeway);
    for (const e of g.edges.values()) {
      for (const p of e.points) expect(p.y).toBeGreaterThan(2);
    }
    const spans = Array.from(g.edges.values()).flatMap((e) => e.spans);
    expect(spans.length).toBeGreaterThan(0);
    const bridge = planRoadTool(g, t, { mode: 'straight', roadClass: 'two_lane', elevation: 1, start: { x: -160, z: 60 }, end: { x: 160, z: 60 } }, alloc, 0, true);
    commit(g, bridge);
  });

  it('supports curved, freeform, parallel, grid and roundabout tools with valid topology', () => {
    const { t, g, alloc } = setup();
    const curved = planRoadTool(g, t, {
      mode: 'curved', roadClass: 'two_lane', elevation: 0,
      start: { x: -260, z: -220 }, control: { x: -180, z: -280 }, end: { x: -100, z: -220 },
    }, alloc, 0, true);
    commit(g, curved);
    const tight = planRoadTool(g, t, {
      mode: 'curved', roadClass: 'six_lane', elevation: 0,
      start: { x: 200, z: 200 }, control: { x: 206, z: 212 }, end: { x: 212, z: 200 },
    }, alloc, 0, false);
    expect(tight.ok).toBe(false);

    const free = planRoadTool(g, t, {
      mode: 'freeform', roadClass: 'two_lane', elevation: 0,
      freeformPoints: [{ x: 150, z: -250 }, { x: 180, z: -230 }, { x: 200, z: -210 }, { x: 230, z: -220 }, { x: 260, z: -240 }],
    }, alloc, 0, true);
    commit(g, free);

    const par = planRoadTool(g, t, {
      mode: 'parallel', roadClass: 'two_lane', elevation: 0,
      start: { x: -260, z: 180 }, end: { x: -60, z: 180 }, parallelCount: 2, parallelGap: 16, parallelSide: 1,
    }, alloc, 0, true);
    commit(g, par);
    expect(par.previewEdges.length).toBeGreaterThanOrEqual(3);

    const grid = planRoadTool(g, t, {
      mode: 'grid', roadClass: 'two_lane', elevation: 0,
      start: { x: 40, z: -80 }, end: { x: 260, z: 80 }, gridRows: 3, gridCols: 3,
    }, alloc, 0, true);
    commit(g, grid);
    const gridNodes = Array.from(g.nodes.values()).filter((n) => n.x >= 35 && n.x <= 265 && n.z >= -85 && n.z <= 85);
    expect(gridNodes.length).toBe(9);
    expect(gridNodes.filter((n) => n.edges.length >= 3).length).toBe(5); // 4 boundary T-junctions + 1 four-way center
    expect(gridNodes.filter((n) => n.edges.length === 4).length).toBe(1);

    const rb = planRoadTool(g, t, {
      mode: 'roundabout', roadClass: 'two_lane', elevation: 0,
      start: { x: -160, z: -20 }, roundaboutRadius: 18,
      arms: [{ x: -260, z: -20 }, { x: -60, z: -20 }, { x: -160, z: 80 }],
    }, alloc, 0, true);
    commit(g, rb);
    const ringEdges = Array.from(g.edges.values()).filter((e) => e.roundaboutId !== undefined);
    expect(ringEdges.length).toBeGreaterThanOrEqual(12);
  });

  it('enforces highway access rules at grade: direct street T-junction fails, ramp connection succeeds', () => {
    const { t, g, alloc } = setup();
    commit(g, planRoadTool(g, t, { mode: 'straight', roadClass: 'highway', elevation: 0, start: { x: -200, z: -300 }, end: { x: 200, z: -300 } }, alloc, 0, true));
    const bad = planRoadTool(g, t, { mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: 0, z: -300 }, end: { x: 0, z: -220 } }, alloc, 0, false);
    expect(bad.ok).toBe(false);
    const ramp = planRoadTool(g, t, { mode: 'straight', roadClass: 'ramp', elevation: 0, start: { x: 0, z: -300 }, end: { x: 0, z: -220 } }, alloc, 0, true);
    commit(g, ramp);
  });

  it('upgrades two-lane to four-lane with credit, edits rules/junctions, and undoes exactly', () => {
    const { t, g, alloc } = setup();
    const p = commit(g, planRoadTool(g, t, { mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -80, z: 120 }, end: { x: 80, z: 120 } }, alloc, 0, true));
    const edgeId = p.createdEdges[0].id;
    const snapBefore = digestGraph(g);
    const up = planRoadTool(g, t, { mode: 'upgrade', roadClass: 'four_lane', elevation: 0, targetEdgeIds: [edgeId], targetClass: 'four_lane', addons: { trees: true, bike: true } }, alloc, 100, true);
    commit(g, up);
    expect(g.edges.get(edgeId)!.roadClass).toBe('four_lane');
    expect(g.edges.get(edgeId)!.addons.trees).toBe(true);
    applyRoadPatch(g, up.patch!, false);
    expect(g.edges.get(edgeId)!.roadClass).toBe('two_lane');
    expect(digestGraph(g)).toBe(snapBefore);

    const rp = setEdgesRules(g, [edgeId], { speedKmh: 30, busPriority: false }, { parking: false });
    expect(rp).not.toBeNull();
    applyRoadPatch(g, rp!, true);
    expect(g.edges.get(edgeId)!.rules.speedKmh).toBe(30);
    applyRoadPatch(g, rp!, false);
    expect(digestGraph(g)).toBe(snapBefore);

    // Junction configuration on a real T-intersection.
    commit(g, planRoadTool(g, t, { mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: 0, z: 120 }, end: { x: 0, z: 200 } }, alloc, 100, true));
    const j = Array.from(g.nodes.values()).find((n) => n.edges.length === 3)!;
    const beforeJ = digestGraph(g);
    const jc = setJunctionConfig(g, j.id, { control: 'stop', crosswalks: true });
    expect(jc).not.toBeNull();
    applyRoadPatch(g, jc!, true);
    expect(g.nodes.get(j.id)!.control).toBe('stop');
    applyRoadPatch(g, jc!, false);
    expect(digestGraph(g)).toBe(beforeJ);
  });

  it('demolishes roads with full recent-build refund and partial aged refund, pruning orphan nodes', () => {
    const { t, g, alloc } = setup();
    const p = commit(g, planRoadTool(g, t, { mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -60, z: -120 }, end: { x: 60, z: -120 } }, alloc, 10, true));
    const eid = p.createdEdges[0].id;
    const before = digestGraph(g);
    const recent = buildDemolishPatch(g, [eid], 20);
    expect(recent.ok).toBe(true);
    expect(recent.refundCents).toBe(p.costCents);
    applyRoadPatch(g, recent.patch!, true);
    expect(g.edges.size).toBe(0);
    expect(g.nodes.size).toBe(0);
    applyRoadPatch(g, recent.patch!, false);
    expect(digestGraph(g)).toBe(before);

    const aged = buildDemolishPatch(g, [eid], 500);
    expect(aged.refundCents).toBeGreaterThan(0);
    expect(aged.refundCents).toBeLessThan(p.costCents * 0.35);
  });

  it('round-trips save/load preserving graph integrity', () => {
    const { t, g, alloc } = setup();
    commit(g, planRoadTool(g, t, { mode: 'grid', roadClass: 'four_lane', elevation: 0, start: { x: -100, z: -100 }, end: { x: 100, z: 100 }, gridRows: 3, gridCols: 3 }, alloc, 0, true));
    const raw = JSON.parse(JSON.stringify(serializeRoadGraph(g)));
    const back = deserializeRoadGraph(raw);
    expect(validateRoadGraphIntegrity(back)).toEqual([]);
    expect(digestGraph(back)).toBe(digestGraph(g));
  });
});
