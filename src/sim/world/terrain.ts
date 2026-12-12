import {
  CELL_SIZE,
  CHUNK_CELLS,
  CHUNK_SIZE,
  INITIAL_UNLOCK_RADIUS,
  MAP_CHUNKS,
  MAP_CELLS,
  type BrushFalloff,
  MAP_SIZE,
  WATER_LEVEL,
  type Id,
  type MapId,
  type TerrainToolId,
  type ValidationIssue,
} from '../core/types';
import { clamp, clamp01, fbm2, pointInObb, smoothstep, type Obb } from '../core/math';
import { Rng } from '../core/rng';
import { decodeFloat32, decodeUint8, encodeTypedArray } from '../core/hash';
import { MAP_DEFS } from '../config/catalog';

export const DRY_WATER = -1000;
export const MAX_TREES = 14000;
export const MAX_ROCKS = 2500;

export type SurfacePaint = 0 | 1 | 2 | 3; // auto grass, soil, rock, sand

export interface TreeInstance {
  id: Id;
  x: number;
  y: number;
  z: number;
  kind: 0 | 1 | 2; // oak, pine, birch
  scale: number;
  rot: number;
  chunk: number;
  fallen: number; // 0 standing, >0 tick when knocked down (storm/tornado)
}

export interface RockInstance {
  id: Id;
  x: number;
  y: number;
  z: number;
  scale: number;
  rot: number;
  chunk: number;
}

export interface TerrainState {
  mapId: MapId;
  seed: number;
  seaLevel: number;
  height: Float32Array;
  waterSurface: Float32Array;
  baseWaterSurface: Float32Array;
  surface: Uint8Array;
  unlocked: Uint8Array; // per chunk
  trees: TreeInstance[];
  rocks: RockInstance[];
  floodOffset: number;
  version: number;
  vegVersion: number;
  /** Transient dirty chunk set drained by renderer; never serialized. */
  _dirtyChunks: Set<number>;
  _dirtyVegChunks: Set<number>;
}

export interface TerrainFootprintStats {
  minH: number;
  maxH: number;
  meanH: number;
  range: number;
  waterCells: number;
  landCells: number;
  maxWaterDepth: number;
  unlockedCells: number;
  totalCells: number;
}

export type CellBlocker = (cx: number, cz: number) => 'building' | 'road' | null;

export interface TerrainBrushOptions {
  tool: TerrainToolId;
  x: number;
  z: number;
  radius: number;
  strength: number; // 0..1 UI slider
  targetHeight?: number; // level/flatten target ground height; lake target water surface
  falloff?: BrushFalloff;
  endX?: number; // river / line stroke
  endZ?: number;
}

export interface TerrainPatch {
  tool: TerrainToolId;
  indices: number[];
  beforeH: number[];
  afterH: number[];
  beforeW: number[];
  afterW: number[];
  beforeSurf: number[];
  afterSurf: number[];
  removedTreeIds: Id[];
  removedTrees: TreeInstance[];
  addedTrees: TreeInstance[];
  removedRockIds: Id[];
  removedRocks: RockInstance[];
  addedRocks: RockInstance[];
  costCents: number;
  volumeM3: number;
  affectedChunks: number[];
}

export interface TerrainBrushPreview {
  ok: boolean;
  costCents: number;
  volumeM3: number;
  cellCount: number;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  patch: TerrainPatch | null;
}

export function cellIndex(cx: number, cz: number): number {
  return cz * MAP_CELLS + cx;
}

export function inCellBounds(cx: number, cz: number): boolean {
  return cx >= 0 && cz >= 0 && cx < MAP_CELLS && cz < MAP_CELLS;
}

export function cellCenterX(cx: number): number {
  return -MAP_SIZE / 2 + (cx + 0.5) * CELL_SIZE;
}

export function cellCenterZ(cz: number): number {
  return -MAP_SIZE / 2 + (cz + 0.5) * CELL_SIZE;
}

export function worldToCellX(x: number): number {
  return clamp(Math.floor((x + MAP_SIZE / 2) / CELL_SIZE), 0, MAP_CELLS - 1);
}

export function worldToCellZ(z: number): number {
  return clamp(Math.floor((z + MAP_SIZE / 2) / CELL_SIZE), 0, MAP_CELLS - 1);
}

export function chunkCoords(index: number): { kx: number; kz: number } {
  return { kx: index % MAP_CHUNKS, kz: Math.floor(index / MAP_CHUNKS) };
}

export function chunkIndex(kx: number, kz: number): number {
  return kz * MAP_CHUNKS + kx;
}

export function chunkAtWorld(x: number, z: number): number {
  const kx = clamp(Math.floor((x + MAP_SIZE / 2) / CHUNK_SIZE), 0, MAP_CHUNKS - 1);
  const kz = clamp(Math.floor((z + MAP_SIZE / 2) / CHUNK_SIZE), 0, MAP_CHUNKS - 1);
  return chunkIndex(kx, kz);
}

export function chunkCenter(index: number): { x: number; z: number } {
  const { kx, kz } = chunkCoords(index);
  return {
    x: -MAP_SIZE / 2 + (kx + 0.5) * CHUNK_SIZE,
    z: -MAP_SIZE / 2 + (kz + 0.5) * CHUNK_SIZE,
  };
}

export function isChunkUnlocked(t: TerrainState, index: number): boolean {
  return index >= 0 && index < t.unlocked.length && t.unlocked[index] === 1;
}

