import * as THREE from 'three';
import { patchStandardMaterial } from '../realism/materialFX';
import type { SkySample } from '../realism/skyEnvironment';
import {
  CELL_SIZE,
  CHUNK_CELLS,
  CHUNK_SIZE,
  MAP_CELLS,
  MAP_CHUNKS,
  ZONE,
  type OverlayId,
} from '../sim/core/types';
import { OVERLAY_DEFS, ZONE_DEFS } from '../sim/config/catalog';
import {
  cellIndex,
  chunkCoords,
  drainTerrainDirty,
  effectiveWaterSurfaceAt,
  type TerrainState,
} from '../sim/world/terrain';
import { clamp01 } from '../sim/core/math';
import type { GameWorld } from '../sim/world/world';
import type { ProceduralTextures } from './textures';

interface ChunkEntry {
  index: number;
  terrain: THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
  water: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
  zones: THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
  centerX: number;
  centerZ: number;
}

const GRASS = new THREE.Color('#6f9c56');
const GRASS_DRY = new THREE.Color('#8ca867');
const SOIL = new THREE.Color('#8b6f4f');
const ROCK = new THREE.Color('#8d8d88');
const SAND = new THREE.Color('#d8c797');
const SNOW = new THREE.Color('#e8eef2');
const LOCK_TINT = new THREE.Color('#6b7480');
const TMP = new THREE.Color();
const C2 = new THREE.Color();

export class TerrainChunkRenderer {
  readonly group = new THREE.Group();
  private chunks: ChunkEntry[] = [];
  private groundMat: THREE.MeshStandardMaterial;
  private waterMat: THREE.ShaderMaterial;
  private realismWater = false;
  visualNight: number | null = null;
  private zoneMat: THREE.MeshBasicMaterial;
  private lastOverlay: OverlayId | 'init' = 'init';
  private lastSnow = -1;
  private lastZoneVersion = -1;
  private forceZones = true;
  private dataNight = -1;
  private overlayRefreshTick = -1;
  private overlayCursor = 0;
  setDataModeNight(v: number): void { this.dataNight = v; }
  triangles = 0;

