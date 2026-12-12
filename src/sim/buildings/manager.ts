import {
  CELL_SIZE,
  MAP_CELLS,
  type BuildingStatus,
  type Id,
  type ValidationIssue,
  type Vec2,
} from '../core/types';
import { clamp, clamp01, dist2D, obbOverlap, obbVsSegment2D, pointInObb, projectOnPolyline, type Obb } from '../core/math';
import { BUILDING_DEFS, ROAD_DEFS, dollarsToCents, getBuildingDef, type BuildingDef } from '../config/catalog';
import {
  cellIndex,
  DRY_WATER,
  effectiveWaterSurfaceAt,
  footprintStats,
  isWorldUnlocked,
  sampleHeight,
  worldToCellX,
  worldToCellZ,
  type TerrainState,
  type TreeInstance,
} from '../world/terrain';
import { edgesNearPoint, type CorridorChecker, type RoadGraph } from '../roads/graph';

export interface BuildingInstance {
  id: Id;
  defId: string;
  x: number;
  y: number;
  z: number;
  angle: number; // front faces +local Z rotated by angle
  level: number; // 1..3
  status: BuildingStatus;
  growable: boolean;
  builtTick: number;
  progressTicks: number;
  condition: number; // 0..100 structural health
  fire: number; // 0..100 active fire intensity
  damage: number; // 0..100 disaster/neglect damage
  abandonmentTicks: number;
  occupancy: number; // current residents
  workers: number; // filled jobs
  households: Id[];
  employees: Id[];
  powered: boolean;
  powerRatio: number;
  watered: boolean;
  waterRatio: number;
  sewaged: boolean;
  internet: number; // 0..1
  wasteKg: number;
  /** Local finished-goods inventory in metric tonnes, produced/consumed/shipped by simulation. */
  goodsTonnes: number;
  /** Recent monthly-equivalent visitor arrivals used by tourism and commercial economy overlays. */
  visitors: number;
  /** Active goods shortage duration in simulation ticks. */
  goodsShortageTicks: number;
  lastCollectedTick: number;
  eduCoverage: number;
  healthCoverage: number;
  policeCoverage: number;
  fireCoverage: number;
  parkCoverage: number;
  transitCoverage: number;
  crime: number; // 0..1
  landValue: number; // 0..100
  happiness: number; // 0..100
  pollution: number; // emitted 0..100
  noise: number; // emitted 0..100
  accessEdgeId: Id;
  accessS: number;
  accessDir: 0 | 1;
  accessSide: 1 | -1;
  parkingUsed: number;
  districtId: Id;
  costCents: number;
  problems: string[];
  _box?: Obb;
}

export interface BuildingPatch {
  label: string;
  before: BuildingInstance[];
  after: (BuildingInstance | null)[];
  /** Trees removed on forward apply (restored on undo). */
  removedTrees: TreeInstance[];
  costCents: number;
  refundCents: number;
}

export interface PlacementRequest {
  defId: string;
  x: number;
  z: number;
  angle?: number;
  snapToRoad?: boolean;
  growable?: boolean;
  level?: number;
}

export interface PlacementPreview {
  ok: boolean;
  costCents: number;
  refundCents: number;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  patch: BuildingPatch | null;
  instance: BuildingInstance | null;
}

const B_SPATIAL = 24;
const MAX_PROBLEMS = 8;

function bKey(gx: number, gz: number): number {
  return (gx + 512) * 2048 + (gz + 512);
}

export function buildingObb(def: BuildingDef, x: number, z: number, angle: number, y = 0): Obb {
  return {
    x,
    z,
    hw: def.width * 0.5,
    hd: def.depth * 0.5,
    angle,
    minY: y,
    maxY: y + Math.max(2, def.height),
  };
}

export function getBuildingObb(b: BuildingInstance): Obb {
  if (b._box) return b._box;
  const def = getBuildingDef(b.defId);
  b._box = buildingObb(def, b.x, b.z, b.angle, b.y);
  return b._box;
}

export function cloneBuilding(b: BuildingInstance): BuildingInstance {
  return {
    ...b,
    households: b.households.slice(),
    employees: b.employees.slice(),
    problems: b.problems.slice(),
    _box: b._box ? { ...b._box } : undefined,
  };
}

export function levelCapacityMult(level: number): number {
  return level <= 1 ? 1 : level === 2 ? 1.65 : 2.5;
}

export function residentCapacity(b: BuildingInstance): number {
  return Math.round(getBuildingDef(b.defId).residents * levelCapacityMult(b.level));
}

export function jobCapacity(b: BuildingInstance): number {
  const def = getBuildingDef(b.defId);
  const m = levelCapacityMult(b.level);
  return Math.round((def.jobs[0] + def.jobs[1] + def.jobs[2] + def.jobs[3]) * m);
}

export function jobSlotsByEducation(b: BuildingInstance): [number, number, number, number] {
  const def = getBuildingDef(b.defId);
  const m = levelCapacityMult(b.level);
  return [
    Math.round(def.jobs[0] * m),
    Math.round(def.jobs[1] * m),
    Math.round(def.jobs[2] * m),
    Math.round(def.jobs[3] * m),
  ];
}

export function parkingCapacity(b: BuildingInstance): number {
  const def = getBuildingDef(b.defId);
  const base = def.parkingSpaces + (def.category === 'growable' ? Math.max(1, Math.floor((def.width * def.depth) / 90)) : 0);
  return Math.round(base * (b.growable ? levelCapacityMult(b.level) : 1));
}

