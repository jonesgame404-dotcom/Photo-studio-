import { clamp, polylineLengths, resampleVertical } from '../core/math';
import { sampleHeight, type TerrainState } from '../world/terrain';

export function sampleHeightSafe(t: TerrainState, x: number, z: number): number {
  const h = sampleHeight(t, x, z);
  return Number.isFinite(h) ? h : 0;
}

export { clamp, polylineLengths, resampleVertical };
