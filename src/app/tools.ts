import {
  BUILDING_DEFS,
  ROAD_DEFS,
  ZONE_DEFS,
} from '../sim/config/catalog';
import type {
  ElevationLevel,
  Id,
  InfraKind,
  RoadClassId,
  RoadToolMode,
  TerrainToolId,
  BrushFalloff,
  TransitMode,
  Vec2,
  ZonePaintTool,
  ZoneType,
} from '../sim/core/types';
import { CHUNK_SIZE, ZONE } from '../sim/core/types';
import { DEFAULT_SNAP_FLAGS, type RoadToolInput } from '../sim/roads/planner';
import { chunkAtWorld } from '../sim/world/terrain';
import type { BundlePreview, GameWorld } from '../sim/world/world';
import type { ConnectionInput, ConnectionKind, ConnectionRouteStyle } from '../sim/world/connectionPlanner';
import type { BrushCursor, GhostState } from '../render/previewView';
import type { CityRenderer } from '../render/cityRenderer';
import { INFRA_DEFS } from '../sim/utilities/infra';
import { clamp } from '../sim/core/math';

export type ToolGroup =
  | 'inspect'
  | 'connect'
  | 'roads'
  | 'zones'
  | 'buildings'
  | 'infra'
  | 'terrain'
  | 'transit'
  | 'bulldoze'
  | 'areas';

export type ToolKind =
  | 'inspect'
  | 'connection'
  | 'road'
  | 'road_demolish'
  | 'zone'
  | 'dezone'
  | 'district_paint'
  | 'building'
  | 'building_move'
  | 'infra'
  | 'terrain'
  | 'transit_line'
  | 'bulldoze'
  | 'unlock_chunk';

export interface ToolState {
  kind: ToolKind;
  group: ToolGroup;
  label: string;
  // Shared A→B connection tool
  connectionKind: ConnectionKind;
  connectionStyle: ConnectionRouteStyle;
  connectionAvoidWater: boolean;
  maxGradePct: number;
  // Roads
  roadMode: RoadToolMode;
  roadClass: RoadClassId;
  elevation: ElevationLevel;
  parallelCount: number;
  parallelGap: number;
  roundaboutRadius: number;
  gridRows: number;
  gridCols: number;
  snap: { snapNodes: boolean; snapEdges: boolean; angleSnap: boolean; gridSnap: boolean };
  // Zones
  zone: ZoneType;
  zoneBrush: ZonePaintTool;
  brushSize: number;
  districtId: Id;
  // Buildings
  buildingDefId: string;
  buildingAngle: number;
  snapBuildingToRoad: boolean;
  // Infra
  infraKind: InfraKind;
  // Terrain
  terrainTool: TerrainToolId;
  terrainRadius: number;
  terrainStrength: number;
  terrainFalloff: BrushFalloff;
  terrainUseTarget: boolean;
  terrainTargetHeight: number;
  // Transit
  transitMode: TransitMode;
  transitLoop: boolean;
}

export interface ActionFeedback {
  ok: boolean;
  message: string;
  detail?: string;
  costCents?: number;
  refundCents?: number;
  committed?: boolean;
}

export interface ToolHooks {
  world(): GameWorld;
  renderer(): CityRenderer;
  onFeedback(f: ActionFeedback): void;
  onChanged(): void;
  dragIntentFor(kind: ToolKind): 'tool' | 'pan';
}

function defaultTool(): ToolState {
  return {
    kind: 'inspect',
    group: 'inspect',
    label: 'Inspect',
    connectionKind: 'road',
    connectionStyle: 'shortest',
    connectionAvoidWater: false,
    maxGradePct: 12,
    roadMode: 'straight',
    roadClass: 'two_lane',
    elevation: 0,
    parallelCount: 1,
    parallelGap: 16,
    roundaboutRadius: 18,
    gridRows: 3,
    gridCols: 3,
    snap: { ...DEFAULT_SNAP_FLAGS },
    zone: ZONE.RES_LOW,
    zoneBrush: 'marquee',
    brushSize: 3,
    districtId: 0,
    buildingDefId: 'wind_turbine',
    buildingAngle: 0,
    snapBuildingToRoad: true,
    infraKind: 'power_line',
    terrainTool: 'raise',
    terrainRadius: 20,
    terrainStrength: 0.5,
    terrainFalloff: 'smooth',
    terrainUseTarget: false,
    terrainTargetHeight: 12,
    transitMode: 'bus',
    transitLoop: true,
  };
}

export function formatMoney(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents) / 100;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`;
  return `${sign}$${abs.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
}

export class ToolController {
  state: ToolState = defaultTool();
  ghost: GhostState = { kind: 'none', valid: false };
  brush: BrushCursor | null = null;
  preview: BundlePreview | null = null;
  pendingConnection: { input: ConnectionInput; preview: BundlePreview } | null = null;
  /** Live instruction shown in the tool bar (includes validation error or cost). */
  statusLine = '';

  private chainStart: Vec2 | null = null;
  private chainControl: Vec2 | null = null;
  private chainPoints: Vec2[] = [];
  private hoverPoint: { x: number; y: number; z: number } | null = null;
  private dragStart: { x: number; y: number; z: number } | null = null;
  private dragCurrent: { x: number; y: number; z: number } | null = null;
  private freeform: Vec2[] = [];
  private infraPoints: Vec2[] = [];
  private transitStops: Id[] = [];
  private lastPreviewKey = '';
  private targetHeight: number | undefined;
  private connectionStart: Vec2 | null = null;
  private lastConnectionPreviewKey = '';
  private editSourceId: Id | null = null;
  private editMode: 'move' | 'duplicate' = 'move';
  private movePending = false;

  constructor(private hooks: ToolHooks) {}

  get hasChain(): boolean {
    return !!(this.movePending || this.pendingConnection || this.connectionStart || this.chainStart || this.infraPoints.length > 0 || this.transitStops.length > 0 || this.dragStart);
  }

  get dragIntent(): 'tool' | 'pan' {
    return this.hooks.dragIntentFor(this.state.kind);
  }

  activate(patch: Partial<ToolState> & { kind: ToolKind; group: ToolGroup; label: string }): void {
    this.cancel(true);
    this.state = { ...this.state, ...patch };
    this.lastPreviewKey = '';
    this.updateHoverPreview();
    this.hooks.onChanged();
  }

  adjust(patch: Partial<ToolState>): void {
    this.state = { ...this.state, ...patch };
    this.lastPreviewKey = '';
    this.updateHoverPreview();
    this.hooks.onChanged();
  }

