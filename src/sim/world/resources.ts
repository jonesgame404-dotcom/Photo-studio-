import { MAP_CELLS } from '../core/types';
import type { IndustrySpecialization } from '../core/types';
import { clamp01, fbm2 } from '../core/math';
import { cellCenterX, cellCenterZ, cellIndex, waterDepthAtCell, worldToCellX, worldToCellZ, type TerrainState } from './terrain';

/**
 * Seeded, map-scale resource fields. Deposits are inherent to the map (terraforming does
 * not manufacture ore), while aquifer availability responds to terrain/water version.
 * Arrays are computed lazily once per terrain version so overlays remain O(1) per cell.
 */
export interface ResourceFields {
  fertility: Float32Array;
  forestry: Float32Array;
  ore: Float32Array;
  oil: Float32Array;
  groundwater: Float32Array;
}

const cache = new WeakMap<TerrainState, { version: number; fields: ResourceFields }>();

export function resourceFields(t: TerrainState): ResourceFields {
  const hit = cache.get(t);
  if (hit && hit.version === t.version) return hit.fields;
  const n = MAP_CELLS * MAP_CELLS;
  const fields: ResourceFields = {
    fertility: new Float32Array(n),
    forestry: new Float32Array(n),
    ore: new Float32Array(n),
    oil: new Float32Array(n),
    groundwater: new Float32Array(n),
  };
  for (let cz = 0; cz < MAP_CELLS; cz++) {
    const z = cellCenterZ(cz);
    for (let cx = 0; cx < MAP_CELLS; cx++) {
      const i = cellIndex(cx, cz);
      const x = cellCenterX(cx);
      const h = t.height[i] - t.seaLevel;
      const water = waterDepthAtCell(t, i);
      const mountain = clamp01((h - 12) / 42);
      const lowland = clamp01((12 - h) / 18);
      let shore = 0;
      if (water <= 0.1) {
        for (let k = 0; k < 4; k++) {
          const nx = cx + (k === 0 ? 3 : k === 1 ? -3 : 0);
          const nz = cz + (k === 2 ? 3 : k === 3 ? -3 : 0);
          if (nx >= 0 && nz >= 0 && nx < MAP_CELLS && nz < MAP_CELLS && waterDepthAtCell(t, cellIndex(nx, nz)) > 0.25) { shore = 1; break; }
        }
      }
      const fertileNoise = fbm2(x / 145 + 9, z / 145 - 7, t.seed + 3109, 3);
      const forestNoise = fbm2(x / 95 + 40, z / 95 - 20, t.seed + 909, 3);
      const oreNoise = fbm2(x / 120 - 31, z / 120 + 17, t.seed + 7717, 4);
      const oilNoise = fbm2(x / 185 + 55, z / 185 + 23, t.seed + 12011, 3);
      fields.fertility[i] = water > 0.35 ? 0 : clamp01(0.44 + fertileNoise * 0.52 + shore * 0.16 + lowland * 0.12 - mountain * 0.5);
      fields.forestry[i] = water > 0.2 ? 0 : clamp01((forestNoise + 0.18) * 0.92 - mountain * 0.16);
      fields.ore[i] = water > 0.15 ? 0 : clamp01((oreNoise - 0.22) * 1.75 + mountain * 0.38);
      fields.oil[i] = clamp01((oilNoise - 0.34) * 2.1 + lowland * 0.14 - mountain * 0.22);
      fields.groundwater[i] = clamp01(0.5 - h * 0.018 + shore * 0.28 + fertileNoise * 0.18 + (water > 0.2 ? 0.18 : 0));
    }
  }
  cache.set(t, { version: t.version, fields });
  return fields;
}

export function resourceAt(t: TerrainState, x: number, z: number, kind: Exclude<IndustrySpecialization, 'none' | 'tourism'> | 'groundwater'): number {
  const key = kind === 'agriculture' ? 'fertility' : kind;
  return resourceFields(t)[key][cellIndex(worldToCellX(x), worldToCellZ(z))];
}

export function specializationSuitability(t: TerrainState, x: number, z: number, spec: IndustrySpecialization | undefined): number {
  if (!spec || spec === 'none') return 1;
  if (spec === 'tourism') return 0.65;
  return resourceAt(t, x, z, spec);
}

/** Strongest land-resource signal at a cell for the combined Natural Resources overlay. */
export function dominantResourceAtCell(t: TerrainState, cellIdx: number): number {
  const f = resourceFields(t);
  return Math.max(f.fertility[cellIdx] * 0.9, f.forestry[cellIdx] * 0.85, f.ore[cellIdx], f.oil[cellIdx]);
}