export class BuildingManager {
  readonly buildings = new Map<Id, BuildingInstance>();
  /** Building ID per terrain cell (0 = empty), used by terrain & zoning tools. */
  readonly cellBuilding = new Int32Array(MAP_CELLS * MAP_CELLS);
  private spatial = new Map<number, Set<Id>>();
  readonly dirtyIds = new Set<Id>();
  readonly removedIds = new Set<Id>();
  version = 1;

  private indexCells(id: Id, box: Obb, value: number): void {
    const r = Math.hypot(box.hw, box.hd) + CELL_SIZE;
    const x0 = worldToCellX(box.x - r);
    const x1 = worldToCellX(box.x + r);
    const z0 = worldToCellZ(box.z - r);
    const z1 = worldToCellZ(box.z + r);
    for (let cz = z0; cz <= z1; cz++) {
      for (let cx = x0; cx <= x1; cx++) {
        const wx = (cx + 0.5) * CELL_SIZE - (MAP_CELLS * CELL_SIZE) / 2;
        const wz = (cz + 0.5) * CELL_SIZE - (MAP_CELLS * CELL_SIZE) / 2;
        if (pointInObb({ x: wx, z: wz }, box, CELL_SIZE * 0.35)) this.cellBuilding[cellIndex(cx, cz)] = value;
      }
    }
  }

  private indexSpatial(id: Id, box: Obb): void {
    const r = Math.hypot(box.hw, box.hd);
    const x0 = Math.floor((box.x - r) / B_SPATIAL);
    const x1 = Math.floor((box.x + r) / B_SPATIAL);
    const z0 = Math.floor((box.z - r) / B_SPATIAL);
    const z1 = Math.floor((box.z + r) / B_SPATIAL);
    for (let gz = z0; gz <= z1; gz++) {
      for (let gx = x0; gx <= x1; gx++) {
        const k = bKey(gx, gz);
        let s = this.spatial.get(k);
        if (!s) {
          s = new Set();
          this.spatial.set(k, s);
        }
        s.add(id);
      }
    }
  }

  private unindexSpatial(b: BuildingInstance): void {
    const box = getBuildingObb(b);
    const r = Math.hypot(box.hw, box.hd);
    const x0 = Math.floor((box.x - r) / B_SPATIAL);
    const x1 = Math.floor((box.x + r) / B_SPATIAL);
    const z0 = Math.floor((box.z - r) / B_SPATIAL);
    const z1 = Math.floor((box.z + r) / B_SPATIAL);
    for (let gz = z0; gz <= z1; gz++) {
      for (let gx = x0; gx <= x1; gx++) {
        const s = this.spatial.get(bKey(gx, gz));
        if (s) {
          s.delete(b.id);
          if (s.size === 0) this.spatial.delete(bKey(gx, gz));
        }
      }
    }
  }

  queryAabb(minX: number, minZ: number, maxX: number, maxZ: number, excludeId?: Id): BuildingInstance[] {
    const ids = new Set<Id>();
    for (let gz = Math.floor(minZ / B_SPATIAL); gz <= Math.floor(maxZ / B_SPATIAL); gz++) {
      for (let gx = Math.floor(minX / B_SPATIAL); gx <= Math.floor(maxX / B_SPATIAL); gx++) {
        const s = this.spatial.get(bKey(gx, gz));
        if (s) for (const id of s) if (id !== excludeId) ids.add(id);
      }
    }
    const out: BuildingInstance[] = [];
    for (const id of Array.from(ids).sort((a, b) => a - b)) {
      const b = this.buildings.get(id);
      if (b) out.push(b);
    }
    return out;
  }

  findOverlap(box: Obb, margin: number, excludeId?: Id): BuildingInstance | null {
    const r = Math.hypot(box.hw, box.hd) + margin + 40;
    const near = this.queryAabb(box.x - r, box.z - r, box.x + r, box.z + r, excludeId);
    for (const b of near) {
      if (obbOverlap(box, getBuildingObb(b), margin)) return b;
    }
    return null;
  }

