import { clamp } from '../sim/core/math';
import { sampleHeight } from '../sim/world/terrain';
import { nearestRoadEdge } from '../sim/roads/graph';
import type { GameWorld } from '../sim/world/world';
import type { CityRenderer } from '../render/cityRenderer';
import type { AssetLibrary } from '../assets3d/library';
import {
  DEFAULT_MODEL_SNAP, cloneModel, groundY, obbOverlaps, resolveModelSnap,
  type ModelSnapOptions, type PlacedModel,
} from '../realism/customModels';

export type ModelToolMode = 'idle' | 'placing' | 'selected';

export interface ModelToolHooks {
  world(): GameWorld;
  renderer(): CityRenderer;
  library(): AssetLibrary;
  toast(msg: string, kind?: 'info' | 'success' | 'warning' | 'danger', detail?: string): void;
  changed(): void;
}

/** Touch-first placement & editing for every editable 3D library asset. */
export class ModelTool {
  mode: ModelToolMode = 'idle';
  placingAssetId: string | null = null;
  selectedId: number | null = null;
  /** When set, picking an asset replaces this placed model instead of starting a new placement. */
  replacingId: number | null = null;
  snap: ModelSnapOptions = { ...DEFAULT_MODEL_SNAP };
  placeRotY = 0;
  placeScale = 1;
  placeElev = 0;
  continuous = false;
  private dragging = false;
  private dragBefore: PlacedModel | null = null;
  private dragMoved = false;
  private lastHover: { x: number; y: number } | null = null;

  constructor(private h: ModelToolHooks) {}

  get active(): boolean { return this.mode !== 'idle'; }
  get hasClipboard(): boolean { return this.h.world().customModels.hasClipboard; }

  /** Programmatic placement (shared by tests, future scripting & Android bridges); uses true terrain height. */
  async placeAt(assetId: string, x: number, z: number, rotY = 0, scale = 1, useSnap = false): Promise<PlacedModel> {
    const w = this.h.world();
    const def = this.h.library().get(assetId);
    if (!def) throw new Error(`Unknown asset ${assetId}`);
    await this.h.library().loadTemplate(assetId);
    const requested = scale === 1 && def.defaultScale !== undefined ? def.defaultScale : scale;
    const sc = def.scalable ? requested : 1;
    const ry = rotY === 0 && def.defaultRotY !== undefined ? def.defaultRotY : rotY;
    const snap = useSnap
      ? resolveModelSnap(w, x, z, ry, def.footprint, sc, { ...this.snap, roadSnap: this.snap.roadSnap && def.roadOriented })
      : { x, z, rotY: ry };
    const err = this.placementError(assetId, snap.x, snap.z, this.placeElev, snap.rotY, sc);
    if (err) throw new Error(err);
    const m = w.customModels.add({
      assetId, x: snap.x, z: snap.z, y: groundY(w, snap.x, snap.z, this.placeElev),
      rotY: snap.rotY, scale: sc, elevOffset: this.placeElev, placedTick: w.tick,
    });
    w.version++;
    void this.h.library().touchUsed(assetId);
    return m;
  }

  async beginPlace(assetId: string): Promise<void> {
    const lib = this.h.library();
    const def = lib.get(assetId);
    if (!def) return;
    this.h.renderer().customModelView.setSelection(null);
    this.selectedId = null;
    this.replacingId = null;
    this.placingAssetId = assetId;
    this.mode = 'placing';
    this.placeScale = def.scalable ? (def.defaultScale ?? 1) : 1;
    this.placeRotY = def.defaultRotY ?? 0;
    this.placeElev = def.defaultElev ?? 0;
    await this.h.renderer().customModelView.setGhost(assetId);
    if (this.lastHover) this.hover(this.lastHover.x, this.lastHover.y);
    this.h.changed();
  }

  beginReplace(id: number): void {
    const m = this.h.world().customModels.models.get(id);
    if (!m) return;
    this.replacingId = id;
    this.h.toast('Choose a replacement asset from the library.', 'info');
    this.h.changed();
  }

