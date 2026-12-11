import { describe, expect, it } from 'vitest';
import { Rng, hashSeed } from '../src/sim/core/rng';
import {
  MinHeap,
  angleDelta,
  closestPointOnSegment,
  obbOverlap,
  obbVsSegment2D,
  pointInObb,
  polylineLengths,
  projectOnPolyline,
  samplePolyline,
  segmentIntersection,
  simplifyPolyline,
} from '../src/sim/core/math';
import { decodeFloat32, encodeTypedArray, stableDigest } from '../src/sim/core/hash';
import { CashLedger, EventLog } from '../src/sim/core/events';
import {
  BUILDING_DEFS,
  DEFAULT_SERVICE_BUDGETS,
  DEFAULT_TAX_RATES,
  INFO_OVERLAYS,
  MAP_DEFS,
  MILESTONES,
  MODE_CONFIGS,
  ROAD_DEFS,
  ZONE_DEFS,
  getBuildingDef,
} from '../src/sim/config/catalog';

describe('deterministic RNG', () => {
  it('is reproducible from seed and restores state exactly', () => {
    const a = new Rng(12345);
    const b = new Rng(12345);
    for (let i = 0; i < 200; i++) expect(a.u32()).toBe(b.u32());
    const st = a.getState();
    const next = [a.u32(), a.float(), a.int(2, 9), a.normal(10, 2)];
    const c = new Rng(1);
    c.setState(st);
    expect([c.u32(), c.float(), c.int(2, 9), c.normal(10, 2)]).toEqual(next);
  });

  it('keeps floats in [0,1) and int bounds inclusive', () => {
    const r = new Rng(hashSeed('city'));
    let lo = 99;
    let hi = -99;
    for (let i = 0; i < 5000; i++) {
      const f = r.float();
      expect(f).toBeGreaterThanOrEqual(0);
      expect(f).toBeLessThan(1);
      const n = r.int(-2, 3);
      expect(Number.isInteger(n)).toBe(true);
      expect(n).toBeGreaterThanOrEqual(-2);
      expect(n).toBeLessThanOrEqual(3);
      lo = Math.min(lo, n);
      hi = Math.max(hi, n);
    }
    expect(lo).toBe(-2);
    expect(hi).toBe(3);
  });

  it('forks independent streams without advancing the parent', () => {
    const r = new Rng(99);
    const r2 = new Rng(99);
    const before = r.getState();
    const f1 = r.fork('traffic').u32();
    const f2 = r.fork('economy').u32();
    r2.setState(before);
    expect(r2.fork('traffic').u32()).toBe(f1);
    expect(r2.fork('economy').u32()).toBe(f2);
    expect(f1).not.toBe(f2);
    expect(r.u32()).not.toBe(new Rng(99).u32());
  });
});

describe('geometry primitives', () => {
  it('intersects segments including proper T and X crossings', () => {
    const hit = segmentIntersection({ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 5, z: -5 }, { x: 5, z: 5 });
    expect(hit).not.toBeNull();
    expect(hit!.t).toBeCloseTo(0.5);
    expect(hit!.x).toBeCloseTo(5);
    expect(hit!.z).toBeCloseTo(0);
    expect(segmentIntersection({ x: 0, z: 0 }, { x: 10, z: 0 }, { x: 0, z: 2 }, { x: 10, z: 2 })).toBeNull();
  });

  it('projects onto polylines with monotonic arc length', () => {
    const pts = [{ x: 0, y: 2, z: 0 }, { x: 10, y: 2, z: 0 }, { x: 10, y: 4, z: 10 }];
    const cum = polylineLengths(pts);
    expect(cum[2]).toBeCloseTo(10 + Math.hypot(2, 10), 3);
    const pr = projectOnPolyline({ x: 14, z: 4 }, pts, cum);
    expect(pr.dist).toBeCloseTo(4);
    expect(pr.s).toBeCloseTo(14, 0);
    const smp = samplePolyline(pts, cum, 14);
    expect(smp.point.x).toBeCloseTo(10);
    expect(smp.point.z).toBeCloseTo(10 * (4 / Math.hypot(2, 10)), 3);
    expect(closestPointOnSegment({ x: -5, z: 5 }, { x: 0, z: 0 }, { x: 10, z: 0 }).t).toBe(0);
  });

  it('tests rotated OBB overlap, points and segments', () => {
    const box = { x: 0, z: 0, hw: 10, hd: 4, angle: Math.PI / 4 };
    expect(pointInObb({ x: 0, z: 0 }, box)).toBe(true);
    expect(pointInObb({ x: 8, z: 0 }, box)).toBe(false);
    expect(obbOverlap(box, { x: 100, z: 0, hw: 5, hd: 5, angle: 0 })).toBe(false);
    expect(obbVsSegment2D({ x: 0, z: 0, hw: 4, hd: 4, angle: 0 }, { x: -10, z: 0 }, { x: 10, z: 0 })).toBe(true);
    expect(obbVsSegment2D({ x: 0, z: 0, hw: 4, hd: 4, angle: 0 }, { x: -10, z: 8 }, { x: 10, z: 8 })).toBe(false);
  });

  it('simplifies collinear freeform points while keeping endpoints', () => {
    const pts = Array.from({ length: 50 }, (_, i) => ({ x: i * 2, y: 0, z: 0 }));
    const s = simplifyPolyline(pts, 1);
    expect(s.length).toBeLessThan(10);
    expect(s[0].x).toBe(0);
    expect(s[s.length - 1].x).toBe(98);
    expect(angleDelta(Math.PI - 0.1, -Math.PI + 0.1)).toBeCloseTo(0.2);
  });

  it('MinHeap pops in ascending priority order beyond initial capacity', () => {
    const h = new MinHeap(2);
    const r = new Rng(7);
    const pairs = Array.from({ length: 500 }, (_, i) => ({ id: i, key: Math.floor(r.float() * 10000) }));
    for (const p of pairs) h.push(p.id, p.key);
    pairs.sort((a, b) => a.key - b.key || a.id - b.id);
    let last = -Infinity;
    const out: number[] = [];
    while (h.size > 0) {
      const t = h.pop()!;
      expect(t.key).toBeGreaterThanOrEqual(last);
      last = t.key;
      out.push(t.id);
    }
    expect(out.length).toBe(500);
    expect(out[0]).toBe(pairs[0].id);
  });
});

