import {
  ELEVATION_HEIGHT,
  type ElevationLevel,
  type Id,
  type InfraKind,
  type ValidationIssue,
  type Vec2,
  type Vec3,
} from '../core/types';
import { clamp, polylineLengths, resampleVertical, sampleHeightSafe } from './infraMath';
import type { CorridorChecker } from '../roads/graph';
import { dollarsToCents } from '../config/catalog';
import { isWorldUnlocked, sampleWaterDepth, type TerrainState } from '../world/terrain';

export interface InfraLine {
  id: Id;
  kind: InfraKind;
  points: Vec3[];
  cum: number[];
  length: number;
  elevation: ElevationLevel;
  aBuilding: Id;
  bBuilding: Id;
  costCents: number;
  builtTick: number;
  condition: number;
}

export interface InfraDef {
  kind: InfraKind;
  name: string;
  costPerM: number;
  upkeepPerMMonth: number;
  milestone: number;
  needsWater?: boolean;
  attachRadius: number;
}

export const INFRA_DEFS: Record<InfraKind, InfraDef> = {
  power_line: { kind: 'power_line', name: 'Power Line', costPerM: 42, upkeepPerMMonth: 0.06, milestone: 1, attachRadius: 18 },
  water_pipe: { kind: 'water_pipe', name: 'Water & Sewage Pipe', costPerM: 34, upkeepPerMMonth: 0.05, milestone: 0, attachRadius: 16 },
  rail: { kind: 'rail', name: 'Surface Rail Track', costPerM: 135, upkeepPerMMonth: 0.18, milestone: 2, attachRadius: 22 },
  metro_tunnel: { kind: 'metro_tunnel', name: 'Metro Tunnel', costPerM: 195, upkeepPerMMonth: 0.16, milestone: 3, attachRadius: 20 },
  ship_channel: { kind: 'ship_channel', name: 'Dredged Ship Channel', costPerM: 28, upkeepPerMMonth: 0.04, milestone: 1, needsWater: true, attachRadius: 26 },
};

export interface InfraPatch {
  label: string;
  before: InfraLine[];
  after: (InfraLine | null)[];
  costCents: number;
  refundCents: number;
}

export interface InfraPreview {
  ok: boolean;
  costCents: number;
  refundCents: number;
  lengthMeters: number;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  patch: InfraPatch | null;
  line: InfraLine | null;
}

export function cloneInfraLine(l: InfraLine): InfraLine {
  return { ...l, points: l.points.map((p) => ({ ...p })), cum: l.cum.slice() };
}

export class InfraManager {
  readonly lines = new Map<Id, InfraLine>();
  readonly dirtyIds = new Set<Id>();
  readonly removedIds = new Set<Id>();
  version = 1;