  async applyReplacement(assetId: string): Promise<void> {
    const id = this.replacingId;
    if (id === null) return;
    this.replacingId = null;
    const w = this.h.world();
    const m = w.customModels.replaceAsset(id, assetId);
    if (m) {
      const tpl = await this.h.library().loadTemplate(assetId);
      void tpl;
      w.customModels.previewTransform(id, { y: groundY(w, m.x, m.z, m.elevOffset) });
      this.select(id);
      this.h.toast('Model replaced.', 'success');
    }
  }

  select(id: number | null): void {
    const w = this.h.world();
    this.placingAssetId = null;
    void this.h.renderer().customModelView.setGhost(null);
    if (id === null || !w.customModels.models.has(id)) {
      this.selectedId = null;
      this.mode = 'idle';
      this.h.renderer().customModelView.setSelection(null);
    } else {
      this.selectedId = id;
      this.mode = 'selected';
      this.h.renderer().customModelView.setSelection(w.customModels.models.get(id)!);
    }
    this.h.changed();
  }

  cancel(): boolean {
    if (this.replacingId !== null) { this.replacingId = null; this.h.changed(); return true; }
    if (!this.active) return false;
    this.dragging = false;
    this.dragBefore = null;
    this.select(null);
    return true;
  }

  reset(): void {
    this.dragging = false;
    this.dragBefore = null;
    this.lastHover = null;
    this.placingAssetId = null;
    this.selectedId = null;
    this.replacingId = null;
    this.mode = 'idle';
    const r = this.h.renderer();
    void r.customModelView.setGhost(null);
    r.customModelView.setSelection(null);
  }

  get selected(): PlacedModel | null {
    return this.selectedId !== null ? this.h.world().customModels.models.get(this.selectedId) ?? null : null;
  }

  /** Validates terrain/water/slope for the ghost or a dragged model. */
  placementError(assetId: string, x: number, z: number, elevOffset: number, rotY = 0, scale = 1, ignoreId?: number): string | null {
    if (Math.abs(x) > 576 || Math.abs(z) > 576) return 'Outside city limits';
    const w = this.h.world();
    const def = this.h.library().get(assetId);
    const cat = def?.category ?? '';
    const exempt = cat === 'bridges' || cat === 'trees' || cat === 'plants' || cat === 'rivers' || cat === 'lakes' || cat === 'waterfalls' || cat === 'beaches' || elevOffset > 0.5;
    const h = sampleHeight(w.terrain, x, z);
    if (!exempt && h < w.terrain.seaLevel + 0.4) return 'Cannot place on water — raise elevation or use a bridge';
    if (!exempt) {
      const s = 3;
      const dx = Math.abs(sampleHeight(w.terrain, x + s, z) - sampleHeight(w.terrain, x - s, z)) / (2 * s);
      const dz = Math.abs(sampleHeight(w.terrain, x, z + s) - sampleHeight(w.terrain, x, z - s)) / (2 * s);
      if (Math.max(dx, dz) > 0.65) return 'Slope too steep — flatten terrain or raise elevation';
    }
    if (def?.collision === 'solid' && elevOffset < 4) {
      const width = def.footprint[0] * scale, depth = def.footprint[1] * scale;
      const near = nearestRoadEdge(w.roads, { x, z }, 60);
      if (near && near.dist < 6 + Math.min(width, depth) * 0.35) return 'Blocks road clearance — use Road snap, move back, or raise elevation above 4 m';
      const box = { x, z, width, depth, rotY };
      for (const other of w.customModels.models.values()) {
        if (other.id === ignoreId) continue;
        const od = this.h.library().get(other.assetId);
        if (od?.collision !== 'solid' || other.elevOffset >= 4) continue;
        const vertical = Math.min(elevOffset + def.height * scale, other.elevOffset + od.height * other.scale) - Math.max(elevOffset, other.elevOffset);
        if (vertical <= 0) continue;
        if (obbOverlaps(box, { x: other.x, z: other.z, width: od.footprint[0] * other.scale, depth: od.footprint[1] * other.scale, rotY: other.rotY })) return `Overlaps ${od.name} — move or rotate the model`;
      }
    }
    return null;
  }

