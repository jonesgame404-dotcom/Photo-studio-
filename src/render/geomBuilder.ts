import * as THREE from 'three';

/** Accumulates transformed primitive triangles into one non-indexed BufferGeometry (position, normal, uv). */
export class GeomBatch {
  private pos: number[] = [];
  private nrm: number[] = [];
  private uv: number[] = [];
  private static boxCache: { pos: Float32Array; nrm: Float32Array; uv: Float32Array } | null = null;
  private static cylCache = new Map<number, { pos: Float32Array; nrm: Float32Array; uv: Float32Array }>();

  get empty(): boolean { return this.pos.length === 0; }
  get triangleCount(): number { return this.pos.length / 9; }

  private static unitBox() {
    if (this.boxCache) return this.boxCache;
    const g = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
    this.boxCache = {
      pos: new Float32Array(g.getAttribute('position').array),
      nrm: new Float32Array(g.getAttribute('normal').array),
      uv: new Float32Array(g.getAttribute('uv').array),
    };
    g.dispose();
    return this.boxCache;
  }

  private static unitCylinder(seg: number) {
    let c = this.cylCache.get(seg);
    if (c) return c;
    const g = new THREE.CylinderGeometry(0.5, 0.5, 1, seg, 1, false).toNonIndexed();
    c = {
      pos: new Float32Array(g.getAttribute('position').array),
      nrm: new Float32Array(g.getAttribute('normal').array),
      uv: new Float32Array(g.getAttribute('uv').array),
    };
    g.dispose();
    this.cylCache.set(seg, c);
    return c;
  }

  addBox(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number, angle = 0, uvScale = 1): void {
    if (sx <= 0 || sy <= 0 || sz <= 0) return;
    const src = GeomBatch.unitBox();
    const ca = Math.cos(angle), sa = Math.sin(angle);
    this.appendTransformed(src, cx, cy, cz, sx, sy, sz, ca, sa, uvScale);
  }

  addCylinder(cx: number, cy: number, cz: number, rx: number, sy: number, rz: number, seg = 8, angle = 0): void {
    if (sy <= 0) return;
    const src = GeomBatch.unitCylinder(seg);
    const ca = Math.cos(angle), sa = Math.sin(angle);
    this.appendTransformed(src, cx, cy, cz, rx * 2, sy, rz * 2, ca, sa, 1);
  }

  private appendTransformed(
    src: { pos: Float32Array; nrm: Float32Array; uv: Float32Array },
    cx: number, cy: number, cz: number,
    sx: number, sy: number, sz: number,
    ca: number, sa: number, uvScale: number,
  ): void {
    const { pos, nrm, uv } = src;
    for (let i = 0; i < pos.length; i += 3) {
      const lx = pos[i] * sx;
      const ly = pos[i + 1] * sy;
      const lz = pos[i + 2] * sz;
      this.pos.push(cx + lx * ca + lz * sa, cy + ly, cz - lx * sa + lz * ca);
      let nx = nrm[i] / Math.max(1e-6, sx);
      let ny = nrm[i + 1] / Math.max(1e-6, sy);
      let nz = nrm[i + 2] / Math.max(1e-6, sz);
      const nl = Math.hypot(nx, ny, nz) || 1;
      nx /= nl; ny /= nl; nz /= nl;
      this.nrm.push(nx * ca + nz * sa, ny, -nx * sa + nz * ca);
    }
    for (let i = 0; i < uv.length; i += 2) this.uv.push(uv[i] * uvScale, uv[i + 1] * uvScale);
  }

  /** Planar quad a->b->c->d (CCW seen from above) with flat or computed normal & world-length UVs. */
  addQuad(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    dx: number, dy: number, dz: number,
    uMax = 1, vMax = 1,
  ): void {
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = dx - ax, vy = dy - ay, vz = dz - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl; ny /= nl; nz /= nl;
    this.pos.push(ax, ay, az, bx, by, bz, cx, cy, cz, ax, ay, az, cx, cy, cz, dx, dy, dz);
    for (let k = 0; k < 6; k++) this.nrm.push(nx, ny, nz);
    this.uv.push(0, 0, uMax, 0, uMax, vMax, 0, 0, uMax, vMax, 0, vMax);
  }

