import * as THREE from 'three';
import { GRAPHICS_PRESETS, type PresetConfig } from '../sim/config/catalog';
import type { GraphicsPreset } from '../sim/core/types';
import { getBuildingObb } from '../sim/buildings/manager';
import { pointInObb } from '../sim/core/math';
import { clamp } from '../sim/core/math';
import { nearestRoadEdge, type RoadEdge } from '../sim/roads/graph';
import { sampleHeight, worldToCellX, worldToCellZ } from '../sim/world/terrain';
import type { GameWorld } from '../sim/world/world';
import { BuildingRenderer } from './buildingsView';
import { EffectsRenderer } from './effectsView';
import { InfraRenderer } from './infraView';
import { PreviewRenderer, type BrushCursor, type GhostState, type SelectionState } from './previewView';
import { RoadRenderer } from './roadsView';
import { TerrainChunkRenderer } from './terrainChunks';
import { createProceduralTextures, disposeTextures, type ProceduralTextures } from './textures';
import { VehicleRenderer } from './vehiclesView';
import { VegetationRenderer } from './vegetationView';
import { RealismPipeline } from '../realism/pipeline';
import { normalizeRealism, visualWeather, type RealismSettings, type VisualWeather } from '../realism/settings';
import { AssetLibrary } from '../assets3d/library';
import { CustomModelView } from '../realism/customModelView';
import { WebGL2OcclusionCuller } from '../realism/occlusion';
import { GoogleTilesBackdrop } from '../tiles/googleEnvironment';

export interface FrameInteraction {
  ghost: GhostState;
  brush: BrushCursor | null;
  selection: SelectionState;
  showZones: boolean;
  showGrid: boolean;
  undergroundXray: boolean;
  cinematic: boolean;
}

export interface RenderStats {
  /** Monotonic count of presented renderer.render calls. */
  frame: number;
  fps: number;
  frameMs: number;
  p95Ms: number;
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
  vehicles: number;
  pedestrians: number;
  buildingsNear: number;
  buildingsFar: number;
  pixelRatio: number;
  autoScale: number;
  realismTier: string;
  postPasses: number;
  customModels: number;
  instancedModels: number;
  occludedModels: number;
  contextLost: boolean;
  webgl2: boolean;
  rendererName: string;
}

export interface PickResult {
  kind: 'ground' | 'building' | 'road' | 'node';
  x: number;
  y: number;
  z: number;
  id: number;
  edge?: RoadEdge;
}

export interface CityRendererOptions {
  preset?: GraphicsPreset;
  autoQuality?: boolean;
  onContextLost?: () => void;
  onContextRestored?: () => void;
  onAutoScale?: (scale: number) => void;
}

const DAY_SKY = new THREE.Color('#9ec5e2');
const DUSK_SKY = new THREE.Color('#c98d78');
const NIGHT_SKY = new THREE.Color('#0b1324');
const STORM_SKY = new THREE.Color('#768391');
const FOG_SKY = new THREE.Color('#b8c4ce');
const TMP_COLOR = new THREE.Color();
const SUN_DAY = new THREE.Color('#fff4e0');
const SUN_LOW = new THREE.Color('#ffb377');

export class CityRenderer {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly canvas: HTMLCanvasElement;
  private tex: ProceduralTextures;
  private terrainView: TerrainChunkRenderer;
  private waterDirtyInit = true;
  private vegView: VegetationRenderer;
  private roadView: RoadRenderer;
  private infraView: InfraRenderer;
  private buildingView: BuildingRenderer;
  private vehicleView: VehicleRenderer;
  private effectsView: EffectsRenderer;
  private previewView: PreviewRenderer;

  private hemi = new THREE.HemisphereLight('#cfe6ff', '#5b6b4e', 1.0);
  private sun = new THREE.DirectionalLight('#fff4e0', 2.2);
  private ambientNight = new THREE.AmbientLight('#334466', 0);

  // Orbit camera rig (target + spherical offset).
  target = new THREE.Vector3(0, 0, 0);
  private smoothTarget = new THREE.Vector3(0, 0, 0);
  yaw = Math.PI * 0.22;
  pitch = 0.86; // radians above horizon
  distance = 240;
  private smoothYaw = this.yaw;
  private smoothPitch = this.pitch;
  private smoothDistance = this.distance;
  minPitch = 0.22;
  maxPitch = 1.48;
  minDistance = 18;
  maxDistance = 920;