  cancel(silent = false): boolean {
    const had = this.hasChain;
    this.chainStart = null;
    this.chainControl = null;
    this.chainPoints = [];
    this.infraPoints = [];
    this.transitStops = [];
    this.dragStart = null;
    this.dragCurrent = null;
    this.freeform = [];
    this.targetHeight = undefined;
    this.connectionStart = null;
    this.pendingConnection = null;
    this.editSourceId = null;
    this.movePending = false;
    this.lastConnectionPreviewKey = '';
    this.lastPreviewKey = '';
    if (this.state.kind === 'road' || this.state.kind === 'connection' || this.state.kind === 'infra' || this.state.kind === 'building' || this.state.kind === 'building_move') {
      this.ghost = { kind: 'none', valid: false };
      this.preview = null;
    }
    if (this.state.kind === 'building_move') {
      // Move/Duplicate is a one-shot edit session, not a persistent build brush.
      this.state = { ...this.state, kind: 'inspect', group: 'inspect', label: 'Inspect' };
    }
    this.brush = null;
    if (had && !silent) this.hooks.onFeedback({ ok: true, message: 'In-progress placement cancelled — nothing was built.' });
    this.updateHoverPreview();
    this.hooks.onChanged();
    return had;
  }

  stepElevation(delta: number): void {
    const next = clamp(this.state.elevation + delta, -1, 2) as ElevationLevel;
    this.adjust({ elevation: next });
  }

  rotatePlacement(delta: number): void {
    this.adjust({ buildingAngle: (this.state.buildingAngle + delta + Math.PI * 2) % (Math.PI * 2) });
  }

  private ground(lx: number, ly: number): { x: number; y: number; z: number } | null {
    return this.hooks.renderer().screenToGroundLocal(lx, ly, this.hooks.world());
  }

  hover(lx: number, ly: number): void {
    const g = this.ground(lx, ly);
    if (!g) return;
    this.hoverPoint = g;
    this.updateHoverPreview();
  }

  clearHover(): void {
    if (this.hasChain) return;
    this.hoverPoint = null;
    if (this.state.kind === 'building' || this.state.kind === 'building_move' || this.state.kind === 'infra' || this.state.kind === 'connection' || (this.state.kind === 'road' && !this.chainStart)) {
      this.ghost = { kind: 'none', valid: false };
      this.preview = null;
    }
    if (this.state.kind !== 'zone' && this.state.kind !== 'terrain' && this.state.kind !== 'dezone') this.brush = null;
    this.hooks.onChanged();
  }

  startBuildingEdit(id: Id, mode: 'move' | 'duplicate' = 'move'): void {
    const b = this.hooks.world().buildings.buildings.get(id);
    if (!b) return;
    this.cancel();
    this.editSourceId = id;
    this.editMode = mode;
    this.state.kind = 'building_move';
    this.state.group = 'buildings';
    this.state.buildingDefId = b.defId;
    this.state.buildingAngle = b.angle;
    this.state.label = `${mode === 'move' ? 'Move' : 'Duplicate'} ${BUILDING_DEFS[b.defId]?.name ?? 'building'}`;
    this.updateHoverPreview();
    this.hooks.onChanged();
  }

  get editingBuildingId(): Id | null { return this.editSourceId; }
  get buildingEditPending(): boolean { return this.state.kind === 'building_move' && this.movePending; }

  confirmMove(): boolean {
    if (this.state.kind !== 'building_move' || !this.editSourceId || !this.hoverPoint) return false;
    const p = this.hoverPoint;
    const res = this.hooks.world().commitBuildingEdit(this.editSourceId, this.editMode, { x: p.x, z: p.z, angle: this.state.buildingAngle, snapToRoad: this.state.snapBuildingToRoad });
    this.report(res, res.committed ? (this.editMode === 'move' ? 'Building relocated (ID and links preserved)' : 'Building duplicated') : `${this.editMode} blocked`);
    if (res.committed) this.cancel(true);
    else this.movePending = true;
    this.hooks.onChanged();
    return res.committed;
  }