  constructor(private tex: ProceduralTextures) {
    this.group.name = 'terrain-chunks';
    tex.groundDetail.repeat.set(1, 1);
    this.groundMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: tex.groundDetail,
      roughness: 0.95,
      metalness: 0,
    });

    this.waterMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: {
        uTime: { value: 0 },
        uNormal: { value: tex.waterNormal },
        uFlood: { value: 0 },
        uSea: { value: 0 },
        uShallow: { value: new THREE.Color('#4fb3c9') },
        uDeep: { value: new THREE.Color('#1c5278') },
        uNight: { value: 0 },
        uRain: { value: 0 },
        uHighQuality: { value: 1 },
        uFogColor: { value: new THREE.Color('#b9d3e6') },
        uFogDensity: { value: 0.0008 },
        uRSunDir: { value: new THREE.Vector3(0.45, 0.75, 0.35) },
        uRSunColor: { value: new THREE.Color('#fff4e0') },
        uRZenith: { value: new THREE.Color('#2f6fc0') },
        uRHorizon: { value: new THREE.Color('#bcd8ef') },
      },
      vertexShader: /* glsl */ `
        attribute float aBaseSurf;
        attribute float aGroundH;
        uniform float uTime;
        uniform float uFlood;
        uniform float uSea;
        varying float vDepth;
        varying vec3 vWorld;
        varying vec2 vUv;
        void main() {
          vec3 p = position;
          float surf = max(aBaseSurf, uSea - 0.02) + uFlood;
          vDepth = surf - aGroundH;
          float wave = sin(p.x * 0.11 + uTime * 1.4) * cos(p.z * 0.09 + uTime * 1.1) * 0.06;
          p.y = surf + wave;
          vWorld = p;
          vUv = p.xz * 0.018;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uNormal;
        uniform float uTime;
        uniform vec3 uShallow;
        uniform vec3 uDeep;
        uniform float uNight;
        uniform float uRain;
        uniform float uHighQuality;
        uniform vec3 uFogColor;
        uniform float uFogDensity;
        uniform vec3 uRSunDir;
        uniform vec3 uRSunColor;
        uniform vec3 uRZenith;
        uniform vec3 uRHorizon;
        varying float vDepth;
        varying vec3 vWorld;
        varying vec2 vUv;
        void main() {
          if (vDepth < -0.12) discard;
          float d = max(vDepth, 0.0);
          vec3 n1 = texture2D(uNormal, vUv + vec2(uTime * 0.018, uTime * 0.011)).xyz * 2.0 - 1.0;
          vec3 n2 = texture2D(uNormal, vUv * 1.9 - vec2(uTime * 0.013, -uTime * 0.016)).xyz * 2.0 - 1.0;
          vec3 nrm = normalize(vec3((n1.xy + n2.xy) * (0.35 + uRain * 0.25), 1.0)).xzy;
          vec3 viewDir = normalize(cameraPosition - vWorld);
          float fres = pow(1.0 - max(dot(nrm, viewDir), 0.0), 3.0);
          vec3 col = mix(uShallow, uDeep, clamp(d / 9.0, 0.0, 1.0));
          #ifdef CBP_REALISM_WATER
            // Physically based water: Schlick Fresnel (F0=0.02), analytic sky reflection,
            // GGX sun glints and depth absorption, driven by the physical sky environment.
            vec3 refl = reflect(-viewDir, nrm);
            vec3 skyRefl = mix(uRHorizon, uRZenith, pow(clamp(refl.y, 0.0, 1.0), 0.55));
            float fresR = 0.02 + 0.98 * pow(1.0 - max(dot(nrm, viewDir), 0.0), 5.0);
            vec3 hv = normalize(uRSunDir + viewDir);
            float ndh = max(dot(nrm, hv), 0.0);
            float rough = 0.07 + uRain * 0.07;
            float a2 = rough * rough;
            float denom = ndh * ndh * (a2 - 1.0) + 1.0;
            float ggx = a2 / (3.14159 * denom * denom);
            float specR = min(ggx, 8.0) * max(dot(nrm, uRSunDir), 0.0) * (1.0 - uNight * 0.85);
            col = col * (1.0 - fresR * 0.7) + skyRefl * fresR * (1.0 - uNight * 0.35);
            col += uRSunColor * specR * 0.5;
            col += uRSunColor * pow(max(dot(reflect(-uRSunDir, nrm), viewDir), 0.0), 260.0) * 0.7 * (1.0 - uNight * 0.8);
          #else
            vec3 sunDir = normalize(vec3(0.45, 0.75, 0.35));
            float spec = pow(max(dot(reflect(-sunDir, nrm), viewDir), 0.0), uHighQuality > 0.5 ? 90.0 : 32.0) * (1.0 - uNight * 0.7);
            col += fres * vec3(0.20, 0.28, 0.34) + spec * vec3(0.9, 0.95, 1.0);
          #endif
          float foam = (1.0 - smoothstep(0.05, 0.75, d)) * (0.55 + 0.25 * sin(uTime * 2.5 + vWorld.x * 0.7 + vWorld.z * 0.5));
          col = mix(col, vec3(0.88, 0.95, 0.96), clamp(foam, 0.0, 0.75));
          col *= (1.0 - uNight * 0.55);
          float alpha = clamp(0.52 + d * 0.055 + fres * 0.2, 0.45, 0.9);
          float dist = length(cameraPosition - vWorld);
          float fogF = 1.0 - exp(-uFogDensity * uFogDensity * dist * dist);
          col = mix(col, uFogColor, clamp(fogF, 0.0, 0.9));
          gl_FragColor = vec4(col, alpha);
        }
      `,
    });

    this.zoneMat = new THREE.MeshBasicMaterial({
      map: tex.zoneHatch,
      vertexColors: true,
      transparent: true,
      opacity: 0.78,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    for (let i = 0; i < MAP_CHUNKS * MAP_CHUNKS; i++) {
      const { kx, kz } = chunkCoords(i);
      const centerX = -((MAP_CHUNKS * CHUNK_SIZE) / 2) + kx * CHUNK_SIZE + CHUNK_SIZE / 2;
      const centerZ = -((MAP_CHUNKS * CHUNK_SIZE) / 2) + kz * CHUNK_SIZE + CHUNK_SIZE / 2;
      const terrain = new THREE.Mesh(new THREE.BufferGeometry(), this.groundMat);
      terrain.receiveShadow = true;
      terrain.frustumCulled = true;
      terrain.userData.chunkIndex = i;
      const water = new THREE.Mesh(new THREE.BufferGeometry(), this.waterMat);
      water.renderOrder = 2;
      water.layers.set(1);
      water.userData.chunkIndex = i;
      const zones = new THREE.Mesh(new THREE.BufferGeometry(), this.zoneMat);
      zones.layers.set(1);
      zones.renderOrder = 3;
      zones.visible = false;
      this.group.add(terrain, water, zones);
      this.chunks.push({ index: i, terrain, water, zones, centerX, centerZ });
    }
  }

  markAllDirty(): void {
    this.lastOverlay = 'init';
    this.lastZoneVersion = -1;
    this.forceZones = true;
  }

  markAllWaterDirty(): void {
    for (const c of this.chunks) this.waterDirty.add(c.index);
  }

  private waterDirty = new Set<number>();

  update(world: GameWorld, timeSec: number, showZones: boolean): void {
    const t = world.terrain;
    const dirty = drainTerrainDirty(t);
    const overlayChanged = world.activeOverlay !== this.lastOverlay;
    const snowChanged = Math.abs(world.weather.snowCover01 - this.lastSnow) > 0.12;
    const zoneDirty = world.zones.drainDirtyRange();

    let rebuildSet: Set<number> | null = null;
    if (overlayChanged || snowChanged) {
      rebuildSet = new Set(this.chunks.map((c) => c.index));
      this.lastOverlay = world.activeOverlay;
      this.lastSnow = world.weather.snowCover01;
    } else if (dirty.chunks.length) {
      rebuildSet = new Set(dirty.chunks);
    }

    // Dynamic overlays (land value, traffic, services...) evolve without terrain edits.
    // Refresh the whole map in small round-robin batches (no 81-chunk frame spike).
    if (!rebuildSet && world.activeOverlay !== 'none' && world.tick !== this.overlayRefreshTick
      && (this.overlayRefreshTick < 0 || world.tick - this.overlayRefreshTick >= 20 || world.tick < this.overlayRefreshTick)) {
      this.overlayRefreshTick = world.tick;
      rebuildSet = new Set<number>();
      const batch = Math.min(9, this.chunks.length);
      for (let k = 0; k < batch; k++) rebuildSet.add((this.overlayCursor + k) % Math.max(1, this.chunks.length));
      this.overlayCursor = (this.overlayCursor + batch) % Math.max(1, this.chunks.length);
    }

    if (rebuildSet) {
      for (const idx of rebuildSet) {
        const c = this.chunks[idx];
        if (!c) continue;
        this.buildTerrainChunk(c, world);
        this.buildWaterChunk(c, t);
        this.forceZones = true;
      }
      // Refresh terrain bounds for raycasting & frustum culling.
      for (const c of this.chunks) {
        if (c.terrain.geometry.index && !c.terrain.geometry.boundingSphere) c.terrain.geometry.computeBoundingSphere();
      }
    }

    if (zoneDirty && Math.abs(zoneDirty.version - this.lastZoneVersion) >= 1) {
      this.lastZoneVersion = zoneDirty.version;
      this.forceZones = true;
    }
    if (this.forceZones) {
      const zoningView = showZones || world.activeOverlay === 'zoning';
      for (const c of this.chunks) this.buildZoneChunk(c, world, zoningView);
      this.forceZones = false;
    }

    for (const idx of this.waterDirty) {
      const c = this.chunks[idx];
      if (c) this.buildWaterChunk(c, t);
    }
    this.waterDirty.clear();
    const u = this.waterMat.uniforms;
    u.uTime.value = timeSec;
    u.uFlood.value = t.floodOffset;
    u.uSea.value = t.seaLevel;
    u.uNight.value = this.dataNight >= 0 ? this.dataNight : (this.visualNight ?? world.weather.night01);
    this.dataNight = -1;
    u.uRain.value = world.weather.precipitation01;
  }

  enableRealismPBR(): void {
    patchStandardMaterial(this.groundMat, { snow: 1, wet: 0.55, macro: 0.85 });
    this.groundMat.envMapIntensity = 0.6;
  }

  setRealismWater(s: SkySample | null): void {
    const on = !!s;
    if (on !== this.realismWater) {
      this.realismWater = on;
      if (on) this.waterMat.defines.CBP_REALISM_WATER = '';
      else delete this.waterMat.defines.CBP_REALISM_WATER;
      this.waterMat.needsUpdate = true;
    }
    if (s) {
      const u = this.waterMat.uniforms;
      u.uRSunDir.value.copy(s.sunDir);
      u.uRSunColor.value.copy(s.sunColor);
      u.uRZenith.value.copy(s.zenith);
      u.uRHorizon.value.copy(s.horizon);
    }
  }

  setEnvironment(fogColor: THREE.Color, fogDensity: number, highQuality: boolean): void {
    this.waterMat.uniforms.uFogColor.value.copy(fogColor);
    this.waterMat.uniforms.uFogDensity.value = fogDensity;
    this.waterMat.uniforms.uHighQuality.value = highQuality ? 1 : 0;
  }

  private heightAt(t: TerrainState, cx: number, cz: number): number {
    const x = cx < 0 ? 0 : cx >= MAP_CELLS ? MAP_CELLS - 1 : cx;
    const z = cz < 0 ? 0 : cz >= MAP_CELLS ? MAP_CELLS - 1 : cz;
    return t.height[cellIndex(x, z)];
  }

  private buildTerrainChunk(c: ChunkEntry, world: GameWorld): void {
    const t = world.terrain;
    const { kx, kz } = chunkCoords(c.index);
    const x0 = kx * CHUNK_CELLS;
    const z0 = kz * CHUNK_CELLS;
    const n = CHUNK_CELLS + 1;
    const half = (MAP_CELLS * CELL_SIZE) / 2;
    const unlocked = t.unlocked[c.index] === 1;
    const overlay = world.activeOverlay;
    const ovDef = overlay !== 'none' ? OVERLAY_DEFS[overlay] : null;
    const ovLow = ovDef ? new THREE.Color(ovDef.colors[0]) : null;
    const ovMid = ovDef ? new THREE.Color(ovDef.colors[1]) : null;
    const ovHigh = ovDef ? new THREE.Color(ovDef.colors[2]) : null;

    let geo = c.terrain.geometry;
    if (!geo.getAttribute('position')) {
      geo.dispose();
      geo = new THREE.BufferGeometry();
      const pos = new Float32Array(n * n * 3);
      const col = new Float32Array(n * n * 3);
      const uv = new Float32Array(n * n * 2);
      const idx: number[] = [];
      for (let z = 0; z < n; z++) {
        for (let x = 0; x < n; x++) {
          const vi = z * n + x;
          uv[vi * 2] = (x0 + x) / 8;
          uv[vi * 2 + 1] = (z0 + z) / 8;
          if (x < CHUNK_CELLS && z < CHUNK_CELLS) {
            const a = vi;
            const b = vi + 1;
            const d = vi + n;
            const e = vi + n + 1;
            idx.push(a, d, b, b, d, e);
          }
        }
      }
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
      geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      geo.setIndex(idx);
      c.terrain.geometry = geo;
    }

    const pos = geo.getAttribute('position') as THREE.BufferAttribute;
    const col = geo.getAttribute('color') as THREE.BufferAttribute;
    const snow = world.weather.snowCover01;
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        const cx = x0 + x;
        const cz = z0 + z;
        const wx = -half + cx * CELL_SIZE;
        const wz = -half + cz * CELL_SIZE;
        const h = this.heightAt(t, cx, cz);
        const vi = z * n + x;
        pos.setXYZ(vi, wx, h, wz);

        const ci = cellIndex(Math.min(MAP_CELLS - 1, cx), Math.min(MAP_CELLS - 1, cz));
        const surf = t.surface[ci];
        if (surf === 1) TMP.copy(SOIL);
        else if (surf === 2) TMP.copy(ROCK);
        else if (surf === 3) TMP.copy(SAND);
        else {
          const v = Math.sin(cx * 0.31 + t.seed) * Math.cos(cz * 0.27) * 0.5 + 0.5;
          TMP.copy(GRASS).lerp(GRASS_DRY, v * 0.45);
        }
        const hx = this.heightAt(t, cx + 1, cz) - this.heightAt(t, cx - 1, cz);
        const hz = this.heightAt(t, cx, cz + 1) - this.heightAt(t, cx, cz - 1);
        const slope = Math.hypot(hx, hz) / (CELL_SIZE * 2);
        if (slope > 0.38 && surf === 0) TMP.lerp(ROCK, clamp01((slope - 0.38) * 1.3));
        if (h > 28 && surf === 0) TMP.lerp(ROCK, clamp01((h - 28) / 18));
        if (h < t.seaLevel + 1.1 && surf === 0) TMP.lerp(SAND, clamp01((t.seaLevel + 1.1 - h) * 0.7));
        if (snow > 0.02 && slope < 0.65) TMP.lerp(SNOW, snow * (1 - slope) * 0.9);

        if (!unlocked) TMP.lerp(LOCK_TINT, 0.58).multiplyScalar(0.82);
        if (ovDef && ovLow && ovMid && ovHigh && unlocked) {
          const v = clamp01(world.overlaySample(overlay, ci));
          C2.copy(v < 0.5 ? ovLow : ovMid).lerp(v < 0.5 ? ovMid : ovHigh, v < 0.5 ? v * 2 : (v - 0.5) * 2);
          TMP.lerp(C2, overlay === 'zoning' ? (world.zones.zone[ci] !== ZONE.NONE || world.zones.districtOf[ci] > 0 ? 0.65 : 0.08) : 0.82);
        }
        col.setXYZ(vi, TMP.r, TMP.g, TMP.b);
      }
    }
    pos.needsUpdate = true;
    col.needsUpdate = true;
    geo.computeVertexNormals();
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
  }

  private buildWaterChunk(c: ChunkEntry, t: TerrainState): void {
    const { kx, kz } = chunkCoords(c.index);
    const x0 = kx * CHUNK_CELLS;
    const z0 = kz * CHUNK_CELLS;
    const half = (MAP_CELLS * CELL_SIZE) / 2;
    const pos: number[] = [];
    const surf: number[] = [];
    const ground: number[] = [];
    const idx: number[] = [];
    const step = 2; // 8m water grid (fragment depth test trims shoreline)
    const n = CHUNK_CELLS / step + 1;
    for (let z = 0; z < n; z++) {
      for (let x = 0; x < n; x++) {
        const cx = Math.min(MAP_CELLS - 1, x0 + x * step);
        const cz = Math.min(MAP_CELLS - 1, z0 + z * step);
        const ci = cellIndex(cx, cz);
        const wx = -half + (x0 + x * step) * CELL_SIZE;
        const wz = -half + (z0 + z * step) * CELL_SIZE;
        const ws = effectiveWaterSurfaceAt(t, ci);
        const base = ws > -100 ? ws : t.seaLevel;
        pos.push(wx, base, wz);
        surf.push(base);
        ground.push(t.height[ci]);
        const vi = z * n + x;
        if (x < n - 1 && z < n - 1) idx.push(vi, vi + n, vi + 1, vi + 1, vi + n, vi + n + 1);
      }
    }
    c.water.geometry.dispose();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('aBaseSurf', new THREE.Float32BufferAttribute(surf, 1));
    g.setAttribute('aGroundH', new THREE.Float32BufferAttribute(ground, 1));
    g.setIndex(idx);
    g.computeBoundingSphere();
    c.water.geometry = g;
  }

  private buildZoneChunk(c: ChunkEntry, world: GameWorld, visible: boolean): void {
    c.zones.visible = visible;
    if (!visible) return;
    const t = world.terrain;
    if (!t.unlocked[c.index]) return;
    const { kx, kz } = chunkCoords(c.index);
    const x0 = kx * CHUNK_CELLS;
    const z0 = kz * CHUNK_CELLS;
    const half = (MAP_CELLS * CELL_SIZE) / 2;
    const pos: number[] = [];
    const col: number[] = [];
    const uv: number[] = [];
    const idx: number[] = [];
    let v = 0;
    for (let dz = 0; dz < CHUNK_CELLS; dz++) {
      for (let dx = 0; dx < CHUNK_CELLS; dx++) {
        const cx = x0 + dx;
        const cz = z0 + dz;
        const ci = cellIndex(cx, cz);
        const zt = world.zones.zone[ci];
        const distId = world.zones.districtOf[ci];
        if (zt === ZONE.NONE && !distId) continue;
        const wx = -half + cx * CELL_SIZE;
        const wz = -half + cz * CELL_SIZE;
        if (zt !== ZONE.NONE) TMP.set(ZONE_DEFS[zt]?.color ?? '#ffffff');
        else TMP.set(world.zones.districts.get(distId)?.color ?? '#ffffff').multiplyScalar(0.75);
        const h00 = this.heightAt(t, cx, cz) + 0.12;
        const h10 = this.heightAt(t, cx + 1, cz) + 0.12;
        const h01 = this.heightAt(t, cx, cz + 1) + 0.12;
        const h11 = this.heightAt(t, cx + 1, cz + 1) + 0.12;
        pos.push(wx, h00, wz, wx + CELL_SIZE, h10, wz, wx, h01, wz + CELL_SIZE, wx + CELL_SIZE, h11, wz + CELL_SIZE);
        uv.push(0, 0, 1, 0, 0, 1, 1, 1);
        for (let k = 0; k < 4; k++) col.push(TMP.r, TMP.g, TMP.b);
        idx.push(v, v + 2, v + 1, v + 1, v + 2, v + 3);
        v += 4;
      }
    }
    c.zones.geometry.dispose();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(idx);
    g.computeBoundingSphere();
    c.zones.geometry = g;
  }

  /** CPU raycast against chunk meshes for accurate terrain picking. */
  raycast(raycaster: THREE.Raycaster): THREE.Intersection | null {
    const meshes = this.chunks.filter((c) => c.terrain.geometry.getAttribute('position')).map((c) => c.terrain);
    const hits = raycaster.intersectObjects(meshes, false);
    return hits[0] ?? null;
  }

  dispose(): void {
    for (const c of this.chunks) {
      c.terrain.geometry.dispose();
      c.water.geometry.dispose();
      c.zones.geometry.dispose();
    }
    this.groundMat.dispose();
    this.waterMat.dispose();
    this.zoneMat.dispose();
    this.group.clear();
  }
}
