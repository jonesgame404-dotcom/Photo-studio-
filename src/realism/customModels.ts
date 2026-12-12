import { clamp } from '../sim/core/math';
import { nearestRoadEdge } from '../sim/roads/graph';
import { sampleHeight } from '../sim/world/terrain';
import type { GameWorld } from '../sim/world/world';

/** An editable, properly-licensed 3D model instance placed by the player (never Google tiles). */
export interface PlacedModel {
  id: number;
  assetId: string;
  x: number;
  y: number;
  z: number;
  /** Yaw in radians. */
  rotY: number;
  /** Uniform scale multiplier (1 = authored size). */
  scale: number;
  /** Elevation offset in meters above the terrain surface (bridges, towers, sunken plazas). */
  elevOffset: number;
  label?: string;
  placedTick: number;
}

export interface ModelSnapOptions {
  gridSnap: boolean;
  gridSize: number;
  roadSnap: boolean;
  angleSnap: boolean;
}

export const DEFAULT_MODEL_SNAP: ModelSnapOptions = { gridSnap: false, gridSize: 8, roadSnap: true, angleSnap: false };
export const MODEL_BOUNDS = 576;

export interface SnapResult {
  x: number;
  z: number;
  rotY: number;
  roadEdgeId: number | null;
}

/** Pure snap resolution: grid snapping, 15° angle snapping, or road-frontage alignment. */
export function resolveModelSnap(
  world: GameWorld,
  x: number,
  z: number,
  rotY: number,
  footprint: [number, number],
  scale: number,
  snap: ModelSnapOptions,
): SnapResult {
  let px = clamp(x, -MODEL_BOUNDS, MODEL_BOUNDS);
  let pz = clamp(z, -MODEL_BOUNDS, MODEL_BOUNDS);
  let ry = rotY;
  let roadEdgeId: number | null = null;
  if (snap.roadSnap) {
    const near = nearestRoadEdge(world.roads, { x: px, z: pz }, 42);
    if (near) {
      roadEdgeId = near.edge.id;
      const pts = near.edge.points;
      // Tangent from polyline around projection.
      let i = 0;
      while (i < pts.length - 2 && near.edge.cum[i + 1] < near.s) i++;
      const a = pts[i], b = pts[Math.min(pts.length - 1, i + 1)];
      const tx = b.x - a.x, tz = b.z - a.z;
      const len = Math.hypot(tx, tz) || 1;
      const ux = tx / len, uz = tz / len;
      // Left normal; pick the side the player dragged toward.
      const nx = -uz, nz = ux;
      const side = (px - near.point.x) * nx + (pz - near.point.z) * nz >= 0 ? 1 : -1;
      const setback = 9 + (footprint[1] * scale) / 2;
      px = clamp(near.point.x + nx * side * setback, -MODEL_BOUNDS, MODEL_BOUNDS);
      pz = clamp(near.point.z + nz * side * setback, -MODEL_BOUNDS, MODEL_BOUNDS);
      // Face the road (front = -Z toward the carriageway).
      ry = Math.atan2(-nx * side, -nz * side);
    }
  }
  if (snap.gridSnap && roadEdgeId === null) {
    const g = Math.max(2, snap.gridSize);
    px = clamp(Math.round(px / g) * g, -MODEL_BOUNDS, MODEL_BOUNDS);
    pz = clamp(Math.round(pz / g) * g, -MODEL_BOUNDS, MODEL_BOUNDS);
  }
  if (snap.angleSnap && roadEdgeId === null) {
    const step = Math.PI / 12;
    ry = Math.round(ry / step) * step;
  }
  return { x: px, z: pz, rotY: ry, roadEdgeId };
}

export function groundY(world: GameWorld, x: number, z: number, elevOffset = 0): number {
  const g = Math.max(world.terrain.seaLevel - 1.5, sampleHeight(world.terrain, x, z));
  return g + elevOffset;
}

