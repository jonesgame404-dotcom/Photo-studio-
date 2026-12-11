import { describe, expect, it } from 'vitest';
import {
  MAP_CELLS,
  MAP_CHUNKS,
  type TerrainToolId,
} from '../src/sim/core/types';
const TOTAL_CELLS = MAP_CELLS * MAP_CELLS;
import {
  applyTerrainPatch,
  canUnlockChunk,
  cellIndex,
  createTerrain,
  deserializeTerrain,
  drainTerrainDirty,
  effectiveWaterSurfaceAt,
  footprintStats,
  isWorldUnlocked,
  previewTerrainBrush,
  sampleHeight,
  serializeTerrain,
  setChunkUnlocked,
  chunkIndex,
  unlockedChunkCount,
  unlockCostDollars,
  worldToCellX,
  worldToCellZ,
} from '../src/sim/world/terrain';
import { stableDigest } from '../src/sim/core/hash';

const MAPS = ['plains', 'river', 'lakes', 'islands', 'coast'] as const;

function digestTerrain(t: ReturnType<typeof createTerrain>): string {
  return stableDigest({
    h: Array.from(t.height),
    w: Array.from(t.waterSurface),
    s: Array.from(t.surface),
    trees: t.trees,
    rocks: t.rocks,
    unlocked: Array.from(t.unlocked),
  });
}

describe('map generation', () => {
  it('is deterministic per map+seed, finite, in range, and distinct across maps', () => {
    const digests = new Set<string>();
    for (const id of MAPS) {
      const a = createTerrain(id, 42);
      const b = createTerrain(id, 42);
      expect(a.height.length).toBe(TOTAL_CELLS);
      expect(a.waterSurface.length).toBe(TOTAL_CELLS);
      expect(unlockedChunkCount(a)).toBe(9);
      for (let i = 0; i < TOTAL_CELLS; i++) {
        expect(Number.isFinite(a.height[i])).toBe(true);
        expect(a.height[i]).toBeGreaterThan(-30);
        expect(a.height[i]).toBeLessThan(160);
      }
      expect(digestTerrain(a)).toBe(digestTerrain(b));
      digests.add(stableDigest(Array.from(a.height)));
    }
    expect(digests.size).toBe(5);
  });

  it('produces water on river/lake/island maps and dry buildable land on flat', () => {
    const flat = createTerrain('plains', 7);
    let flatWet = 0;
    for (let i = 0; i < TOTAL_CELLS; i++) if (effectiveWaterSurfaceAt(flat, i) > flat.height[i]) flatWet++;
    expect(flatWet).toBeLessThan(TOTAL_CELLS * 0.03);

    for (const id of ['river', 'lakes', 'islands'] as const) {
      const t = createTerrain(id, 7);
      let wet = 0;
      let dry = 0;
      for (let i = 0; i < TOTAL_CELLS; i++) {
        if (effectiveWaterSurfaceAt(t, i) > t.height[i] + 0.2) wet++;
        else dry++;
      }
      expect(wet).toBeGreaterThan(500);
      expect(dry).toBeGreaterThan(5000);
    }
  });

  it('enforces orthogonal adjacency and escalating cost for chunk unlocks', () => {
    const t = createTerrain('plains', 1);
    const c0 = canUnlockChunk(t, 40);
    expect(c0.ok).toBe(false); // already unlocked
    expect(canUnlockChunk(t, 0).ok).toBe(false); // corner not adjacent to 3x3 center
    const adj = chunkIndex(6, 4); // touches center east edge
    expect(canUnlockChunk(t, adj).ok).toBe(true);
    const c1 = unlockCostDollars(t, adj);
    setChunkUnlocked(t, adj, true);
    expect(unlockedChunkCount(t)).toBe(10);
    const c2 = unlockCostDollars(t, chunkIndex(7, 4));
    expect(c2).toBeGreaterThanOrEqual(c1);
    expect(canUnlockChunk(t, chunkIndex(7, 4)).ok).toBe(true);
    expect(isWorldUnlocked(t, 0, 0)).toBe(true);
    expect(MAP_CHUNKS).toBe(9);
  });
});