  previewBuild(
    kind: InfraKind,
    raw: readonly Vec2[],
    elevation: ElevationLevel,
    t: TerrainState,
    alloc: () => Id,
    tick: number,
    maxMilestone: number,
    costMult = 1,
    aBuilding: Id = 0,
    bBuilding: Id = 0,
    checker?: CorridorChecker,
  ): InfraPreview {
    const def = INFRA_DEFS[kind];
    const errors: ValidationIssue[] = [];
    const warnings: ValidationIssue[] = [];
    if (def.milestone > maxMilestone) errors.push({ code: 'locked', message: `${def.name} unlocks at milestone ${def.milestone}.` });
    if (raw.length < 2) errors.push({ code: 'incomplete', message: `${def.name} needs at least two points.` });
    if (errors.length) return { ok: false, costCents: 0, refundCents: 0, lengthMeters: 0, errors, warnings, patch: null, line: null };

    // Densify long proposal spans so water, grade and clearance tests cannot skip obstacles.
    const dense: Vec2[] = [];
    for (let i = 0; i < raw.length - 1; i++) {
      const a = raw[i], b = raw[i + 1];
      const steps = Math.max(1, Math.min(64, Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 9)));
      for (let k = 0; k < steps; k++) {
        const f = k / steps;
        dense.push({ x: a.x + (b.x - a.x) * f, z: a.z + (b.z - a.z) * f });
      }
    }
    if (raw.length) dense.push({ ...raw[raw.length - 1] });
    const pts: Vec3[] = dense.map((p) => {
      const g = sampleHeightSafe(t, p.x, p.z);
      const wd = sampleWaterDepth(t, p.x, p.z);
      const y = kind === 'power_line' ? g + 11
        : kind === 'rail' ? g + (elevation !== 0 ? ELEVATION_HEIGHT[elevation] : 0.35)
        : kind === 'ship_channel' ? (wd > 0 ? g + wd : t.seaLevel)
        : g + (elevation < 0 ? ELEVATION_HEIGHT[elevation] : -2.2);
      return { x: p.x, y, z: p.z };
    });
    if (kind === 'rail' && pts.length > 1) {
      if (elevation !== 0) {
        resampleVertical(pts[0].y, pts[pts.length - 1].y, pts);
        for (let i = 1; i < pts.length - 1; i++) {
          const g = sampleHeightSafe(t, pts[i].x, pts[i].z);
          const wd = sampleWaterDepth(t, pts[i].x, pts[i].z);
          pts[i].y = Math.max(pts[i].y, g + 0.4, wd > 0.25 ? g + wd + 3.5 : -Infinity);
        }
      } else {
        // Relax ground track to the 4% railway engineering limit in both directions.
        for (let i = 1; i < pts.length; i++) {
          const run = Math.max(0.5, Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
          pts[i].y = clamp(pts[i].y, pts[i - 1].y - run * 0.04, pts[i - 1].y + run * 0.04);
        }
        for (let i = pts.length - 2; i >= 0; i--) {
          const run = Math.max(0.5, Math.hypot(pts[i].x - pts[i + 1].x, pts[i].z - pts[i + 1].z));
          pts[i].y = clamp(pts[i].y, pts[i + 1].y - run * 0.04, pts[i + 1].y + run * 0.04);
        }
      }
    }
    const cum = polylineLengths(pts);
    const length = cum[cum.length - 1];
    if (length < 6) errors.push({ code: 'too_short', message: `${def.name} is too short (${length.toFixed(1)}m).` });
    if (length > 1100) errors.push({ code: 'too_long', message: 'Single infrastructure stroke is limited to 1,100m.' });

    let wetSamples = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (!isWorldUnlocked(t, p.x, p.z)) {
        errors.push({ code: 'area_locked', message: `${def.name} crosses a locked area.`, x: p.x, z: p.z });
        break;
      }
      if (sampleWaterDepth(t, p.x, p.z) > 0.25) wetSamples++;
    }
    if (kind === 'rail') {
      if (elevation === 0 && wetSamples > 0) errors.push({ code: 'rail_needs_bridge', message: 'Surface rail cannot cross water; choose an elevated rail/bridge profile.' });
      let maxGrade = 0;
      for (let i = 1; i < pts.length; i++) {
        const run = Math.max(0.3, Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z));
        maxGrade = Math.max(maxGrade, Math.abs(pts[i].y - pts[i - 1].y) / run);
      }
      if (maxGrade > 0.048) errors.push({ code: 'rail_grade', message: `Rail slope ${(maxGrade * 100).toFixed(1)}% exceeds the 4% engineering limit.` });
    }
    if (checker && (kind === 'rail' || kind === 'power_line' || kind === 'ship_channel')) {
      const issue = checker(pts, kind === 'rail' ? 10 : kind === 'ship_channel' ? 18 : 3, kind === 'power_line' ? 2 : 4.5, [aBuilding, bBuilding]);
      if (issue) errors.push(issue);
    }
    if (def.needsWater && wetSamples < Math.ceil(pts.length * 0.6)) {
      errors.push({ code: 'needs_water', message: 'Ship channels must be dredged mostly through water.' });
    }
    if (kind === 'power_line' && wetSamples > 0) warnings.push({ code: 'marine_pylons', message: 'Crossing water requires marine pylons (included in cost).' });

    const mult = wetSamples > 0 && kind === 'power_line' ? 1.35 : 1;
    const costCents = dollarsToCents(length * def.costPerM * mult * costMult);
    const id = alloc();
    const line: InfraLine = {
      id, kind, points: pts, cum, length, elevation: kind === 'metro_tunnel' || kind === 'water_pipe' ? -1 : elevation,
      aBuilding, bBuilding, costCents, builtTick: tick, condition: 100,
    };
    if (errors.length) return { ok: false, costCents, refundCents: 0, lengthMeters: length, errors, warnings, patch: null, line };
    return {
      ok: true, costCents, refundCents: 0, lengthMeters: length, errors, warnings, line,
      patch: { label: `Lay ${def.name} (${Math.round(length)}m)`, before: [], after: [line], costCents, refundCents: 0 },
    };
  }

  previewDemolish(ids: readonly Id[], tick: number): InfraPreview {
    const before: InfraLine[] = [];
    let refundCents = 0;
    for (const id of ids) {
      const l = this.lines.get(id);
      if (!l) continue;
      before.push(cloneInfraLine(l));
      refundCents += Math.round(l.costCents * (tick - l.builtTick <= 60 ? 1 : 0.25 * clamp(l.condition / 100, 0, 1)));
    }
    if (!before.length) return { ok: false, costCents: 0, refundCents: 0, lengthMeters: 0, errors: [{ code: 'missing', message: 'No infrastructure lines selected.' }], warnings: [], patch: null, line: null };
    return {
      ok: true, costCents: 0, refundCents, lengthMeters: before.reduce((s, l) => s + l.length, 0), errors: [], warnings: [], line: null,
      patch: { label: `Remove ${before.length} infrastructure line(s)`, before, after: before.map(() => null), costCents: 0, refundCents },
    };
  }

  applyPatch(p: InfraPatch, forward: boolean): void {
    const recs = forward ? p.after : p.before;
    const origs = forward ? p.before : p.after;
    for (let i = 0; i < recs.length; i++) {
      const rec = recs[i];
      const orig = origs[i];
      const id = rec?.id ?? orig?.id;
      if (id === undefined) continue;
      this.lines.delete(id);
      this.dirtyIds.add(id);
      this.removedIds.add(id);
      if (rec) {
        this.lines.set(id, cloneInfraLine(rec));
        this.removedIds.delete(id);
      }
    }
    this.version++;
  }

  drainDirty(): { changed: Id[]; removed: Id[] } {
    const changed = Array.from(this.dirtyIds).sort((a, b) => a - b);
    const removed = Array.from(this.removedIds).sort((a, b) => a - b);
    this.dirtyIds.clear();
    this.removedIds.clear();
    return { changed, removed };
  }

  serialize(): unknown {
    return { version: this.version, lines: Array.from(this.lines.values()).sort((a, b) => a.id - b.id) };
  }

  deserialize(raw: { version?: number; lines?: InfraLine[] }): void {
    this.lines.clear();
    for (const l of raw?.lines ?? []) {
      if (!INFRA_DEFS[l.kind]) continue;
      const c = cloneInfraLine(l);
      c.cum = polylineLengths(c.points);
      c.length = c.cum[c.cum.length - 1];
      this.lines.set(c.id, c);
      this.dirtyIds.add(c.id);
    }
    this.version = (raw?.version ?? 1) + 1;
  }
}

export type { InfraKind };