export function isWorldUnlocked(t: TerrainState, x: number, z: number): boolean {
  if (Math.abs(x) > MAP_SIZE / 2 || Math.abs(z) > MAP_SIZE / 2) return false;
  return isChunkUnlocked(t, chunkAtWorld(x, z));
}

function generateHeightWater(mapId: MapId, seed: number): { h: Float32Array; w: Float32Array } {
  const N = MAP_CELLS * MAP_CELLS;
  const h = new Float32Array(N);
  const w = new Float32Array(N);
  w.fill(DRY_WATER);
  const def = MAP_DEFS[mapId];

  for (let cz = 0; cz < MAP_CELLS; cz++) {
    const z = cellCenterZ(cz);
    for (let cx = 0; cx < MAP_CELLS; cx++) {
      const x = cellCenterX(cx);
      const i = cellIndex(cx, cz);
      const n1 = fbm2(x / 190, z / 190, seed, 4);
      const n2 = fbm2(x / 65 + 13.1, z / 65 - 7.7, seed + 77, 3);
      let y = def.baseHeight + n1 * 2.2 + n2 * 0.6;
      let water = DRY_WATER;

      if (mapId === 'plains') {
        y = 5.2 + n1 * 2.6 + n2 * 0.5;
        // Flatten the central starting basin gently while keeping natural undulation.
        const centerFlat = 1 - smoothstep(90, 240, Math.hypot(x, z));
        y = y * (1 - centerFlat * 0.65) + (5.6 + n2 * 0.35) * centerFlat * 0.65;
        const pond = Math.hypot(x - 185, z + 155);
        if (pond < 75) {
          const t = 1 - smoothstep(30, 75, pond);
          y = y * (1 - t) + (-3.4 + n2 * 0.3) * t;
          if (pond < 52) water = 1.1;
        }
      } else if (mapId === 'river') {
        const rz = 58 * Math.sin(x / 165) + 22 * Math.sin(x / 72 + 0.8);
        const d = Math.abs(z - rz);
        const valley = smoothstep(28, 190, d);
        const ridge = smoothstep(180, 460, Math.abs(z)) * (14 + 10 * Math.max(0, n1));
        y = 3.6 + valley * (5.5 + n1 * 3.2) + ridge + n2 * 0.5;
        const centerCalm = (1 - smoothstep(40, 150, Math.hypot(x, z - 95))) * (z > rz + 35 ? 1 : 0);
        y = y * (1 - centerCalm * 0.5) + 5.2 * centerCalm * 0.5;
        if (d < 70) {
          const t = 1 - smoothstep(18, 70, d);
          y = y * (1 - t) + (-4.6 + n2 * 0.35) * t;
        }
        if (d < 34) water = 0.35 - (x / MAP_SIZE) * 0.3;
      } else if (mapId === 'lakes') {
        const mNW = Math.exp(-((x + 290) ** 2 + (z + 250) ** 2) / (2 * 150 * 150)) * 36;
        const mSE = Math.exp(-((x - 300) ** 2 + (z - 270) ** 2) / (2 * 140 * 140)) * 32;
        const mN = Math.exp(-((x - 40) ** 2 + (z + 360) ** 2) / (2 * 130 * 130)) * 20;
        y = 7.5 + n1 * 3 + n2 * 0.8 + mNW * (0.8 + 0.35 * n2) + mSE * (0.8 + 0.3 * n1) + mN;
        const centerCalm = 1 - smoothstep(70, 170, Math.hypot(x, z));
        y = y * (1 - centerCalm * 0.55) + 7.2 * centerCalm * 0.55;
        const l1 = Math.hypot(x + 175, z - 135);
        const l2 = Math.hypot(x - 175, z + 145);
        for (const [d, r, level] of [
          [l1, 95, 3.4],
          [l2, 85, 3.1],
        ] as const) {
          if (d < r) {
            const t = 1 - smoothstep(r * 0.45, r, d);
            y = y * (1 - t) + (level - 7.5 + n2 * 0.3) * t;
            if (d < r * 0.78) water = level;
          }
        }
      } else if (mapId === 'islands') {
        const main = Math.hypot((x + 60) / 1.15, (z - 15) / 1.0);
        const isl2 = Math.hypot(x - 260, z + 185);
        const isl3 = Math.hypot(x - 215, z - 245);
        const isl4 = Math.hypot(x + 320, z + 260);
        const island = (d: number, r: number, peak: number) => {
          const mask = 1 - smoothstep(r * 0.62, r, d);
          return -6.5 + mask * (6.5 + peak + n1 * 2.8 * mask + n2 * 0.7);
        };
        y = Math.max(
          island(main, 265, 6.2),
          island(isl2, 130, 6.5),
          island(isl3, 115, 7.5),
          island(isl4, 95, 9),
        );
        const centerCalm = 1 - smoothstep(60, 150, Math.hypot(x + 40, z));
        if (y > 2) y = y * (1 - centerCalm * 0.5) + Math.max(4.6, y) * centerCalm * 0.5;
        water = WATER_LEVEL;
      } else if (mapId === 'coast') {
        const shoreline = 125 + 65 * Math.sin(z / 130) - 55 * Math.exp(-((z - 40) ** 2) / (2 * 90 * 90));
        const dInland = shoreline - x; // >0 on land
        const landMask = smoothstep(-25, 45, dInland);
        const hills = smoothstep(120, 420, dInland) * (12 + 10 * Math.max(0, n1));
        y = -6 + landMask * (10.5 + n1 * 1.6) + hills + n2 * 0.45;
        // Sandy beach band around the waterline.
        if (dInland > -18 && dInland < 22) y = y * 0.6 + (dInland * 0.12) * 0.4;
        const centerCalm = (1 - smoothstep(60, 150, Math.hypot(x + 60, z))) * (dInland > 40 ? 1 : 0);
        y = y * (1 - centerCalm * 0.55) + 5.4 * centerCalm * 0.55;
        water = WATER_LEVEL;
      }

      h[i] = y;
      w[i] = water;
    }
  }
  return { h, w };
}

