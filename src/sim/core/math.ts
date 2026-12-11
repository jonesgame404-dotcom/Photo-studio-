import type { Vec2, Vec3 } from './types';

export const EPS = 1e-6;

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function invLerp(a: number, b: number, v: number): number {
  return Math.abs(b - a) < EPS ? 0 : (v - a) / (b - a);
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01(invLerp(edge0, edge1, x));
  return t * t * (3 - 2 * t);
}

export function dist2D(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

export function distSq2D(a: Vec2, b: Vec2): number {
  const dx = a.x - b.x;
  const dz = a.z - b.z;
  return dx * dx + dz * dz;
}

export function dist3D(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function dot2(ax: number, az: number, bx: number, bz: number): number {
  return ax * bx + az * bz;
}

export function cross2(ax: number, az: number, bx: number, bz: number): number {
  return ax * bz - az * bx;
}

export function normalize2(x: number, z: number): Vec2 {
  const l = Math.hypot(x, z);
  return l < EPS ? { x: 1, z: 0 } : { x: x / l, z: z / l };
}

export function angleDelta(a: number, b: number): number {
  let d = (b - a) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

export interface SegmentHit {
  t: number;
  u: number;
  x: number;
  z: number;
}

/** Proper 2D segment intersection (excludes collinear overlap; use segmentDistance for that). */
export function segmentIntersection(a: Vec2, b: Vec2, c: Vec2, d: Vec2): SegmentHit | null {
  const rx = b.x - a.x;
  const rz = b.z - a.z;
  const sx = d.x - c.x;
  const sz = d.z - c.z;
  const denom = cross2(rx, rz, sx, sz);
  if (Math.abs(denom) < 1e-7) return null;
  const qpx = c.x - a.x;
  const qpz = c.z - a.z;
  const t = cross2(qpx, qpz, sx, sz) / denom;
  const u = cross2(qpx, qpz, rx, rz) / denom;
  if (t < -1e-6 || t > 1 + 1e-6 || u < -1e-6 || u > 1 + 1e-6) return null;
  return { t: clamp01(t), u: clamp01(u), x: a.x + rx * t, z: a.z + rz * t };
}

export interface ClosestPoint {
  x: number;
  z: number;
  t: number;
  dist: number;
}

export function closestPointOnSegment(p: Vec2, a: Vec2, b: Vec2): ClosestPoint {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const lenSq = dx * dx + dz * dz;
  const t = lenSq < EPS ? 0 : clamp01(((p.x - a.x) * dx + (p.z - a.z) * dz) / lenSq);
  const x = a.x + dx * t;
  const z = a.z + dz * t;
  return { x, z, t, dist: Math.hypot(p.x - x, p.z - z) };
}

export function segmentDistance2D(a: Vec2, b: Vec2, c: Vec2, d: Vec2): number {
  if (segmentIntersection(a, b, c, d)) return 0;
  return Math.min(
    closestPointOnSegment(a, c, d).dist,
    closestPointOnSegment(b, c, d).dist,
    closestPointOnSegment(c, a, b).dist,
    closestPointOnSegment(d, a, b).dist,
  );
}

export function quadBezier(a: Vec3, c: Vec3, b: Vec3, t: number): Vec3 {
  const mt = 1 - t;
  return {
    x: mt * mt * a.x + 2 * mt * t * c.x + t * t * b.x,
    y: mt * mt * a.y + 2 * mt * t * c.y + t * t * b.y,
    z: mt * mt * a.z + 2 * mt * t * c.z + t * t * b.z,
  };
}

export function sampleQuadBezier(a: Vec3, c: Vec3, b: Vec3, stepMeters = 4): Vec3[] {
  const approx = dist2D(a, c) + dist2D(c, b);
  const n = clamp(Math.ceil(approx / stepMeters), 4, 96);
  const pts: Vec3[] = [];
  for (let i = 0; i <= n; i++) pts.push(quadBezier(a, c, b, i / n));
  return dedupePolyline(resampleVertical(a.y, b.y, pts));
}

/** Ensure vertical profile is monotonic between endpoints so elevation grades stay valid. */
export function resampleVertical(y0: number, y1: number, pts: Vec3[]): Vec3[] {
  const cum = polylineLengths(pts);
  const total = cum[cum.length - 1] || 1;
  for (let i = 0; i < pts.length; i++) {
    const t = cum[i] / total;
    pts[i].y = y0 + (y1 - y0) * t;
  }
  return pts;
}

export function dedupePolyline(pts: Vec3[], minDist = 0.25): Vec3[] {
  const out: Vec3[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (!last || dist3D(last, p) >= minDist) out.push({ x: p.x, y: p.y, z: p.z });
  }
  if (pts.length > 0 && out.length === 1) out.push({ ...pts[pts.length - 1] });
  return out;
}

/** Ramer-Douglas-Peucker simplification for freeform strokes. */
export function simplifyPolyline(pts: Vec3[], tolerance = 2): Vec3[] {
  if (pts.length <= 2) return pts.map((p) => ({ ...p }));
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length) {
    const [lo, hi] = stack.pop()!;
    let maxD = -1;
    let idx = -1;
    for (let i = lo + 1; i < hi; i++) {
      const d = closestPointOnSegment(pts[i], pts[lo], pts[hi]).dist;
      if (d > maxD) {
        maxD = d;
        idx = i;
      }
    }
    if (idx > 0 && maxD > tolerance) {
      keep[idx] = 1;
      stack.push([lo, idx], [idx, hi]);
    }
  }
  const out: Vec3[] = [];
  for (let i = 0; i < pts.length; i++) if (keep[i]) out.push({ ...pts[i] });
  return out;
}

export function polylineLengths(pts: readonly Vec3[]): number[] {
  const cum = new Array<number>(pts.length);
  let acc = 0;
  for (let i = 0; i < pts.length; i++) {
    if (i > 0) acc += dist3D(pts[i - 1], pts[i]);
    cum[i] = acc;
  }
  return cum;
}

export function polylineLength(pts: readonly Vec3[]): number {
  let acc = 0;
  for (let i = 1; i < pts.length; i++) acc += dist3D(pts[i - 1], pts[i]);
  return acc;
}

export interface PolySample {
  point: Vec3;
  tx: number;
  tz: number;
  seg: number;
  t: number;
}

export function samplePolyline(pts: readonly Vec3[], cum: readonly number[], s: number): PolySample {
  const total = cum[cum.length - 1] || 0;
  const target = clamp(s, 0, total);
  let lo = 0;
  let hi = cum.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= target) lo = mid;
    else hi = mid;
  }
  const seg = Math.min(lo, pts.length - 2);
  const a = pts[seg];
  const b = pts[seg + 1];
  const segLen = Math.max(EPS, cum[seg + 1] - cum[seg]);
  const t = clamp01((target - cum[seg]) / segLen);
  const n = normalize2(b.x - a.x, b.z - a.z);
  return {
    point: { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t },
    tx: n.x,
    tz: n.z,
    seg,
    t,
  };
}

