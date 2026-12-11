import type { DisasterKind, Id, ServiceDepartment } from './types';

export type EventSeverity = 'info' | 'success' | 'warning' | 'danger' | 'money';

export type SimEventType =
  | 'build'
  | 'demolish'
  | 'upgrade'
  | 'zone'
  | 'terrain'
  | 'utility_shortage'
  | 'utility_restored'
  | 'building_abandoned'
  | 'building_damaged'
  | 'fire_started'
  | 'fire_extinguished'
  | 'disaster'
  | 'emergency_dispatched'
  | 'accident'
  | 'accident_cleared'
  | 'loan'
  | 'budget'
  | 'milestone'
  | 'mission'
  | 'transit'
  | 'save'
  | 'recovery'
  | 'area_unlocked'
  | 'policy'
  | 'weather'
  | 'traffic';

export interface SimEvent {
  seq: number;
  tick: number;
  type: SimEventType;
  severity: EventSeverity;
  title: string;
  detail: string;
  x?: number;
  z?: number;
  targetKind?: 'building' | 'road' | 'junction' | 'vehicle' | 'transitLine' | 'district';
  targetId?: Id;
  amountCents?: number;
  disaster?: DisasterKind;
}

export class EventLog {
  private items: SimEvent[] = [];
  private seq = 1;
  readonly capacity: number;
  unreadAlerts = 0;

  constructor(capacity = 256) {
    this.capacity = capacity;
  }

  push(e: Omit<SimEvent, 'seq'>): SimEvent {
    const full: SimEvent = { ...e, seq: this.seq++ };
    this.items.push(full);
    if (this.items.length > this.capacity) this.items.splice(0, this.items.length - this.capacity);
    if (full.severity === 'warning' || full.severity === 'danger') this.unreadAlerts++;
    return full;
  }

  recent(limit = 50): SimEvent[] {
    return this.items.slice(Math.max(0, this.items.length - limit)).reverse();
  }

  all(): readonly SimEvent[] {
    return this.items;
  }

  markAlertsRead(): void {
    this.unreadAlerts = 0;
  }

  clear(): void {
    this.items = [];
    this.unreadAlerts = 0;
  }

  toJSON(): { seq: number; unreadAlerts: number; items: SimEvent[] } {
    return { seq: this.seq, unreadAlerts: this.unreadAlerts, items: this.items.slice(-80) };
  }

  static fromJSON(data: { seq?: number; unreadAlerts?: number; items?: SimEvent[] } | undefined, cap = 256): EventLog {
    const log = new EventLog(cap);
    if (data) {
      log.seq = Math.max(1, data.seq ?? 1);
      log.unreadAlerts = data.unreadAlerts ?? 0;
      log.items = (data.items ?? []).slice(-cap);
    }
    return log;
  }
}

export type LedgerCategory =
  | 'tax_res'
  | 'tax_com'
  | 'tax_ind'
  | 'tax_off'
  | 'fares'
  | 'parking'
  | 'export'
  | 'recycling'
  | 'grant'
  | 'upkeep_roads'
  | 'upkeep_service'
  | 'fuel'
  | 'loan_interest'
  | 'loan_principal'
  | 'loan_received'
  | 'construction'
  | 'demolition'
  | 'landscaping'
  | 'compensation'
  | 'repair';

export interface LedgerEntry {
  tick: number;
  category: LedgerCategory;
  department?: ServiceDepartment;
  amountCents: number; // positive = income, negative = expense
  reason: string;
  entityId?: Id;
}

/** Integer-cent double-entry style cash ledger: every treasury change has postings. */
export class CashLedger {
  private entries: LedgerEntry[] = [];
  readonly capacity: number;
  /** Unposted integer cents accumulated during the current day/hour. */
  private pending = new Map<string, { amount: number; count: number; category: LedgerCategory; department?: ServiceDepartment; reason: string }>();
  balanceCents = 0;