interface HistoryEntry {
  label: string;
  before: PlacedModel | null;
  after: PlacedModel | null;
  ms: number;
}

export function cloneModel(m: PlacedModel): PlacedModel {
  return { ...m };
}

/** World-attached store for player-placed library models, with chronological undo/redo + save support. */
export class CustomModelStore {
  readonly models = new Map<number, PlacedModel>();
  version = 0;
  lastEditMs = 0;
  private nextId = 1;
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private clipboard: PlacedModel | null = null;
  private readonly cap = 64;

  private touch(): void {
    this.version++;
    this.lastEditMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  }

  private record(label: string, before: PlacedModel | null, after: PlacedModel | null): void {
    this.undoStack.push({ label, before: before ? cloneModel(before) : null, after: after ? cloneModel(after) : null, ms: this.lastEditMs });
    if (this.undoStack.length > this.cap) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  private apply(m: PlacedModel | null, id: number): void {
    if (m === null) this.models.delete(id);
    else this.models.set(id, cloneModel(m));
    this.touch();
  }

  add(init: Omit<PlacedModel, 'id' | 'placedTick'> & { placedTick?: number }): PlacedModel {
    const m: PlacedModel = {
      id: this.nextId++,
      placedTick: init.placedTick ?? 0,
      assetId: init.assetId,
      x: init.x, y: init.y, z: init.z,
      rotY: init.rotY, scale: init.scale, elevOffset: init.elevOffset,
      ...(init.label ? { label: init.label } : {}),
    };
    this.models.set(m.id, m);
    this.touch();
    this.record('Place model', null, m);
    return m;
  }

  update(id: number, patch: Partial<Omit<PlacedModel, 'id'>>, label = 'Edit model'): PlacedModel | null {
    const cur = this.models.get(id);
    if (!cur) return null;
    const next: PlacedModel = { ...cur, ...patch, id };
    this.models.set(id, next);
    this.touch();
    this.record(label, cur, next);
    return next;
  }

  /** Silent transform update during drag (no history spam); call commitTransform afterwards. */
  previewTransform(id: number, patch: Partial<Omit<PlacedModel, 'id'>>): void {
    const cur = this.models.get(id);
    if (!cur) return;
    this.models.set(id, { ...cur, ...patch, id });
    this.version++;
  }

  commitTransform(id: number, before: PlacedModel, label = 'Move model'): void {
    const after = this.models.get(id);
    if (!after) return;
    this.touch();
    this.record(label, before, after);
  }

  remove(id: number): boolean {
    const cur = this.models.get(id);
    if (!cur) return false;
    this.models.delete(id);
    this.touch();
    this.record('Delete model', cur, null);
    return true;
  }

  replaceAsset(id: number, assetId: string): PlacedModel | null {
    return this.update(id, { assetId }, 'Replace model');
  }

  duplicate(id: number, tick = 0): PlacedModel | null {
    const cur = this.models.get(id);
    if (!cur) return null;
    const m = this.add({
      assetId: cur.assetId, x: cur.x + 8, z: cur.z + 8, y: cur.y,
      rotY: cur.rotY, scale: cur.scale, elevOffset: cur.elevOffset, placedTick: tick,
      ...(cur.label ? { label: cur.label } : {}),
    });
    this.undoStack[this.undoStack.length - 1].label = 'Duplicate model';
    return m;
  }

  copy(id: number): boolean {
    const cur = this.models.get(id);
    if (!cur) return false;
    this.clipboard = cloneModel(cur);
    return true;
  }

  get hasClipboard(): boolean { return this.clipboard !== null; }

  paste(x: number, z: number, world: GameWorld, tick = 0): PlacedModel | null {
    if (!this.clipboard) return null;
    const c = this.clipboard;
    const m = this.add({
      assetId: c.assetId, x, z, y: groundY(world, x, z, c.elevOffset),
      rotY: c.rotY, scale: c.scale, elevOffset: c.elevOffset, placedTick: tick,
    });
    this.undoStack[this.undoStack.length - 1].label = 'Paste model';
    return m;
  }