  private presetName: GraphicsPreset;
  private preset: PresetConfig;
  autoQuality: boolean;
  private autoScale = 1;
  private lastW = 0;
  private lastH = 0;
  private frameTimes = new Float32Array(90);
  private frameIdx = 0;
  private frameFilled = 0;
  private lastEval = 0;
  private lastGoodEval = 0;
  private restoreRaf: number | null = null;
  private lastScaleNotice = 0;
  private raycaster = (() => { const r = new THREE.Raycaster(); r.layers.enableAll(); return r; })();
  private ndc = new THREE.Vector2();
  private groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  private planeHit = new THREE.Vector3();
  private fog = new THREE.FogExp2('#9ec5e2', 0.0008);
  private contextLost = false;
  private rendererName = 'unknown';
  private webgl2 = false;
  private boundWorld: GameWorld | null = null;
  private timeSec = 0;
  private realism!: RealismPipeline;
  private realismSettings: RealismSettings;
  readonly assetLibrary = new AssetLibrary();
  readonly customModelView: CustomModelView;
  readonly assetsReady: Promise<void>;
  readonly occlusionCuller: WebGL2OcclusionCuller;
  readonly tilesBackdrop: GoogleTilesBackdrop;

  readonly stats: RenderStats = {
    frame: 0, fps: 60, frameMs: 16.7, p95Ms: 16.7, drawCalls: 0, triangles: 0,
    geometries: 0, textures: 0, vehicles: 0, pedestrians: 0,
    buildingsNear: 0, buildingsFar: 0, pixelRatio: 1, autoScale: 1,
    contextLost: false, webgl2: false, rendererName: 'unknown', realismTier: 'off', postPasses: 0,
    customModels: 0, instancedModels: 0, occludedModels: 0,
  };

  constructor(private container: HTMLElement, private opts: CityRendererOptions = {}) {
    this.presetName = opts.preset ?? 'medium';
    this.preset = { ...GRAPHICS_PRESETS[this.presetName] };
    this.autoQuality = opts.autoQuality ?? true;

    this.canvas = document.createElement('canvas');
    this.canvas.className = 'city-canvas';
    this.canvas.setAttribute('aria-label', '3D city view');
    container.appendChild(this.canvas);

    this.renderer = new THREE.WebGLRenderer({
      canvas: this.canvas,
      antialias: this.preset.antialias,
      powerPreference: 'high-performance',
      alpha: false,
      stencil: false,
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.info.autoReset = false;

    const gl = this.renderer.getContext();
    this.webgl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
    try {
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      this.rendererName = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    } catch { /* privacy-restricted browsers */ }

    this.camera = new THREE.PerspectiveCamera(46, 16 / 9, 0.5, 2200);
    this.scene.fog = this.fog;
    this.scene.background = new THREE.Color('#9ec5e2');

    this.tex = createProceduralTextures();
    this.terrainView = new TerrainChunkRenderer(this.tex);
    this.vegView = new VegetationRenderer();
    this.roadView = new RoadRenderer(this.tex);
    this.infraView = new InfraRenderer();
    this.buildingView = new BuildingRenderer(this.tex);
    this.vehicleView = new VehicleRenderer();
    this.effectsView = new EffectsRenderer(this.tex);
    this.previewView = new PreviewRenderer();

    this.scene.add(
      this.terrainView.group,
      this.vegView.group,
      this.roadView.group,
      this.roadView.signalGroup,
      this.infraView.group,
      this.infraView.xrayGroup,
      this.buildingView.farGroup,
      this.buildingView.group,
      this.vehicleView.group,
      this.effectsView.group,
      this.previewView.group,
      this.hemi,
      this.sun,
      this.sun.target,
      this.ambientNight,
    );

    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.contextLost = true;
      this.opts.onContextLost?.();
    });
    this.canvas.addEventListener('webglcontextrestored', () => {
      // Three's onContextRestore recreates WebGLAttributes, WebGLBindingStates, WebGLProperties
      // and WebGLPrograms, then lazily re-uploads all surviving scene geometries & materials on
      // the next render. Do NOT dispose pre-loss geometries here: Three r180 keeps the previous
      // WebGLGeometries 'dispose' listener attached, which would delete old-context buffers/VAOs.
      // The old shadow FBO died with the lost context; drop its reference without dispose so a
      // fresh WebGLRenderTarget is allocated in the restored context.
      if (this.restoreRaf !== null) return;
      this.restoreRaf = requestAnimationFrame(() => {
        this.restoreRaf = null;
        if (this.sun.shadow.map) this.sun.shadow.map = null;
        this.renderer.shadowMap.needsUpdate = true;
        this.realism.onContextRestore(this.renderer);
        this.occlusionCuller.invalidate();
        this.resize(true);
        this.contextLost = false;
        this.opts.onContextRestored?.();
      });
    });

    this.camera.layers.enable(1);
    this.occlusionCuller = new WebGL2OcclusionCuller(this.renderer, this.scene);
    this.customModelView = new CustomModelView(this.assetLibrary, this.occlusionCuller);
    this.tilesBackdrop = new GoogleTilesBackdrop(this.renderer, this.camera);
    this.scene.add(this.tilesBackdrop.anchor);
    this.scene.add(this.customModelView.group, this.customModelView.overlayGroup);
    this.customModelView.group.traverse((o) => o.layers.set(0));
    this.assetsReady = this.assetLibrary.init().catch(() => undefined);
    this.realismSettings = normalizeRealism(undefined, this.rendererName);
    this.realism = new RealismPipeline({
      scene: this.scene, camera: this.camera, renderer: this.renderer,
      setRealismWater: (s) => this.terrainView.setRealismWater(s),
    }, this.realismSettings);
    this.terrainView.enableRealismPBR();
    this.roadView.applyRealismMaterials();
    this.vegView.applyRealismMaterials();
    this.buildingView.applyRealismMaterials(this.realism.resolved.enabled);
    // Transparent particle/xray pools must not contaminate GTAO's depth-normal G-buffer.
    this.effectsView.group.traverse((o) => o.layers.set(1));
    this.infraView.xrayGroup.traverse((o) => o.layers.set(1));

    this.applyPreset(this.presetName, true);
    this.resize(true);
    this.setOcclusionCulling(true);
  }