  tap(lx: number, ly: number, shiftKey: boolean): void {
    const w = this.hooks.world();
    const g = this.ground(lx, ly);
    if (!g) return;
    this.hoverPoint = g;
    const p: Vec2 = { x: g.x, z: g.z };
    const s = this.state;

    switch (s.kind) {
      case 'connection': {
        if (this.pendingConnection) {
          this.hooks.onFeedback({ ok: true, message: 'Review the A→B preview, then Confirm or Cancel.' });
          return;
        }
        if (!this.connectionStart) {
          this.connectionStart = p;
          this.lastConnectionPreviewKey = '';
          this.hooks.onFeedback({ ok: true, message: 'Point A set. Aim and tap point B (or drag A→B) to solve a valid route.' });
          this.updateHoverPreview();
          this.hooks.onChanged();
        } else if (Math.hypot(p.x - this.connectionStart.x, p.z - this.connectionStart.z) >= 6) {
          this.prepareConnection(this.connectionStart, p);
        }
        return;
      }
      case 'inspect':
        return; // handled by AppController selection
      case 'building_move': {
        if (this.movePending) return;
        if (!this.movePending) { this.movePending = true; this.updateHoverPreview(); this.hooks.onChanged(); }
        return;
      }
      case 'building': {
        const req = { defId: s.buildingDefId, x: p.x, z: p.z, angle: s.buildingAngle, snapToRoad: s.snapBuildingToRoad };
        const res = w.placeBuilding(req);
        this.report(res, res.committed ? `Placed ${BUILDING_DEFS[s.buildingDefId]?.name ?? s.buildingDefId}` : 'Cannot place building');
        if (res.committed && !shiftKey) this.updateHoverPreview();
        return;
      }
      case 'road': {
        if (s.roadMode === 'upgrade' || s.roadMode === 'replace' || s.roadMode === 'elevation') {
          const near = nearestEdge(w, p);
          if (!near) { this.hooks.onFeedback({ ok: false, message: 'Tap a road segment to modify it.' }); return; }
          if (s.roadMode === 'upgrade' || s.roadMode === 'replace') {
            const input: RoadToolInput = { mode: s.roadMode, roadClass: s.roadClass, elevation: w.roads.edges.get(near)!.elevation, targetEdgeIds: [near], targetClass: s.roadClass };
            const res = w.commitRoad(input);
            this.report(res, res.committed ? `${s.roadMode === 'replace' ? 'Replaced' : 'Upgraded'} with ${ROAD_DEFS[s.roadClass].name}` : `${s.roadMode} blocked`);
          } else {
            const res = w.changeRoadElevation([near], s.elevation);
            this.hooks.onFeedback({
              ok: res.ok,
              committed: res.committed,
              message: res.ok ? `Road elevation set to ${elevLabel(s.elevation)}` : 'Elevation change blocked',
              detail: res.errors[0]?.message,
            });
          }
          return;
        }
        if (s.roadMode === 'roundabout') {
          if (!this.chainStart) {
            this.chainStart = p;
            this.chainPoints = [];
            this.hooks.onFeedback({ ok: true, message: 'Roundabout center set. Tap an arm endpoint, then Finish (or double-tap) — 1–6 arms supported.' });
          } else if (Math.hypot(p.x - this.chainStart.x, p.z - this.chainStart.z) >= s.roundaboutRadius + 16) {
            this.chainPoints.push(p);
            if (this.chainPoints.length >= 6) this.commitRoundabout();
            else this.hooks.onFeedback({ ok: true, message: `Arm ${this.chainPoints.length} set. Tap another arm or Finish.` });
          } else {
            this.hooks.onFeedback({ ok: false, message: `Arm must start at least ${Math.round(s.roundaboutRadius + 16)}m from center.` });
          }
          this.updateHoverPreview();
          this.hooks.onChanged();
          return;
        }
        if (s.roadMode === 'freeform' || s.roadMode === 'grid') {
          // Drag-based modes: a simple tap builds nothing; guide the player.
          this.hooks.onFeedback({ ok: true, message: s.roadMode === 'grid' ? 'Drag a rectangle on the map to lay out a street grid.' : 'Drag along the map to draw a freeform road.' });
          return;
        }
        // straight / curved / parallel click chains
        if (!this.chainStart) {
          this.chainStart = p;
          this.chainControl = null;
          this.hooks.onFeedback({ ok: true, message: s.roadMode === 'curved' ? 'Start point set. Tap a curve control point.' : 'Start point set. Tap the end point.' });
        } else if (s.roadMode === 'curved' && !this.chainControl) {
          if (Math.hypot(p.x - this.chainStart.x, p.z - this.chainStart.z) < 6) return;
          this.chainControl = p;
          this.hooks.onFeedback({ ok: true, message: 'Control point set. Tap the end point to build the curve.' });
        } else {
          if (Math.hypot(p.x - this.chainStart.x, p.z - this.chainStart.z) < 8) return;
          const input = this.roadInput(this.chainStart, p, this.chainControl ?? undefined);
          const res = w.commitRoad(input);
          this.report(res, `Built ${ROAD_DEFS[s.roadClass].name}`);
          if (res.committed) {
            if (shiftKey && s.roadMode !== 'curved') {
              // Continue chain from snapped end if available.
              this.chainStart = p;
              this.chainControl = null;
            } else {
              this.chainStart = null;
              this.chainControl = null;
            }
          }
        }
        this.updateHoverPreview();
        this.hooks.onChanged();
        return;
      }
      case 'road_demolish': {
        const near = nearestEdge(w, p);
        if (!near) { this.hooks.onFeedback({ ok: false, message: 'No road within reach — tap directly on a road.' }); return; }
        const res = w.commitRoadDemolition([near]);
        this.report(res, 'Demolished road');
        return;
      }
      case 'zone':
      case 'dezone':
      case 'district_paint':
      case 'terrain': {
        const input = s.kind === 'terrain' ? this.terrainInput(g, g) : this.zoneInput(g, g);
        this.applyZoneOrTerrain(input);
        return;
      }
      case 'infra': {
        if (this.infraPoints.length === 0) {
          this.infraPoints = [p];
          this.hooks.onFeedback({ ok: true, message: `${INFRA_DEFS[s.infraKind].name} start set. Tap the destination (add waypoints with more taps; Finish commits).` });
        } else {
          const last = this.infraPoints[this.infraPoints.length - 1];
          if (Math.hypot(p.x - last.x, p.z - last.z) < 4) return;
          this.infraPoints.push(p);
          if (this.infraPoints.length === 2) {
            // Two-point tap pair commits immediately; Shift keeps adding waypoints.
            if (!shiftKey) this.commitInfra();
          } else if (shiftKey && this.infraPoints.length >= 3) {
            // Keep collecting until Finish or non-shift tap.
          } else if (!shiftKey && this.infraPoints.length >= 3) {
            this.commitInfra();
          }
        }
        this.updateHoverPreview();
        this.hooks.onChanged();
        return;
      }
      case 'transit_line': {
        const b = w.pickAt(p.x, p.z);
        const stopId = b.kind === 'building' ? b.id : nearestStopBuilding(w, p, s.transitMode);
        if (!stopId) {
          this.hooks.onFeedback({ ok: false, message: 'Tap a compatible stop/station building (or place one from Build → Transport first).' });
          return;
        }
        if (this.transitStops.includes(stopId) && !(s.transitLoop && this.transitStops[0] === stopId && this.transitStops.length >= 2)) {
          this.hooks.onFeedback({ ok: false, message: 'That stop is already on this line.' });
          return;
        }
        this.transitStops.push(stopId);
        const v = w.validateTransitLine({ mode: s.transitMode, stops: this.transitStops, loop: s.transitLoop });
        this.hooks.onFeedback({
          ok: v.ok,
          message: `Stop ${this.transitStops.length} added${this.transitStops.length >= 2 ? ' — Finish saves the line' : ''}`,
          detail: v.errors[0]?.message ?? v.warnings[0]?.message,
        });
        this.updateHoverPreview();
        this.hooks.onChanged();
        return;
      }
      case 'bulldoze': {
        const hit = w.pickAt(p.x, p.z);
        if (hit.kind === 'building') {
          const res = w.demolishBuildings([hit.id]);
          this.report(res, 'Demolished building');
        } else if (hit.kind === 'road') {
          const res = w.commitRoadDemolition([hit.id]);
          this.report(res, 'Demolished road');
        } else if (hit.kind === 'infra') {
          const res = w.demolishInfra([hit.id]);
          this.report(res, 'Removed infrastructure line');
        } else {
          this.hooks.onFeedback({ ok: true, message: 'Nothing removable here. Drag a marquee to bulldoze multiple objects.' });
        }
        return;
      }
      case 'unlock_chunk': {
        const idx = chunkAtWorld(p.x, p.z);
        const res = w.unlockChunk(idx);
        this.report(res, res.committed ? `Unlocked area ${idx + 1}` : 'Cannot unlock this area');
        return;
      }
    }
  }

  doubleTap(lx: number, ly: number): void {
    if (this.movePending) { this.confirmMove(); return; }
    if (this.pendingConnection) { this.confirmConnection(); return; }
    if (this.infraPoints.length >= 2 || this.transitStops.length >= 2 || (this.state.roadMode === 'roundabout' && this.chainStart && this.chainPoints.length >= 1)) {
      void lx; void ly;
      this.finishChain();
    }
  }

  secondaryTap(): void {
    if (this.pendingConnection) { this.cancel(); return; }
    if (this.infraPoints.length >= 2 || this.transitStops.length >= 2 || (this.state.roadMode === 'roundabout' && this.chainPoints.length >= 1)) this.finishChain();
    else this.cancel();
  }

  strokeStart(lx: number, ly: number, shiftKey: boolean): void {
    const g = this.ground(lx, ly);
    if (!g) return;
    this.dragStart = g;
    this.dragCurrent = g;
    this.freeform = [{ x: g.x, z: g.z }];
    if (this.state.kind === 'terrain' && !this.state.terrainUseTarget && (this.state.terrainTool === 'level' || this.state.terrainTool === 'flatten')) this.targetHeight = g.y;
    if (this.state.kind === 'connection') this.lastConnectionPreviewKey = '';
    void shiftKey;
    this.updateStrokePreview();
  }