describe('terrain brushes and exact undo', () => {
  const tools: Array<{ tool: TerrainToolId; opts?: Partial<{ targetHeight: number; endX: number; endZ: number }> }> = [
    { tool: 'raise' },
    { tool: 'lower' },
    { tool: 'hill' },
    { tool: 'mountain' },
    { tool: 'level', opts: { targetHeight: 11 } },
    { tool: 'smooth' },
    { tool: 'water' },
    { tool: 'river', opts: { endX: 40, endZ: 20 } },
    { tool: 'beach' },
    { tool: 'trees' },
    { tool: 'forest' },
    { tool: 'rocks' },
    { tool: 'clear_veg' },
    { tool: 'paint_grass' },
    { tool: 'paint_soil' },
    { tool: 'paint_rock' },
    { tool: 'paint_sand' },
  ];

  for (const { tool, opts } of tools) {
    it(`${tool}: preview is non-mutating, apply changes state, undo restores exact state`, () => {
      let id = 1000;
      const t = createTerrain('plains', 3, true, () => id++);
      if (tool === 'paint_grass') t.surface.fill(1);
      const before = digestTerrain(t);
      const prev = previewTerrainBrush(t, { tool, x: 0, z: 0, radius: 22, strength: 0.8, ...opts }, () => null, () => id++);
      expect(prev.errors.map((e) => e.code)).toEqual([]);
      expect(prev.ok).toBe(true);
      expect(prev.patch).not.toBeNull();
      expect(digestTerrain(t)).toBe(before); // preview never mutates

      // Apply on a fresh ID sequence so added vegetation IDs are deterministic too.
      id = 1000;
      const t2 = createTerrain('plains', 3, true, () => id++);
      if (tool === 'paint_grass') t2.surface.fill(1);
      const p2 = previewTerrainBrush(t2, { tool, x: 0, z: 0, radius: 22, strength: 0.8, ...opts }, () => null, () => id++).patch!;
      applyTerrainPatch(t2, p2, true);
      const dirty = drainTerrainDirty(t2);
      expect(dirty.chunks.length).toBeGreaterThan(0);
      applyTerrainPatch(t2, p2, false);
      expect(digestTerrain(t2)).toBe(before);
      expect(p2.affectedChunks.length).toBeGreaterThan(0);
    });
  }

  it('rejects brushes over buildings and majority-locked areas', () => {
    const t = createTerrain('plains', 5);
    const blocked = previewTerrainBrush(t, { tool: 'raise', x: 0, z: 0, radius: 16, strength: 1 }, () => 'building', () => 1);
    expect(blocked.ok).toBe(false);
    expect(blocked.errors.some((e) => e.code === 'occupied_terrain')).toBe(true);

    const locked = previewTerrainBrush(t, { tool: 'raise', x: 500, z: 500, radius: 24, strength: 1 }, () => null, () => 1);
    expect(locked.ok).toBe(false);
  });

  it('computes footprint slope/water statistics', () => {
    const t = createTerrain('plains', 9);
    const st = footprintStats(t, { x: 0, z: 0, hw: 8, hd: 6, angle: 0 });
    expect(st.totalCells).toBeGreaterThan(0);
    expect(st.waterCells).toBe(0);
    expect(st.range).toBeLessThan(5);
    const cx = worldToCellX(0);
    const cz = worldToCellZ(0);
    t.height[cellIndex(cx, cz)] = 20;
    expect(sampleHeight(t, -1.9, -1.9)).toBeGreaterThan(5);
  });

  it('serializes and restores terrain including vegetation and custom water', () => {
    let id = 50;
    const t = createTerrain('lakes', 77, false, () => id++);
    const p = previewTerrainBrush(t, { tool: 'water', x: 40, z: -30, radius: 18, strength: 1 }, () => null, () => id++).patch;
    if (p) applyTerrainPatch(t, p, true);
    const raw = JSON.parse(JSON.stringify(serializeTerrain(t)));
    const back = deserializeTerrain(raw);
    expect(digestTerrain(back)).toBe(digestTerrain(t));
    expect(back.height.byteOffset % 4).toBe(0);
  });
});