  applyRealismSettings(s?: RealismSettings): void {
    this.realismSettings = normalizeRealism(s, this.rendererName);
    this.realism.configure(this.realismSettings);
    const on = this.realism.resolved.enabled;
    this.buildingView.applyRealismMaterials(on);
    this.setOcclusionCulling(this.realismSettings.occlusionCulling);
    if (!on) {
      this.scene.background = new THREE.Color('#9ec5e2');
      this.scene.environmentIntensity = 1;
    }
    this.resize(true);
  }

  get currentPreset(): PresetConfig { return this.effectivePreset(); }

  /** Enables conservative WebGL2 hardware occlusion queries for large placed models. */
  setOcclusionCulling(on: boolean): void {
    this.occlusionCuller.enabled = on && this.occlusionCuller.supported;
    if (this.occlusionCuller.enabled) this.occlusionCuller.setSize(this.lastW * this.stats.pixelRatio, this.lastH * this.stats.pixelRatio);
  }

  /** Android onTrimMemory / page backgrounding: release cached model templates & thumbnails. */
  trimMemory(aggressive = false): void {
    this.assetLibrary.trimMemory(aggressive);
    if (aggressive) this.occlusionCuller.invalidate();
  }

  pickCustomModelLocal(localX: number, localY: number): number | null {
    const rect = this.canvas.getBoundingClientRect();
    const w = rect.width || this.lastW;
    const h = rect.height || this.lastH;
    if (w <= 0 || h <= 0) return null;
    this.ndc.set((localX / w) * 2 - 1, -(localY / h) * 2 + 1);
    this.raycaster.setFromCamera(this.ndc, this.camera);
    return this.customModelView.pick(this.raycaster);
  }

  get realismInfo(): { tier: string; rendererName: string; resolved: unknown } {
    return { tier: this.realismSettings.tier, rendererName: this.rendererName, resolved: this.realism.resolved };
  }

  /** Full rebind on new game / load / context restore. */
  bindWorld(world: GameWorld): void {
    this.boundWorld = world;
    this.roadView.clearAll();
    this.infraView.clearAll();
    this.buildingView.markAllDirty();
    this.terrainView.markAllDirty();
    this.terrainView.markAllWaterDirty();
    this.vegView.markAllVegDirty();
    if (this.waterDirtyInit) this.waterDirtyInit = false;
    this.applyPreset(this.presetName, true);
  }