describe('hashing and ledger', () => {
  it('stableDigest ignores key order and transient underscore fields', () => {
    const a = stableDigest({ b: 2, a: [1, { z: 3.123441, _cache: 9 }], _tmp: 'x' });
    const b = stableDigest({ a: [1, { _cache: 1, z: 3.123439 }], _tmp: 'y', b: 2 });
    expect(a).toBe(b);
    expect(a).not.toBe(stableDigest({ a: [1, { z: 4 }], b: 2 }));
  });

  it('typed-array base64 round-trips with alignment', () => {
    const f = new Float32Array([0, -12.5, 3.25, 10000]);
    const back = decodeFloat32(encodeTypedArray(f));
    expect(Array.from(back)).toEqual(Array.from(f));
    expect(back.byteOffset % 4).toBe(0);
  });

  it('accrues fractional cents without drift and flushes deterministically', () => {
    const l = new CashLedger(100_000);
    for (let i = 0; i < 10; i++) l.accrue('tax:r', 'tax_res', 12.34, 'Residential tax');
    expect(l.balanceCents).toBe(100_000);
    l.flush(10);
    // 10 * 12.34 = 123.4 -> 123 integer cents carried as exact whole accumulation
    expect(l.balanceCents).toBe(100_123);
    l.postImmediate(11, 'construction', -5_000, 'Build road', 1);
    expect(l.balanceCents).toBe(95_123);
    expect(l.sumSince(10)).toBe(123 - 5_000);
    const st = JSON.parse(JSON.stringify(l)) as never;
    void st;
  });

  it('bounds event log and persists recent events', () => {
    const log = new EventLog();
    for (let i = 0; i < 400; i++) log.push({ tick: i, type: 'traffic', severity: 'info', title: `event ${i}`, detail: '' });
    expect(log.all().length).toBeLessThanOrEqual(256);
    expect(log.all()[log.all().length - 1].title).toBe('event 399');
  });
});

describe('data catalog invariants', () => {
  it('has unique IDs, valid road classes and 16 info overlays', () => {
    const ids = new Set<string>();
    for (const b of Object.values(BUILDING_DEFS)) {
      expect(ids.has(b.id)).toBe(false);
      ids.add(b.id);
      expect(getBuildingDef(b.id)).toBe(b);
      expect(b.width).toBeGreaterThan(0);
      expect(b.depth).toBeGreaterThan(0);
      expect(b.height).toBeGreaterThan(0);
      if (b.growableZone) expect(b.growableZone).toBeGreaterThan(0);
    }
    for (const [key, r] of Object.entries(ROAD_DEFS)) {
      expect(r.id).toBe(key);
      expect(r.width).toBeGreaterThan(0);
      expect(r.lanesFwd).toBeGreaterThanOrEqual(0);
      expect(r.oneWay ? r.lanesBack : 1).toBeGreaterThanOrEqual(0);
    }
    expect(Object.keys(ZONE_DEFS).length).toBeGreaterThanOrEqual(8);
    expect(INFO_OVERLAYS.length).toBe(16);
    expect(Object.keys(MAP_DEFS).length).toBe(5);
    expect(Object.keys(MODE_CONFIGS).length).toBe(5);
    expect(MILESTONES.length).toBeGreaterThanOrEqual(6);
    for (const k of ['res', 'com', 'ind', 'off']) expect(DEFAULT_TAX_RATES[k as keyof typeof DEFAULT_TAX_RATES]).toBeGreaterThan(0);
    expect(Object.keys(DEFAULT_SERVICE_BUDGETS).length).toBeGreaterThanOrEqual(8);
  });
});