export function createTerrain(mapId: MapId, seed: number, allUnlocked = false, alloc?: () => Id): TerrainState {
  const { h, w } = generateHeightWater(mapId, seed);
  const t: TerrainState = {
    mapId,
    seed,
    seaLevel: MAP_DEFS[mapId].seaLevel,
    height: h,
    waterSurface: new Float32Array(w),
    baseWaterSurface: new Float32Array(w),
    surface: new Uint8Array(MAP_CELLS * MAP_CELLS),
    unlocked: new Uint8Array(MAP_CHUNKS * MAP_CHUNKS),
    trees: [],
    rocks: [],
    floodOffset: 0,
    version: 1,
    vegVersion: 1,
    _dirtyChunks: new Set(),
    _dirtyVegChunks: new Set(),
  };
  const mid = Math.floor(MAP_CHUNKS / 2);
  for (let kz = 0; kz < MAP_CHUNKS; kz++) {
    for (let kx = 0; kx < MAP_CHUNKS; kx++) {
      const insideStart = Math.abs(kx - mid) <= INITIAL_UNLOCK_RADIUS && Math.abs(kz - mid) <= INITIAL_UNLOCK_RADIUS;
      // On archipelago/coast also unlock the adjacent shoreline tile toward water if needed for harbors later.
      t.unlocked[chunkIndex(kx, kz)] = allUnlocked || insideStart ? 1 : 0;
    }
  }
  seedNaturalVegetation(t, alloc);
  for (let i = 0; i < t.unlocked.length; i++) {
    t._dirtyChunks.add(i);
    t._dirtyVegChunks.add(i);
  }
  return t;
}

function seedNaturalVegetation(t: TerrainState, alloc?: () => Id): void {
  const rng = new Rng(`veg:${t.mapId}:${t.seed}`);
  let localId = -1;
  const nextTreeId = () => (alloc ? alloc() : localId--);
  let localRockId = -1;
  const nextRockId = () => (alloc ? alloc() : localRockId--);
  const step = t.mapId === 'islands' ? 2 : 2;
  for (let cz = 2; cz < MAP_CELLS - 2; cz += step) {
    for (let cx = 2; cx < MAP_CELLS - 2; cx += step) {
      const x = cellCenterX(cx) + rng.range(-2.4, 2.4);
      const z = cellCenterZ(cz) + rng.range(-2.4, 2.4);
      const i = cellIndex(cx, cz);
      const y = t.height[i];
      const effW = effectiveWaterSurfaceAt(t, i);
      if (effW > y - 0.25) continue;
      const above = y - Math.max(t.seaLevel, effW === DRY_WATER ? t.seaLevel : effW);
      const forest = fbm2(x / 95 + 40, z / 95 - 20, t.seed + 909, 3);
      const nearStart = Math.hypot(x, z) < 85;
      const density = clamp01((forest + 0.18) * 0.9) * (nearStart ? 0.25 : 1);
      const slope = slopeAt(t, x, z);
      const ch = chunkAtWorld(x, z);
      if (above > 0.8 && y < 36 && slope < 0.55 && rng.chance(density * 0.42) && t.trees.length < MAX_TREES * 0.55) {
        const kind: 0 | 1 | 2 = y > 16 ? 1 : rng.chance(0.22) ? 2 : 0;
        t.trees.push({
          id: nextTreeId(),
          x,
          y,
          z,
          kind,
          scale: rng.range(0.8, 1.35),
          rot: rng.range(0, Math.PI * 2),
          chunk: ch,
          fallen: 0,
        });
      } else if ((slope > 0.45 || y > 22) && rng.chance(0.12) && t.rocks.length < MAX_ROCKS * 0.5) {
        t.rocks.push({ id: nextRockId(), x, y, z, scale: rng.range(0.7, 2.1), rot: rng.range(0, Math.PI * 2), chunk: ch });
      }
    }
  }
}

export function effectiveWaterSurfaceAt(t: TerrainState, index: number): number {
  const base = t.baseWaterSurface[index];
  const custom = t.waterSurface[index];
  let surf = custom;
  if (base > DRY_WATER / 2) {
    const flooded = base + t.floodOffset;
    surf = Math.max(surf, flooded);
  }
  if ((t.mapId === 'islands' || t.mapId === 'coast') && t.height[index] < t.seaLevel + t.floodOffset) {
    // Coastal/sea cells are connected to sea level unless raised above it by a player channel wall.
    if (custom <= DRY_WATER / 2 || custom >= t.seaLevel) {
      surf = Math.max(surf, t.seaLevel + t.floodOffset);
    }
  }
  return surf;
}

export function waterDepthAtCell(t: TerrainState, index: number): number {
  const surf = effectiveWaterSurfaceAt(t, index);
  return Math.max(0, surf - t.height[index]);
}