  applyPreset(name: GraphicsPreset, force = false): void {
    if (!force && name === this.presetName) return;
    this.presetName = name;
    this.preset = { ...GRAPHICS_PRESETS[name] };
    const p = this.effectivePreset();
    this.renderer.shadowMap.enabled = p.shadows;
    if (p.shadows) {
      this.sun.castShadow = true;
      this.sun.shadow.mapSize.set(p.shadowMapSize, p.shadowMapSize);
      if (this.sun.shadow.map) { this.sun.shadow.map.dispose(); this.sun.shadow.map = null; }
    } else {
      this.sun.castShadow = false;
    }
    this.vegView.setShadows(p.shadows && name !== 'low');
    this.buildingView.setShadows(p.shadows);
    this.vehicleView.setShadows(p.shadows);
    this.renderer.shadowMap.needsUpdate = true;
    this.resize(true);
  }

  setAutoQuality(enabled: boolean): void {
    this.autoQuality = enabled;
    if (!enabled && this.autoScale !== 1) {
      this.autoScale = 1;
      this.resize(true);
      this.opts.onAutoScale?.(1);
    }
  }

  private effectivePreset(): PresetConfig {
    const p = { ...this.preset };
    if (this.autoScale < 0.95) {
      p.shadowDistance = Math.round(p.shadowDistance * Math.max(0.55, this.autoScale));
      if (this.autoScale <= 0.7) { p.maxVehiclesRendered = Math.round(p.maxVehiclesRendered * 0.75); p.particleScale *= 0.7; }
    }
    return p;
  }

  resize(force = false): void {
    const w = Math.max(1, this.container.clientWidth || window.innerWidth);
    const h = Math.max(1, this.container.clientHeight || window.innerHeight);
    if (!force && w === this.lastW && h === this.lastH) return;
    this.lastW = w; this.lastH = h;
    const pr = Math.min(window.devicePixelRatio || 1, this.preset.pixelRatioCap) * this.autoScale;
    this.renderer.setPixelRatio(Math.max(0.5, pr));
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.stats.pixelRatio = this.renderer.getPixelRatio();
    this.realism?.setSize(w, h, this.stats.pixelRatio);
    this.occlusionCuller?.setSize(w * this.stats.pixelRatio, h * this.stats.pixelRatio);
  }

  panBy(dxPx: number, dyPx: number): void {
    const viewportH = Math.max(1, this.lastH);
    const worldPerPx = (2 * this.smoothDistance * Math.tan((this.camera.fov * Math.PI) / 360)) / viewportH;
    const sy = Math.sin(this.smoothYaw), cy = Math.cos(this.smoothYaw);
    // Screen right = (cy, -sy); screen forward (up) = (-sy, -cy).
    this.target.x += (-dxPx * cy + dyPx * -sy) * worldPerPx;
    this.target.z += (dxPx * sy + dyPx * -cy) * worldPerPx;
    this.clampTarget();
  }

  panWorld(dx: number, dz: number): void {
    const sy = Math.sin(this.smoothYaw), cy = Math.cos(this.smoothYaw);
    this.target.x += dx * cy - dz * sy;
    this.target.z += -dx * sy - dz * cy;
    this.clampTarget();
  }

  rotateBy(dxPx: number, dyPx: number): void {
    this.yaw -= dxPx * 0.006;
    this.pitch = clamp(this.pitch + dyPx * 0.005, this.minPitch, this.maxPitch);
  }

  zoomBy(factor: number, anchorClient?: { x: number; y: number }, world?: GameWorld): void {
    const oldDist = this.distance;
    this.distance = clamp(this.distance * factor, this.minDistance, this.maxDistance);
    if (anchorClient && world && factor < 1) {
      const hit = this.screenToGround(anchorClient.x, anchorClient.y, world);
      if (hit) {
        const pull = Math.min(0.35, 1 - this.distance / oldDist);
        this.target.x += (hit.x - this.target.x) * pull;
        this.target.z += (hit.z - this.target.z) * pull;
        this.clampTarget();
      }
    }
  }

