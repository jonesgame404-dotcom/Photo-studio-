import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { clone as skeletonClone } from 'three/addons/utils/SkeletonUtils.js';
import type { BuiltAsset } from '../assets3d/pbrModels';
import type { AssetDef } from '../assets3d/catalog';
import type { AssetLibrary } from '../assets3d/library';
import type { PreparedRemoteModel } from '../assets3d/downloads';
import type { RemoteAsset } from '../assets3d/remote';
import { esc, icon } from './icons';

interface PreviewHooks {
  library(): AssetLibrary;
  onImport(prepared: PreparedRemoteModel, template: BuiltAsset, place: boolean): Promise<void>;
  toast(message: string, kind?: 'info' | 'success' | 'warning' | 'danger', detail?: string): void;
}

/** Interactive textured 3D inspector. Its WebGL context exists only while the dialog is open. */
export class AssetPreview {
  readonly root: HTMLDivElement;
  private renderer: THREE.WebGLRenderer | null = null;
  private scene: THREE.Scene | null = null;
  private camera: THREE.PerspectiveCamera | null = null;
  private controls: OrbitControls | null = null;
  private object: THREE.Object3D | null = null;
  private mixer: THREE.AnimationMixer | null = null;
  private clips: THREE.AnimationClip[] = [];
  private activeAction: THREE.AnimationAction | null = null;
  private playing = true;
  private clay = false;
  private raf = 0;
  private lastTime = 0;
  private radius = 10;
  private center = new THREE.Vector3();
  private materials: THREE.Material[] = [];
  private originalMaterials = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  private clayMaterial: THREE.MeshStandardMaterial | null = null;
  private prepared: PreparedRemoteModel | null = null;
  private ownedTemplate: BuiltAsset | null = null;
  private handedOff = false;
  private openToken = 0;

  constructor(parent: HTMLElement, private h: PreviewHooks) {
    this.root = document.createElement('div');
    this.root.id = 'asset-preview';
    this.root.className = 'asset-preview-backdrop';
    this.root.hidden = true;
    parent.appendChild(this.root);
  }

  get isOpen(): boolean { return !this.root.hidden; }

  async openLocal(def: AssetDef): Promise<void> {
    const token = ++this.openToken;
    this.close(); this.openToken = token;
    this.showLoading(def.name, 'Loading playable LOD0 template…');
    try {
      const tpl = await this.h.library().loadTemplate(def.id);
      if (token !== this.openToken) { if (!this.h.library().isLoaded(def.id)) tpl.dispose(); return; }
      this.setupScene(tpl, def.name, def.attribution, def.license, null);
    } catch (e) { this.showError(e); }
  }

  async openRemote(prepared: PreparedRemoteModel): Promise<void> {
    const token = ++this.openToken;
    this.close(); this.openToken = token;
    this.prepared = prepared;
    this.showLoading(prepared.asset.name, 'Checking materials, animations, dimensions and Android LODs…');
    try {
      const tpl = await this.h.library().preparePreview({ name: prepared.name, buffer: prepared.buffer, targetFootprint: prepared.plan.targetFootprint });
      if (token !== this.openToken) { tpl.dispose(); return; }
      this.ownedTemplate = tpl;
      this.setupScene(tpl, prepared.asset.name, prepared.asset.attribution, prepared.asset.license, prepared);
    } catch (e) { this.showError(e); }
  }

  openExternal(asset: RemoteAsset): void {
    this.close(); ++this.openToken;
    let embed = '';
    try {
      const u = new URL(asset.externalViewerUrl ?? '');
      if (u.protocol === 'https:' && u.hostname === 'sketchfab.com' && /^\/models\/[0-9a-f]{32}\/embed$/.test(u.pathname)) embed = u.toString();
    } catch { /* fall back to official page link */ }
    this.root.hidden = false;
    this.root.innerHTML = `<section class="asset-preview-card panel-glass" role="dialog" aria-modal="true" aria-label="${esc(asset.name)} preview">
      <header class="ap-head"><div><strong>${esc(asset.name)}</strong><small>Official Sketchfab 3D viewer · account required only if you choose to download</small></div>
      <button class="icon-btn" data-act="asset-view:close" title="Close preview" aria-label="Close preview">${icon('close', 15)}</button></header>
      ${embed ? `<iframe class="ap-external" src="${esc(embed)}" title="Sketchfab 3D preview: ${esc(asset.name)}" allow="autoplay; fullscreen; xr-spatial-tracking" allowfullscreen></iframe>` : `<div class="ap-loading">Use the official model page for the interactive viewer.</div>`}
      <div class="ap-stats"><span>${asset.polycount?.toLocaleString() ?? '—'} faces</span><span>${asset.textureResolution ? `${asset.textureResolution}px textures` : 'Texture size varies'}</span><span>${esc(asset.license)}</span><span>${asset.animations ?? 0} animations</span></div>
      <p class="ap-credit">${esc(asset.attribution)}. Preview is streamed by Sketchfab; CITY BUILDER PRO does not bypass its download authentication.</p>
      <footer class="ap-actions"><a class="btn sm" href="${esc(asset.pageUrl)}" target="_blank" rel="noopener noreferrer">Open model / license page ↗</a></footer>
    </section>`;
  }