export interface PolyProjection {
  s: number;
  dist: number;
  point: Vec3;
  seg: number;
  t: number;
  side: number;
}

export function projectOnPolyline(p: Vec2, pts: readonly Vec3[], cum?: readonly number[]): PolyProjection {
  const lengths = cum ?? polylineLengths(pts);
  let best: PolyProjection = {
    s: 0,
    dist: Infinity,
    point: { ...pts[0] },
    seg: 0,
    t: 0,
    side: 0,
  };
  for (let i = 0; i < pts.length - 1; i++) {
    const cp = closestPointOnSegment(p, pts[i], pts[i + 1]);
    if (cp.dist < best.dist) {
      const a = pts[i];
      const b = pts[i + 1];
      const segLen = lengths[i + 1] - lengths[i];
      best = {
        s: lengths[i] + segLen * cp.t,
        dist: cp.dist,
        point: { x: cp.x, y: a.y + (b.y - a.y) * cp.t, z: cp.z },
        seg: i,
        t: cp.t,
        side: Math.sign(cross2(b.x - a.x, b.z - a.z, p.x - a.x, p.z - a.z)),
      };
    }
  }
  return best;
}

export function offsetPolyline(pts: readonly Vec3[], rightOffset: number): Vec3[] {
  const out: Vec3[] = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = pts[Math.max(0, i - 1)];
    const next = pts[Math.min(pts.length - 1, i + 1)];
    const n = normalize2(next.x - prev.x, next.z - prev.z);
    // Right-hand normal for +tangent (x,z) in XZ plane: (-tz, tx)
    out.push({ x: pts[i].x - n.z * rightOffset, y: pts[i].y, z: pts[i].z + n.x * rightOffset });
  }
  return out;
}

/** Oriented bounding box in XZ (half extents hw, hd; angle in radians around Y). */
export interface Obb {
  x: number;
  z: number;
  hw: number;
  hd: number;
  angle: number;
  minY?: number;
  maxY?: number;
}

export function obbCorners(o: Obb): Vec2[] {
  const c = Math.cos(o.angle);
  const s = Math.sin(o.angle);
  const out: Vec2[] = [];
  const signs: Array<[number, number]> = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ];
  for (const [sx, sz] of signs) {
    const lx = sx * o.hw;
    const lz = sz * o.hd;
    out.push({ x: o.x + lx * c - lz * s, z: o.z + lx * s + lz * c });
  }
  return out;
}

export function pointInObb(p: Vec2, o: Obb, margin = 0): boolean {
  const c = Math.cos(-o.angle);
  const s = Math.sin(-o.angle);
  const dx = p.x - o.x;
  const dz = p.z - o.z;
  const lx = dx * c - dz * s;
  const lz = dx * s + dz * c;
  return Math.abs(lx) <= o.hw + margin && Math.abs(lz) <= o.hd + margin;
}