export function sampleHeight(t: TerrainState, x: number, z: number): number {
  const fx = clamp((x + MAP_SIZE / 2) / CELL_SIZE - 0.5, 0, MAP_CELLS - 1.001);
  const fz = clamp((z + MAP_SIZE / 2) / CELL_SIZE - 0.5, 0, MAP_CELLS - 1.001);
  const x0 = Math.floor(fx);
  const z0 = Math.floor(fz);
  const x1 = Math.min(MAP_CELLS - 1, x0 + 1);
  const z1 = Math.min(MAP_CELLS - 1, z0 + 1);
  const tx = fx - x0;
  const tz = fz - z0;
  const h00 = t.height[cellIndex(x0, z0)];
  const h10 = t.height[cellIndex(x1, z0)];
  const h01 = t.height[cellIndex(x0, z1)];
  const h11 = t.height[cellIndex(x1, z1)];
  return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz;
}

export function sampleWaterDepth(t: TerrainState, x: number, z: number): number {
  const i = cellIndex(worldToCellX(x), worldToCellZ(z));
  return waterDepthAtCell(t, i);
}

export function slopeAt(t: TerrainState, x: number, z: number): number {
  const d = CELL_SIZE;
  const dx = (sampleHeight(t, x + d, z) - sampleHeight(t, x - d, z)) / (2 * d);
  const dz = (sampleHeight(t, x, z + d) - sampleHeight(t, x, z - d)) / (2 * d);
  return Math.hypot(dx, dz);
}

export function footprintStats(t: TerrainState, box: Obb): TerrainFootprintStats {
  const reach = Math.hypot(box.hw, box.hd);
  const x0 = worldToCellX(box.x - reach);
  const x1 = worldToCellX(box.x + reach);
  const z0 = worldToCellZ(box.z - reach);
  const z1 = worldToCellZ(box.z + reach);
  let minH = Infinity;
  let maxH = -Infinity;
  let sum = 0;
  let waterCells = 0;
  let landCells = 0;
  let maxWaterDepth = 0;
  let unlockedCells = 0;
  let total = 0;
  for (let cz = z0; cz <= z1; cz++) {
    for (let cx = x0; cx <= x1; cx++) {
      const x = cellCenterX(cx);
      const z = cellCenterZ(cz);
      if (!pointInObb({ x, z }, box, CELL_SIZE * 0.35)) continue;
      const i = cellIndex(cx, cz);
      const h = t.height[i];
      const wd = waterDepthAtCell(t, i);
      if (h < minH) minH = h;
      if (h > maxH) maxH = h;
      sum += h;
      total++;
      if (wd > 0.15) {
        waterCells++;
        if (wd > maxWaterDepth) maxWaterDepth = wd;
      } else landCells++;
      if (isChunkUnlocked(t, chunkIndex(Math.floor(cx / CHUNK_CELLS), Math.floor(cz / CHUNK_CELLS)))) unlockedCells++;
    }
  }
  if (total === 0) {
    const h = sampleHeight(t, box.x, box.z);
    return { minH: h, maxH: h, meanH: h, range: 0, waterCells: 0, landCells: 1, maxWaterDepth: sampleWaterDepth(t, box.x, box.z), unlockedCells: isWorldUnlocked(t, box.x, box.z) ? 1 : 0, totalCells: 1 };
  }
  return { minH, maxH, meanH: sum / total, range: maxH - minH, waterCells, landCells, maxWaterDepth, unlockedCells, totalCells: total };
}

export function unlockedChunkCount(t: TerrainState): number {
  let n = 0;
  for (let i = 0; i < t.unlocked.length; i++) n += t.unlocked[i];
  return n;
}

export function unlockCostDollars(t: TerrainState, index: number): number {
  const count = unlockedChunkCount(t);
  const initial = (INITIAL_UNLOCK_RADIUS * 2 + 1) ** 2;
  const extra = Math.max(0, count - initial);
  const { kx, kz } = chunkCoords(index);
  const mid = Math.floor(MAP_CHUNKS / 2);
  const ring = Math.max(Math.abs(kx - mid), Math.abs(kz - mid));
  return Math.round((6000 + extra * 2200 + Math.max(0, ring - 1) * 1500) / 100) * 100;
}

export function canUnlockChunk(t: TerrainState, index: number): { ok: boolean; reason?: string } {
  if (index < 0 || index >= t.unlocked.length) return { ok: false, reason: 'Outside map boundary' };
  if (t.unlocked[index]) return { ok: false, reason: 'Area already unlocked' };
  const { kx, kz } = chunkCoords(index);
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (const [dx, dz] of dirs) {
    const nx = kx + dx;
    const nz = kz + dz;
    if (nx >= 0 && nz >= 0 && nx < MAP_CHUNKS && nz < MAP_CHUNKS && t.unlocked[chunkIndex(nx, nz)]) {
      return { ok: true };
    }
  }
  return { ok: false, reason: 'Must border an unlocked city area' };
}

export function setChunkUnlocked(t: TerrainState, index: number, value: boolean): void {
  t.unlocked[index] = value ? 1 : 0;
  t.version++;
  t._dirtyChunks.add(index);
  // Neighboring chunk borders also change locked-area tinting.
  const { kx, kz } = chunkCoords(index);
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const nx = kx + dx;
    const nz = kz + dz;
    if (nx >= 0 && nz >= 0 && nx < MAP_CHUNKS && nz < MAP_CHUNKS) t._dirtyChunks.add(chunkIndex(nx, nz));
  }
}