  hover(localX: number, localY: number): void {
    this.lastHover = { x: localX, y: localY };
    if (this.mode !== 'placing' || !this.placingAssetId) return;
    const w = this.h.world();
    const g = this.h.renderer().screenToGroundLocal(localX, localY, w);
    if (!g) return;
    const def = this.h.library().get(this.placingAssetId);
    const snap = resolveModelSnap(w, g.x, g.z, this.placeRotY, def?.footprint ?? [10, 10], this.placeScale, {
      ...this.snap, roadSnap: this.snap.roadSnap && (def?.roadOriented ?? true),
    });
    const y = groundY(w, snap.x, snap.z, this.placeElev);
    const err = this.placementError(this.placingAssetId, snap.x, snap.z, this.placeElev, snap.rotY, this.placeScale);
    this.h.renderer().customModelView.moveGhost(snap.x, y, snap.z, snap.rotY, this.placeScale, !err);
  }

  tap(localX: number, localY: number, shiftKey = false): void {
    const w = this.h.world();
    const r = this.h.renderer();
    if (this.mode === 'placing' && this.placingAssetId) {
      const g = r.screenToGroundLocal(localX, localY, w);
      if (!g) return;
      const def = this.h.library().get(this.placingAssetId);
      const snap = resolveModelSnap(w, g.x, g.z, this.placeRotY, def?.footprint ?? [10, 10], this.placeScale, {
        ...this.snap, roadSnap: this.snap.roadSnap && (def?.roadOriented ?? true),
      });
      const err = this.placementError(this.placingAssetId, snap.x, snap.z, this.placeElev, snap.rotY, this.placeScale);
      if (err) { this.h.toast(err, 'warning'); return; }
      const m = w.customModels.add({
        assetId: this.placingAssetId, x: snap.x, z: snap.z, y: groundY(w, snap.x, snap.z, this.placeElev),
        rotY: snap.rotY, scale: this.placeScale, elevOffset: this.placeElev, placedTick: w.tick,
      });
      w.version++;
      void this.h.library().touchUsed(this.placingAssetId);
      this.h.toast(`Placed ${def?.name ?? 'model'}.`, 'success', shiftKey || this.continuous ? 'Continuous placement on — tap to place another, Esc to finish.' : 'Drag to move · R/T rotate · inspector for scale & elevation.');
      if (shiftKey || this.continuous) { this.hover(localX, localY); this.h.changed(); }
      else this.select(m.id);
      return;
    }
    // Pick an existing placed model (works from Inspect too).
    const picked = r.pickCustomModelLocal(localX, localY);
    if (picked !== null) this.select(picked);
    else if (this.mode === 'selected') this.select(null);
  }

  strokeStart(localX: number, localY: number): boolean {
    if (this.mode !== 'selected' || this.selectedId === null) return false;
    const r = this.h.renderer();
    const picked = r.pickCustomModelLocal(localX, localY);
    if (picked !== this.selectedId) return false;
    const cur = this.h.world().customModels.models.get(this.selectedId);
    if (!cur) return false;
    this.dragging = true;
    this.dragMoved = false;
    this.dragBefore = cloneModel(cur);
    return true;
  }

  strokeMove(localX: number, localY: number): void {
    if (!this.dragging || this.selectedId === null) return;
    const w = this.h.world();
    const cur = w.customModels.models.get(this.selectedId);
    if (!cur) return;
    const g = this.h.renderer().screenToGroundLocal(localX, localY, w);
    if (!g) return;
    const def = this.h.library().get(cur.assetId);
    const snap = resolveModelSnap(w, g.x, g.z, cur.rotY, def?.footprint ?? [10, 10], cur.scale, {
      ...this.snap, roadSnap: this.snap.roadSnap && (def?.roadOriented ?? true),
    });
    const err = this.placementError(cur.assetId, snap.x, snap.z, cur.elevOffset, snap.rotY, cur.scale, cur.id);
    if (err) return; // hold last valid position
    this.dragMoved = true;
    w.customModels.previewTransform(this.selectedId, { x: snap.x, z: snap.z, rotY: snap.rotY, y: groundY(w, snap.x, snap.z, cur.elevOffset) });
    const r = this.h.renderer();
    r.customModelView.refreshTransforms(w.customModels, r.camera, r.currentPreset);
    r.customModelView.setSelection(w.customModels.models.get(this.selectedId)!);
  }

