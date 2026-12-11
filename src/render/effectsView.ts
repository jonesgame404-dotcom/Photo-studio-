import * as THREE from 'three';
import { BUILDING_DEFS, type PresetConfig } from '../sim/config/catalog';
import { lerp } from '../sim/core/math';
import type { GameWorld } from '../sim/world/world';
import type { ProceduralTextures } from './textures';

interface Particle {
  alive: boolean;
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  age: number; life: number;
  size: number;
  r: number; g: number; b: number;
  kind: 0 | 1; // 0 smoke, 1 flame
}

const MAX_PARTICLES = 900;
const MAX_PRECIP = 4500;

export class EffectsRenderer {
  readonly group = new THREE.Group();
  private particles: Particle[] = [];
  private smokeGeo = new THREE.BufferGeometry();
  private flameGeo = new THREE.BufferGeometry();
  private smokePts: THREE.Points;
  private flamePts: THREE.Points;
  private precipGeo = new THREE.BufferGeometry();
  private precipRain: THREE.LineSegments;
  private precipSnow: THREE.Points;
  private precipPos: Float32Array;
  private precipVel: Float32Array;
  private precipCount = 0;
  private tornado: THREE.Mesh<THREE.ConeGeometry, THREE.MeshStandardMaterial>;
  private lightningLight = new THREE.PointLight('#dfeaff', 0, 900, 1);
  private spawnAcc = 0;
  private lastTick = -1;
  shakeAmplitude = 0;