  private showLoading(name: string, message: string): void {
    this.root.hidden = false;
    this.root.innerHTML = `<section class="asset-preview-card panel-glass" role="dialog" aria-modal="true" aria-label="Loading ${esc(name)}">
      <header class="ap-head"><strong>${esc(name)}</strong><button class="icon-btn" data-act="asset-view:close" title="Cancel preview" aria-label="Cancel preview">${icon('close', 15)}</button></header>
      <div class="ap-loading"><span class="spinner"></span>${esc(message)}</div></section>`;
  }

  private showError(e: unknown): void {
    const msg = e instanceof Error ? e.message : String(e);
    this.root.hidden = false;
    this.root.innerHTML = `<section class="asset-preview-card panel-glass" role="alertdialog" aria-modal="true" aria-label="Preview unavailable">
      <header class="ap-head"><strong>3D preview unavailable</strong><button class="icon-btn" data-act="asset-view:close" title="Close" aria-label="Close preview">${icon('close', 15)}</button></header>
      <div class="ap-loading ap-error">${esc(msg)}</div><p class="ap-credit">The model was not saved or placed. Check its dependencies/format and try again.</p></section>`;
  }

  private setupScene(tpl: BuiltAsset, name: string, attribution: string, license: string, prepared: PreparedRemoteModel | null): void {
    const canvas = document.createElement('canvas'); canvas.className = 'ap-canvas';
    const stats = tpl.stats;
    const dims = stats?.dimensions ?? [tpl.footprint[0], tpl.height, tpl.footprint[1]];
    const clips = tpl.animations ?? [];
    this.root.hidden = false;
    this.root.innerHTML = `<section class="asset-preview-card panel-glass" role="dialog" aria-modal="true" aria-label="${esc(name)} 3D preview">
      <header class="ap-head"><div><strong>${esc(name)}</strong><small>${prepared ? 'Preview loaded in memory — not saved until you import' : 'Playable library template · LOD0 shown'}</small></div>
        <button class="icon-btn" data-act="asset-view:close" title="Close preview (Esc)" aria-label="Close preview">${icon('close', 15)}</button></header>
      <div class="ap-stage" id="ap-stage"></div>
      <div class="ap-toolbar">
        <button class="chip-toggle" data-act="asset-view:angle:iso" title="Isometric camera">3D</button>
        <button class="chip-toggle" data-act="asset-view:angle:front" title="Front elevation">Front</button>
        <button class="chip-toggle" data-act="asset-view:angle:side" title="Side elevation">Side</button>
        <button class="chip-toggle" data-act="asset-view:angle:top" title="Top plan">Top</button>
        <button class="chip-toggle on" data-act="asset-view:rotate" title="Toggle turntable rotation" aria-pressed="true">Rotate</button>
        <button class="chip-toggle" data-act="asset-view:zoom:in" title="Zoom in" aria-label="Zoom in">${icon('plus', 12)}</button>
        <button class="chip-toggle" data-act="asset-view:zoom:out" title="Zoom out" aria-label="Zoom out">${icon('minus', 12)}</button>
        <button class="chip-toggle" data-act="asset-view:clay" title="Toggle textures / clay geometry" aria-pressed="false">Textures</button>
      </div>
      <div class="ap-stats">
        <span><b>${(stats?.triangles ?? prepared?.inspection.triangles ?? 0).toLocaleString()}</b> triangles</span>
        <span>LOD ${stats?.lodTriangles ? stats.lodTriangles.map((n) => n.toLocaleString()).join(' / ') : '0 / 1 / 2'}</span>
        <span>${dims.map((n) => n.toFixed(n < 10 ? 2 : 1)).join(' × ')} m</span>
        <span>${stats?.textureResolution ? `${stats.textureResolution}px ${prepared ? 'source' : 'procedural'} textures` : prepared?.asset.textureResolution ? `${prepared.asset.textureResolution}px available` : 'Procedural / untextured'}</span>
        <span>${stats?.materials ?? prepared?.inspection.materials ?? 0} materials</span>
      </div>
      ${clips.length ? `<div class="ap-animation"><button class="chip-toggle on" data-act="asset-view:play" title="Play or pause animation" aria-pressed="true">Pause</button><select id="ap-clip" aria-label="Animation clip">${clips.map((c, i) => `<option value="${i}">${esc(c.name || `Animation ${i + 1}`)} (${c.duration.toFixed(1)}s)</option>`).join('')}</select><span>${clips.length} clip${clips.length === 1 ? '' : 's'}</span></div>` : ''}
      <p class="ap-credit"><strong>${esc(license)}</strong> · ${esc(attribution)} · Drag to orbit, wheel/pinch to zoom. PBR, shadows and night materials use the same gameplay pipeline.</p>
      ${prepared ? `<footer class="ap-actions"><button class="btn sm" data-act="asset-view:import" title="Validate and save this model to the on-device Asset Manager">Save to Asset Manager</button><button class="btn primary sm" data-act="asset-view:place" title="Save and immediately place in the actual city">Import & place in city</button></footer>` : ''}
    </section>`;
    this.root.querySelector('#ap-stage')!.appendChild(canvas);
    try {
      const r = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
      this.renderer = r;
      r.setPixelRatio(Math.min(devicePixelRatio || 1, 1.5)); r.outputColorSpace = THREE.SRGBColorSpace; r.toneMapping = THREE.ACESFilmicToneMapping;
      r.toneMappingExposure = 1.05; r.shadowMap.enabled = true; r.shadowMap.type = THREE.PCFSoftShadowMap;
      const scene = new THREE.Scene(); this.scene = scene; scene.background = new THREE.Color('#152231');
      const pmrem = new THREE.PMREMGenerator(r);
      const room = new RoomEnvironment(); const env = pmrem.fromScene(room, 0.04); scene.environment = env.texture;
      room.dispose(); pmrem.dispose();
      (scene.userData as Record<string, unknown>).envTarget = env;
      scene.add(new THREE.HemisphereLight('#e8f3ff', '#596553', 1.6));
      const sun = new THREE.DirectionalLight('#fff0d8', 3.0); sun.position.set(1.5, 2.4, 1.2); sun.castShadow = true;
      sun.shadow.mapSize.set(1024, 1024); scene.add(sun);
      const obj = skeletonClone(tpl.lods[0]); this.object = obj; scene.add(obj);
      obj.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.castShadow = true; mesh.receiveShadow = true;
        this.originalMaterials.set(mesh, mesh.material);
        const cloned = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).map((m) => m.clone());
        this.materials.push(...cloned); mesh.material = Array.isArray(mesh.material) ? cloned : cloned[0];
      });
      const box = new THREE.Box3().setFromObject(obj), size = box.getSize(new THREE.Vector3());
      box.getCenter(this.center); this.radius = Math.max(size.x, size.y, size.z, 0.2);
      const grid = new THREE.GridHelper(this.radius * 5, 20, '#52758e', '#2b4356'); grid.position.y = -0.01; scene.add(grid);
      const ground = new THREE.Mesh(new THREE.PlaneGeometry(this.radius * 6, this.radius * 6), new THREE.ShadowMaterial({ opacity: 0.25 }));
      ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true; scene.add(ground);
      const cam = new THREE.PerspectiveCamera(38, 4 / 3, Math.max(0.005, this.radius / 500), Math.max(100, this.radius * 40));
      this.camera = cam;
      const controls = new OrbitControls(cam, canvas); this.controls = controls;
      controls.target.copy(this.center); controls.enableDamping = true; controls.dampingFactor = 0.08;
      controls.minDistance = this.radius * 0.35; controls.maxDistance = this.radius * 8; controls.autoRotate = true; controls.autoRotateSpeed = 0.8;
      this.setAngle('iso');
      this.clips = clips;
      if (clips.length) {
        this.mixer = new THREE.AnimationMixer(obj);
        this.activeAction = this.mixer.clipAction(clips[0]); this.activeAction.play();
        this.root.querySelector<HTMLSelectElement>('#ap-clip')?.addEventListener('change', (e) => {
          const idx = Number((e.target as HTMLSelectElement).value);
          this.mixer?.stopAllAction(); this.activeAction = this.mixer!.clipAction(this.clips[idx]); this.activeAction.play(); this.playing = true;
        });
      }
      const resize = () => {
        const stage = this.root.querySelector<HTMLElement>('#ap-stage'); if (!stage || !this.renderer || !this.camera) return;
        const w = Math.max(240, stage.clientWidth), h = Math.max(190, stage.clientHeight);
        this.renderer.setSize(w, h, false); this.camera.aspect = w / h; this.camera.updateProjectionMatrix();
      };
      resize(); window.addEventListener('resize', resize);
      (this.root as HTMLDivElement & { _resize?: () => void })._resize = resize;
      this.lastTime = performance.now();
      const frame = (now: number) => {
        if (!this.renderer || this.root.hidden) return;
        const dt = Math.min(0.1, (now - this.lastTime) / 1000); this.lastTime = now;
        if (this.playing) this.mixer?.update(dt);
        this.controls?.update(); this.renderer.render(scene, cam);
        this.raf = requestAnimationFrame(frame);
      };
      this.raf = requestAnimationFrame(frame);
    } catch (e) { this.showError(e); }
  }

  private setAngle(kind: 'iso' | 'front' | 'side' | 'top'): void {
    if (!this.camera || !this.controls) return;
    const r = this.radius * 2.25, c = this.center;
    if (kind === 'front') this.camera.position.set(c.x, c.y + r * 0.12, c.z + r);
    else if (kind === 'side') this.camera.position.set(c.x + r, c.y + r * 0.12, c.z);
    else if (kind === 'top') this.camera.position.set(c.x + 0.001, c.y + r * 1.2, c.z + 0.001);
    else this.camera.position.set(c.x + r * 0.72, c.y + r * 0.55, c.z + r * 0.82);
    this.camera.lookAt(c); this.controls.target.copy(c); this.controls.update();
  }

  async handleAction(action: string): Promise<void> {
    if (action === 'close') { this.close(); return; }
    if (action.startsWith('angle:')) { this.setAngle(action.slice(6) as 'iso'); return; }
    if (action.startsWith('zoom:') && this.camera && this.controls) {
      const factor = action.endsWith(':in') ? 0.8 : 1.25;
      this.camera.position.sub(this.controls.target).multiplyScalar(factor).add(this.controls.target); this.controls.update(); return;
    }
    if (action === 'rotate' && this.controls) {
      this.controls.autoRotate = !this.controls.autoRotate;
      const b = this.root.querySelector<HTMLButtonElement>('[data-act="asset-view:rotate"]');
      b?.classList.toggle('on', this.controls.autoRotate); b?.setAttribute('aria-pressed', String(this.controls.autoRotate)); return;
    }
    if (action === 'clay' && this.object) {
      this.clay = !this.clay;
      if (!this.clayMaterial) this.clayMaterial = new THREE.MeshStandardMaterial({ color: '#b8c4cd', roughness: 0.68, metalness: 0.05 });
      this.object.traverse((o) => {
        const m = o as THREE.Mesh; if (!m.isMesh) return;
        if (this.clay) {
          for (const mat of Array.isArray(m.material) ? m.material : [m.material]) (mat as THREE.MeshStandardMaterial).wireframe = false;
          m.material = this.clayMaterial!;
        } else m.material = this.originalMaterials.get(m) ?? m.material;
      });
      const b = this.root.querySelector<HTMLButtonElement>('[data-act="asset-view:clay"]');
      b?.classList.toggle('on', this.clay); b?.setAttribute('aria-pressed', String(this.clay)); if (b) b.textContent = this.clay ? 'Clay' : 'Textures'; return;
    }
    if (action === 'play') {
      this.playing = !this.playing;
      const b = this.root.querySelector<HTMLButtonElement>('[data-act="asset-view:play"]');
      b?.classList.toggle('on', this.playing); b?.setAttribute('aria-pressed', String(this.playing)); if (b) b.textContent = this.playing ? 'Pause' : 'Play'; return;
    }
    if ((action === 'import' || action === 'place') && this.prepared && this.ownedTemplate) {
      const buttons = this.root.querySelectorAll<HTMLButtonElement>('.ap-actions button');
      buttons.forEach((b) => { b.disabled = true; b.title = 'Import in progress'; });
      try {
        await this.h.onImport(this.prepared, this.ownedTemplate, action === 'place');
        this.handedOff = true; this.close();
      } catch (e) {
        this.h.toast('Import failed', 'danger', e instanceof Error ? e.message : String(e));
        buttons.forEach((b) => { b.disabled = false; b.title = 'Retry import'; });
      }
    }
  }

  close(): void {
    ++this.openToken;
    cancelAnimationFrame(this.raf); this.raf = 0;
    const resize = (this.root as HTMLDivElement & { _resize?: () => void })._resize;
    if (resize) window.removeEventListener('resize', resize);
    this.controls?.dispose(); this.controls = null; this.mixer?.stopAllAction(); this.mixer = null;
    for (const m of this.materials) m.dispose(); this.materials = []; this.originalMaterials.clear(); this.clayMaterial?.dispose(); this.clayMaterial = null;
    const env = this.scene?.userData.envTarget as THREE.WebGLRenderTarget | undefined; env?.dispose();
    this.renderer?.dispose(); this.renderer?.forceContextLoss(); this.renderer = null;
    this.scene = null; this.camera = null; this.object = null; this.clips = []; this.activeAction = null;
    if (this.ownedTemplate && !this.handedOff) this.ownedTemplate.dispose();
    this.ownedTemplate = null; this.prepared = null; this.handedOff = false; this.clay = false; this.playing = true;
    this.root.hidden = true; this.root.innerHTML = '';
  }

  dispose(): void { this.close(); this.root.remove(); }
}