  focusOn(x: number, z: number, distance?: number): void {
    this.target.x = clamp(x, -576, 576);
    this.target.z = clamp(z, -576, 576);
    if (distance !== undefined) this.distance = clamp(distance, this.minDistance, this.maxDistance);
  }

  private clampTarget(): void {
    this.target.x = clamp(this.target.x, -590, 590);
    this.target.z = clamp(this.target.z, -590, 590);
  }

  updateCamera(world: GameWorld, dt: number, immediate = false): void {
    const k = immediate ? 1 : 1 - Math.exp(-dt * 14);
    this.smoothTarget.lerp(this.target, k);
    this.smoothYaw += shortestAngle(this.smoothYaw, this.yaw) * k;
    this.smoothPitch += (this.pitch - this.smoothPitch) * k;
    this.smoothDistance += (this.distance - this.smoothDistance) * k;
    const gy = Math.max(world.terrain.seaLevel, sampleHeight(world.terrain, this.smoothTarget.x, this.smoothTarget.z));
    this.smoothTarget.y += (gy - this.smoothTarget.y) * k;
    const cp = Math.cos(this.smoothPitch);
    const sp = Math.sin(this.smoothPitch);
    let ox = Math.sin(this.smoothYaw) * cp * this.smoothDistance;
    let oz = Math.cos(this.smoothYaw) * cp * this.smoothDistance;
    let oy = sp * this.smoothDistance;
    if (this.effectsView.shakeAmplitude > 0) {
      const s = this.effectsView.shakeAmplitude;
      ox += Math.sin(this.timeSec * 47) * s;
      oy += Math.cos(this.timeSec * 39) * s * 0.6;
      oz += Math.sin(this.timeSec * 53 + 1) * s;
    }
    this.camera.position.set(this.smoothTarget.x + ox, this.smoothTarget.y + oy, this.smoothTarget.z + oz);
    // Keep camera above terrain/water.
    const camGround = Math.max(world.terrain.seaLevel + 1.5, sampleHeight(world.terrain, this.camera.position.x, this.camera.position.z) + 2.5);
    if (this.camera.position.y < camGround) this.camera.position.y = camGround;
    this.camera.lookAt(this.smoothTarget);
  }

  screenToGround(clientX: number, clientY: number, world: GameWorld): { x: number; y: number; z: number } | null {
    const rect = this.canvas.getBoundingClientRect();
    return this.screenToGroundLocal(clientX - rect.left, clientY - rect.top, world);
  }

  screenToGroundLocal(localX: number, localY: number, world: GameWorld): { x: number; y: number; z: number } | null {
    const rect = this.canvas.getBoundingClientRect();
    const w = rect.width || this.lastW;
    const h = rect.height || this.lastH;
    if (w <= 0 || h <= 0) return null;
    this.ndc.set((localX / w) * 2 - 1, -(localY / h) * 2 + 1);
    this.raycaster.setFromCamera(this.ndc, this.camera);
    // Fast plane intersection near target height, then refine against terrain chunks.
    this.groundPlane.constant = -this.smoothTarget.y;
    const hit = this.terrainView.raycast(this.raycaster);
    if (hit) return { x: hit.point.x, y: hit.point.y, z: hit.point.z };
    if (this.raycaster.ray.intersectPlane(this.groundPlane, this.planeHit)) {
      const x = clamp(this.planeHit.x, -576, 576);
      const z = clamp(this.planeHit.z, -576, 576);
      return { x, y: Math.max(world.terrain.seaLevel, sampleHeight(world.terrain, x, z)), z };
    }
    return null;
  }

  groundToScreen(x: number, y: number, z: number): { x: number; y: number; visible: boolean } {
    const v = new THREE.Vector3(x, y, z).project(this.camera);
    return {
      x: ((v.x + 1) / 2) * this.lastW,
      y: ((1 - v.y) / 2) * this.lastH,
      visible: v.z > -1 && v.z < 1 && v.x >= -1.1 && v.x <= 1.1 && v.y >= -1.1 && v.y <= 1.1,
    };
  }