  strokeMove(lx: number, ly: number): void {
    if (!this.dragStart) return;
    const g = this.ground(lx, ly);
    if (!g) return;
    this.dragCurrent = g;
    if (this.state.kind === 'road' && this.state.roadMode === 'freeform') {
      const last = this.freeform[this.freeform.length - 1];
      if (Math.hypot(g.x - last.x, g.z - last.z) >= 6) this.freeform.push({ x: g.x, z: g.z });
    }
    this.updateStrokePreview();
  }

  strokeEnd(lx: number, ly: number): void {
    if (!this.dragStart) return;
    const start = this.dragStart;
    const end = this.ground(lx, ly) ?? this.dragCurrent ?? start;
    const s = this.state;
    const w = this.hooks.world();
    const dist = Math.hypot(end.x - start.x, end.z - start.z);
    this.dragStart = null;
    this.dragCurrent = null;
    this.brush = null;

    if (s.kind === 'building_move') {
      if (dist >= 6) { this.movePending = true; this.hoverPoint = end; this.updateHoverPreview(); this.hooks.onChanged(); }
      return;
    }
    if (s.kind === 'connection') {
      if (dist >= 8) this.prepareConnection({ x: start.x, z: start.z }, { x: end.x, z: end.z });
      else this.updateHoverPreview();
      return;
    }
    if (s.kind === 'road' && s.roadMode === 'freeform') {
      const pts = this.freeform.slice();
      if (pts.length < 2 || Math.hypot(end.x - pts[pts.length - 1].x, end.z - pts[pts.length - 1].z) > 2) pts.push({ x: end.x, z: end.z });
      this.freeform = [];
      if (dist < 12) { this.updateHoverPreview(); return; }
      const res = w.commitRoad({ mode: 'freeform', roadClass: s.roadClass, elevation: s.elevation, freeformPoints: pts, snap: s.snap });
      this.report(res, `Built ${ROAD_DEFS[s.roadClass].name}`);
    } else if (s.kind === 'road' && s.roadMode === 'grid') {
      if (dist < 24) { this.hooks.onFeedback({ ok: false, message: 'Drag a larger rectangle (at least 24m across) for a grid.' }); this.updateHoverPreview(); return; }
      const res = w.commitRoad({
        mode: 'grid', roadClass: s.roadClass, elevation: s.elevation,
        start: { x: start.x, z: start.z }, end: { x: end.x, z: end.z },
        gridRows: s.gridRows, gridCols: s.gridCols, snap: s.snap,
      });
      this.report(res, `Built ${s.gridRows}×${s.gridCols} street grid`);
    } else if (s.kind === 'road') {
      if (dist >= 10) {
        const res = w.commitRoad(this.roadInput({ x: start.x, z: start.z }, { x: end.x, z: end.z }));
        this.report(res, `Built ${ROAD_DEFS[s.roadClass].name}`);
        this.chainStart = null;
        this.chainControl = null;
      }
    } else if (s.kind === 'zone' || s.kind === 'dezone' || s.kind === 'district_paint') {
      this.applyZoneOrTerrain(this.zoneInput(start, end));
    } else if (s.kind === 'terrain') {
      this.applyZoneOrTerrain(this.terrainInput(start, end));
    } else if (s.kind === 'bulldoze' || s.kind === 'road_demolish') {
      this.marqueeDemolish(start, end, s.kind === 'road_demolish');
    } else if (s.kind === 'infra') {
      if (dist >= 8) {
        this.infraPoints = [{ x: start.x, z: start.z }, { x: end.x, z: end.z }];
        this.commitInfra();
      }
    }
    this.updateHoverPreview();
    this.hooks.onChanged();
  }

  strokeCancel(): void {
    this.dragStart = null;
    this.dragCurrent = null;
    this.freeform = [];
    this.preview = null;
    this.brush = null;
    if (!this.hasChain) this.ghost = { kind: 'none', valid: false };
    this.updateHoverPreview();
    this.hooks.onChanged();
  }

  finishChain(): void {
    if (this.movePending) { this.confirmMove(); return; }
    if (this.pendingConnection) { this.confirmConnection(); return; }
    if (this.state.kind === 'infra' && this.infraPoints.length >= 2) { this.commitInfra(); return; }
    if (this.state.kind === 'transit_line') { this.commitTransit(); return; }
    if (this.state.kind === 'road' && this.state.roadMode === 'roundabout' && this.chainStart) {
      if (this.chainPoints.length === 0) {
        // Auto 4-arm roundabout along cardinal directions (validator checks each arm).
        const c = this.chainStart;
        const d = this.state.roundaboutRadius + 38;
        this.chainPoints = [{ x: c.x + d, z: c.z }, { x: c.x - d, z: c.z }, { x: c.x, z: c.z + d }, { x: c.x, z: c.z - d }];
      }
      this.commitRoundabout();
      return;
    }
    if (this.hasChain) this.cancel();
  }

  private commitRoundabout(): void {
    if (!this.chainStart) return;
    const s = this.state;
    const res = this.hooks.world().commitRoad({
      mode: 'roundabout', roadClass: s.roadClass, elevation: s.elevation,
      start: this.chainStart, arms: this.chainPoints.slice(), roundaboutRadius: s.roundaboutRadius, snap: s.snap,
    });
    this.report(res, `Built ${Math.round(s.roundaboutRadius)}m roundabout with ${this.chainPoints.length} arms`);
    if (res.committed) { this.chainStart = null; this.chainPoints = []; }
    this.updateHoverPreview();
    this.hooks.onChanged();
  }

  private commitInfra(): void {
    const s = this.state;
    const res = this.hooks.world().buildInfra(s.infraKind, this.infraPoints, s.elevation);
    this.report(res, `Built ${INFRA_DEFS[s.infraKind].name}`);
    if (res.committed) this.infraPoints = [];
    this.updateHoverPreview();
    this.hooks.onChanged();
  }

  private commitTransit(): void {
    const s = this.state;
    if (this.transitStops.length < 2) {
      this.hooks.onFeedback({ ok: false, message: 'A transit line needs at least two stops.' });
      return;
    }
    const res = this.hooks.world().saveTransitLine({ mode: s.transitMode, stops: this.transitStops, loop: s.transitLoop });
    this.hooks.onFeedback({
      ok: res.ok,
      committed: res.ok,
      message: res.ok ? `Saved ${res.line?.name ?? 'transit line'} (${this.transitStops.length} stops)` : 'Transit line invalid',
      detail: res.ok ? undefined : res.preview.errors[0]?.message,
    });
    if (res.ok) this.transitStops = [];
    this.updateHoverPreview();
    this.hooks.onChanged();
  }

  private roadInput(start: Vec2, end: Vec2, control?: Vec2): RoadToolInput {
    const s = this.state;
    return {
      mode: s.roadMode === 'parallel' ? 'parallel' : s.roadMode,
      roadClass: s.roadClass,
      elevation: s.elevation,
      start,
      end,
      control,
      snap: s.snap,
      parallelCount: s.parallelCount,
      parallelGap: s.parallelGap,
      maxGradePct: s.maxGradePct,
    };
  }

