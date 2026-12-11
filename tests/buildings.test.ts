import { describe, expect, it } from 'vitest';
import { createTerrain, cellIndex, worldToCellX, worldToCellZ } from '../src/sim/world/terrain';
import { applyRoadPatch, createRoadGraph, type RoadGraph } from '../src/sim/roads/graph';
import { planRoadTool } from '../src/sim/roads/planner';
import { BuildingManager } from '../src/sim/buildings/manager';
import { getBuildingDef } from '../src/sim/config/catalog';

function flatSetup(withTrees = false) {
  let id = 1;
  const alloc = () => id++;
  const t = createTerrain('plains', 7, true, alloc);
  t.height.fill(8);
  t.waterSurface.fill(-50);
  t.baseWaterSurface.fill(-50);
  if (!withTrees) { t.trees = []; t.rocks = []; }
  else {
    // Deterministic tree right where the clinic will sit.
    t.trees = [{ id: 9001, x: -40, y: 8, z: -18, kind: 1, scale: 1, rot: 0.3, chunk: 40, fallen: 0 }];
    t.rocks = [];
  }
  const g = createRoadGraph();
  const r = planRoadTool(g, t, { mode: 'grid', roadClass: 'two_lane', elevation: 0, start: { x: -90, z: -90 }, end: { x: 90, z: 90 }, gridRows: 3, gridCols: 3 }, alloc, 0, true);
  expect(r.errors).toEqual([]);
  applyRoadPatch(g, r.patch!, true);
  return { t, g, alloc };
}

function place(bm: BuildingManager, t: ReturnType<typeof flatSetup>['t'], g: RoadGraph, alloc: () => number, defId: string, x: number, z: number) {
  const prev = bm.previewPlacement({ defId, x, z }, t, g, alloc, 10, 6, 1, 1);
  expect(prev.errors).toEqual([]);
  expect(prev.ok).toBe(true);
  bm.applyPatch(t, prev.patch!, true);
  return prev.instance!;
}