  constructor(startingBalanceCents = 0, capacity = 1200) {
    this.balanceCents = Math.round(startingBalanceCents);
    this.capacity = capacity;
  }

  postImmediate(tick: number, category: LedgerCategory, amountCents: number, reason: string, entityId?: Id, department?: ServiceDepartment): number {
    const amt = Math.round(amountCents);
    if (amt === 0) return 0;
    this.balanceCents += amt;
    this.entries.push({ tick, category, department, amountCents: amt, reason, entityId });
    if (this.entries.length > this.capacity) this.entries.splice(0, this.entries.length - this.capacity);
    return amt;
  }

  /** Accrue exact integer cents using deterministic residual carry per bucket. */
  private residuals = new Map<string, number>();

  accrue(bucket: string, category: LedgerCategory, exactCents: number, reason: string, department?: ServiceDepartment): void {
    const prev = this.residuals.get(bucket) ?? 0;
    const total = prev + exactCents;
    const whole = total < 0 ? -Math.floor(-total + 1e-9) : Math.floor(total + 1e-9);
    this.residuals.set(bucket, total - whole);
    if (whole === 0) return;
    const key = `${category}:${department ?? ''}:${reason}`;
    const p = this.pending.get(key);
    if (p) {
      p.amount += whole;
      p.count++;
    } else {
      this.pending.set(key, { amount: whole, count: 1, category, department, reason });
    }
  }

  /** Flush accrued cents into posted ledger entries (called hourly/daily). */
  flush(tick: number): LedgerEntry[] {
    if (this.pending.size === 0) return [];
    const flushed: LedgerEntry[] = [];
    const keys = Array.from(this.pending.keys()).sort();
    for (const k of keys) {
      const p = this.pending.get(k)!;
      if (p.amount !== 0) {
        this.balanceCents += p.amount;
        const e: LedgerEntry = {
          tick,
          category: p.category,
          department: p.department,
          amountCents: p.amount,
          reason: p.count > 1 ? `${p.reason} (${p.count} events)` : p.reason,
        };
        this.entries.push(e);
        flushed.push(e);
      }
    }
    this.pending.clear();
    if (this.entries.length > this.capacity) this.entries.splice(0, this.entries.length - this.capacity);
    return flushed;
  }

  sumSince(sinceTick: number): number {
    let sum = 0;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (e.tick < sinceTick) break;
      sum += e.amountCents;
    }
    for (const p of this.pending.values()) sum += p.amount;
    return sum;
  }

  breakdownSince(sinceTick: number): Record<string, number> {
    const out: Record<string, number> = {};
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (e.tick < sinceTick) break;
      out[e.category] = (out[e.category] ?? 0) + e.amountCents;
    }
    for (const p of this.pending.values()) out[p.category] = (out[p.category] ?? 0) + p.amount;
    return out;
  }

  recent(limit = 100): LedgerEntry[] {
    return this.entries.slice(Math.max(0, this.entries.length - limit)).reverse();
  }

  all(): readonly LedgerEntry[] {
    return this.entries;
  }

  toJSON(): unknown {
    return {
      balanceCents: this.balanceCents,
      entries: this.entries.slice(-400),
      residuals: Array.from(this.residuals.entries()),
      pending: Array.from(this.pending.entries()),
    };
  }

  restore(raw: any): void {
    this.balanceCents = Math.round(raw?.balanceCents ?? 0);
    this.entries = Array.isArray(raw?.entries) ? raw.entries.slice(-this.capacity) : [];
    this.residuals = new Map(Array.isArray(raw?.residuals) ? raw.residuals : []);
    this.pending = new Map(Array.isArray(raw?.pending) ? raw.pending : []);
  }

  static fromJSON(raw: any, cap = 1200): CashLedger {
    const l = new CashLedger(raw?.balanceCents ?? 0, cap);
    l.restore(raw);
    return l;
  }
}