  private zoneInput(a: { x: number; z: number }, b: { x: number; z: number }) {
    const s = this.state;
    if (s.kind === 'district_paint' && !s.districtId) {
      const d = this.hooks.world().createDistrict();
      this.state = { ...this.state, districtId: d.id };
    }
    return {
      tool: s.zoneBrush,
      zone: s.kind === 'dezone' ? ZONE.NONE : s.zone,
      x: a.x, z: a.z, endX: b.x, endZ: b.z,
      size: s.brushSize,
      districtId: s.districtId,
      mode: s.kind === 'district_paint' ? ('district' as const) : ('zone' as const),
    };
  }

  private terrainInput(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }) {
    const s = this.state;
    return {
      tool: s.terrainTool,
      x: a.x, z: a.z,
      radius: s.terrainRadius,
      strength: s.terrainStrength,
      targetHeight: this.targetHeight ?? (s.terrainUseTarget ? s.terrainTargetHeight : (s.terrainTool === 'level' || s.terrainTool === 'flatten') ? a.y : undefined),
      falloff: s.terrainFalloff,
      endX: b.x, endZ: b.z,
    };
  }

  private applyZoneOrTerrain(input: ReturnType<ToolController['zoneInput']> | ReturnType<ToolController['terrainInput']>): void {
    const w = this.hooks.world();
    if ('zone' in input) {
      const zin = input as ReturnType<ToolController['zoneInput']>;
      const res = w.applyZoneBrush(zin);
      const cells = res.zonePreview?.cellCount ?? res.bundle?.zones?.reduce((n, z) => n + z.indices.length, 0) ?? 0;
      this.report(res, this.state.kind === 'district_paint' ? `Painted district on ${cells} cells` : zin.zone === ZONE.NONE ? `Cleared zoning (${cells} cells)` : `Zoned ${ZONE_DEFS[zin.zone]?.name ?? 'cells'} (${cells} cells)`);
    } else {
      const tin = input as ReturnType<ToolController['terrainInput']>;
      const res = w.applyTerrain(tin);
      this.report(res, `Applied ${tin.tool.replace(/_/g, ' ')}`);
    }
    this.targetHeight = undefined;
  }

  private marqueeDemolish(a: { x: number; z: number }, b: { x: number; z: number }, roadsOnly: boolean): void {
    const w = this.hooks.world();
    const minX = Math.min(a.x, b.x) - 2, maxX = Math.max(a.x, b.x) + 2;
    const minZ = Math.min(a.z, b.z) - 2, maxZ = Math.max(a.z, b.z) + 2;
    const roadIds: Id[] = [];
    for (const e of w.roads.edges.values()) {
      if (e.points.some((p) => p.x >= minX && p.x <= maxX && p.z >= minZ && p.z <= maxZ)) roadIds.push(e.id);
    }
    const buildingIds = roadsOnly ? [] : w.buildings.queryAabb(minX, minZ, maxX, maxZ)
      .filter((x) => x.x >= minX && x.x <= maxX && x.z >= minZ && x.z <= maxZ).map((x) => x.id);
    const infraIds: Id[] = [];
    if (!roadsOnly) for (const l of w.infra.lines.values()) if (l.points.some((p) => p.x >= minX && p.x <= maxX && p.z >= minZ && p.z <= maxZ)) infraIds.push(l.id);
    const count = roadIds.length + buildingIds.length + infraIds.length;
    const res = w.demolishSelection({ buildingIds, roadIds, infraIds });
    this.hooks.onFeedback({
      ok: res.committed,
      committed: res.committed,
      message: res.committed ? `Demolished ${count} item${count === 1 ? '' : 's'} in one undoable action` : res.errors[0]?.message ?? 'Nothing demolished in selection',
      detail: res.errors.slice(1, 3).map((e) => e.message).join(' · ') || undefined,
      costCents: res.committed ? res.costCents : undefined,
      refundCents: res.committed ? res.refundCents : undefined,
    });
  }

  private updateStrokePreview(): void {
    const a = this.dragStart, b = this.dragCurrent;
    if (!a || !b) return;
    const s = this.state;
    const w = this.hooks.world();
    if (s.kind === 'connection') {
      if (Math.hypot(a.x - b.x, a.z - b.z) < 6) return;
      const key = `cs:${Math.round(b.x / 8)}:${Math.round(b.z / 8)}:${a.x.toFixed(1)}:${a.z.toFixed(1)}:${s.connectionKind}:${s.connectionStyle}:${s.elevation}:${s.roadClass}:${s.maxGradePct}:${s.connectionAvoidWater}`;
      if (key !== this.lastConnectionPreviewKey) {
        this.lastConnectionPreviewKey = key;
        this.setConnectionGhost(w.previewConnection(this.connectionInput({ x: a.x, z: a.z }, { x: b.x, z: b.z })), 'Release to review');
      }
      return;
    }
    if (s.kind === 'building_move') {
      this.hoverPoint = b;
      this.updateMovePreview(b);
      this.hooks.onChanged();
      return;
    }
    if (s.kind === 'road' && s.roadMode === 'freeform') {
      const pts = this.freeform.length >= 2 ? this.freeform : [{ x: a.x, z: a.z }, { x: b.x, z: b.z }];
      const pv = w.previewRoad({ mode: 'freeform', roadClass: s.roadClass, elevation: s.elevation, freeformPoints: pts, snap: s.snap });
      this.setRoadGhost(pv);
    } else if (s.kind === 'road' && s.roadMode === 'grid') {
      const pv = w.previewRoad({ mode: 'grid', roadClass: s.roadClass, elevation: s.elevation, start: { x: a.x, z: a.z }, end: { x: b.x, z: b.z }, gridRows: s.gridRows, gridCols: s.gridCols, snap: s.snap });
      this.setRoadGhost(pv);
      this.brush = { x: a.x, z: a.z, endX: b.x, endZ: b.z, shape: 'marquee', size: 1, color: '#60a5fa', valid: pv.ok };
    } else if (s.kind === 'road') {
      this.setRoadGhost(w.previewRoad(this.roadInput({ x: a.x, z: a.z }, { x: b.x, z: b.z })));
    } else if (s.kind === 'zone' || s.kind === 'dezone' || s.kind === 'district_paint') {
      const pv = w.previewZones(this.zoneInput(a, b));
      this.preview = pv;
      this.brush = {
        x: a.x, z: a.z, endX: b.x, endZ: b.z,
        shape: s.zoneBrush === 'fill' ? 'square' : s.zoneBrush === 'line' ? 'line' : s.zoneBrush === 'marquee' ? 'marquee' : s.zoneBrush,
        size: s.brushSize,
        color: s.kind === 'district_paint' ? (w.zones.districts.get(s.districtId)?.color ?? '#38bdf8') : s.kind === 'dezone' ? '#f59e0b' : (ZONE_DEFS[s.zone]?.color ?? '#6fcf73'),
        valid: pv.ok,
      };
      this.setStatus(pv, 'Release to apply');
    } else if (s.kind === 'terrain') {
      const pv = w.previewTerrain(this.terrainInput(a, b));
      this.preview = pv;
      this.brush = { x: b.x, z: b.z, shape: 'circle', size: Math.max(1, s.terrainRadius / 4), color: '#d6a76c', valid: pv.ok };
      this.setStatus(pv, 'Release to sculpt');
    } else if (s.kind === 'bulldoze' || s.kind === 'road_demolish') {
      this.brush = { x: a.x, z: a.z, endX: b.x, endZ: b.z, shape: 'marquee', size: 1, color: '#ef4444', valid: true };
      this.statusLine = 'Release to demolish inside marquee';
    } else if (s.kind === 'infra') {
      const pv = w.previewInfra(s.infraKind, [{ x: a.x, z: a.z }, { x: b.x, z: b.z }], s.elevation);
      this.preview = pv;
      const line = pv.infraPreview?.line;
      this.ghost = {
        kind: 'infra', valid: pv.ok && pv.affordable,
        points: line?.points ?? [a, b],
        width: s.infraKind === 'rail' ? 4 : 1.5,
      };
      this.setStatus(pv, 'Release to build');
    }
    this.hooks.onChanged();
  }

  private updateHoverPreview(): void {
    if (this.dragStart) return;
    const g = this.hoverPoint;
    const s = this.state;
    const w = this.hooks.world();
    if (!g) { this.statusLine = this.defaultHint(); return; }
    const p: Vec2 = { x: g.x, z: g.z };

    if (s.kind === 'connection') {
      if (this.pendingConnection) { this.setConnectionGhost(this.pendingConnection.preview, 'Confirm or cancel'); return; }
      if (!this.connectionStart) {
        this.ghost = { kind: 'none', valid: false };
        this.preview = null;
        this.statusLine = this.defaultHint();
      } else if (Math.hypot(p.x - this.connectionStart.x, p.z - this.connectionStart.z) >= 6) {
        const key = `ch:${Math.round(p.x / 8)}:${Math.round(p.z / 8)}:${this.connectionStart.x.toFixed(1)}:${this.connectionStart.z.toFixed(1)}:${s.connectionKind}:${s.connectionStyle}:${s.elevation}:${s.roadClass}:${s.maxGradePct}:${s.connectionAvoidWater}:${w.roads.version}:${w.infra.version}:${w.buildings.version}`;
        if (key !== this.lastConnectionPreviewKey) {
          this.lastConnectionPreviewKey = key;
          this.setConnectionGhost(w.previewConnection(this.connectionInput(this.connectionStart, p)), 'Tap B to review');
        }
        return;
      } else {
        this.statusLine = 'Point A set · move at least 6m to point B';
      }
    } else if (s.kind === 'building_move' && this.editSourceId) {
      this.updateMovePreview(g);
    } else if (s.kind === 'building') {
      const key = `b:${s.buildingDefId}:${Math.round(p.x * 2)}:${Math.round(p.z * 2)}:${s.buildingAngle.toFixed(2)}:${w.buildings.version}:${w.economy.balanceCents}`;
      if (key === this.lastPreviewKey) return;
      this.lastPreviewKey = key;
      const pv = w.previewBuilding({ defId: s.buildingDefId, x: p.x, z: p.z, angle: s.buildingAngle, snapToRoad: s.snapBuildingToRoad });
      this.preview = pv;
      const inst = pv.buildingPreview?.instance;
      this.ghost = {
        kind: 'building', valid: pv.ok && pv.affordable,
        building: {
          defId: s.buildingDefId,
          x: inst?.x ?? p.x, y: inst?.y ?? g.y, z: inst?.z ?? p.z,
          angle: inst?.angle ?? s.buildingAngle,
          radius: BUILDING_DEFS[s.buildingDefId]?.radius,
        },
      };
      this.setStatus(pv, 'Tap to place');
    } else if (s.kind === 'road') {
      const key = `r:${this.chainStart?.x.toFixed(1)}:${this.chainStart?.z.toFixed(1)}:${this.chainControl?.x.toFixed(1)}:${Math.round(p.x)}:${Math.round(p.z)}:${s.roadClass}:${s.elevation}:${s.roadMode}:${w.roads.version}`;
      if (key === this.lastPreviewKey) return;
      this.lastPreviewKey = key;
      if (s.roadMode === 'roundabout' && this.chainStart) {
        const arms = this.chainPoints.length || Math.hypot(p.x - this.chainStart.x, p.z - this.chainStart.z) >= s.roundaboutRadius + 16 ? [...this.chainPoints, p] : this.chainPoints;
        if (arms.length > 0) this.setRoadGhost(w.previewRoad({ mode: 'roundabout', roadClass: s.roadClass, elevation: s.elevation, start: this.chainStart, arms, roundaboutRadius: s.roundaboutRadius, snap: s.snap }));
        else {
          this.ghost = { kind: 'road', valid: true, points: [{ x: this.chainStart.x, y: g.y, z: this.chainStart.z }, { x: p.x, y: g.y, z: p.z }], width: 1 };
          this.statusLine = `Center set · R=${s.roundaboutRadius}m · tap arm endpoints (≥${Math.round(s.roundaboutRadius + 16)}m) or Finish for 4-arm auto layout`;
        }
      } else if (this.chainStart && s.roadMode !== 'freeform' && s.roadMode !== 'grid') {
        if (s.roadMode === 'curved' && !this.chainControl) {
          this.ghost = { kind: 'road', valid: true, points: [{ x: this.chainStart.x, y: g.y, z: this.chainStart.z }, { x: p.x, y: g.y, z: p.z }], width: 1 };
          this.statusLine = 'Tap curve control point';
        } else {
          this.setRoadGhost(w.previewRoad(this.roadInput(this.chainStart, p, this.chainControl ?? undefined)));
        }
      } else if (s.roadMode === 'upgrade' || s.roadMode === 'replace' || s.roadMode === 'elevation') {
        const near = nearestEdge(w, p);
        if (near) {
          const e = w.roads.edges.get(near)!;
          this.ghost = { kind: 'road', valid: true, points: e.points, width: ROAD_DEFS[e.roadClass].width + 1 };
          this.statusLine = s.roadMode === 'upgrade' ? `Tap to upgrade ${ROAD_DEFS[e.roadClass].name} → ${ROAD_DEFS[s.roadClass].name}` : `Tap to set ${ROAD_DEFS[e.roadClass].name} to ${elevLabel(s.elevation)}`;
        } else {
          this.ghost = { kind: 'none', valid: false };
          this.statusLine = 'Hover over a road segment';
        }
      } else {
        this.ghost = { kind: 'none', valid: false };
        this.preview = null;
        this.statusLine = this.defaultHint();
      }
    } else if (s.kind === 'infra') {
      if (this.infraPoints.length) {
        const pts = [...this.infraPoints, p];
        const key = `i:${pts.map((q) => `${Math.round(q.x)},${Math.round(q.z)}`).join(';')}:${s.infraKind}:${s.elevation}:${w.infra.version}`;
        if (key === this.lastPreviewKey) return;
        this.lastPreviewKey = key;
        const pv = w.previewInfra(s.infraKind, pts, s.elevation);
        this.preview = pv;
        this.ghost = { kind: 'infra', valid: pv.ok && pv.affordable, points: pv.infraPreview?.line?.points ?? pts.map((q) => ({ x: q.x, y: g.y, z: q.z })), width: s.infraKind === 'rail' ? 4 : 1.5 };
        this.setStatus(pv, this.infraPoints.length === 1 ? 'Tap destination to build · Shift+tap adds waypoints' : 'Tap or Finish to build');
      } else {
        this.ghost = { kind: 'none', valid: false };
        this.statusLine = this.defaultHint();
      }
    } else if (s.kind === 'zone' || s.kind === 'dezone' || s.kind === 'district_paint') {
      this.brush = {
        x: g.x, z: g.z, shape: s.zoneBrush === 'marquee' || s.zoneBrush === 'line' || s.zoneBrush === 'fill' ? 'square' : s.zoneBrush,
        size: s.zoneBrush === 'marquee' || s.zoneBrush === 'line' || s.zoneBrush === 'fill' ? 1.5 : s.brushSize,
        color: s.kind === 'district_paint' ? (w.zones.districts.get(s.districtId)?.color ?? '#38bdf8') : s.kind === 'dezone' ? '#f59e0b' : (ZONE_DEFS[s.zone]?.color ?? '#6fcf73'),
        valid: true,
      };
      this.statusLine = this.defaultHint();
    } else if (s.kind === 'terrain') {
      this.brush = { x: g.x, z: g.z, shape: 'circle', size: Math.max(1, s.terrainRadius / 4), color: '#d6a76c', valid: true };
      this.statusLine = this.defaultHint();
    } else if (s.kind === 'unlock_chunk') {
      const idx = chunkAtWorld(p.x, p.z);
      if (!w.terrain.unlocked[idx]) {
        const pv = w.previewUnlockChunk(idx);
        this.preview = pv;
        this.setStatus(pv, 'Tap to unlock area');
      } else this.statusLine = 'Area already unlocked — tap a dimmed locked area';
      this.brush = { x: g.x, z: g.z, shape: 'square', size: CHUNK_SIZE / 8, color: '#a78bfa', valid: !w.terrain.unlocked[idx] };
    } else if (s.kind === 'transit_line') {
      this.statusLine = this.transitStops.length ? `${this.transitStops.length} stops selected · tap next stop · Finish saves` : this.defaultHint();
    } else {
      this.ghost = { kind: 'none', valid: false };
      this.brush = null;
      this.statusLine = this.defaultHint();
    }
    this.hooks.onChanged();
  }

  private updateMovePreview(g: { x: number; y: number; z: number }): void {
    const w = this.hooks.world();
    const s = this.state;
    const id = this.editSourceId;
    if (!id) return;
    const key = `bm:${id}:${Math.round(g.x * 2)}:${Math.round(g.z * 2)}:${s.buildingAngle.toFixed(2)}:${w.buildings.version}:${w.roads.version}:${this.movePending}`;
    if (key === this.lastPreviewKey) return;
    this.lastPreviewKey = key;
    const pv = w.previewBuildingEdit(id, 'move', { x: g.x, z: g.z, angle: s.buildingAngle, snapToRoad: s.snapBuildingToRoad });
    this.preview = pv;
    const inst = pv.buildingPreview?.instance;
    this.ghost = {
      kind: 'building', valid: pv.ok && pv.affordable,
      building: { defId: s.buildingDefId, x: inst?.x ?? g.x, y: inst?.y ?? g.y, z: inst?.z ?? g.z, angle: inst?.angle ?? s.buildingAngle, radius: BUILDING_DEFS[s.buildingDefId]?.radius },
    };
    this.setStatus(pv, this.movePending ? (this.editMode === 'move' ? 'Confirm relocation' : 'Confirm duplicate') : `Tap to review ${this.editMode}`);
  }

  private connectionInput(start: Vec2, end: Vec2): ConnectionInput {
    const s = this.state;
    const customClass = s.connectionKind === 'road' || s.connectionKind === 'bridge' || s.connectionKind === 'tunnel';
    return {
      kind: s.connectionKind, start, end,
      roadClass: customClass ? s.roadClass : undefined,
      elevation: s.connectionKind === 'bridge' ? Math.max(1, s.elevation) as ElevationLevel : s.connectionKind === 'tunnel' || s.connectionKind === 'metro_tunnel' ? -1 : s.elevation,
      style: s.connectionStyle, maxGradePct: s.maxGradePct, avoidWater: s.connectionAvoidWater, snap: s.snap,
    };
  }

  private prepareConnection(start: Vec2, end: Vec2): void {
    const input = this.connectionInput(start, end);
    const preview = this.hooks.world().previewConnection(input);
    this.pendingConnection = { input, preview };
    this.connectionStart = start;
    this.setConnectionGhost(preview, 'Review & Confirm');
    this.hooks.onFeedback({
      ok: preview.ok && preview.affordable,
      message: preview.ok ? 'A→B route ready for confirmation' : 'No valid A→B route',
      detail: preview.ok ? `${Math.round(preview.connection?.lengthMeters ?? 0)}m · ${formatMoney(preview.costCents)} · Confirm to build` : preview.errors[0]?.message,
    });
    this.hooks.onChanged();
  }

  confirmConnection(): boolean {
    const pending = this.pendingConnection;
    if (!pending) return false;
    if (!pending.preview.ok || !pending.preview.affordable) {
      this.hooks.onFeedback({ ok: false, message: pending.preview.errors[0]?.message ?? 'Insufficient funds for this connection.' });
      return false;
    }
    const res = this.hooks.world().commitConnection(pending.input);
    this.report(res, res.committed ? `Connected A→B (${Math.round(res.connection?.lengthMeters ?? 0)}m)` : 'Connection failed validation');
    if (res.committed) {
      this.pendingConnection = null;
      this.connectionStart = null;
      this.lastConnectionPreviewKey = '';
      this.ghost = { kind: 'none', valid: false };
      this.preview = null;
    } else {
      pending.preview = res;
      this.setConnectionGhost(res, 'Review & Confirm');
    }
    this.hooks.onChanged();
    return res.committed;
  }

  private setConnectionGhost(pv: BundlePreview, verb: string): void {
    this.preview = pv;
    if (pv.roadPlan) {
      const polys = pv.roadPlan.previewEdges.filter((e) => e.points.length >= 2).map((e) => e.points);
      this.ghost = {
        kind: 'road', valid: pv.ok && pv.affordable, points: polys[0], polylines: polys,
        width: ROAD_DEFS[pv.roadPlan.patch?.createdEdges[0]?.roadClass ?? this.state.roadClass]?.width ?? 10,
      };
    } else {
      const line = pv.infraPreview?.line;
      this.ghost = { kind: 'infra', valid: pv.ok && pv.affordable, points: line?.points ?? [], width: line?.kind === 'rail' || line?.kind === 'metro_tunnel' ? 4 : 1.8 };
    }
    this.setStatus(pv, verb);
  }

  private setRoadGhost(pv: BundlePreview): void {
    this.preview = pv;
    const plan = pv.roadPlan;
    const polys = (plan?.previewEdges ?? []).filter((e) => e.points.length >= 2).map((e) => e.points);
    const pts = polys[0] ?? [];
    this.ghost = {
      kind: 'road',
      valid: pv.ok && pv.affordable,
      points: pts.length >= 2 ? pts : undefined,
      polylines: polys.length ? polys : undefined,
      width: ROAD_DEFS[this.state.roadClass].width,
      snap: null,
    };
    this.setStatus(pv, 'Tap to build');
  }

  private setStatus(pv: BundlePreview, verb: string): void {
    const net = pv.costCents - pv.refundCents;
    const money = pv.costCents > 0 ? `${formatMoney(pv.costCents)}${pv.refundCents > 0 ? ` (−${formatMoney(pv.refundCents)} refund)` : ''}` : pv.refundCents > 0 ? `+${formatMoney(pv.refundCents)} refund` : 'Free';
    if (!pv.ok) this.statusLine = pv.errors[0]?.message ?? 'Invalid placement';
    else if (!pv.affordable) this.statusLine = `Need ${formatMoney(Math.max(0, net))} — insufficient city funds`;
    else {
      const c = pv.connection;
      const engineering = c ? ` · ${Math.round(c.lengthMeters)}m · ≤${c.maxSlopePct.toFixed(1)}% · ${Math.abs(c.maxElevationM - c.minElevationM) < 0.5 ? `${c.minElevationM.toFixed(0)}m` : `${c.minElevationM.toFixed(0)}…${c.maxElevationM.toFixed(0)}m`}${c.junctionCount ? ` · ${c.junctionCount} junction${c.junctionCount === 1 ? '' : 's'}` : ''}` : '';
      this.statusLine = `${verb} · ${money}${engineering}${pv.warnings[0] ? ` · ${pv.warnings[0].message}` : ''}`;
    }
  }

  private report(res: BundlePreview & { committed?: boolean }, success: string): void {
    const committed = !!res.committed;
    this.hooks.onFeedback({
      ok: committed,
      committed,
      message: committed ? success : (res.errors[0]?.message ?? (!res.affordable ? 'Insufficient city funds' : 'Action rejected')),
      detail: committed ? res.warnings[0]?.message : res.errors.slice(1, 3).map((e) => e.message).join(' · ') || undefined,
      costCents: committed ? res.costCents : undefined,
      refundCents: committed ? res.refundCents : undefined,
    });
  }

  private defaultHint(): string {
    const s = this.state;
    switch (s.kind) {
      case 'connection': return 'Tap A then B, or drag A→B · live validated route · explicit Confirm / Cancel';
      case 'inspect': return 'Drag to pan · two-finger pinch/twist or wheel/right-drag · tap any object to inspect';
      case 'road': return s.roadMode === 'grid' ? 'Drag a rectangle for a street grid' : s.roadMode === 'freeform' ? 'Drag to draw road' : s.roadMode === 'roundabout' ? 'Tap roundabout center' : 'Tap start & end (or drag) · Shift chains roads';
      case 'building_move': return this.movePending ? `Review ${this.editMode} · Enter/Confirm to apply · Esc cancels` : `Aim at the ${this.editMode === 'move' ? 'new lot' : 'copy location'} and tap (or drag) · R rotates · Enter confirms`;
      case 'building': return `Tap to place ${BUILDING_DEFS[s.buildingDefId]?.name ?? s.buildingDefId} · R rotates`;
      case 'infra': return `Tap start & end or drag for ${INFRA_DEFS[s.infraKind].name}`;
      case 'zone': return `Paint ${ZONE_DEFS[s.zone]?.name ?? 'zone'} · drag or tap`;
      case 'dezone': return 'Paint to remove zoning (occupied lots resist until demolished)';
      case 'district_paint': return 'Paint district boundaries on the map';
      case 'terrain': return `Drag or tap to ${s.terrainTool.replace(/_/g, ' ')}`;
      case 'transit_line': return `Tap ${s.transitMode} stops in order · Finish saves line`;
      case 'bulldoze': return 'Tap an object or drag a marquee to demolish (refunds apply)';
      case 'road_demolish': return 'Tap or marquee roads to demolish';
      case 'unlock_chunk': return 'Tap a locked map area to purchase it';
      default: return '';
    }
  }
}