  constructor(private tex: ProceduralTextures) {
    this.group.name = 'effects';
    for (let i = 0; i < MAX_PARTICLES; i++) {
      this.particles.push({ alive: false, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, age: 0, life: 1, size: 1, r: 1, g: 1, b: 1, kind: 0 });
    }
    const makePointsGeo = () => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(MAX_PARTICLES * 3), 3));
      g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(MAX_PARTICLES * 3), 3));
      g.setAttribute('aSize', new THREE.BufferAttribute(new Float32Array(MAX_PARTICLES), 1));
      g.setAttribute('aAlpha', new THREE.BufferAttribute(new Float32Array(MAX_PARTICLES), 1));
      g.setDrawRange(0, 0);
      return g;
    };
    this.smokeGeo = makePointsGeo();
    this.flameGeo = makePointsGeo();
    const pointMat = (map: THREE.Texture, additive: boolean) => new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
      uniforms: { uMap: { value: map }, uScale: { value: 400 } },
      vertexShader: /* glsl */ `
        attribute float aSize;
        attribute float aAlpha;
        varying vec3 vColor;
        varying float vAlpha;
        uniform float uScale;
        void main() {
          vColor = color;
          vAlpha = aAlpha;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = clamp(aSize * uScale / max(1.0, -mv.z), 1.0, 96.0);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        varying vec3 vColor;
        varying float vAlpha;
        void main() {
          vec4 t = texture2D(uMap, gl_PointCoord);
          gl_FragColor = vec4(vColor, t.a * vAlpha);
          if (gl_FragColor.a < 0.01) discard;
        }
      `,
      vertexColors: true,
    });
    this.smokePts = new THREE.Points(this.smokeGeo, pointMat(tex.smokePuff, false));
    this.flamePts = new THREE.Points(this.flameGeo, pointMat(tex.softDot, true));
    this.smokePts.frustumCulled = false;
    this.flamePts.frustumCulled = false;
    this.smokePts.renderOrder = 10;
    this.flamePts.renderOrder = 11;
    this.group.add(this.smokePts, this.flamePts);

    // Precipitation buffers in camera-local volume (world-space positions recycled around focus).
    this.precipPos = new Float32Array(MAX_PRECIP * 6);
    this.precipVel = new Float32Array(MAX_PRECIP * 3);
    for (let i = 0; i < MAX_PRECIP; i++) this.resetDrop(i, 0, 0, 0, true);
    this.precipGeo.setAttribute('position', new THREE.BufferAttribute(this.precipPos, 3));
    this.precipGeo.setDrawRange(0, 0);
    this.precipRain = new THREE.LineSegments(
      this.precipGeo,
      new THREE.LineBasicMaterial({ color: '#b8d4ea', transparent: true, opacity: 0.45, depthWrite: false }),
    );
    this.precipRain.frustumCulled = false;
    const snowGeo = new THREE.BufferGeometry();
    const snowPos = new Float32Array(MAX_PRECIP * 3);
    snowGeo.setAttribute('position', new THREE.BufferAttribute(snowPos, 3));
    snowGeo.setDrawRange(0, 0);
    this.precipSnow = new THREE.Points(
      snowGeo,
      new THREE.PointsMaterial({ color: '#f4f8fb', size: 0.9, map: tex.softDot, transparent: true, opacity: 0.85, depthWrite: false }),
    );
    this.precipSnow.frustumCulled = false;
    this.group.add(this.precipRain, this.precipSnow);

    this.tornado = new THREE.Mesh(
      new THREE.ConeGeometry(1, 1, 18, 6, true),
      new THREE.MeshStandardMaterial({ color: '#7b828c', transparent: true, opacity: 0.55, roughness: 1, side: THREE.DoubleSide, depthWrite: false }),
    );
    this.tornado.visible = false;
    this.group.add(this.tornado, this.lightningLight);
  }

  update(world: GameWorld, camera: THREE.PerspectiveCamera, focus: THREE.Vector3, preset: PresetConfig, dt: number, alpha: number, timeSec: number, simRunning: boolean): void {
    const stepDt = Math.min(0.1, Math.max(0, dt));
    const w = world.weather;
    const windSpeed = w.wind01 * 18;
    const lightning = w.kind === 'storm' ? Math.max(0, Math.sin(world.tick * 1.91 + Math.sin(world.tick * 0.43) * 5) - 0.94) * 16 : 0;
    const scale = preset.particleScale;

    // Emit from active fires & heavy emitters near camera.
    this.spawnAcc += stepDt * (simRunning ? 1 : 0.15);
    if (this.spawnAcc >= 0.05) {
      this.spawnAcc = 0;
      const windX = Math.sin(w.windDirRad) * windSpeed * 0.25;
      const windZ = Math.cos(w.windDirRad) * windSpeed * 0.25;
      let fires = 0;
      for (const b of world.buildings.buildings.values()) {
        const d2 = (b.x - focus.x) ** 2 + (b.z - focus.z) ** 2;
        if (d2 > 420 * 420) continue;
        const def = BUILDING_DEFS[b.defId];
        if (b.fire > 3 && fires < Math.round(10 * scale)) {
          fires++;
          const h = def ? def.height : 8;
          const n = Math.max(1, Math.round((b.fire / 35) * scale));
          for (let k = 0; k < n; k++) {
            const ox = (rand(b.id * 31 + world.tick + k) - 0.5) * Math.min(6, (def?.width ?? 10) * 0.5);
            const oz = (rand(b.id * 17 + world.tick + k * 7) - 0.5) * Math.min(6, (def?.depth ?? 10) * 0.5);
            this.spawn(1, b.x + ox, b.y + h * 0.35, b.z + oz, windX * 0.2, 4.5 + b.fire * 0.04, windZ * 0.2, 0.7 + rand(k + world.tick) * 0.5, 3.2 + b.fire * 0.03, 1, 0.55, 0.15);
            if (k % 2 === 0) this.spawn(0, b.x + ox, b.y + h * 0.55, b.z + oz, windX, 3.2, windZ, 3.5, 5 + b.fire * 0.05, 0.18, 0.17, 0.16);
          }
        } else if (def && (def.powerSource === 'coal' || def.powerSource === 'waste' || def.category === 'waste') && b.status === 'active' && b.id % 3 === world.tick % 3 && d2 < 300 * 300) {
          const nSmoke = Math.round(scale);
          if (nSmoke > 0) this.spawn(0, b.x + def.width * 0.3, b.y + def.height + 1, b.z - def.depth * 0.25, windX, 2.4, windZ, 5, 4.5, 0.62, 0.63, 0.65);
        }
      }
      // Tornado debris puffs.
      for (const d of world.disasters.active) {
        if (d.kind === 'tornado' && d.state === 'active') {
          const tx = lerp(d.prevX, d.x, alpha), tz = lerp(d.prevZ, d.z, alpha);
          for (let k = 0; k < Math.round(4 * scale); k++) {
            const a = rand(world.tick + k * 13) * Math.PI * 2;
            const r = d.radius * (0.3 + rand(k * 7 + world.tick) * 0.6);
            this.spawn(0, tx + Math.cos(a) * r, world.terrain.seaLevel + 2 + rand(k + 3) * 25, tz + Math.sin(a) * r, -Math.sin(a) * 9, 3, Math.cos(a) * 9, 1.4, 4.5, 0.42, 0.4, 0.37);
          }
        }
      }
    }

    let ns = 0, nf = 0;
    const sp = this.smokeGeo.getAttribute('position') as THREE.BufferAttribute;
    const sc = this.smokeGeo.getAttribute('color') as THREE.BufferAttribute;
    const ss = this.smokeGeo.getAttribute('aSize') as THREE.BufferAttribute;
    const sa = this.smokeGeo.getAttribute('aAlpha') as THREE.BufferAttribute;
    const fp = this.flameGeo.getAttribute('position') as THREE.BufferAttribute;
    const fc = this.flameGeo.getAttribute('color') as THREE.BufferAttribute;
    const fs = this.flameGeo.getAttribute('aSize') as THREE.BufferAttribute;
    const fa = this.flameGeo.getAttribute('aAlpha') as THREE.BufferAttribute;

    for (const p of this.particles) {
      if (!p.alive) continue;
      p.age += stepDt;
      if (p.age >= p.life) { p.alive = false; continue; }
      p.x += p.vx * stepDt; p.y += p.vy * stepDt; p.z += p.vz * stepDt;
      const t = p.age / p.life;
      if (p.kind === 0) {
        const grow = p.size * (0.6 + t * 1.1);
        sp.setXYZ(ns, p.x, p.y, p.z);
        sc.setXYZ(ns, p.r, p.g, p.b);
        ss.setX(ns, grow);
        sa.setX(ns, (1 - t) * Math.min(1, t * 8) * 0.55);
        ns++;
      } else {
        fp.setXYZ(nf, p.x, p.y, p.z);
        fc.setXYZ(nf, 1, 0.65 - t * 0.45, 0.18 - t * 0.15);
        fs.setX(nf, p.size * (1 - t * 0.55));
        fa.setX(nf, (1 - t) * 0.9);
        nf++;
      }
    }
    this.smokeGeo.setDrawRange(0, ns);
    this.flameGeo.setDrawRange(0, nf);
    for (const g of [this.smokeGeo, this.flameGeo]) {
      (g.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
      (g.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
      (g.getAttribute('aSize') as THREE.BufferAttribute).needsUpdate = true;
      (g.getAttribute('aAlpha') as THREE.BufferAttribute).needsUpdate = true;
    }

    // Tornado funnel + quake shake + thunder flash.
    const tor = world.disasters.active.find((d) => d.kind === 'tornado' && d.state === 'active');
    if (tor) {
      const tx = lerp(tor.prevX, tor.x, alpha), tz = lerp(tor.prevZ, tor.z, alpha);
      const gy = Math.max(world.terrain.seaLevel, world.weather.night01 >= 0 ? sampleGroundApprox(world, tx, tz) : 0);
      const fh = 75 + tor.intensity * 45;
      this.tornado.visible = true;
      this.tornado.position.set(tx, gy + fh / 2, tz);
      this.tornado.scale.set(tor.radius * 1.6, fh, tor.radius * 1.6);
      this.tornado.rotation.y = timeSec * 4;
    } else {
      this.tornado.visible = false;
    }

    let quake = 0;
    for (const d of world.disasters.active) {
      if (d.kind === 'earthquake' && d.state === 'active') {
        const dist = Math.hypot(focus.x - d.x, focus.z - d.z);
        quake = Math.max(quake, d.intensity * Math.max(0, 1 - dist / (d.radius * 3.5)) * 1.4);
      }
    }
    this.shakeAmplitude = quake;
    if (lightning > 0.01) {
      this.lightningLight.position.set(focus.x + 60, 120, focus.z - 40);
      this.lightningLight.intensity = lightning * 140;
    } else if (this.lightningLight.intensity > 0) {
      this.lightningLight.intensity = Math.max(0, this.lightningLight.intensity - stepDt * 400);
    }

    // Precipitation around focus (snow below 0.5C, rain otherwise).
    const isSnow = w.temperatureC <= 0.5;
    const amount = Math.round(MAX_PRECIP * Math.min(1, w.precipitation01) * Math.min(1, scale));
    this.precipRain.visible = !isSnow && amount > 0;
    this.precipSnow.visible = isSnow && amount > 0;
    const range = Math.min(220, Math.max(90, camera.position.y * 0.8));
    if (amount > 0) {
      if (amount !== this.precipCount) {
        for (let i = this.precipCount; i < amount; i++) this.resetDrop(i, focus.x, focus.z, range, true);
        this.precipCount = amount;
      }
      const snowArr = this.precipSnow.geometry.getAttribute('position') as THREE.BufferAttribute;
      const wx = Math.sin(w.windDirRad) * windSpeed * 0.4;
      const wz = Math.cos(w.windDirRad) * windSpeed * 0.4;
      for (let i = 0; i < amount; i++) {
        const i6 = i * 6;
        const fall = isSnow ? 5.5 : 48;
        const sway = isSnow ? Math.sin(timeSec * 2 + i) * 0.8 : 0;
        let x = this.precipPos[i6] + (wx + sway) * stepDt;
        let y = this.precipPos[i6 + 1] - fall * stepDt;
        let z = this.precipPos[i6 + 2] + wz * stepDt;
        if (y < focus.y - 20 || Math.abs(x - focus.x) > range || Math.abs(z - focus.z) > range) {
          this.resetDrop(i, focus.x, focus.z, range, false);
          x = this.precipPos[i6]; y = this.precipPos[i6 + 1]; z = this.precipPos[i6 + 2];
        } else {
          this.precipPos[i6] = x; this.precipPos[i6 + 1] = y; this.precipPos[i6 + 2] = z;
          this.precipPos[i6 + 3] = x - wx * 0.03;
          this.precipPos[i6 + 4] = y + (isSnow ? 0.05 : 1.8);
          this.precipPos[i6 + 5] = z - wz * 0.03;
        }
        if (isSnow) snowArr.setXYZ(i, x, y, z);
      }
      if (isSnow) {
        snowArr.needsUpdate = true;
        this.precipSnow.geometry.setDrawRange(0, amount);
      } else {
        (this.precipGeo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
        this.precipGeo.setDrawRange(0, amount * 2);
      }
    } else {
      this.precipCount = 0;
    }
    this.lastTick = world.tick;
  }

  private resetDrop(i: number, fx: number, fz: number, range: number, initial: boolean): void {
    const r1 = rand(i * 3 + 1), r2 = rand(i * 3 + 2), r3 = rand(i * 3 + 3);
    const x = fx + (r1 - 0.5) * range * 2;
    const y = (initial ? r2 : 0.8 + r2 * 0.2) * 110 + 5;
    const z = fz + (r3 - 0.5) * range * 2;
    const i6 = i * 6;
    this.precipPos[i6] = x; this.precipPos[i6 + 1] = y; this.precipPos[i6 + 2] = z;
    this.precipPos[i6 + 3] = x; this.precipPos[i6 + 4] = y + 1.8; this.precipPos[i6 + 5] = z;
    this.precipVel[i * 3] = 0;
  }

  private spawn(kind: 0 | 1, x: number, y: number, z: number, vx: number, vy: number, vz: number, life: number, size: number, r: number, g: number, b: number): void {
    const p = this.particles.find((q) => !q.alive);
    if (!p) return;
    p.alive = true; p.kind = kind;
    p.x = x; p.y = y; p.z = z;
    p.vx = vx; p.vy = vy; p.vz = vz;
    p.age = 0; p.life = life; p.size = size;
    p.r = r; p.g = g; p.b = b;
  }

  dispose(): void {
    this.smokeGeo.dispose(); this.flameGeo.dispose(); this.precipGeo.dispose();
    this.precipSnow.geometry.dispose();
    (this.smokePts.material as THREE.Material).dispose();
    (this.flamePts.material as THREE.Material).dispose();
    (this.precipRain.material as THREE.Material).dispose();
    (this.precipSnow.material as THREE.Material).dispose();
    this.tornado.geometry.dispose(); this.tornado.material.dispose();
    this.group.clear();
  }
}

function rand(n: number): number {
  const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

function sampleGroundApprox(world: GameWorld, x: number, z: number): number {
  const cx = Math.floor((x + 576) / 4), cz = Math.floor((z + 576) / 4);
  if (cx < 0 || cz < 0 || cx >= 288 || cz >= 288) return world.terrain.seaLevel;
  return world.terrain.height[cz * 288 + cx];
}