  /** Horizontal strip between two offset points (p0 +/- right*w0, p1 +/- right*w1). */
  addHorizontalQuad(
    x0: number, y0: number, z0: number,
    x1: number, y1: number, z1: number,
    rx: number, rz: number,
    l0: number, r0: number,
    l1: number, r1: number,
    v0 = 0, v1 = 1,
  ): void {
    // Left = -right offset, Right = +right offset. CCW from above: L0 -> R0 -> R1 -> L1? Verify normal up:
    // u = R0 - L0 = +right; v = L1 - L0 = forward; right x forward = (-tz,0,tx) x (tx,0,tz) = (0, -(tz*tx? ) ) -> compute:
    // (rx,0,rz) x (tx,0,tz) = (0*tz - rz*0, rz*tx - rx*tz, 0) = (0, tx*tx + tz*tz, 0) = +Y. Good.
    this.addQuad(
      x0 - rx * l0, y0, z0 - rz * l0,
      x0 + rx * r0, y0, z0 + rz * r0,
      x1 + rx * r1, y1, z1 + rz * r1,
      x1 - rx * l1, y1, z1 - rz * l1,
      1, Math.max(0.01, v1 - v0),
    );
  }

  addPitchedRoof(cx: number, baseY: number, cz: number, w: number, d: number, roofH: number, angle = 0): void {
    const hw = w / 2, hd = d / 2;
    const ca = Math.cos(angle), sa = Math.sin(angle);
    const pt = (x: number, y: number, z: number): [number, number, number] => [cx + x * ca + z * sa, baseY + y, cz - x * sa + z * ca];
    const a = pt(-hw, 0, -hd), b = pt(hw, 0, -hd), c = pt(hw, 0, hd), d0 = pt(-hw, 0, hd);
    const r0 = pt(0, roofH, -hd), r1 = pt(0, roofH, hd);
    // Two sloped faces + two gable triangles.
    this.addTri(...a, ...d0, ...r1); this.addTri(...a, ...r1, ...r0);
    this.addTri(...b, ...r0, ...r1); this.addTri(...b, ...r1, ...c);
    this.addTri(...a, ...r0, ...b);
    this.addTri(...d0, ...c, ...r1);
  }

  addTri(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
  ): void {
    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl; ny /= nl; nz /= nl;
    this.pos.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    for (let k = 0; k < 3; k++) this.nrm.push(nx, ny, nz);
    this.uv.push(0, 0, 1, 0, 0.5, 1);
  }

  build(): THREE.BufferGeometry {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.computeBoundingSphere();
    return g;
  }
}

/** Offset a polyline horizontally by right-normal `offset` (m), keeping y per sample. */
export function offsetPoints(pts: readonly { x: number; y: number; z: number }[], offset: number): THREE.Vector3[] {
  const out: THREE.Vector3[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const l = Math.hypot(dx, dz) || 1;
    const rx = -dz / l;
    const rz = dx / l;
    out.push(new THREE.Vector3(pts[i].x + rx * offset, pts[i].y, pts[i].z + rz * offset));
  }
  return out;
}

export function resampleEdge(points: readonly { x: number; y: number; z: number }[], cum: readonly number[], maxStep = 6): { pts: { x: number; y: number; z: number }[]; s: number[] } {
  const len = cum[cum.length - 1] || 1;
  const n = Math.max(1, Math.ceil(len / maxStep));
  const pts: { x: number; y: number; z: number }[] = [];
  const sArr: number[] = [];
  let seg = 0;
  for (let i = 0; i <= n; i++) {
    const s = (len * i) / n;
    while (seg < points.length - 2 && s > cum[seg + 1]) seg++;
    const f = Math.min(1, Math.max(0, (s - cum[seg]) / Math.max(1e-6, cum[seg + 1] - cum[seg])));
    const a = points[seg];
    const b = points[seg + 1];
    pts.push({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f });
    sArr.push(s);
  }
  return { pts, s: sArr };
}
