import * as THREE from 'three';
import { patchObjectMaterials } from '../realism/materialFX';
import { PROCEDURAL_ASSETS } from './catalog';

export interface BuiltAsset {
  /** LOD0 (full), LOD1 (mid), LOD2 (massing + baked facade). */
  lods: [THREE.Object3D, THREE.Object3D, THREE.Object3D];
  footprint: [number, number];
  height: number;
  nightMaterials: THREE.MeshStandardMaterial[];
  /** Authored glTF/FBX clips, preserved for the viewer and live placed instances. */
  animations?: THREE.AnimationClip[];
  stats?: {
    triangles: number;
    lodTriangles?: [number, number, number];
    textureResolution: number;
    dimensions: [number, number, number];
    materials: number;
  };
  dispose(): void;
}

interface FacadeSpec {
  floors: number;
  cols: number;
  glass: string;
  frame: string;
  spandrel: string;
  litRatio?: number;
  warm?: string;
  /** Fraction of lit windows with cool LED color temperature (offices/towers). */
  coolMix?: number;
}

const texCache = new Map<string, { map: THREE.CanvasTexture; rough: THREE.CanvasTexture; emissive: THREE.CanvasTexture }>();

function mulberry(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function hashStr(s: string): number { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }

/** Physically scaled curtain-wall / facade PBR maps (albedo, roughness, night emissive windows). */
function facadeMaps(spec: FacadeSpec): { map: THREE.CanvasTexture; rough: THREE.CanvasTexture; emissive: THREE.CanvasTexture } {
  const key = JSON.stringify(spec);
  const hit = texCache.get(key);
  if (hit) return hit;
  const W = 512, H = 512;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const rc = document.createElement('canvas'); rc.width = W; rc.height = H;
  const ec = document.createElement('canvas'); ec.width = W; ec.height = H;
  const g = c.getContext('2d')!, rg = rc.getContext('2d')!, eg = ec.getContext('2d')!;
  const rnd = mulberry(hashStr(key));
  g.fillStyle = spec.spandrel; g.fillRect(0, 0, W, H);
  rg.fillStyle = '#b8b8b8'; rg.fillRect(0, 0, W, H); // spandrel roughness ~0.72
  eg.fillStyle = '#000000'; eg.fillRect(0, 0, W, H);
  const fw = W / spec.cols, fh = H / spec.floors;
  const litRatio = spec.litRatio ?? 0.3;
  const coolMix = spec.coolMix ?? 0.25;
  for (let y = 0; y < spec.floors; y++) {
    for (let x = 0; x < spec.cols; x++) {
      const px = x * fw, py = y * fh;
      const mx = Math.max(1.2, fw * 0.07), my = Math.max(1.5, fh * 0.16);
      // Frame
      g.fillStyle = spec.frame;
      g.fillRect(px, py, fw, fh);
      // Glass pane with subtle vertical sky gradient + per-pane tint variation
      const tint = 0.93 + rnd() * 0.14;
      const grad = g.createLinearGradient(px, py, px, py + fh);
      grad.addColorStop(0, shade(spec.glass, 1.18 * tint));
      grad.addColorStop(0.55, shade(spec.glass, tint));
      grad.addColorStop(1, shade(spec.glass, 0.72 * tint));
      g.fillStyle = grad;
      g.fillRect(px + mx, py + my, fw - mx * 2, fh - my * 2);
      // Center mullion on wide panes
      if (fw > 26) { g.fillStyle = spec.frame; g.fillRect(px + fw / 2 - 0.8, py + my, 1.6, fh - my * 2); }
      // Roughness: glass is smooth (dark), frames medium
      const rv = Math.floor(24 + rnd() * 8);
      rg.fillStyle = `rgb(${rv},${rv},${rv})`;
      rg.fillRect(px + mx, py + my, fw - mx * 2, fh - my * 2);
      // Night emissive: random lit interiors with blinds/brightness variation
      if (rnd() < litRatio) {
        const b = 0.28 + rnd() * 0.62;
        const cool = rnd() < coolMix;
        const temp = cool ? (rnd() < 0.5 ? '#dceaff' : '#bfd9ff') : (rnd() < 0.5 ? (spec.warm ?? '#ffd2a0') : '#ffc07a');
        eg.fillStyle = shade(temp, b);
        if (rnd() < 0.35) {
          const half = (fh - my * 2) * (0.4 + rnd() * 0.4);
          eg.fillRect(px + mx, py + my + (fh - my * 2 - half), fw - mx * 2, half);
        } else {
          eg.fillRect(px + mx, py + my, fw - mx * 2, fh - my * 2);
        }
      }
    }
  }
  const mk = (cv: HTMLCanvasElement, srgb: boolean) => {
    const t = new THREE.CanvasTexture(cv);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = 4;
    return t;
  };
  const out = { map: mk(c, true), rough: mk(rc, false), emissive: mk(ec, true) };
  texCache.set(key, out);
  return out;
}

function shade(hex: string, k: number): string {
  const c = new THREE.Color(hex);
  // Multiply in sRGB-ish space for texture painting.
  const r = Math.min(255, Math.round(Math.pow(c.r, 1 / 2.2) * 255 * k));
  const g = Math.min(255, Math.round(Math.pow(c.g, 1 / 2.2) * 255 * k));
  const b = Math.min(255, Math.round(Math.pow(c.b, 1 / 2.2) * 255 * k));
  return `rgb(${r},${g},${b})`;
}

const tiledTexCache = new Map<string, { map: THREE.CanvasTexture; rough: THREE.CanvasTexture; emissive: THREE.CanvasTexture }>();
function tiledFacadeTextures(spec: FacadeSpec, rx: number, ry: number): { map: THREE.CanvasTexture; rough: THREE.CanvasTexture; emissive: THREE.CanvasTexture } {
  const key = `${JSON.stringify(spec)}|${rx}x${ry}`;
  const hit = tiledTexCache.get(key);
  if (hit) return hit;
  const base = facadeMaps(spec);
  const mk = (src: THREE.CanvasTexture) => {
    const t = src.clone();
    t.repeat.set(rx, ry);
    t.needsUpdate = true;
    return t;
  };
  const out = { map: mk(base.map), rough: mk(base.rough), emissive: mk(base.emissive) };
  tiledTexCache.set(key, out);
  return out;
}

function facadeMat(spec: FacadeSpec, w: number, h: number, night: THREE.MeshStandardMaterial[], metal = 0.35): THREE.MeshStandardMaterial {
  const metersPerTileX = spec.cols * 3.4;
  const metersPerTileY = spec.floors * 3.6;
  const rx = Math.max(1, Math.round(w / metersPerTileX)), ry = Math.max(1, Math.round(h / metersPerTileY));
  const tiled = tiledFacadeTextures(spec, rx, ry);
  const map = tiled.map, rough = tiled.rough, em = tiled.emissive;
  const m = new THREE.MeshStandardMaterial({
    map, roughnessMap: rough, roughness: 1, metalness: metal,
    emissiveMap: em, emissive: new THREE.Color('#ffdca8'), emissiveIntensity: 0,
    envMapIntensity: 0.8,
  });
  night.push(m);
  return m;
}

function pooledPlain(ctx: Ctx, key: string, color: string, roughness: number, metalness = 0.05): THREE.MeshStandardMaterial {
  if (!ctx.pool) ctx.pool = new Map();
  const hit = ctx.pool.get(key);
  if (hit) return hit;
  const m = plainMat(color, roughness, metalness);
  ctx.pool.set(key, m);
  ctx.mats.push(m);
  return m;
}

function plainMat(color: string, roughness = 0.8, metalness = 0.05, night?: THREE.MeshStandardMaterial[], emissive?: string): THREE.MeshStandardMaterial {
  const m = new THREE.MeshStandardMaterial({ color, roughness, metalness });
  if (night && emissive) { m.emissive = new THREE.Color(emissive); m.emissiveIntensity = 0; night.push(m); }
  return m;
}

interface Ctx {
  night: THREE.MeshStandardMaterial[];
  geos: THREE.BufferGeometry[];
  mats: THREE.Material[];
  pool?: Map<string, THREE.MeshStandardMaterial>;
}

function box(ctx: Ctx, parent: THREE.Object3D, w: number, h: number, d: number, x: number, y: number, z: number, mat: THREE.Material, ry = 0): THREE.Mesh {
  const g = new THREE.BoxGeometry(w, h, d);
  ctx.geos.push(g);
  const mesh = new THREE.Mesh(g, mat);
  mesh.position.set(x, y + h / 2, z);
  mesh.rotation.y = ry;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

function cyl(ctx: Ctx, parent: THREE.Object3D, rt: number, rb: number, h: number, x: number, y: number, z: number, mat: THREE.Material, seg = 16): THREE.Mesh {
  const g = new THREE.CylinderGeometry(rt, rb, h, seg);
  ctx.geos.push(g);
  const mesh = new THREE.Mesh(g, mat);
  mesh.position.set(x, y + h / 2, z);
  mesh.castShadow = true; mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

function pitchedRoof(ctx: Ctx, parent: THREE.Object3D, w: number, h: number, d: number, x: number, y: number, z: number, mat: THREE.Material): void {
  const shape = new THREE.Shape();
  shape.moveTo(-w / 2, 0); shape.lineTo(w / 2, 0); shape.lineTo(0, h); shape.closePath();
  const g = new THREE.ExtrudeGeometry(shape, { depth: d, bevelEnabled: false });
  g.translate(0, 0, -d / 2);
  ctx.geos.push(g);
  const mesh = new THREE.Mesh(g, mat);
  mesh.position.set(x, y, z);
  mesh.castShadow = true; mesh.receiveShadow = true;
  parent.add(mesh);
}


const signCache = new Map<string, THREE.CanvasTexture>();
/** Crisp emissive civic signage with real lettering (cached canvas texture). */
function signMaterial(ctx: Ctx, text: string, bg: string, fg = '#ffffff'): THREE.MeshStandardMaterial {
  const key = `${text}|${bg}|${fg}`;
  let tex = signCache.get(key);
  if (!tex) {
    const cv = document.createElement('canvas'); cv.width = 512; cv.height = 128;
    const g = cv.getContext('2d')!;
    g.fillStyle = bg; g.fillRect(0, 0, 512, 128);
    g.strokeStyle = 'rgba(255,255,255,0.25)'; g.lineWidth = 6; g.strokeRect(6, 6, 500, 116);
    g.fillStyle = fg; g.font = '700 64px system-ui, sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(text, 256, 68, 470);
    tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    signCache.set(key, tex);
  }
  const m = new THREE.MeshStandardMaterial({ map: tex, emissiveMap: tex, emissive: new THREE.Color('#ffffff'), emissiveIntensity: 0, roughness: 0.45, metalness: 0.1 });
  m.userData.cbpBaseEmissive = 0.9;
  ctx.night.push(m);
  ctx.mats.push(m);
  return m;
}

/** Building mass with facade ONLY on vertical faces; top gets a real roof, bottom a dark plinth. */
function buildingBox(ctx: Ctx, parent: THREE.Object3D, w: number, h: number, d: number, x: number, y: number, z: number, facade: THREE.Material, roof: THREE.Material, ry = 0): THREE.Mesh {
  const underside = pooledPlain(ctx, 'underside', '#3a3f44', 0.95);
  const mats = [facade, facade, roof, underside, facade, facade];
  const g = new THREE.BoxGeometry(w, h, d);
  ctx.geos.push(g);
  const mesh = new THREE.Mesh(g, mats);
  mesh.position.set(x, y + h / 2, z);
  mesh.rotation.y = ry;
  mesh.castShadow = true; mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}

function roofMaterial(ctx: Ctx, kind: 'membrane' | 'concrete' | 'metal' = 'membrane'): THREE.Material {
  const color = kind === 'concrete' ? '#a9adb2' : kind === 'metal' ? '#7d8892' : '#4d5359';
  return pooledPlain(ctx, `roof:${kind}`, color, kind === 'metal' ? 0.5 : 0.92, kind === 'metal' ? 0.45 : 0.03);
}

function roofProps(ctx: Ctx, g: THREE.Object3D, w: number, d: number, y: number, rnd: () => number, detail: boolean): void {
  const parapet = plainMat('#c9cdd2', 0.85);
  ctx.mats.push(parapet);
  box(ctx, g, w, 0.9, 0.4, 0, y, -d / 2 + 0.2, parapet);
  box(ctx, g, w, 0.9, 0.4, 0, y, d / 2 - 0.2, parapet);
  box(ctx, g, 0.4, 0.9, d, -w / 2 + 0.2, y, 0, parapet);
  box(ctx, g, 0.4, 0.9, d, w / 2 - 0.2, y, 0, parapet);
  if (!detail) return;
  const hvac = plainMat('#9aa2a8', 0.55, 0.55);
  ctx.mats.push(hvac);
  const n = 2 + Math.floor(rnd() * 3);
  for (let i = 0; i < n; i++) {
    box(ctx, g, 2.4, 1.4, 1.8, (rnd() - 0.5) * (w - 6), y, (rnd() - 0.5) * (d - 6), hvac);
  }
}

function tower(ctx: Ctx, detail: number, kind: 'glass' | 'twist' | 'setback'): THREE.Object3D {
  const g = new THREE.Group();
  const rnd = mulberry(hashStr(kind));
  const podiumMat = plainMat('#b9bfc6', 0.7, 0.1);
  ctx.mats.push(podiumMat);
  buildingBox(ctx, g, 34, 8, 34, 0, 0, 0, facadeMat({ floors: 2, cols: 10, glass: '#6f96b5', frame: '#3d4752', spandrel: '#aab2ba' }, 34, 8, ctx.night), roofMaterial(ctx, 'concrete'));
  ctx.mats.push(podiumMat);
  if (kind === 'glass') {
    const fm = facadeMat({ floors: 44, cols: 12, glass: '#7fb2d9', frame: '#2f3b46', spandrel: '#54626f', litRatio: 0.26, coolMix: 0.55 }, 28, 160, ctx.night, 0.55);
    ctx.mats.push(fm);
    buildingBox(ctx, g, 28, 160, 28, 0, 8, 0, fm, roofMaterial(ctx, 'metal'));
    if (detail === 0) {
      // Vertical mullion fins catch sun highlights.
      const fin = plainMat('#dfe6ec', 0.3, 0.8); ctx.mats.push(fin);
      for (let i = -3; i <= 3; i++) {
        box(ctx, g, 0.35, 160, 0.6, i * 4, 8, 14.1, fin);
        box(ctx, g, 0.35, 160, 0.6, i * 4, 8, -14.1, fin);
      }
    }
    roofProps(ctx, g, 28, 28, 168, rnd, detail === 0);
    cyl(ctx, g, 0.3, 0.5, 14, 0, 168, 0, plainMat('#cfd6dc', 0.4, 0.8), 8);
  } else if (kind === 'twist') {
    const floors = 48;
    const fm = facadeMat({ floors: 4, cols: 10, glass: '#8ec8e8', frame: '#33404c', spandrel: '#4c5a66', litRatio: 0.24, coolMix: 0.6 }, 26, 14, ctx.night, 0.6);
    ctx.mats.push(fm);
    const step = detail === 2 ? 8 : detail === 1 ? 3 : 1;
    for (let i = 0; i < floors; i += step) {
      const h = 3.9 * step;
      const ang = (i / floors) * Math.PI * 0.55;
      const s = 1 - (i / floors) * 0.18;
      buildingBox(ctx, g, 26 * s, h, 26 * s, 0, 8 + i * 3.9, 0, fm, roofMaterial(ctx, 'metal'), ang);
    }
    roofProps(ctx, g, 22, 22, 8 + floors * 3.9, rnd, detail === 0);
  } else {
    const stone = facadeMat({ floors: 40, cols: 14, glass: '#5d7891', frame: '#b8ad98', spandrel: '#cfc4ac', litRatio: 0.3, coolMix: 0.35 }, 32, 140, ctx.night, 0.2);
    ctx.mats.push(stone);
    const sr = roofMaterial(ctx, 'concrete');
    buildingBox(ctx, g, 32, 120, 32, 0, 8, 0, stone, sr);
    buildingBox(ctx, g, 24, 48, 24, 0, 128, 0, stone, sr);
    buildingBox(ctx, g, 16, 30, 16, 0, 176, 0, stone, sr);
    const crown = plainMat('#d8cfb8', 0.5, 0.3, ctx.night, '#ffe6b0'); ctx.mats.push(crown);
    cyl(ctx, g, 0.2, 5, 32, 0, 206, 0, crown, 8);
    roofProps(ctx, g, 24, 24, 176, rnd, detail === 0);
  }
  return g;
}

function genericBuilding(ctx: Ctx, detail: number, o: {
  w: number; d: number; h: number; floors: number; glass?: string; frame?: string; wall?: string;
  gable?: boolean; balconies?: boolean; roof?: string; sign?: string; signColor?: string;
}): THREE.Object3D {
  const g = new THREE.Group();
  const fm = facadeMat({
    floors: o.floors, cols: Math.max(3, Math.round(o.w / 3.4)),
    glass: o.glass ?? '#7d9db5', frame: o.frame ?? '#4a4640', spandrel: o.wall ?? '#c8bfae', litRatio: o.glass ? 0.3 : 0.36, coolMix: o.glass ? 0.5 : 0.15,
  }, o.w, o.h, ctx.night, o.glass ? 0.4 : 0.1);
  ctx.mats.push(fm);
  if (o.gable) box(ctx, g, o.w, o.h, o.d, 0, 0, 0, fm);
  else buildingBox(ctx, g, o.w, o.h, o.d, 0, 0, 0, fm, roofMaterial(ctx, o.glass ? 'metal' : 'membrane'));
  if (o.gable) {
    const rm = plainMat(o.roof ?? '#7a4a3a', 0.85); ctx.mats.push(rm);
    pitchedRoof(ctx, g, o.w + 0.8, o.w * 0.32, o.d + 0.8, 0, o.h, 0, rm);
  } else {
    roofProps(ctx, g, o.w, o.d, o.h, mulberry(o.w * 31 + o.h), detail === 0);
  }
  if (o.balconies && detail < 2) {
    const bm = plainMat('#e6e9ec', 0.6, 0.2); ctx.mats.push(bm);
    const floors = Math.min(o.floors, detail === 0 ? o.floors : 6);
    const fh = o.h / o.floors;
    for (let f = 1; f < floors; f++) {
      box(ctx, g, o.w * 0.86, 0.22, 1.6, 0, f * fh, o.d / 2 + 0.8, bm);
    }
  }
  if (o.sign && detail < 2) {
    const sm = signMaterial(ctx, o.sign, o.signColor ?? '#2f6fed');
    box(ctx, g, Math.min(o.w * 0.62, o.sign.length * 2.6 + 4), 2.6, 0.35, 0, o.h - 4.2, o.d / 2 + 0.22, sm);
  }
  return g;
}

function buildTree(ctx: Ctx, pine: boolean, detail: number): THREE.Object3D {
  const g = new THREE.Group();
  const trunk = plainMat('#6b4c33', 0.95); ctx.mats.push(trunk);
  const leaf = plainMat(pine ? '#2f5d3a' : '#4c7a36', 0.9); ctx.mats.push(leaf);
  (leaf as THREE.MeshStandardMaterial).flatShading = true;
  cyl(ctx, g, 0.18, 0.35, pine ? 5 : 4, 0, 0, 0, trunk, 6);
  const seg = detail === 0 ? 10 : detail === 1 ? 7 : 5;
  if (pine) {
    for (let i = 0; i < 3; i++) {
      const cg = new THREE.ConeGeometry(3 - i * 0.7, 5.5, seg);
      ctx.geos.push(cg);
      const m = new THREE.Mesh(cg, leaf); m.position.y = 5 + i * 3; m.castShadow = true; g.add(m);
    }
  } else {
    const centers: Array<[number, number, number, number]> = [[0, 6.5, 0, 3.4], [1.8, 5.6, 0.8, 2.4], [-1.6, 5.9, -0.9, 2.5], [0.3, 8.4, -0.4, 2.5]];
    for (const [x, y, z, r] of centers.slice(0, detail === 2 ? 1 : 4)) {
      const sg = new THREE.IcosahedronGeometry(r, detail === 0 ? 1 : 0);
      ctx.geos.push(sg);
      const m = new THREE.Mesh(sg, leaf); m.position.set(x, y, z); m.castShadow = true; g.add(m);
    }
  }
  return g;
}

function buildVehicle(ctx: Ctx, bus: boolean): THREE.Object3D {
  const g = new THREE.Group();
  const paint = plainMat(bus ? '#2e7dd1' : '#b8323a', 0.28, 0.7); ctx.mats.push(paint);
  const glass = plainMat('#223644', 0.08, 0.6); ctx.mats.push(glass);
  const tire = plainMat('#16181a', 0.9); ctx.mats.push(tire);
  const light = plainMat('#fff6d8', 0.3, 0.1, ctx.night, '#fff2c0'); ctx.mats.push(light);
  const L = bus ? 11.5 : 4.6, W = bus ? 2.6 : 1.95, H = bus ? 2.9 : 1.35;
  box(ctx, g, W, H * 0.62, L, 0, 0.45, 0, paint);
  box(ctx, g, W * 0.92, H * 0.45, L * (bus ? 0.9 : 0.52), 0, 0.45 + H * 0.62, bus ? 0 : -0.2, glass);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const wg = new THREE.CylinderGeometry(0.36, 0.36, 0.26, 12);
    wg.rotateZ(Math.PI / 2); ctx.geos.push(wg);
    const w = new THREE.Mesh(wg, tire); w.position.set(sx * W * 0.5, 0.38, sz * L * 0.32); g.add(w);
  }
  box(ctx, g, W * 0.7, 0.18, 0.1, 0, 0.7, L / 2 + 0.02, light);
  return g;
}

/** Builds LOD0/1/2 for a procedural catalog asset id. */
export function buildProceduralAsset(assetId: string): BuiltAsset {
  const def = PROCEDURAL_ASSETS.find((a) => a.id === assetId);
  if (!def) throw new Error(`Unknown procedural asset ${assetId}`);
  const night: THREE.MeshStandardMaterial[] = [];
  const geos: THREE.BufferGeometry[] = [];
  const mats: THREE.Material[] = [];
  const ctx: Ctx = { night, geos, mats };
  const lods: THREE.Object3D[] = [];
  for (let detail = 0; detail < 3; detail++) {
    let g: THREE.Object3D;
    switch (assetId) {
      case 'pbr-sky-glass': g = tower(ctx, detail, 'glass'); break;
      case 'pbr-sky-twist': g = tower(ctx, detail, 'twist'); break;
      case 'pbr-sky-setback': g = tower(ctx, detail, 'setback'); break;
      case 'pbr-house-modern':
        g = genericBuilding(ctx, detail, { w: 13, d: 11, h: 6.5, floors: 2, glass: '#9cc4d8', wall: '#ece7dc', frame: '#3a3f45' }); break;
      case 'pbr-house-suburban':
        g = genericBuilding(ctx, detail, { w: 11, d: 10, h: 6, floors: 2, wall: '#c98f6f', gable: true, roof: '#6e3f34' }); break;
      case 'pbr-apartment-brick':
        g = genericBuilding(ctx, detail, { w: 22, d: 15, h: 22, floors: 6, wall: '#b5705a', balconies: true }); break;
      case 'pbr-apartment-terrace':
        g = genericBuilding(ctx, detail, { w: 25, d: 17, h: 28, floors: 8, wall: '#dcd6c8', glass: '#86a9bd', balconies: true }); break;
      case 'pbr-mall':
        g = genericBuilding(ctx, detail, { w: 68, d: 46, h: 14, floors: 3, wall: '#d9d2c4', glass: '#8fb6c9', sign: 'GALLERIA', signColor: '#b96a1b' });
        if (detail < 2) { const sky = plainMat('#9cc8dd', 0.1, 0.5); mats.push(sky); box(ctx, g, 40, 1.2, 12, 0, 14, 0, sky); }
        break;
      case 'pbr-office-campus':
        g = genericBuilding(ctx, detail, { w: 33, d: 23, h: 26, floors: 7, glass: '#7fb0cf', wall: '#5c6873', frame: '#2c343c' }); break;
      case 'pbr-factory': {
        g = genericBuilding(ctx, detail, { w: 44, d: 30, h: 12, floors: 2, wall: '#9aa1a6', frame: '#5a6065', roof: '#7b838a' });
        if (detail < 2) { const stack = plainMat('#a3543f', 0.85); mats.push(stack); cyl(ctx, g, 1.2, 1.8, 22, 14, 10, -8, stack, detail === 0 ? 14 : 8); cyl(ctx, g, 1, 1.5, 17, 19, 10, -8, stack, 8); }
        break;
      }
      case 'pbr-school':
        g = genericBuilding(ctx, detail, { w: 42, d: 28, h: 12, floors: 3, wall: '#d6b48c', frame: '#6a4a3a', sign: 'SCHOOL', signColor: '#3a7d5c' }); break;
      case 'pbr-hospital': {
        g = genericBuilding(ctx, detail, { w: 46, d: 34, h: 32, floors: 8, glass: '#8fc0d6', wall: '#eef1f3', frame: '#aeb8c0', sign: '+ HOSPITAL', signColor: '#c62828' });
        if (detail < 2) { const pad = plainMat('#3f4a52', 0.8); mats.push(pad); cyl(ctx, g, 6, 6, 0.4, 0, 32.9, 0, pad, 20); }
        break;
      }
      case 'pbr-police':
        g = genericBuilding(ctx, detail, { w: 29, d: 22, h: 16, floors: 4, wall: '#cfd6de', sign: 'POLICE', signColor: '#2456b8' }); break;
      case 'pbr-fire': {
        g = genericBuilding(ctx, detail, { w: 29, d: 22, h: 9, floors: 2, wall: '#c9c2b4', sign: 'FIRE & RESCUE', signColor: '#b71c1c' });
        if (detail < 2) { const door = plainMat('#b8322c', 0.6); mats.push(door); for (let i = -1; i <= 1; i++) box(ctx, g, 5, 5, 0.3, i * 7, 0, 11.2, door); }
        break;
      }
      case 'pbr-car-sedan': g = buildVehicle(ctx, false); break;
      case 'pbr-bus-city': g = buildVehicle(ctx, true); break;
      case 'pbr-tree-oak': g = buildTree(ctx, false, detail); break;
      case 'pbr-tree-pine': g = buildTree(ctx, true, detail); break;
      case 'pbr-plant-bed': {
        g = new THREE.Group();
        const soil = plainMat('#4a3a2a', 0.95); mats.push(soil);
        box(ctx, g, 6, 0.35, 4, 0, 0, 0, soil);
        const cols = ['#5d8a3c', '#c8547a', '#e0b84a', '#7a5cc8'];
        const n = detail === 0 ? 14 : detail === 1 ? 8 : 3;
        const rnd = mulberry(99);
        for (let i = 0; i < n; i++) {
          const m = plainMat(cols[i % cols.length], 0.9); mats.push(m);
          const sg = new THREE.IcosahedronGeometry(0.45 + rnd() * 0.3, 0); geos.push(sg);
          const b = new THREE.Mesh(sg, m); b.position.set((rnd() - 0.5) * 5.2, 0.6, (rnd() - 0.5) * 3.2); g.add(b);
        }
        break;
      }
      case 'pbr-streetlight-led': {
        g = new THREE.Group();
        const pole = plainMat('#5a6066', 0.4, 0.8); mats.push(pole);
        const lamp = plainMat('#fff3d0', 0.3, 0.1, night, '#ffe6ad'); mats.push(lamp);
        cyl(ctx, g, 0.09, 0.14, 8.6, 0, 0, 0, pole, detail === 0 ? 10 : 6);
        box(ctx, g, 0.18, 0.18, 2.2, 0, 8.5, 1.0, pole);
        box(ctx, g, 0.5, 0.16, 1.1, 0, 8.35, 1.9, lamp);
        break;
      }
      case 'pbr-traffic-signal': {
        g = new THREE.Group();
        const pole = plainMat('#3c4248', 0.5, 0.7); mats.push(pole);
        cyl(ctx, g, 0.08, 0.12, 5.4, 0, 0, 0, pole, 8);
        box(ctx, g, 0.5, 1.3, 0.35, 0, 4.2, 0, pole);
        const lights = ['#ff3b30', '#ffcc00', '#34c759'];
        lights.forEach((cl, i) => { const lm = plainMat(cl, 0.4, 0.1, night, cl); mats.push(lm); const s = new THREE.Mesh(new THREE.SphereGeometry(0.15, 8, 6), lm); geos.push(s.geometry); s.position.set(0, 5.25 - i * 0.4, 0.2); g.add(s); });
        break;
      }
      case 'pbr-bridge-arch': {
        g = new THREE.Group();
        const conc = plainMat('#c3c8cc', 0.85); mats.push(conc);
        const deck = plainMat('#4a4f55', 0.9); mats.push(deck);
        box(ctx, g, 60, 1.4, 13, 0, 12, 0, deck);
        const spans = detail === 2 ? 1 : 3;
        for (let i = 0; i < spans; i++) {
          const tg = new THREE.TorusGeometry(9, 1.1, detail === 0 ? 8 : 5, detail === 0 ? 20 : 10, Math.PI);
          ctx.geos.push(tg);
          const t = new THREE.Mesh(tg, conc); t.position.set(-20 + i * 20, 3.5, 0); t.castShadow = true; g.add(t);
        }
        for (const sx of [-1, 1]) box(ctx, g, 60, 1, 0.4, 0, 13.4, sx * 6.3, conc);
        break;
      }
      case 'pbr-park-fountain': {
        g = new THREE.Group();
        const grass = plainMat('#5f8f49', 0.95); mats.push(grass);
        const stone = plainMat('#d3cec2', 0.8); mats.push(stone);
        const water = plainMat('#4fa8c9', 0.08, 0.3); mats.push(water);
        box(ctx, g, 30, 0.3, 30, 0, 0, 0, grass);
        cyl(ctx, g, 5, 5.4, 1, 0, 0.3, 0, stone, detail === 0 ? 24 : 12);
        cyl(ctx, g, 4.5, 4.5, 0.2, 0, 1.25, 0, water, detail === 0 ? 24 : 12);
        cyl(ctx, g, 0.6, 1, 3.2, 0, 1.3, 0, stone, 10);
        break;
      }
      case 'pbr-monument-obelisk': {
        g = new THREE.Group();
        const granite = plainMat('#b9b2a6', 0.55, 0.1); mats.push(granite);
        box(ctx, g, 14, 0.6, 14, 0, 0, 0, granite);
        box(ctx, g, 8, 1.2, 8, 0, 0.6, 0, granite);
        cyl(ctx, g, 0.4, 1.6, 24, 0, 1.8, 0, granite, 4);
        break;
      }
      case 'pbr-airport-terminal': {
        g = genericBuilding(ctx, detail, { w: 88, d: 40, h: 16, floors: 3, glass: '#8fc4de', wall: '#dfe5ea', frame: '#5a6672', sign: 'INTERNATIONAL AIRPORT', signColor: '#1565c0' });
        const tw = plainMat('#e8edf1', 0.6); mats.push(tw);
        cyl(ctx, g, 3, 4.2, 24, 30, 0, -22, tw, detail === 0 ? 14 : 8);
        cyl(ctx, g, 5.5, 4, 4, 30, 24, -22, facadeMat({ floors: 1, cols: 12, glass: '#4a6b82', frame: '#dfe5ea', spandrel: '#dfe5ea' }, 30, 4, night), detail === 0 ? 14 : 8);
        box(ctx, g, 80, 0.15, 12, 0, 0, 34, plainMat('#3f464d', 0.95));
        break;
      }
      case 'pbr-rail-station': {
        g = genericBuilding(ctx, detail, { w: 62, d: 22, h: 14, floors: 3, wall: '#cbb597', frame: '#5c4636', sign: 'CENTRAL STATION', signColor: '#5d4037' });
        const arch = plainMat('#7f8c96', 0.4, 0.6); mats.push(arch);
        const barrel = new THREE.CylinderGeometry(9, 9, 58, detail === 0 ? 20 : 10, 1, true, 0, Math.PI);
        barrel.rotateZ(Math.PI / 2); barrel.rotateY(Math.PI / 2);
        geos.push(barrel);
        const bm = new THREE.Mesh(barrel, arch); bm.position.set(0, 12, -14); bm.castShadow = true; g.add(bm);
        break;
      }
      default:
        g = genericBuilding(ctx, detail, { w: def.footprint[0], d: def.footprint[1], h: def.height, floors: Math.max(1, Math.round(def.height / 3.6)) });
    }
    g.updateMatrixWorld(true);
    lods.push(g);
  }
  for (const l of lods) patchObjectMaterials(l, { snow: 0.9, wet: 0.5, macro: 0.25 });
  const countTris = (root: THREE.Object3D): number => {
    let n = 0;
    root.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) n += (m.geometry.index?.count ?? m.geometry.attributes.position?.count ?? 0) / 3; });
    return Math.round(n);
  };
  const lodTriangles = lods.map(countTris) as [number, number, number];
  const materialSet = new Set<THREE.Material>();
  let textureResolution = 0;
  lods[0].traverse((o) => {
    const mesh = o as THREE.Mesh; if (!mesh.isMesh) return;
    for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      materialSet.add(m);
      const std = m as THREE.MeshStandardMaterial;
      for (const tex of [std.map, std.normalMap, std.roughnessMap, std.metalnessMap, std.emissiveMap, std.aoMap]) {
        const img = tex?.image as { width?: number; height?: number } | undefined;
        if (img?.width && img.height) textureResolution = Math.max(textureResolution, img.width, img.height);
      }
    }
  });
  const bounds = new THREE.Box3().setFromObject(lods[0]).getSize(new THREE.Vector3());
  return {
    lods: lods as BuiltAsset['lods'],
    footprint: def.footprint,
    height: def.height,
    nightMaterials: night,
    stats: { triangles: lodTriangles[0], lodTriangles, textureResolution, dimensions: [bounds.x, bounds.y, bounds.z], materials: materialSet.size },
    dispose() {
      for (const gg of geos) gg.dispose();
      for (const mm of mats) mm.dispose();
    },
  };
}