  pick(clientX: number, clientY: number, world: GameWorld): PickResult | null {
    const g = this.screenToGround(clientX, clientY, world);
    if (!g) return null;
    // Building OBB test along ray: prefer buildings whose OBB contains ground point or is within 4m.
    let bestB: { id: number; d: number } | null = null;
    for (const b of world.buildings.buildings.values()) {
      const d = Math.hypot(b.x - g.x, b.z - g.z);
      if (d > 40) continue;
      const box = getBuildingObb(b);
      if (pointInObb({ x: g.x, z: g.z }, box, 0.5)) {
        const score = d * 0.2;
        if (!bestB || score < bestB.d) bestB = { id: b.id, d: score };
      } else if (d < Math.max(6, box ? Math.hypot(box.hw, box.hd) * 0.7 : 6)) {
        if (!bestB || d < bestB.d) bestB = { id: b.id, d };
      }
    }
    if (bestB) return { kind: 'building', id: bestB.id, ...g };
    const near = nearestRoadEdge(world.roads, g, 14);
    if (near) {
      const nodeId = near.s < 6 ? near.edge.a : near.s > near.edge.length - 6 ? near.edge.b : 0;
      if (nodeId) return { kind: 'node', id: nodeId, x: near.point.x, y: near.point.y, z: near.point.z, edge: near.edge };
      return { kind: 'road', id: near.edge.id, x: near.point.x, y: near.point.y, z: near.point.z, edge: near.edge };
    }
    return { kind: 'ground', id: 0, ...g };
  }

  render(world: GameWorld, alpha: number, dtSec: number, ui: FrameInteraction): RenderStats {
    const t0 = performance.now();
    this.resize();
    this.timeSec += dtSec;
    if (this.boundWorld !== world) this.bindWorld(world);
    if (this.contextLost) {
      this.stats.contextLost = true;
      return this.stats;
    }

    const p = this.effectivePreset();
    const vw = visualWeather(world.weather, this.realismSettings);
    const dataMode = world.activeOverlay !== 'none';
    const visNight = this.realism.resolved.enabled ? vw.night01 : null;
    this.terrainView.visualNight = visNight;
    this.buildingView.visualNight = visNight;
    this.vehicleView.visualNight = visNight;
    this.assetLibrary.setNight(vw.night01);
    this.updateCamera(world, dtSec);
    this.updateLighting(world, p, vw);
    const skySample = this.realism.update(world.weather, this.smoothTarget, this.sun.color, dataMode, this.timeSec, dtSec, this.camera.far);
    if (skySample) {
      // Match atmospheric fog to the physical sky horizon and keep distant city crisp.
      this.fog.color.copy(skySample.horizon);
      this.fog.density *= 0.68;
      this.terrainView.setEnvironment(this.fog.color, this.fog.density, p.waterHighQuality);
    }

    // Vegetation reads dirty sets before terrain drains them.
    this.vegView.update(world, p, this.realism.resolved.enabled ? { season: vw.season, snow01: vw.snowCover01 } : undefined);
    this.terrainView.update(world, this.timeSec, ui.showZones);
    this.roadView.update(world);
    this.infraView.update(world, ui.undergroundXray);
    this.buildingView.update(world, this.camera, p);
    this.vehicleView.update(world, this.camera, p, alpha, this.timeSec);
    this.effectsView.update(world, this.camera, this.smoothTarget, p, dtSec, alpha, this.timeSec, world.speedIndex > 0);
    this.previewView.setGridVisible(ui.showGrid);
    this.previewView.group.visible = !ui.cinematic;
    this.previewView.update(world, ui.ghost, ui.brush, ui.selection, this.timeSec);
    this.customModelView.group.visible = world.activeOverlay === 'none' || world.activeOverlay === 'zoning';
    this.customModelView.overlayGroup.visible = !ui.cinematic;
    this.customModelView.update(world.customModels, this.camera, p, dtSec);
    if (this.tilesBackdrop.active) this.tilesBackdrop.update();

    this.renderer.info.reset();
    if (this.realism.useComposer) this.realism.post.render(this.renderer, this.scene, this.camera, dtSec);
    else this.renderer.render(this.scene, this.camera);
    this.stats.frame++;
    this.stats.realismTier = this.realismSettings.tier;
    this.stats.postPasses = this.realism.useComposer ? this.realism.post.activePasses : 0;
    this.stats.customModels = this.customModelView.visibleModels;
    this.stats.instancedModels = this.customModelView.instancedModels;
    this.stats.occludedModels = this.occlusionCuller.culledCount;

    const frameMs = performance.now() - t0;
    this.trackPerformance(frameMs, dtSec);
    const info = this.renderer.info;
    this.stats.drawCalls = info.render.calls;
    this.stats.triangles = info.render.triangles;
    this.stats.geometries = info.memory.geometries;
    this.stats.textures = info.memory.textures;
    this.stats.vehicles = this.vehicleView.renderedVehicles;
    this.stats.pedestrians = this.vehicleView.renderedPedestrians;
    this.stats.buildingsNear = this.buildingView.visibleCount;
    this.stats.buildingsFar = this.buildingView.farCount;
    this.stats.contextLost = this.contextLost;
    this.stats.webgl2 = this.webgl2;
    this.stats.rendererName = this.rendererName;
    this.stats.autoScale = this.autoScale;
    return this.stats;
  }