function markCellDirty(t: TerrainState, cx: number, cz: number, chunks: Set<number>): void {
  const kx = clamp(Math.floor(cx / CHUNK_CELLS), 0, MAP_CHUNKS - 1);
  const kz = clamp(Math.floor(cz / CHUNK_CELLS), 0, MAP_CHUNKS - 1);
  for (let dz = -1; dz <= 1; dz++) {
    for (let dx = -1; dx <= 1; dx++) {
      if ((dx === 0 || cx % CHUNK_CELLS <= 1 || cx % CHUNK_CELLS >= CHUNK_CELLS - 2) &&
          (dz === 0 || cz % CHUNK_CELLS <= 1 || cz % CHUNK_CELLS >= CHUNK_CELLS - 2)) {
        const nx = kx + dx;
        const nz = kz + dz;
        if (nx >= 0 && nz >= 0 && nx < MAP_CHUNKS && nz < MAP_CHUNKS) chunks.add(chunkIndex(nx, nz));
      }
    }
  }
}

function collectBrushCells(t: TerrainState, o: TerrainBrushOptions): Array<{ i: number; cx: number; cz: number; weight: number }> {
  const r = clamp(o.radius, 4, 90);
  const isLine = o.tool === 'river' && o.endX !== undefined && o.endZ !== undefined;
  const x0 = worldToCellX(Math.min(o.x, o.endX ?? o.x) - r);
  const x1 = worldToCellX(Math.max(o.x, o.endX ?? o.x) + r);
  const z0 = worldToCellZ(Math.min(o.z, o.endZ ?? o.z) - r);
  const z1 = worldToCellZ(Math.max(o.z, o.endZ ?? o.z) + r);
  const cells: Array<{ i: number; cx: number; cz: number; weight: number }> = [];
  for (let cz = z0; cz <= z1; cz++) {
    for (let cx = x0; cx <= x1; cx++) {
      const x = cellCenterX(cx);
      const z = cellCenterZ(cz);
      let weight = 0;
      if (isLine) {
        const ax = o.endX! - o.x;
        const az = o.endZ! - o.z;
        const l2 = ax * ax + az * az;
        const u = l2 < 1e-6 ? 0 : clamp01(((x - o.x) * ax + (z - o.z) * az) / l2);
        const d = Math.hypot(x - (o.x + ax * u), z - (o.z + az * u));
        weight = 1 - smoothstep(r * 0.55, r, d);
      } else {
        const d = Math.hypot(x - o.x, z - o.z);
        const u = clamp01(d / r);
        const falloff = o.falloff ?? (o.tool === 'level' || o.tool.startsWith('paint_') || o.tool === 'beach' ? 'constant' : 'smooth');
        if (o.tool === 'flatten' && !o.falloff) weight = u <= 0.72 ? 1 : 1 - smoothstep(0.72, 1, u);
        else if (falloff === 'constant') weight = d <= r ? 1 : 0;
        else if (falloff === 'linear') weight = 1 - u;
        else weight = 1 - smoothstep(r > 0 ? 0.16 : 0, 1, u);
      }
      if (weight > 0.02) cells.push({ i: cellIndex(cx, cz), cx, cz, weight });
    }
  }
  return cells;
}