  strokeEnd(): void {
    if (!this.dragging) return;
    this.dragging = false;
    if (this.dragMoved && this.selectedId !== null && this.dragBefore) {
      this.h.world().customModels.commitTransform(this.selectedId, this.dragBefore, 'Move model');
      this.h.world().version++;
    }
    this.dragBefore = null;
    this.h.changed();
  }

  strokeCancel(): void {
    if (this.dragging && this.selectedId !== null && this.dragBefore) {
      this.h.world().customModels.previewTransform(this.selectedId, this.dragBefore);
    }
    this.dragging = false;
    this.dragBefore = null;
  }

  rotate(deltaRad: number): void {
    const w = this.h.world();
    if (this.mode === 'placing') {
      this.placeRotY += deltaRad;
      if (this.lastHover) this.hover(this.lastHover.x, this.lastHover.y);
    } else if (this.selectedId !== null) {
      const m = w.customModels.update(this.selectedId, { rotY: (this.selected?.rotY ?? 0) + deltaRad }, 'Rotate model');
      if (m) this.h.renderer().customModelView.setSelection(m);
      w.version++;
    }
    this.h.changed();
  }

  adjustScale(delta: number): void {
    const w = this.h.world();
    if (this.mode === 'placing') {
      const def = this.placingAssetId ? this.h.library().get(this.placingAssetId) : null;
      if (def && !def.scalable) { this.h.toast('This asset uses a fixed real-world scale.', 'info'); return; }
      this.placeScale = clamp(Math.round((this.placeScale + delta) * 100) / 100, 0.25, 6);
      if (this.lastHover) this.hover(this.lastHover.x, this.lastHover.y);
    } else if (this.selectedId !== null) {
      const cur = this.selected;
      if (!cur) return;
      const def = this.h.library().get(cur.assetId);
      if (def && !def.scalable) { this.h.toast('This asset uses a fixed real-world scale.', 'info'); return; }
      const m = w.customModels.update(this.selectedId, { scale: clamp(Math.round((cur.scale + delta) * 100) / 100, 0.25, 6) }, 'Scale model');
      if (m) this.h.renderer().customModelView.setSelection(m);
      w.version++;
    }
    this.h.changed();
  }

  adjustElevation(delta: number): void {
    const w = this.h.world();
    if (this.mode === 'placing') {
      this.placeElev = clamp(this.placeElev + delta, -20, 200);
      if (this.lastHover) this.hover(this.lastHover.x, this.lastHover.y);
    } else if (this.selectedId !== null) {
      const cur = this.selected;
      if (!cur) return;
      const elevOffset = clamp(cur.elevOffset + delta, -20, 200);
      const m = w.customModels.update(this.selectedId, { elevOffset, y: groundY(w, cur.x, cur.z, elevOffset) }, 'Adjust elevation');
      if (m) this.h.renderer().customModelView.setSelection(m);
      w.version++;
    }
    this.h.changed();
  }

  copy(): void {
    if (this.selectedId !== null && this.h.world().customModels.copy(this.selectedId)) this.h.toast('Model copied — tap Paste or press Ctrl+V.', 'info');
  }

  pasteAt(x?: number, z?: number): void {
    const w = this.h.world();
    const r = this.h.renderer();
    const px = x ?? r.target.x;
    const pz = z ?? r.target.z;
    const m = w.customModels.paste(px, pz, w, w.tick);
    if (m) { w.version++; this.select(m.id); this.h.toast('Model pasted — drag to position.', 'success'); }
    else this.h.toast('Copy a model first.', 'warning');
  }

  duplicate(): void {
    if (this.selectedId === null) return;
    const w = this.h.world();
    const m = w.customModels.duplicate(this.selectedId, w.tick);
    if (m) { w.version++; this.select(m.id); this.h.toast('Duplicated model.', 'success'); }
  }

  remove(): void {
    if (this.selectedId === null) return;
    if (this.h.world().customModels.remove(this.selectedId)) {
      this.h.world().version++;
      this.select(null);
      this.h.toast('Model deleted.', 'info');
    }
  }
}