  private updateLighting(world: GameWorld, p: PresetConfig, vw: VisualWeather): void {
    const w = vw;
    const night = w.night01;
    const day = w.daylight01;
    const elev = Math.max(0.05, w.sunElevation);
    const az = w.sunAzimuth;
    const dataMode = world.activeOverlay !== 'none';

    TMP_COLOR.copy(NIGHT_SKY).lerp(DAY_SKY, day);
    if (day > 0.05 && day < 0.65) TMP_COLOR.lerp(DUSK_SKY, (1 - Math.abs(day - 0.35) / 0.35) * 0.35);
    TMP_COLOR.lerp(STORM_SKY, w.cloud01 * 0.55 * (1 - night * 0.7));
    TMP_COLOR.lerp(FOG_SKY, w.fog01 * 0.7);
    if (dataMode) TMP_COLOR.copy(NIGHT_SKY).lerp(DAY_SKY, Math.max(0.45, day)).multiplyScalar(0.85);
    if (this.realism.resolved.sky && !dataMode) {
      this.scene.background = null;
    } else {
      const bg = this.scene.background as THREE.Color | null;
      if (!bg || !(bg as THREE.Color).isColor) this.scene.background = new THREE.Color();
      (this.scene.background as THREE.Color).copy(TMP_COLOR);
    }
    this.fog.color.copy(TMP_COLOR);
    const baseDensity = 1 / Math.max(260, p.drawDistance * 1.35);
    this.fog.density = baseDensity + w.fog01 * 0.0045 + w.precipitation01 * 0.0009;
    this.terrainView.setEnvironment(this.fog.color, dataMode ? this.fog.density * 0.5 : this.fog.density, p.waterHighQuality);
    if (dataMode) this.terrainView.setDataModeNight(0);

    const sunDist = 380;
    const cx = this.smoothTarget.x, cy = this.smoothTarget.y, cz = this.smoothTarget.z;
    this.sun.position.set(
      cx + Math.cos(az) * Math.cos(elev) * sunDist,
      cy + Math.max(40, Math.sin(elev) * sunDist),
      cz + Math.sin(az) * Math.cos(elev) * sunDist,
    );
    this.sun.target.position.set(cx, cy, cz);
    if (dataMode) {
      // Analytical overlays are data views, not mood lighting: use neutral white
      // daylight at every hour so heatmap ramps stay readable at night / in storms.
      this.sun.color.set('#ffffff');
      this.sun.intensity = 2.1;
      this.hemi.intensity = 1.65;
      this.hemi.color.set('#e6eef7');
      this.hemi.groundColor.set('#8b9088');
      this.ambientNight.intensity = 0.55;
      this.renderer.toneMappingExposure = 1.0;
    } else {
      this.sun.color.copy(SUN_LOW).lerp(SUN_DAY, Math.min(1, elev / 0.45));
      if (night > 0.3) this.sun.color.lerp(new THREE.Color('#9bbcf0'), night * 0.85);
      // Moonlight fill keeps night terrain readable while windows/headlights carry the scene.
      this.sun.intensity = Math.max(0.28 * night, (1 - night * 0.9) * (1 - w.cloud01 * 0.55)) * 2.2;
      this.hemi.intensity = 0.58 + day * 0.68 - w.cloud01 * 0.12;
      this.hemi.color.set(night > 0.5 ? '#4a6390' : '#cfe6ff');
      this.hemi.groundColor.set('#5b6b4e');
      this.ambientNight.intensity = night * 0.6;
      if (this.realism.resolved.sky) {
        // PMREM sky IBL now supplies the sky/hemisphere term: scale back the analytic hemi light
        // so ambient is not double-counted (which washed out contrast & saturation).
        this.hemi.intensity *= 0.42;
        this.renderer.toneMappingExposure = 0.92 + night * 0.2 - w.cloud01 * 0.05;
      } else {
        this.renderer.toneMappingExposure = 1.04 + night * 0.18 - w.cloud01 * 0.06;
      }
    }

    if (p.shadows) {
      const half = Math.max(40, p.shadowDistance * 0.5);
      const sc = this.sun.shadow.camera;
      sc.left = -half; sc.right = half; sc.top = half; sc.bottom = -half;
      sc.near = 10; sc.far = sunDist + half * 2;
      sc.updateProjectionMatrix();
      this.sun.shadow.bias = -0.0004;
      this.sun.shadow.normalBias = 0.35;
    }
    this.camera.far = Math.max(900, p.drawDistance * 2.2);
    this.camera.updateProjectionMatrix();
  }

