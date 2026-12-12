import type { Id } from '../core/types';
import type { LedgerCategory } from '../core/events';
import type { TerrainPatch } from './terrain';
import type { RoadGraphPatch } from '../roads/graph';
import type { BuildingPatch } from '../buildings/manager';
import type { DistrictPatch, ZonePatch } from '../zoning/zones';
import type { InfraPatch } from '../utilities/infra';

export interface ChunkToggle {
  index: number;
  before: boolean;
  after: boolean;
}

export interface DistrictSnapshot {
  before: unknown | null;
  after: unknown | null;
}

/** A single atomic player action can touch terrain, roads, buildings, zones, infra and unlocked chunks together. */
export interface PatchBundle {
  label: string;
  terrain?: TerrainPatch[];
  roads?: RoadGraphPatch[];
  buildings?: BuildingPatch[];
  zones?: ZonePatch[];
  districts?: DistrictPatch[];
  infra?: InfraPatch[];
  chunks?: ChunkToggle[];
  costCents: number;
  refundCents: number;
  category: 'construction' | 'demolition' | 'landscaping' | 'repair';
}

export interface CommandRecord {
  seq: number;
  /** Monotonic wall-clock timestamp for cross-subsystem chronological undo (placed 3D models). */
  ms?: number;
  tick: number;
  bundle: PatchBundle;
  /** Net cash posted on forward (refund - cost); inverse is posted on undo, forward again on redo. */
  netCashCents: number;
  ledgerCategory: LedgerCategory;
}

export class CommandHistory {
  private undoStack: CommandRecord[] = [];
  private redoStack: CommandRecord[] = [];
  private seq = 1;
  totalExecuted = 0;
  totalUndone = 0;
  totalRedone = 0;

  constructor(readonly limit = 64) {}

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get undoCount(): number {
    return this.undoStack.length;
  }

  get redoCount(): number {
    return this.redoStack.length;
  }

  /** Chronological executed commands currently on the undo stack (oldest → newest). */
  executed(): readonly CommandRecord[] { return this.undoStack; }
  /** Commands available to redo in next-to-redo order. */
  redoable(): readonly CommandRecord[] { return this.redoStack; }

  peekUndo(): CommandRecord | undefined {
    return this.undoStack[this.undoStack.length - 1];
  }

  peekRedo(): CommandRecord | undefined {
    return this.redoStack[this.redoStack.length - 1];
  }

  push(tick: number, bundle: PatchBundle, netCashCents: number): CommandRecord {
    const rec: CommandRecord = {
      seq: this.seq++,
      ms: typeof performance !== 'undefined' ? performance.now() : Date.now(),
      tick,
      bundle,
      netCashCents,
      ledgerCategory: netCashCents > 0 ? 'demolition' : bundle.category,
    };
    this.undoStack.push(rec);
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack.length = 0;
    this.totalExecuted++;
    return rec;
  }

  takeUndo(): CommandRecord | undefined {
    const rec = this.undoStack.pop();
    if (rec) {
      this.redoStack.push(rec);
      this.totalUndone++;
    }
    return rec;
  }

  takeRedo(): CommandRecord | undefined {
    const rec = this.redoStack.pop();
    if (rec) {
      this.undoStack.push(rec);
      this.totalRedone++;
    }
    return rec;
  }

  clear(): void {
    this.undoStack.length = 0;
    this.redoStack.length = 0;
  }
}

export type { Id };