  get canUndo(): boolean { return this.undoStack.length > 0; }
  get canRedo(): boolean { return this.redoStack.length > 0; }
  get undoLabel(): string | null { return this.undoStack[this.undoStack.length - 1]?.label ?? null; }
  get undoMs(): number { return this.undoStack[this.undoStack.length - 1]?.ms ?? -1; }
  get redoMs(): number { return this.redoStack[this.redoStack.length - 1]?.ms ?? -1; }

  undo(): string | null {
    const e = this.undoStack.pop();
    if (!e) return null;
    const id = (e.before ?? e.after)!.id;
    this.apply(e.before, id);
    this.redoStack.push(e);
    return e.label;
  }

  redo(): string | null {
    const e = this.redoStack.pop();
    if (!e) return null;
    const id = (e.before ?? e.after)!.id;
    this.apply(e.after, id);
    this.undoStack.push(e);
    return e.label;
  }

  clear(): void {
    this.models.clear();
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    this.nextId = 1;
    this.touch();
  }

  serialize(): PlacedModel[] {
    return Array.from(this.models.values()).map(cloneModel).sort((a, b) => a.id - b.id);
  }

  restore(raw: unknown): void {
    this.models.clear();
    this.undoStack.length = 0;
    this.redoStack.length = 0;
    let maxId = 0;
    if (Array.isArray(raw)) {
      for (const r of raw) {
        if (!r || typeof r !== 'object') continue;
        const m = r as Partial<PlacedModel>;
        if (typeof m.assetId !== 'string' || !Number.isFinite(m.x) || !Number.isFinite(m.z)) continue;
        const id = Number.isFinite(m.id) ? Math.max(1, Math.floor(m.id!)) : maxId + 1;
        maxId = Math.max(maxId, id);
        this.models.set(id, {
          id,
          assetId: m.assetId,
          x: clamp(m.x!, -MODEL_BOUNDS, MODEL_BOUNDS),
          y: Number.isFinite(m.y) ? m.y! : 0,
          z: clamp(m.z!, -MODEL_BOUNDS, MODEL_BOUNDS),
          rotY: Number.isFinite(m.rotY) ? m.rotY! : 0,
          scale: Number.isFinite(m.scale) ? clamp(m.scale!, 0.1, 20) : 1,
          elevOffset: Number.isFinite(m.elevOffset) ? clamp(m.elevOffset!, -100, 500) : 0,
          placedTick: Number.isFinite(m.placedTick) ? m.placedTick! : 0,
          ...(typeof m.label === 'string' ? { label: m.label.slice(0, 80) } : {}),
        });
      }
    }
    this.nextId = maxId + 1;
    this.touch();
    this.lastEditMs = 0;
  }
}

export interface CollisionBox { x: number; z: number; width: number; depth: number; rotY: number }

/** Exact 2D separating-axis test for rotated model footprints (road/solid-building collision). */
export function obbOverlaps(a: CollisionBox, b: CollisionBox): boolean {
  const axes: Array<[number, number]> = [];
  for (const box of [a, b]) {
    const c = Math.cos(box.rotY), s = Math.sin(box.rotY);
    axes.push([c, -s], [s, c]);
  }
  const project = (box: CollisionBox, ax: [number, number]): [number, number] => {
    const c = Math.cos(box.rotY), s = Math.sin(box.rotY);
    const center = box.x * ax[0] + box.z * ax[1];
    const rx = Math.abs((c * ax[0] - s * ax[1]) * box.width / 2);
    const rz = Math.abs((s * ax[0] + c * ax[1]) * box.depth / 2);
    return [center - rx - rz, center + rx + rz];
  };
  return axes.every((ax) => { const pa = project(a, ax), pb = project(b, ax); return pa[1] >= pb[0] && pb[1] >= pa[0]; });
}