export function obbOverlap(a: Obb, b: Obb, margin = 0): boolean {
  if (
    a.minY !== undefined &&
    a.maxY !== undefined &&
    b.minY !== undefined &&
    b.maxY !== undefined &&
    (a.maxY + 0.05 < b.minY || b.maxY + 0.05 < a.minY)
  ) {
    return false;
  }
  const ca = obbCorners(a);
  const cb = obbCorners(b);
  const polys = [ca, cb];
  for (const poly of polys) {
    for (let i = 0; i < 4; i++) {
      const p0 = poly[i];
      const p1 = poly[(i + 1) % 4];
      const nx = -(p1.z - p0.z);
      const nz = p1.x - p0.x;
      let minA = Infinity;
      let maxA = -Infinity;
      let minB = Infinity;
      let maxB = -Infinity;
      for (const p of ca) {
        const v = p.x * nx + p.z * nz;
        if (v < minA) minA = v;
        if (v > maxA) maxA = v;
      }
      for (const p of cb) {
        const v = p.x * nx + p.z * nz;
        if (v < minB) minB = v;
        if (v > maxB) maxB = v;
      }
      const scale = Math.max(1e-6, Math.hypot(nx, nz));
      const m = margin * scale;
      if (maxA + m <= minB || maxB + m <= minA) return false;
    }
  }
  return true;
}

export function obbVsSegment2D(box: Obb, a: Vec2, b: Vec2, margin = 0): boolean {
  if (pointInObb(a, box, margin) || pointInObb(b, box, margin)) return true;
  const c = obbCorners(box);
  const m = margin;
  const expanded: Obb = { ...box, hw: box.hw + m, hd: box.hd + m };
  const ec = obbCorners(expanded);
  for (let i = 0; i < 4; i++) {
    if (segmentIntersection(a, b, ec[i], ec[(i + 1) % 4])) return true;
  }
  void c;
  return pointInObb(a, expanded) || pointInObb(b, expanded);
}

/** Allocation-light binary min-heap for A* / Dijkstra / priority queues. */
export class MinHeap {
  private ids: Int32Array;
  private keys: Float64Array;
  private len = 0;

  constructor(capacity = 1024) {
    this.ids = new Int32Array(capacity);
    this.keys = new Float64Array(capacity);
  }

  get size(): number {
    return this.len;
  }

  clear(): void {
    this.len = 0;
  }

  private grow(): void {
    const cap = this.ids.length * 2;
    const ids = new Int32Array(cap);
    const keys = new Float64Array(cap);
    ids.set(this.ids);
    keys.set(this.keys);
    this.ids = ids;
    this.keys = keys;
  }

  push(id: number, key: number): void {
    if (this.len === this.ids.length) this.grow();
    let i = this.len++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.keys[p] <= key) break;
      this.ids[i] = this.ids[p];
      this.keys[i] = this.keys[p];
      i = p;
    }
    this.ids[i] = id;
    this.keys[i] = key;
  }

  pop(): { id: number; key: number } | null {
    if (this.len === 0) return null;
    const id = this.ids[0];
    const key = this.keys[0];
    const n = --this.len;
    if (n > 0) {
      const lastId = this.ids[n];
      const lastKey = this.keys[n];
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        if (l >= n) break;
        const r = l + 1;
        const c = r < n && this.keys[r] < this.keys[l] ? r : l;
        if (this.keys[c] >= lastKey) break;
        this.ids[i] = this.ids[c];
        this.keys[i] = this.keys[c];
        i = c;
      }
      this.ids[i] = lastId;
      this.keys[i] = lastKey;
    }
    return { id, key };
  }
}

/** Deterministic 2D value noise in [-1,1] (pure integer hash, no Math.random). */
export function valueNoise2(x: number, z: number, seed: number): number {
  const xi = Math.floor(x);
  const zi = Math.floor(z);
  const xf = x - xi;
  const zf = z - zi;
  const u = xf * xf * (3 - 2 * xf);
  const v = zf * zf * (3 - 2 * zf);
  const h = (ix: number, iz: number) => {
    let n = Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed | 0, 1442695041);
    n = Math.imul(n ^ (n >>> 13), 1274126177);
    return ((n ^ (n >>> 16)) >>> 0) / 2147483648 - 1;
  };
  const a = h(xi, zi);
  const b = h(xi + 1, zi);
  const c = h(xi, zi + 1);
  const d = h(xi + 1, zi + 1);
  return lerp(lerp(a, b, u), lerp(c, d, u), v);
}

export function fbm2(x: number, z: number, seed: number, octaves = 4): number {
  let amp = 0.5;
  let freq = 1;
  let sum = 0;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += valueNoise2(x * freq, z * freq, seed + i * 1013) * amp;
    norm += amp;
    amp *= 0.5;
    freq *= 2.03;
  }
  return sum / norm;
}

export function roundTo(v: number, decimals = 3): number {
  const m = 10 ** decimals;
  return Math.round(v * m) / m;
}