  /** Road corridor blocker passed into RoadGraphBuilder so roads cannot clip buildings. */
  makeCorridorChecker(): CorridorChecker {
    return (points, width, clearanceAbove = 4.5, ignoreBuildingIds) => {
      let minX = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxZ = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of points) {
        minX = Math.min(minX, p.x);
        maxX = Math.max(maxX, p.x);
        minZ = Math.min(minZ, p.z);
        maxZ = Math.max(maxZ, p.z);
        minY = Math.min(minY, p.y);
        maxY = Math.max(maxY, p.y);
      }
      const half = width * 0.5 + 1.2;
      const near = this.queryAabb(minX - half - 32, minZ - half - 32, maxX + half + 32, maxZ + half + 32);
      for (const b of near) {
        const box = getBuildingObb(b);
        const attachedByPosition = ignoreBuildingIds && points.length > 1 && [points[0], points[points.length - 1]].some((p) => Math.hypot(p.x - b.x, p.z - b.z) <= Math.max(box.hw, box.hd) + 5);
        if (ignoreBuildingIds?.includes(b.id) || attachedByPosition) continue;
        const bMin = (box.minY ?? b.y) - 0.5;
        const bMax = box.maxY ?? b.y + 6;
        if (maxY < bMin - 1.5 || minY > bMax + clearanceAbove) continue;
        for (let i = 0; i < points.length - 1; i++) {
          const a = points[i];
          const c = points[i + 1];
          if ((a.y > bMax + clearanceAbove && c.y > bMax + clearanceAbove) || (a.y < bMin - 1.5 && c.y < bMin - 1.5)) continue;
          if (obbVsSegment2D(box, a, c, half)) {
            const def = getBuildingDef(b.defId);
            return {
              code: 'building_in_corridor',
              message: `Corridor clips ${def.name} (#${b.id}). Demolish or relocate the building first, or adjust road alignment/elevation.`,
              x: b.x,
              z: b.z,
            };
          }
        }
      }
      return null;
    };
  }

  cellBlocker = (cx: number, cz: number): 'building' | 'road' | null => {
    return this.cellBuilding[cellIndex(cx, cz)] !== 0 ? 'building' : null;
  };

  /**
   * Shared placement validator used by BOTH live ghost preview and commit.
   * Does not mutate state.
   */
  previewPlacement(
    req: PlacementRequest,
    t: TerrainState,
    roads: RoadGraph,
    alloc: () => Id,
    tick: number,
    maxMilestone: number,
    costMult = 1,
    buildTimeMult = 1,
  ): PlacementPreview {
    const errors: ValidationIssue[] = [];
    const warnings: ValidationIssue[] = [];
    const def = BUILDING_DEFS[req.defId];
    if (!def) {
      return { ok: false, costCents: 0, refundCents: 0, errors: [{ code: 'unknown_def', message: `Unknown building ${req.defId}` }], warnings, patch: null, instance: null };
    }
    if (def.milestone > maxMilestone) {
      errors.push({ code: 'locked', message: `${def.name} unlocks at milestone ${def.milestone}.`, x: req.x, z: req.z });
    }

    let x = req.x;
    let z = req.z;
    let angle = req.angle ?? 0;
    let accessEdgeId: Id = 0;
    let accessS = 0;
    let accessDir: 0 | 1 = 0;
    let accessSide: 1 | -1 = 1;

    if (def.requiresRoad && roads.edges.size > 0) {
      const reach = Math.max(26, Math.hypot(def.width, def.depth) * 0.5 + 16);
      let best: { d: number; x: number; z: number; angle: number; edgeId: Id; s: number; dir: 0 | 1; side: 1 | -1 } | null = null;
      for (const e of edgesNearPoint(roads, { x, z }, reach)) {
        const rd = ROAD_DEFS[e.roadClass];
        if (rd.highwayOnly || rd.id === 'ramp') continue;
        if (e.blockages.some((bl) => bl.reason === 'quake')) continue;
        const pr = projectOnPolyline({ x, z }, e.points, e.cum);
        if (pr.dist > reach) continue;
        // Choose side nearest requested point; tangent pointing forward along edge.
        const side: 1 | -1 = pr.side >= 0 ? 1 : -1;
        // Front (+local Z) should face toward the road: road normal toward centerline is -side * rightNormal.
        const sa = e.points[pr.seg];
        const sb = e.points[pr.seg + 1];
        const sl = Math.hypot(sb.x - sa.x, sb.z - sa.z) || 1;
        const tx = (sb.x - sa.x) / sl;
        const tz = (sb.z - sa.z) / sl;
        const rx = -tz * side;
        const rz = tx * side;
        const faceAngle = Math.atan2(-rx, -rz);
        const setback = rd.width * 0.5 + def.depth * 0.5 + 1.6;
        const bx = pr.point.x - rx * setback;
        const bz = pr.point.z - rz * setback;
        const d = Math.hypot(bx - x, bz - z);
        if (!best || d < best.d) {
          best = { d, x: bx, z: bz, angle: req.snapToRoad === false ? angle : faceAngle, edgeId: e.id, s: pr.s, dir: 0, side };
        }
      }
      if (best && (req.snapToRoad !== false || best.d < 10)) {
        x = best.x;
        z = best.z;
        angle = best.angle;
        accessEdgeId = best.edgeId;
        accessS = best.s;
        accessSide = best.side;
      }
    }

    if (!isWorldUnlocked(t, x, z)) {
      errors.push({ code: 'area_locked', message: 'Footprint lies in a locked city area.', x, z });
    }

    // Vegetation is placed under the entire footprint bounding radius + margin.
    const boxNoY = buildingObb(def, x, z, angle, 0);
    const st = footprintStats(t, boxNoY);
    if (st.unlockedCells < st.totalCells * 0.85) {
      errors.push({ code: 'area_locked', message: 'Most of the footprint is in locked territory.', x, z });
    }

    const edge = accessEdgeId ? roads.edges.get(accessEdgeId) : undefined;
    let baseY = Math.round(st.meanH * 2) / 2;
    if (def.visual.shape === 'park' || def.visual.shape === 'parking') baseY = st.meanH;

    // Water & shore rules.
    const maxAllowedWater = def.needsShore ? 1.2 : def.requiresSurfaceWater ? 2.5 : 0.35;
    if (st.waterCells > 0 && st.maxWaterDepth > maxAllowedWater && !def.needsShore && def.category !== 'water') {
      errors.push({ code: 'submerged', message: `Water is ${st.maxWaterDepth.toFixed(1)}m deep here. Raise land or build a shore/harbor asset.`, x, z });
    }
    if (def.needsShore) {
      // Require both land and water in/near footprint.
      let nearWater = st.waterCells > 0;
      if (!nearWater) {
        const r = Math.max(def.width, def.depth) * 0.5 + 10;
        outer: for (let dz = -r; dz <= r; dz += CELL_SIZE) {
          for (let dx = -r; dx <= r; dx += CELL_SIZE) {
            const idx = cellIndex(worldToCellX(x + dx), worldToCellZ(z + dz));
            if (effectiveWaterSurfaceAt(t, idx) > t.height[idx] + 0.3) {
              nearWater = true;
              break outer;
            }
          }
        }
      }
      if (!nearWater || st.landCells === 0) {
        errors.push({ code: 'needs_shore', message: `${def.name} needs a shoreline with both land access and adjacent navigable water.`, x, z });
      }
    }
    if (def.requiresSurfaceWater) {
      let wet = st.waterCells > 0;
      if (!wet) {
        const r = Math.max(def.width, def.depth) * 0.5 + 8;
        for (let a = 0; a < 8 && !wet; a++) {
          const th = (a / 8) * Math.PI * 2;
          const idx = cellIndex(worldToCellX(x + Math.cos(th) * r), worldToCellZ(z + Math.sin(th) * r));
          if (effectiveWaterSurfaceAt(t, idx) > t.height[idx] + 0.4) wet = true;
        }
      }
      if (!wet) errors.push({ code: 'needs_water_intake', message: `${def.name} must border surface water for its intake/outfall.`, x, z });
    }

    let surcharge = 0;
    if (st.range > def.maxSlope) {
      if (st.range > def.maxSlope * 2.2 + 2) {
        errors.push({ code: 'slope_too_steep', message: `Terrain varies ${st.range.toFixed(1)}m across footprint (max ${(def.maxSlope * 2.2 + 2).toFixed(1)}m even with retaining works). Smooth or level terrain.`, x, z });
      } else {
        surcharge = Math.round((st.range - def.maxSlope) * def.width * def.depth * 6);
        warnings.push({ code: 'retaining_foundation', message: `Sloped lot adds $${surcharge.toLocaleString()} stepped foundation / retaining works.`, x, z });
      }
    }
    if (st.maxWaterDepth > 0.2 && st.waterCells > 0 && !def.needsShore) {
      const fill = Math.ceil(st.maxWaterDepth * st.waterCells * CELL_SIZE * CELL_SIZE * 4);
      surcharge += fill;
      warnings.push({ code: 'shore_fill', message: `Shallow shore fill adds $${fill.toLocaleString()}.`, x, z });
    }
    if (edge && Math.abs(edge.points[0].y - baseY) > 7 && edge.elevation !== 0) {
      errors.push({ code: 'elevated_access', message: 'Building entrances need ground-level road access (not mid-viaduct or tunnel).', x, z });
    }
    if (def.requiresRoad && !accessEdgeId) {
      errors.push({ code: 'needs_road', message: `${def.name} requires access to a street or path (not a motorway). Build or snap next to a road.`, x, z });
    }

    // Re-evaluate road access after snap using actual front door position.
    if (def.requiresRoad && accessEdgeId && edge) {
      const frontX = x + Math.sin(angle) * (def.depth * 0.5 + 0.5);
      const frontZ = z + Math.cos(angle) * (def.depth * 0.5 + 0.5);
      const pr = projectOnPolyline({ x: frontX, z: frontZ }, edge.points, edge.cum);
      if (pr.dist > ROAD_DEFS[edge.roadClass].width * 0.5 + 9 && req.snapToRoad === false) {
        errors.push({ code: 'needs_road', message: 'Frontage is too far from a drivable street.', x, z });
      }
      accessS = pr.s;
      accessDir = 0;
    }

    const box = buildingObb(def, x, z, angle, baseY);
    const hit = this.findOverlap(box, 1.0);
    if (hit) {
      errors.push({ code: 'building_overlap', message: `Overlaps ${getBuildingDef(hit.defId).name} (#${hit.id}).`, x, z });
    }

    // Check roads intersecting footprint (unless road deck passes well above roof).
    const r = Math.hypot(def.width, def.depth) * 0.5 + 16;
    for (const e of edgesNearPoint(roads, { x, z }, r)) {
      const half = ROAD_DEFS[e.roadClass].width * 0.5 + 0.6;
      for (let i = 0; i < e.points.length - 1; i++) {
        const a = e.points[i];
        const c = e.points[i + 1];
        const deckAboveRoof = Math.min(a.y, c.y) > baseY + def.height + 4.2;
        const tunnelBelow = Math.max(a.y, c.y) < baseY - 2.5;
        if (deckAboveRoof || tunnelBelow) continue;
        if (obbVsSegment2D(box, a, c, half)) {
          errors.push({ code: 'road_overlap', message: 'Footprint overlaps a road corridor. Move back from the right-of-way.', x, z });
          break;
        }
      }
      if (errors.some((er) => er.code === 'road_overlap')) break;
    }

    // Vegetation cleared by construction.
    const removedTrees: TreeInstance[] = [];
    if (def.visual.shape !== 'park') {
      for (const tr of t.trees) {
        if (Math.abs(tr.x - x) <= r && Math.abs(tr.z - z) <= r && pointInObb(tr, box, 1.2)) removedTrees.push(tr);
      }
    }

    const rawDollars = (def.cost + surcharge) * costMult;
    const costCents = dollarsToCents(rawDollars);
    const id = alloc();
    const inst: BuildingInstance = {
      id,
      defId: def.id,
      x,
      y: baseY,
      z,
      angle,
      level: req.level ?? 1,
      status: 'constructing',
      growable: req.growable ?? def.category === 'growable',
      builtTick: tick,
      progressTicks: 0,
      condition: 100,
      fire: 0,
      damage: 0,
      abandonmentTicks: 0,
      occupancy: 0,
      workers: 0,
      households: [],
      employees: [],
      powered: def.powerKw >= 0 && def.category !== 'growable' ? false : false,
      powerRatio: 0,
      watered: false,
      waterRatio: 0,
      sewaged: false,
      internet: 0,
      wasteKg: 0,
      goodsTonnes: 0,
      visitors: 0,
      goodsShortageTicks: 0,
      lastCollectedTick: tick,
      eduCoverage: 0,
      healthCoverage: 0,
      policeCoverage: 0,
      fireCoverage: 0,
      parkCoverage: 0,
      transitCoverage: 0,
      crime: 0.05,
      landValue: clamp(30 + def.landValue * 0.4, 5, 95),
      happiness: 60,
      pollution: def.pollution,
      noise: def.noise,
      accessEdgeId,
      accessS,
      accessDir,
      accessSide,
      parkingUsed: 0,
      districtId: 0,
      costCents,
      problems: [],
      _box: box,
    };

    if (errors.length > 0) {
      return { ok: false, costCents, refundCents: 0, errors, warnings, patch: null, instance: inst };
    }
    return {
      ok: true,
      costCents,
      refundCents: 0,
      errors,
      warnings,
      instance: inst,
      patch: { label: `Build ${def.name}`, before: [], after: [inst], removedTrees, costCents, refundCents: 0 },
    };
  }

  previewUpgrade(id: Id, t: TerrainState, roads: RoadGraph, maxMilestone: number, costMult = 1): PlacementPreview {
    const b = this.buildings.get(id);
    if (!b) return { ok: false, costCents: 0, refundCents: 0, errors: [{ code: 'missing', message: 'Building not found.' }], warnings: [], patch: null, instance: null };
    const def = getBuildingDef(b.defId);
    if (b.level >= 3) return { ok: false, costCents: 0, refundCents: 0, errors: [{ code: 'max_level', message: `${def.name} is already at maximum level 3.` }], warnings: [], patch: null, instance: null };
    const targetLevel = (b.level + 1) as number;
    if (targetLevel === 3 && maxMilestone < 5 && (def.growableZone !== undefined || def.height > 35)) {
      return { ok: false, costCents: 0, refundCents: 0, errors: [{ code: 'locked', message: 'Level 3 high-capacity upgrades unlock at Metropolis (milestone 5).' }], warnings: [], patch: null, instance: null };
    }
    if (b.status === 'rubble') return { ok: false, costCents: 0, refundCents: 0, errors: [{ code: 'rubble', message: 'Clear rubble before rebuilding.' }], warnings: [], patch: null, instance: null };
    const after = cloneBuilding(b);
    after.level = targetLevel;
    after.status = 'constructing';
    after.progressTicks = 0;
    after.condition = Math.min(100, after.condition + 20);
    after.damage = Math.max(0, after.damage - 35);
    const costCents = dollarsToCents(def.cost * (targetLevel === 2 ? 0.45 : 0.7) * costMult);
    void t;
    void roads;
    return {
      ok: true,
      costCents,
      refundCents: 0,
      errors: [],
      warnings: [],
      instance: after,
      patch: { label: `Upgrade ${def.name} to Lv.${targetLevel}`, before: [cloneBuilding(b)], after: [after], removedTrees: [], costCents, refundCents: 0 },
    };
  }

  previewRotate(id: Id, newAngle: number, t: TerrainState, roads: RoadGraph): PlacementPreview {
    const b = this.buildings.get(id);
    if (!b) return { ok: false, costCents: 0, refundCents: 0, errors: [{ code: 'missing', message: 'Building not found.' }], warnings: [], patch: null, instance: null };
    const def = getBuildingDef(b.defId);
    const angle = newAngle;
    const box = buildingObb(def, b.x, b.z, angle, b.y);
    const errors: ValidationIssue[] = [];
    const hit = this.findOverlap(box, 1.0, id);
    if (hit) errors.push({ code: 'building_overlap', message: `Rotated footprint overlaps ${getBuildingDef(hit.defId).name}.`, x: b.x, z: b.z });
    const r = Math.hypot(def.width, def.depth) * 0.5 + 16;
    for (const e of edgesNearPoint(roads, { x: b.x, z: b.z }, r)) {
      const half = ROAD_DEFS[e.roadClass].width * 0.5 + 0.6;
      for (let i = 0; i < e.points.length - 1; i++) {
        const a = e.points[i];
        const c = e.points[i + 1];
        if (Math.min(a.y, c.y) > b.y + def.height + 4.2 || Math.max(a.y, c.y) < b.y - 2.5) continue;
        if (obbVsSegment2D(box, a, c, half)) {
          errors.push({ code: 'road_overlap', message: 'Rotated footprint overlaps a road corridor.', x: b.x, z: b.z });
          break;
        }
      }
    }
    const st = footprintStats(t, box);
    if (st.range > def.maxSlope * 2.2 + 2) errors.push({ code: 'slope_too_steep', message: 'Rotated footprint exceeds slope tolerance.', x: b.x, z: b.z });
    const after = cloneBuilding(b);
    after.angle = angle;
    after._box = box;
    const costCents = errors.length ? 0 : dollarsToCents(Math.max(50, def.cost * 0.02));
    return {
      ok: errors.length === 0,
      costCents,
      refundCents: 0,
      errors,
      warnings: [],
      instance: after,
      patch: errors.length ? null : { label: `Rotate ${def.name}`, before: [cloneBuilding(b)], after: [after], removedTrees: [], costCents, refundCents: 0 },
    };
  }

  previewEdit(
    id: Id,
    mode: 'move' | 'duplicate' | 'replace',
    req: PlacementRequest,
    t: TerrainState,
    roads: RoadGraph,
    alloc: () => Id,
    tick: number,
    maxMilestone: number,
    costMult = 1,
    buildTimeMult = 1,
  ): PlacementPreview {
    const before = this.buildings.get(id);
    if (!before) return { ok: false, costCents: 0, refundCents: 0, errors: [{ code: 'missing', message: 'Building not found.' }], warnings: [], patch: null, instance: null };
    if (before.growable && mode !== 'move') return { ok: false, costCents: 0, refundCents: 0, errors: [{ code: 'growable', message: 'Private growables can be relocated, but only city-built assets can be duplicated or replaced.' }], warnings: [], patch: null, instance: null };
    const oldDef = getBuildingDef(before.defId);
    const newDef = BUILDING_DEFS[mode === 'replace' ? req.defId : before.defId];
    if (!newDef) return { ok: false, costCents: 0, refundCents: 0, errors: [{ code: 'unknown_def', message: `Unknown building ${req.defId}` }], warnings: [], patch: null, instance: null };
    if (mode === 'replace' && before.occupancy > 0 && (!newDef.residents || newDef.category !== oldDef.category)) {
      return { ok: false, costCents: 0, refundCents: 0, errors: [{ code: 'occupied', message: 'An occupied building can only be replaced by a larger compatible building of the same use.' }], warnings: [], patch: null, instance: null };
    }
    // Temporarily hide the source footprint while the normal placement authority
    // validates the new lot. Clone it so a failed preview never mutates live state.
    this.buildings.delete(id);
    this.unindexSpatial(before);
    this.indexCells(id, getBuildingObb(before), 0);
    const preview = this.previewPlacement(
      { ...req, defId: newDef.id, x: req.x, z: req.z, angle: req.angle ?? before.angle, level: before.level },
      t, roads, mode === 'move' ? () => id : alloc, tick, maxMilestone, costMult, buildTimeMult,
    );
    this.buildings.set(id, before);
    this.indexSpatial(id, getBuildingObb(before));
    this.indexCells(id, getBuildingObb(before), id);
    if (!preview.ok || !preview.instance) return preview;
    const after = cloneBuilding(before);
    const candidate = preview.instance;
    after.defId = candidate.defId;
    after.x = candidate.x; after.y = candidate.y; after.z = candidate.z; after.angle = candidate.angle;
    after._box = candidate._box;
    after.accessEdgeId = candidate.accessEdgeId; after.accessS = candidate.accessS;
    after.accessDir = candidate.accessDir; after.accessSide = candidate.accessSide;
    const warnings = preview.warnings.slice();
    let costCents = 0;
    let refundCents = 0;
    if (mode === 'move') {
      costCents = dollarsToCents(Math.max(150, oldDef.cost * 0.12) * costMult);
      after.progressTicks = Math.min(after.progressTicks, getBuildingDef(after.defId).buildTicks);
    } else if (mode === 'duplicate') {
      const fresh = cloneBuilding(candidate);
      fresh.status = 'constructing'; fresh.progressTicks = 0; fresh.growable = false; fresh.level = before.level;
      fresh.districtId = before.districtId;
      preview.instance = fresh;
      preview.patch = { label: `Duplicate ${oldDef.name}`, before: [], after: [fresh], removedTrees: preview.patch?.removedTrees ?? [], costCents: preview.costCents, refundCents: 0 };
      return preview;
    } else {
      const delta = Math.max(150, newDef.cost - oldDef.cost * 0.55);
      costCents = dollarsToCents(delta * costMult);
      if (before.occupancy > newDef.residents) {
        return { ...preview, ok: false, errors: [...preview.errors, { code: 'capacity', message: `Replacement capacity (${newDef.residents}) is below current occupancy (${before.occupancy}).` }], patch: null };
      }
      const oldJobs = oldDef.jobs.reduce((a, b) => a + b, 0);
      const newJobs = newDef.jobs.reduce((a, b) => a + b, 0);
      if (before.workers > 0 && (newDef.category !== oldDef.category || newJobs < Math.ceil(oldJobs * 0.5))) {
        return { ...preview, ok: false, errors: [...preview.errors, { code: 'workers', message: 'Replacement would strand the existing workforce. Demolish and rezone instead.' }], patch: null };
      }
      after.growable = newDef.category === 'growable';
      after.status = 'constructing'; after.progressTicks = 0;
      after.households = []; after.employees = []; after.occupancy = 0; after.workers = 0;
      if (before.occupancy || before.workers) warnings.push({ code: 'rehouse', message: 'Existing occupants and staff will re-enter when replacement construction completes.' });
      after.wasteKg = Math.min(after.wasteKg, Math.max(0, newDef.garbageKgDay * 2));
      after.goodsTonnes = 0;
    }
    const patch: BuildingPatch = {
      label: `${mode === 'move' ? 'Move' : 'Replace'} ${oldDef.name}`,
      before: [cloneBuilding(before)], after: [after],
      removedTrees: preview.patch?.removedTrees ?? [], costCents, refundCents,
    };
    return { ok: true, costCents, refundCents, errors: [], warnings, instance: after, patch };
  }

  previewDemolish(ids: readonly Id[], tick: number): PlacementPreview {
    const before: BuildingInstance[] = [];
    const after: (BuildingInstance | null)[] = [];
    let refundCents = 0;
    let costCents = 0;
    const errors: ValidationIssue[] = [];
    for (const id of ids) {
      const b = this.buildings.get(id);
      if (!b) continue;
      const def = getBuildingDef(b.defId);
      before.push(cloneBuilding(b));
      after.push(null);
      if (b.status === 'rubble') {
        costCents += dollarsToCents(Math.max(100, def.cost * 0.04));
      } else if (!b.growable) {
        const recent = tick - b.builtTick <= 60;
        const rate = recent ? 1 : def.refundRate * clamp01(b.condition / 100);
        refundCents += Math.round(b.costCents * rate);
      } else {
        costCents += dollarsToCents(Math.max(25, def.width * def.depth * 0.6));
      }
    }
    if (before.length === 0) errors.push({ code: 'missing', message: 'No buildings selected for demolition.' });
    return {
      ok: errors.length === 0,
      costCents,
      refundCents,
      errors,
      warnings: [],
      instance: null,
      patch: errors.length ? null : { label: before.length === 1 ? `Demolish ${getBuildingDef(before[0].defId).name}` : `Demolish ${before.length} buildings`, before, after, removedTrees: [], costCents, refundCents },
    };
  }

  applyPatch(t: TerrainState, patch: BuildingPatch, forward: boolean): void {
    // Creation patches have before=[] and after=[inst]; demolition has before=[inst], after=[null].
    // Always iterate the union length so undo of creation removes `after` and redo of demolition removes `before`.
    const n = Math.max(patch.before.length, patch.after.length);
    for (let i = 0; i < n; i++) {
      const rec = forward ? (patch.after[i] ?? null) : (patch.before[i] ?? null);
      const orig = forward ? (patch.before[i] ?? null) : (patch.after[i] ?? null);
      const id = rec?.id ?? orig?.id;
      if (id === undefined) continue;
      const existing = this.buildings.get(id);
      if (existing) {
        this.unindexSpatial(existing);
        this.indexCells(id, getBuildingObb(existing), 0);
        this.buildings.delete(id);
        this.dirtyIds.add(id);
        this.removedIds.add(id);
      }
      if (rec) {
        const copy = cloneBuilding(rec);
        const box = getBuildingObb(copy);
        this.buildings.set(id, copy);
        this.indexSpatial(id, box);
        this.indexCells(id, box, id);
        this.dirtyIds.add(id);
        this.removedIds.delete(id);
      }
    }
    if (forward && patch.removedTrees.length > 0) {
      const rm = new Set(patch.removedTrees.map((tr) => tr.id));
      if (t.trees.some((tr) => rm.has(tr.id))) {
        t.trees = t.trees.filter((tr) => !rm.has(tr.id));
        t.vegVersion++;
        for (const tr of patch.removedTrees) t._dirtyVegChunks.add(tr.chunk);
      }
    } else if (!forward && patch.removedTrees.length > 0) {
      const have = new Set(t.trees.map((tr) => tr.id));
      for (const tr of patch.removedTrees) {
        if (!have.has(tr.id)) {
          t.trees.push({ ...tr });
          t._dirtyVegChunks.add(tr.chunk);
        }
      }
      t.vegVersion++;
    }
    this.version++;
  }

  markDirty(id: Id): void {
    this.dirtyIds.add(id);
  }

  addProblem(b: BuildingInstance, code: string): void {
    if (!b.problems.includes(code) && b.problems.length < MAX_PROBLEMS) b.problems.push(code);
  }

  clearProblems(b: BuildingInstance): void {
    b.problems.length = 0;
  }

  drainDirty(): { changed: Id[]; removed: Id[] } {
    const changed = Array.from(this.dirtyIds).sort((a, b) => a - b);
    const removed = Array.from(this.removedIds).sort((a, b) => a - b);
    this.dirtyIds.clear();
    this.removedIds.clear();
    return { changed, removed };
  }

  /** Step construction & structural degradation; returns events for world log. */
  private lastStepTick = -1;

  stepConstruction(tick: number, buildTimeMult: number): Array<{ id: Id; kind: 'completed' | 'abandoned' | 'collapsed' }> {
    const out: Array<{ id: Id; kind: 'completed' | 'abandoned' | 'collapsed' }> = [];
    // Advance by elapsed sim ticks so calling every tick or every N ticks produces identical timing.
    const dt = this.lastStepTick < 0 ? 1 : Math.max(1, tick - this.lastStepTick);
    this.lastStepTick = tick;
    const rate = (Math.max(0.1, 1 / Math.max(0.05, buildTimeMult))) * dt;
    const crossedAbandonWindow = Math.floor(tick / 48) !== Math.floor((tick - dt) / 48) || dt >= 48;
    for (const b of this.buildings.values()) {
      const def = getBuildingDef(b.defId);
      if (b.status === 'constructing') {
        b.progressTicks += rate;
        const needed = Math.max(10, def.buildTicks * (b.level > 1 ? 0.6 : 1));
        if (b.progressTicks >= needed) {
          b.status = b.damage >= 70 ? 'damaged' : 'active';
          out.push({ id: b.id, kind: 'completed' });
          this.dirtyIds.add(b.id);
        }
      } else if (b.status !== 'rubble') {
        if (b.damage >= 100) {
          b.status = 'rubble';
          b.fire = 0;
          out.push({ id: b.id, kind: 'collapsed' });
          this.dirtyIds.add(b.id);
          continue;
        }
        if (b.growable && (crossedAbandonWindow || tick % 48 === b.id % 48)) {
          const unlivable = b.abandonmentTicks > 720;
          const stAb: BuildingStatus = b.status;
          if (unlivable && stAb !== 'abandoned') {
            b.status = 'abandoned';
            out.push({ id: b.id, kind: 'abandoned' });
            this.dirtyIds.add(b.id);
          } else if (!unlivable && stAb === 'abandoned') {
            b.status = b.damage >= 65 ? 'damaged' : 'active';
            this.dirtyIds.add(b.id);
          }
        }
        const stCur: BuildingStatus = b.status;
        if (stCur !== 'abandoned') {
          if (b.damage >= 65 && stCur !== 'damaged') {
            b.status = 'damaged';
            this.dirtyIds.add(b.id);
          } else if (b.damage < 35 && stCur === 'damaged') {
            b.status = 'active';
            this.dirtyIds.add(b.id);
          }
        }
      }
      // Very slow natural wear (~100 condition points per game year, faster when abandoned).
      if (b.status !== 'rubble') {
        b.condition = clamp(b.condition - dt * (100 / 86400 + (b.status === 'abandoned' ? 0.002 : 0)), 0, 100);
      }
    }
    return out;
  }

  repairBuilding(id: Id, amount: number): void {
    const b = this.buildings.get(id);
    if (!b) return;
    b.damage = clamp(b.damage - amount, 0, 100);
    b.condition = clamp(b.condition + amount * 0.6, 0, 100);
    if (b.status === 'rubble' && b.damage < 55) b.status = 'constructing';
    this.dirtyIds.add(id);
  }

  serialize(): unknown {
    const list = Array.from(this.buildings.values())
      .sort((a, b) => a.id - b.id)
      .map((b) => {
        const { _box, ...rest } = b;
        void _box;
        return rest;
      });
    return { version: this.version, lastStepTick: this.lastStepTick, buildings: list };
  }

  /** Restore construction clock; world passes saved tick - 1 when older saves omit lastStepTick. */
  setStepTick(tick: number): void {
    this.lastStepTick = Number.isFinite(tick) ? Math.floor(tick) : -1;
  }

  deserialize(raw: { version?: number; lastStepTick?: number; buildings?: BuildingInstance[] }): void {
    this.lastStepTick = typeof raw?.lastStepTick === 'number' ? raw.lastStepTick : -1;
    this.buildings.clear();
    this.spatial.clear();
    this.cellBuilding.fill(0);
    this.dirtyIds.clear();
    this.removedIds.clear();
    for (const item of raw?.buildings ?? []) {
      if (!BUILDING_DEFS[item.defId]) continue;
      const b = cloneBuilding({ ...item, goodsTonnes: Number.isFinite(item.goodsTonnes) ? Math.max(0, item.goodsTonnes) : 0, visitors: Number.isFinite(item.visitors) ? Math.max(0, item.visitors) : 0, goodsShortageTicks: Number.isFinite(item.goodsShortageTicks) ? Math.max(0, item.goodsShortageTicks) : 0 });
      const box = getBuildingObb(b);
      this.buildings.set(b.id, b);
      this.indexSpatial(b.id, box);
      this.indexCells(b.id, box, b.id);
      this.dirtyIds.add(b.id);
    }
    this.version = (raw?.version ?? 1) + 1;
  }

  validateIntegrity(): string[] {
    const issues: string[] = [];
    for (const b of this.buildings.values()) {
      if (!BUILDING_DEFS[b.defId]) issues.push(`Building ${b.id} unknown def ${b.defId}`);
      if (!Number.isFinite(b.x + b.y + b.z + b.angle)) issues.push(`Building ${b.id} non-finite transform`);
      if (b.accessEdgeId < 0) issues.push(`Building ${b.id} invalid access edge`);
    }
    return issues;
  }
}

export function frontDoorPoint(b: BuildingInstance): Vec2 {
  const def = getBuildingDef(b.defId);
  const d = def.depth * 0.5 + 1.2;
  return { x: b.x + Math.sin(angleOrZero(b.angle)) * d, z: b.z + Math.cos(angleOrZero(b.angle)) * d };
}

function angleOrZero(a: number): number {
  return Number.isFinite(a) ? a : 0;
}

export { DRY_WATER, sampleHeight, dist2D, clamp01 };