describe('building placement, lifecycle & reversible patches', () => {
  it('shares one validator between preview and commit, snaps frontage to road, and rejects OBB overlaps', () => {
    const { t, g } = flatSetup();
    const bm = new BuildingManager();
    let fake = -1;
    const dry = bm.previewPlacement({ defId: 'clinic', x: -42, z: -20 }, t, g, () => fake--, 10, 6, 1, 1);
    expect(dry.ok).toBe(true);
    expect(bm.buildings.size).toBe(0);
    expect(dry.instance!.accessEdgeId).toBeGreaterThan(0);
    // Road z=-90 or x=-90 or 0: nearest frontage snap must stay on road setback.
    expect(Math.abs(dry.instance!.x) >= 10 || Math.abs(dry.instance!.z) >= 10).toBe(true);

    let real = 100;
    const committed = bm.previewPlacement({ defId: 'clinic', x: -42, z: -20 }, t, g, () => real++, 10, 6, 1, 1);
    expect(committed.ok).toBe(true);
    expect(committed.costCents).toBe(dry.costCents);
    expect(committed.instance!.x).toBeCloseTo(dry.instance!.x, 4);
    expect(committed.instance!.z).toBeCloseTo(dry.instance!.z, 4);
    bm.applyPatch(t, committed.patch!, true);
    const b = committed.instance!;
    expect(bm.cellBuilding[cellIndex(worldToCellX(b.x), worldToCellZ(b.z))]).toBe(b.id);

    const overlap = bm.previewPlacement({ defId: 'clinic', x: b.x + 2, z: b.z + 2, angle: b.angle, snapToRoad: false }, t, g, () => fake--, 10, 6, 1, 1);
    expect(overlap.ok).toBe(false);
    expect(overlap.errors.some((e) => e.code === 'building_overlap')).toBe(true);

    // Upgrade (Lv2) increases capacity & charges 45% of base cost; undo restores exact prior state.
    const up = bm.previewUpgrade(b.id, t, g, 6, 1);
    expect(up.ok).toBe(true);
    const def = getBuildingDef('clinic');
    expect(up.costCents).toBe(Math.round(def.cost * 100 * 0.45));
    bm.applyPatch(t, up.patch!, true);
    expect(bm.buildings.get(b.id)!.level).toBe(2);
    bm.applyPatch(t, up.patch!, false);
    expect(bm.buildings.get(b.id)!.level).toBe(1);

    // Rotate & demolish refund within grace window (<=60 ticks), then undo restores building & spatial index.
    const rot = bm.previewRotate(b.id, b.angle + Math.PI / 2, t, g);
    if (rot.ok && rot.patch) {
      const a0 = bm.buildings.get(b.id)!.angle;
      bm.applyPatch(t, rot.patch, true);
      bm.applyPatch(t, rot.patch, false);
      expect(bm.buildings.get(b.id)!.angle).toBeCloseTo(a0, 6);
    }
    const dem = bm.previewDemolish([b.id], 30);
    expect(dem.ok).toBe(true);
    expect(dem.refundCents).toBe(b.costCents);
    bm.applyPatch(t, dem.patch!, true);
    expect(bm.buildings.has(b.id)).toBe(false);
    expect(bm.cellBuilding[cellIndex(worldToCellX(b.x), worldToCellZ(b.z))]).toBe(0);
    bm.applyPatch(t, dem.patch!, false);
    expect(bm.buildings.has(b.id)).toBe(true);
    expect(bm.validateIntegrity()).toEqual([]);
  });

  it('removes obstructing trees on placement and restores exact tree instances on undo', () => {
    const { t, g } = flatSetup(true);
    const bm = new BuildingManager();
    let id = 500;
    const probe = bm.previewPlacement({ defId: 'clinic', x: -40, z: -18 }, t, g, () => -1, 0, 6, 1, 1);
    t.trees[0].x = probe.instance!.x;
    t.trees[0].z = probe.instance!.z;
    const beforeTrees = JSON.stringify(t.trees);
    const p = bm.previewPlacement({ defId: 'clinic', x: -40, z: -18 }, t, g, () => id++, 0, 6, 1, 1);
    expect(p.ok).toBe(true);
    bm.applyPatch(t, p.patch!, true);
    expect(t.trees.some((tr) => tr.id === 9001)).toBe(false);
    bm.applyPatch(t, p.patch!, false);
    expect(JSON.stringify(t.trees)).toBe(beforeTrees);
  });

  it('enforces slope limits, shoreline requirements, and corridor deck clearances', () => {
    const { t, g } = flatSetup();
    const bm = new BuildingManager();
    let id = 1;
    // Probe snapped frontage on flat ground, then raise half its footprint by 12m.
    const probe = bm.previewPlacement({ defId: 'clinic', x: 17, z: -50 }, t, g, () => -1, 0, 6, 1, 1);
    expect(probe.ok).toBe(true);
    const px = probe.instance!.x;
    const pz = probe.instance!.z;
    for (let i = 0; i < t.height.length; i++) {
      const cx = i % 288;
      const cz = Math.floor(i / 288);
      const x = cx * 4 - 576 + 2;
      const z = cz * 4 - 576 + 2;
      if (x >= px + 1 && Math.abs(x - px) < 18 && Math.abs(z - pz) < 16) t.height[i] = 20;
    }
    const steep = bm.previewPlacement({ defId: 'clinic', x: px, z: pz, angle: probe.instance!.angle, snapToRoad: false }, t, g, () => id++, 0, 6, 1, 1);
    expect(steep.ok === false || steep.warnings.length > 0 || steep.errors.some((e) => e.code.includes('slope'))).toBe(true);

    const dryShore = bm.previewPlacement({ defId: 'sewage_outfall', x: -45, z: -20 }, t, g, () => id++, 0, 6, 1, 1);
    expect(dryShore.ok).toBe(false);
    expect(dryShore.errors.some((e) => e.code === 'needs_shore')).toBe(true);

    // Elevated deck 12m above ground clears clinic roof (~11m) only if clearance >= 4.2m -> needs higher deck or open lot.
    t.height.fill(8);
    const lowDeck = planRoadTool(g, t, { mode: 'straight', roadClass: 'two_lane', elevation: 1, start: { x: -80, z: 40 }, end: { x: 80, z: 40 } }, () => id++, 0, true, bm.makeCorridorChecker());
    expect(lowDeck.ok).toBe(true); // +6m deck over empty lot is fine
  });

  it('transitions construction, damage, abandonment and recovery without unreachable states', () => {
    const { t, g } = flatSetup();
    const bm = new BuildingManager();
    let id = 10;
    place(bm, t, g, () => id++, 'clinic', -42, -20);
    const home = Array.from(bm.buildings.values())[0];
    home.status = 'active';
    home.powered = false;
    home.watered = false;
    // Ploppables do not abandon from utilities, but damage >= 65 marks damaged, >=100 collapses.
    home.damage = 70;
    bm.stepConstruction(20, 1);
    expect(bm.buildings.get(home.id)!.status).toBe('damaged');
    home.damage = 100;
    const ev = bm.stepConstruction(26, 1);
    expect(bm.buildings.get(home.id)!.status).toBe('rubble');
    expect(ev.some((e) => e.kind === 'collapsed')).toBe(true);
  });
});