  private trackPerformance(frameMs: number, dtSec: number): void {
    this.frameTimes[this.frameIdx] = frameMs;
    this.frameIdx = (this.frameIdx + 1) % this.frameTimes.length;
    this.frameFilled = Math.min(this.frameTimes.length, this.frameFilled + 1);
    const instFps = dtSec > 0 ? 1 / dtSec : 60;
    this.stats.fps += (Math.min(240, instFps) - this.stats.fps) * 0.08;
    this.stats.frameMs += (frameMs - this.stats.frameMs) * 0.08;
    if (this.frameFilled >= 30 && this.frameIdx % 30 === 0) {
      const sorted = Array.from(this.frameTimes.subarray(0, this.frameFilled)).sort((a, b) => a - b);
      this.stats.p95Ms = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    }
    if (!this.autoQuality || this.frameFilled < 90) return;
    const now = performance.now();
    if (now - this.lastEval < 2500) return;
    this.lastEval = now;
    // Evaluate actual rAF cadence alongside CPU submit time.
    if ((this.stats.fps < 38 || this.stats.p95Ms > 26) && this.autoScale > 0.55) {
      this.autoScale = Math.max(0.55, Math.round((this.autoScale - 0.15) * 100) / 100);
      this.lastGoodEval = now;
      this.resize(true);
      if (now - this.lastScaleNotice > 15000) { this.lastScaleNotice = now; this.opts.onAutoScale?.(this.autoScale); }
    } else if (this.stats.fps > 57 && this.stats.p95Ms < 12 && this.autoScale < 1 && now - this.lastGoodEval > 12000) {
      this.lastGoodEval = now;
      this.autoScale = Math.min(1, Math.round((this.autoScale + 0.1) * 100) / 100);
      this.resize(true);
      if (now - this.lastScaleNotice > 15000) { this.lastScaleNotice = now; this.opts.onAutoScale?.(this.autoScale); }
    }
  }

  dispose(): void {
    if (this.restoreRaf !== null) cancelAnimationFrame(this.restoreRaf);
    this.terrainView.dispose();
    this.vegView.dispose();
    this.roadView.dispose();
    this.infraView.dispose();
    this.buildingView.dispose();
    this.vehicleView.dispose();
    this.effectsView.dispose();
    this.previewView.dispose();
    this.realism.dispose();
    this.customModelView.dispose();
    this.occlusionCuller.dispose();
    this.tilesBackdrop.dispose();
    this.assetLibrary.dispose();
    disposeTextures(this.tex);
    this.sun.shadow.map?.dispose();
    this.renderer.dispose();
    this.canvas.remove();
  }
}

function shortestAngle(from: number, to: number): number {
  let d = (to - from) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function pointInBoxXZ(x: number, z: number, box: { x: number; z: number; hw: number; hd: number; angle: number }): boolean {
  const dx = x - box.x, dz = z - box.z;
  const ca = Math.cos(box.angle), sa = Math.sin(box.angle);
  const lx = dx * ca - dz * sa;
  const lz = dx * sa + dz * ca;
  return Math.abs(lx) <= box.hw && Math.abs(lz) <= box.hd;
}

export function terrainCellOf(x: number, z: number): number {
  const cx = worldToCellX(x), cz = worldToCellZ(z);
  return cz * 288 + cx;
}