export function previewTerrainBrush(
  t: TerrainState,
  o: TerrainBrushOptions,
  blocker: CellBlocker,
  nextId: () => Id,
): TerrainBrushPreview {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const cells = collectBrushCells(t, o);
  if (cells.length === 0) {
    return { ok: false, costCents: 0, volumeM3: 0, cellCount: 0, errors: [{ code: 'out_of_bounds', message: 'Brush is outside the map', x: o.x, z: o.z }], warnings, patch: null };
  }

  const modifiesGround = o.tool !== 'trees' && o.tool !== 'forest' && o.tool !== 'rocks' && o.tool !== 'clear_veg' && !o.tool.startsWith('paint_');
  const blocked: number[] = [];
  let locked = 0;
  const indices: number[] = [];
  const beforeH: number[] = [];
  const afterH: number[] = [];
  const beforeW: number[] = [];
  const afterW: number[] = [];
  const beforeSurf: number[] = [];
  const afterSurf: number[] = [];
  const chunkSet = new Set<number>();
  const strength = clamp(o.strength, 0.1, 1);
  const levelH = o.targetHeight ?? sampleHeight(t, o.x, o.z);
  let volume = 0;
  let costDollars = 0;
  let waterAddedCells = 0;

  for (const c of cells) {
    const wx = cellCenterX(c.cx);
    const wz = cellCenterZ(c.cz);
    if (!isWorldUnlocked(t, wx, wz)) {
      locked++;
      continue;
    }
    const block = blocker(c.cx, c.cz);
    if (block && modifiesGround) {
      blocked.push(c.i);
      continue;
    }
    if (block === 'building' && (o.tool === 'trees' || o.tool === 'forest' || o.tool === 'rocks')) continue;

    const i = c.i;
    const h0 = t.height[i];
    const w0 = t.waterSurface[i];
    const s0 = t.surface[i];
    let h1 = h0;
    let w1 = w0;
    let s1 = s0;

    switch (o.tool) {
      case 'raise':
        h1 = clamp(h0 + 2.4 * strength * c.weight, -18, 90);
        break;
      case 'lower':
        h1 = clamp(h0 - 2.4 * strength * c.weight, -18, 90);
        break;
      case 'hill':
        h1 = clamp(h0 + 3.6 * strength * c.weight * c.weight, -18, 90);
        break;
      case 'mountain':
        h1 = clamp(h0 + 7.5 * strength * c.weight ** 1.6, -18, 110);
        break;
      case 'level':
        h1 = h0 + (levelH - h0) * clamp01(0.85 * strength * c.weight);
        break;
      case 'flatten':
        // A true buildable plateau: full target height in the core, feathered perimeter.
        h1 = h0 + (levelH - h0) * c.weight;
        break;
      case 'smooth': {
        let sum = 0;
        let n = 0;
        for (let dz = -2; dz <= 2; dz++) {
          for (let dx = -2; dx <= 2; dx++) {
            const nx = c.cx + dx;
            const nz = c.cz + dz;
            if (inCellBounds(nx, nz)) {
              sum += t.height[cellIndex(nx, nz)];
              n++;
            }
          }
        }
        const avg = sum / Math.max(1, n);
        h1 = h0 + (avg - h0) * clamp01(0.75 * strength * c.weight);
        break;
      }
      case 'soften': {
        let sum = 0;
        let wsum = 0;
        for (let dz = -4; dz <= 4; dz++) {
          for (let dx = -4; dx <= 4; dx++) {
            const nx = c.cx + dx;
            const nz = c.cz + dz;
            if (!inCellBounds(nx, nz)) continue;
            const w = Math.exp(-(dx * dx + dz * dz) / 10);
            sum += t.height[cellIndex(nx, nz)] * w;
            wsum += w;
          }
        }
        const avg = sum / Math.max(1e-6, wsum);
        h1 = h0 + (avg - h0) * clamp01(0.95 * strength * c.weight);
        break;
      }
      case 'water': {
        const targetSurf = Math.max(h0 + 1.2, t.seaLevel + 0.8);
        w1 = Math.max(w0, targetSurf);
        h1 = Math.min(h0, targetSurf - 0.8 * c.weight);
        waterAddedCells++;
        break;
      }
      case 'lake': {
        const targetSurf = Math.max(t.seaLevel + 0.4, o.targetHeight ?? levelH + 0.8);
        const bed = targetSurf - (1.4 + 4.2 * strength * c.weight);
        h1 = Math.min(h0, h0 + (bed - h0) * clamp01(c.weight * 1.35));
        if (targetSurf > h1 + 0.15) {
          w1 = Math.max(w0, targetSurf);
          waterAddedCells++;
        }
        break;
      }
      case 'river': {
        const bed = Math.max(-12, t.seaLevel - 4.2);
        h1 = h0 + (Math.min(h0, bed) - h0) * clamp01(strength * c.weight);
        if (c.weight > 0.35) {
          w1 = Math.max(w0, t.seaLevel + 0.15);
          waterAddedCells++;
        }
        break;
      }
      case 'beach': {
        const shoreTarget = t.seaLevel + 0.6 + (1 - c.weight) * 1.2;
        h1 = h0 + (shoreTarget - h0) * clamp01(0.65 * strength * c.weight);
        s1 = 3;
        break;
      }
      case 'trees':
      case 'forest':
      case 'rocks':
      case 'clear_veg':
        break;
      case 'paint_grass':
        s1 = 0;
        break;
      case 'paint_soil':
        s1 = 1;
        break;
      case 'paint_rock':
        s1 = 2;
        break;
      case 'paint_sand':
        s1 = 3;
        break;
    }

    if (Math.abs(h1 - h0) > 1e-4 || Math.abs(w1 - w0) > 1e-4 || s1 !== s0) {
      const dv = Math.abs(h1 - h0) * CELL_SIZE * CELL_SIZE;
      volume += dv;
      indices.push(i);
      beforeH.push(h0);
      afterH.push(h1);
      beforeW.push(w0);
      afterW.push(w1);
      beforeSurf.push(s0);
      afterSurf.push(s1);
      markCellDirty(t, c.cx, c.cz, chunkSet);
    }
  }

  if (locked > cells.length * 0.5) {
    errors.push({ code: 'area_locked', message: 'Most of this brush lies in locked city areas. Expand your city first.', x: o.x, z: o.z });
  }
  if (blocked.length > 0 && modifiesGround) {
    errors.push({
      code: 'occupied_terrain',
      message: `${blocked.length} cells are occupied by roads or buildings. Bulldoze them or move the brush before reshaping terrain.`,
      x: o.x,
      z: o.z,
    });
  }

  const removedTreeIds: Id[] = [];
  const removedTrees: TreeInstance[] = [];
  const addedTrees: TreeInstance[] = [];
  const removedRockIds: Id[] = [];
  const removedRocks: RockInstance[] = [];
  const addedRocks: RockInstance[] = [];

  if (modifiesGround && (o.tool === 'water' || o.tool === 'lake' || o.tool === 'river' || o.tool === 'raise' || o.tool === 'lower' || o.tool === 'level' || o.tool === 'flatten' || o.tool === 'beach')) {
    const changedSet = new Set(indices);
    for (const tr of t.trees) {
      const i = cellIndex(worldToCellX(tr.x), worldToCellZ(tr.z));
      if (changedSet.has(i) && !tr.fallen) {
        removedTreeIds.push(tr.id);
        removedTrees.push({ ...tr });
      }
    }
    for (const rk of t.rocks) {
      const i = cellIndex(worldToCellX(rk.x), worldToCellZ(rk.z));
      if (changedSet.has(i)) {
        removedRockIds.push(rk.id);
        removedRocks.push({ ...rk });
      }
    }
  }

  const rng = new Rng(`brush:${o.tool}:${Math.round(o.x * 10)}:${Math.round(o.z * 10)}:${Math.round(o.endX ?? 0)}:${t.version}`);
  if (o.tool === 'trees' || o.tool === 'forest') {
    for (const c of cells) {
      const wx = cellCenterX(c.cx);
      const wz = cellCenterZ(c.cz);
      if (!isWorldUnlocked(t, wx, wz) || blocker(c.cx, c.cz)) continue;
      const i = c.i;
      if (waterDepthAtCell(t, i) > 0.15 || t.height[i] < t.seaLevel + 0.3) continue;
      const prob = o.tool === 'forest' ? 0.75 * strength * c.weight : 0.22 * strength * c.weight;
      if (!rng.chance(prob)) continue;
      const count = o.tool === 'forest' ? rng.int(1, 2) : 1;
      for (let k = 0; k < count && t.trees.length - removedTreeIds.length + addedTrees.length < MAX_TREES; k++) {
        const x = wx + rng.range(-1.6, 1.6);
        const z = wz + rng.range(-1.6, 1.6);
        const y = sampleHeight(t, x, z);
        const kind: 0 | 1 | 2 = y > 15 ? 1 : rng.chance(0.2) ? 2 : 0;
        if (t.trees.some((tr) => !removedTreeIds.includes(tr.id) && Math.hypot(tr.x - x, tr.z - z) < 2.4) || addedTrees.some((tr) => Math.hypot(tr.x - x, tr.z - z) < 2.4)) continue;
        addedTrees.push({ id: nextId(), x, y, z, kind, scale: rng.range(0.85, 1.3), rot: rng.range(0, Math.PI * 2), chunk: chunkAtWorld(x, z), fallen: 0 });
        chunkSet.add(chunkAtWorld(x, z));
      }
    }
  } else if (o.tool === 'rocks') {
    for (const c of cells) {
      const wx = cellCenterX(c.cx);
      const wz = cellCenterZ(c.cz);
      if (!isWorldUnlocked(t, wx, wz) || blocker(c.cx, c.cz)) continue;
      if (waterDepthAtCell(t, c.i) > 0.4) continue;
      if (rng.chance(0.16 * strength * c.weight) && t.rocks.length - removedRockIds.length + addedRocks.length < MAX_ROCKS) {
        const x = wx + rng.range(-1.5, 1.5);
        const z = wz + rng.range(-1.5, 1.5);
        addedRocks.push({ id: nextId(), x, y: sampleHeight(t, x, z), z, scale: rng.range(0.8, 2.2), rot: rng.range(0, Math.PI * 2), chunk: chunkAtWorld(x, z) });
        chunkSet.add(chunkAtWorld(x, z));
      }
    }
  } else if (o.tool === 'clear_veg') {
    for (const tr of t.trees) {
      if (Math.hypot(tr.x - o.x, tr.z - o.z) <= o.radius && !tr.fallen) {
        removedTreeIds.push(tr.id);
        removedTrees.push({ ...tr });
        chunkSet.add(tr.chunk);
      }
    }
    for (const rk of t.rocks) {
      if (Math.hypot(rk.x - o.x, rk.z - o.z) <= o.radius) {
        removedRockIds.push(rk.id);
        removedRocks.push({ ...rk });
        chunkSet.add(rk.chunk);
      }
    }
  }

  costDollars += volume * 0.08;
  costDollars += waterAddedCells * CELL_SIZE * CELL_SIZE * 3;
  if (o.tool === 'trees') costDollars += addedTrees.length * 15;
  if (o.tool === 'forest') costDollars += addedTrees.length * 9;
  if (o.tool === 'rocks') costDollars += addedRocks.length * 25;
  if (o.tool === 'clear_veg') costDollars += (removedTreeIds.length * 2 + removedRockIds.length * 8);
  if (o.tool.startsWith('paint_') || o.tool === 'beach') costDollars += indices.length * CELL_SIZE * CELL_SIZE * 0.15;
  if (o.tool === 'smooth' || o.tool === 'soften') costDollars += volume * (o.tool === 'soften' ? 0.012 : 0.02) + indices.length * (o.tool === 'soften' ? 1 : 1.5);
  if (o.tool === 'flatten') costDollars += volume * 0.03 + indices.length * 2;

  // Flood warning: lowering land near existing water increases inundation risk.
  if (o.tool === 'lower' || o.tool === 'level' || o.tool === 'flatten' || o.tool === 'lake') {
    let newlyWet = 0;
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k];
      const base = t.baseWaterSurface[i];
      if (base > DRY_WATER / 2 && afterH[k] < base + 0.5 && beforeH[k] >= base + 0.5) newlyWet++;
    }
    if (newlyWet > 0) warnings.push({ code: 'floodplain', message: `${newlyWet} cells are now near or below adjacent water level and may flood during storms.`, x: o.x, z: o.z });
  }

  const hasChange = indices.length > 0 || addedTrees.length > 0 || removedTreeIds.length > 0 || addedRocks.length > 0 || removedRockIds.length > 0;
  if (!hasChange && errors.length === 0) {
    warnings.push({ code: 'no_change', message: 'No terrain or vegetation change at this location.', x: o.x, z: o.z });
  }

  const patch: TerrainPatch | null = hasChange
    ? {
        tool: o.tool,
        indices,
        beforeH,
        afterH,
        beforeW,
        afterW,
        beforeSurf,
        afterSurf,
        removedTreeIds,
        removedTrees,
        addedTrees,
        removedRockIds,
        removedRocks,
        addedRocks,
        costCents: Math.round(costDollars * 100),
        volumeM3: volume,
        affectedChunks: Array.from(chunkSet).sort((a, b) => a - b),
      }
    : null;

  return {
    ok: errors.length === 0 && hasChange,
    costCents: Math.round(costDollars * 100),
    volumeM3: volume,
    cellCount: indices.length,
    errors,
    warnings,
    patch,
  };
}