function nearestEdge(w: GameWorld, p: Vec2): Id {
  let best: Id = 0, bestD = 14;
  for (const e of w.roads.edges.values()) {
    for (let i = 0; i < e.points.length - 1; i++) {
      const d = segDist(p.x, p.z, e.points[i].x, e.points[i].z, e.points[i + 1].x, e.points[i + 1].z);
      if (d < bestD) { bestD = d; best = e.id; }
    }
  }
  return best;
}

function nearestStopBuilding(w: GameWorld, p: Vec2, mode: TransitMode): Id {
  let best: Id = 0, bestD = 24;
  for (const b of w.buildings.buildings.values()) {
    const def = BUILDING_DEFS[b.defId];
    if (!def || !def.transitModes.includes(mode)) continue;
    const d = Math.hypot(b.x - p.x, b.z - p.z);
    if (d < bestD) { bestD = d; best = b.id; }
  }
  return best;
}

function segDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax, dz = bz - az;
  const l2 = dx * dx + dz * dz || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2));
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}

function extractPlanPoints(plan: unknown): Array<{ x: number; y: number; z: number }> {
  if (!plan || typeof plan !== 'object') return [];
  const rec = plan as Record<string, unknown>;
  for (const k of ['points', 'polyline', 'previewPoints']) {
    const arr = rec[k];
    if (Array.isArray(arr) && arr.length >= 2 && typeof arr[0] === 'object' && 'y' in (arr[0] as object)) {
      return arr as Array<{ x: number; y: number; z: number }>;
    }
  }
  const patches = rec.patches;
  if (Array.isArray(patches)) {
    for (const p of patches) {
      const after = (p as any)?.after;
      if (Array.isArray(after)) {
        for (const e of after) if (e?.points?.length >= 2) return e.points;
      }
    }
  }
  return [];
}

export function elevLabel(e: ElevationLevel): string {
  return e === -1 ? 'Tunnel (−8m)' : e === 0 ? 'Ground' : `Elevated +${e === 1 ? 6 : 12}m`;
}

