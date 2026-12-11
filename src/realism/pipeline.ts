import * as THREE from 'three';
import { PostPipeline } from './postPipeline';
import { SkyEnvironment, type SkySample } from './skyEnvironment';
import { materialFXUniforms, updateMaterialFXUniforms } from './materialFX';
import { resolveRealism, visualWeather, type RealismSettings, type ResolvedRealism } from './settings';
import type { WeatherState } from '../sim/world/weather';

export interface RealismHost {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  setRealismWater(sample: SkySample | null): void;
}

/** Coordinates physical sky/IBL, volumetric clouds, seasonal PBR surfaces, water and HDR post FX. */
export class RealismPipeline {
  readonly sky: SkyEnvironment;
  readonly post = new PostPipeline();
  settings: RealismSettings;
  resolved: ResolvedRealism;
  private lastSample: SkySample | null = null;

  constructor(private host: RealismHost, settings: RealismSettings) {
    this.sky = new SkyEnvironment(host.renderer);
    // Sky/clouds/stars live on layer 1 (beauty only; excluded from GTAO's layer-0 G-buffer).
    this.sky.group.traverse((o) => o.layers.set(1));
    host.scene.add(this.sky.group);
    this.settings = settings;
    this.resolved = resolveRealism(settings);
    this.configure(settings);
  }

  configure(s: RealismSettings): void {
    this.settings = s;
    this.resolved = resolveRealism(s);
    const r = this.resolved;
    this.sky.setVisible(r.sky);
    this.sky.setClouds(r.clouds, r.cloudSteps);
    this.post.configure(r);
    if (!r.enabled) {
      this.host.setRealismWater(null);
      updateMaterialFXUniforms({ enabled: false, snow01: 0, wet01: 0, macro01: 0 });
      this.host.scene.environment = null;
    }
  }

  update(
    weather: WeatherState,
    target: THREE.Vector3,
    sunColor: THREE.Color,
    dataMode: boolean,
    timeSec: number,
    dtSec: number,
    farRadius: number,
  ): SkySample | null {
    const r = this.resolved;
    if (!r.enabled) return null;
    const v = visualWeather(weather, this.settings);
    const skyOn = r.sky && !dataMode;
    this.sky.setVisible(skyOn);
    if (skyOn) {
      this.lastSample = this.sky.update(this.host.scene, this.host.camera, target, v, sunColor, false, timeSec, dtSec, farRadius);
      this.host.setRealismWater(r.water ? this.lastSample : null);
    } else {
      this.host.setRealismWater(null);
      if (dataMode) { this.host.scene.environment = null; this.host.scene.environmentIntensity = 1; }
    }
    updateMaterialFXUniforms({
      enabled: r.seasonal && !dataMode,
      snow01: v.snowCover01,
      wet01: v.wetness01,
      macro01: 0.7,
    });
    this.post.setMood(v.night01, dataMode);
    void materialFXUniforms;
    return skyOn ? this.lastSample : null;
  }

  get useComposer(): boolean {
    return this.resolved.enabled;
  }

  setSize(w: number, h: number, pr: number): void {
    this.post.setSize(w, h, pr);
  }

  onContextRestore(renderer: THREE.WebGLRenderer): void {
    this.post.invalidate();
    this.sky.onContextRestore(renderer);
  }

  dispose(): void {
    this.post.dispose();
    this.sky.dispose();
  }
}