export function applyTerrainPatch(t: TerrainState, patch: TerrainPatch, forward: boolean): void {
  const hs = forward ? patch.afterH : patch.beforeH;
  const ws = forward ? patch.afterW : patch.beforeW;
  const ss = forward ? patch.afterSurf : patch.beforeSurf;
  for (let k = 0; k < patch.indices.length; k++) {
    const i = patch.indices[k];
    t.height[i] = hs[k];
    t.waterSurface[i] = ws[k];
    t.surface[i] = ss[k];
  }

  if (forward) {
    if (patch.removedTreeIds.length) {
      const rm = new Set(patch.removedTreeIds);
      t.trees = t.trees.filter((tr) => !rm.has(tr.id));
    }
    if (patch.removedRockIds.length) {
      const rm = new Set(patch.removedRockIds);
      t.rocks = t.rocks.filter((rk) => !rm.has(rk.id));
    }
    for (const tr of patch.addedTrees) t.trees.push({ ...tr });
    for (const rk of patch.addedRocks) t.rocks.push({ ...rk });
  } else {
    if (patch.addedTrees.length) {
      const rm = new Set(patch.addedTrees.map((tr) => tr.id));
      t.trees = t.trees.filter((tr) => !rm.has(tr.id));
    }
    if (patch.addedRocks.length) {
      const rm = new Set(patch.addedRocks.map((rk) => rk.id));
      t.rocks = t.rocks.filter((rk) => !rm.has(rk.id));
    }
    for (const tr of patch.removedTrees) t.trees.push({ ...tr });
    for (const rk of patch.removedRocks) t.rocks.push({ ...rk });
    t.trees.sort((a, b) => a.id - b.id);
    t.rocks.sort((a, b) => a.id - b.id);
  }

  t.version++;
  if (patch.addedTrees.length || patch.removedTreeIds.length || patch.addedRocks.length || patch.removedRockIds.length) t.vegVersion++;
  for (const ch of patch.affectedChunks) {
    t._dirtyChunks.add(ch);
    t._dirtyVegChunks.add(ch);
  }
}

/** Re-seat trees/rocks vertically after disasters or external height edits. */
export function refreshVegetationHeights(t: TerrainState, chunk?: number): void {
  for (const tr of t.trees) {
    if (chunk === undefined || tr.chunk === chunk) tr.y = sampleHeight(t, tr.x, tr.z);
  }
  for (const rk of t.rocks) {
    if (chunk === undefined || rk.chunk === chunk) rk.y = sampleHeight(t, rk.x, rk.z);
  }
  if (chunk !== undefined) t._dirtyVegChunks.add(chunk);
  t.vegVersion++;
}

export function drainTerrainDirty(t: TerrainState): { chunks: number[]; vegChunks: number[] } {
  const chunks = Array.from(t._dirtyChunks);
  const vegChunks = Array.from(t._dirtyVegChunks);
  t._dirtyChunks.clear();
  t._dirtyVegChunks.clear();
  return { chunks, vegChunks };
}

export function serializeTerrain(t: TerrainState): unknown {
  return {
    mapId: t.mapId,
    seed: t.seed,
    seaLevel: t.seaLevel,
    height: encodeTypedArray(t.height),
    waterSurface: encodeTypedArray(t.waterSurface),
    baseWaterSurface: encodeTypedArray(t.baseWaterSurface),
    surface: encodeTypedArray(t.surface),
    unlocked: encodeTypedArray(t.unlocked),
    trees: t.trees,
    rocks: t.rocks,
    floodOffset: t.floodOffset,
    version: t.version,
    vegVersion: t.vegVersion,
  };
}

export function deserializeTerrain(raw: any): TerrainState {
  const height = decodeFloat32(raw.height);
  const waterSurface = decodeFloat32(raw.waterSurface);
  const baseWaterSurface = decodeFloat32(raw.baseWaterSurface);
  const surface = decodeUint8(raw.surface);
  const unlocked = decodeUint8(raw.unlocked);
  const expectedCells = MAP_CELLS * MAP_CELLS;
  if (height.length !== expectedCells || waterSurface.length !== expectedCells || baseWaterSurface.length !== expectedCells) {
    throw new Error('Invalid terrain array length in save file');
  }
  if (unlocked.length !== MAP_CHUNKS * MAP_CHUNKS) throw new Error('Invalid unlocked-area array in save file');
  const t: TerrainState = {
    mapId: raw.mapId,
    seed: raw.seed,
    seaLevel: raw.seaLevel ?? 0,
    height,
    waterSurface,
    baseWaterSurface,
    surface: surface.length === expectedCells ? surface : new Uint8Array(expectedCells),
    unlocked,
    trees: Array.isArray(raw.trees) ? raw.trees : [],
    rocks: Array.isArray(raw.rocks) ? raw.rocks : [],
    floodOffset: raw.floodOffset ?? 0,
    version: raw.version ?? 1,
    vegVersion: raw.vegVersion ?? 1,
    _dirtyChunks: new Set(),
    _dirtyVegChunks: new Set(),
  };
  for (let i = 0; i < unlocked.length; i++) {
    t._dirtyChunks.add(i);
    t._dirtyVegChunks.add(i);
  }
  return t;
}
