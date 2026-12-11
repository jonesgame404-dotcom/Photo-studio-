import * as THREE from 'three';
import { TilesRenderer } from '3d-tiles-renderer';
import { GoogleCloudAuthPlugin, ReorientationPlugin, LoadRegionPlugin, SphereRegion } from '3d-tiles-renderer/plugins';

/**
 * READ-ONLY geographic backdrop: Google Maps Platform Photorealistic 3D Tiles
 * (or any standards-compliant OGC 3D Tiles 1.0/1.1 endpoint for self-hosted/local data).
 *
 * Compliance rules enforced here:
 *  - Never scraped: streaming goes through the official Map Tiles API session flow via GoogleCloudAuthPlugin.
 *  - Never editable: tiles live in a detached scene group excluded from picking, asset tools and saves.
 *  - No persistent caching of Google content: tiles exist only in GPU/heap memory for the session;
 *    LRU caches are disposed on disable. Only the non-secret geo configuration is saved with the city.
 *  - Attribution: live Google + third-party credits from getAttributions() are rendered whenever visible.
 *  - API keys are held in memory (optionally sessionStorage for the tab only), never in saves/localStorage/logs.
 */

export { DEFAULT_ENVIRONMENT, GEO_PRESETS, validateGeoSelection, sanitizeEnvironmentConfig } from './environmentConfig';
export type { BackdropQuality, BackdropStatus, EnvironmentConfig, GeoSelection } from './environmentConfig';
import { cloneEnvironmentConfig, DEFAULT_ENVIRONMENT, sanitizeEnvironmentConfig, validateGeoSelection } from './environmentConfig';
import type { BackdropQuality, BackdropStatus, EnvironmentConfig } from './environmentConfig';

/** Official Google logo used for required Map Tiles attribution (served by Google). */
export const GOOGLE_LOGO_URL = 'https://maps.gstatic.com/mapfiles/api-3/images/google_white5_hdpi.png';

/** API key vault: RAM by default; opt-in tab-session persistence only (never city saves / localStorage). */
export class SessionApiKeyVault {
  private mem = '';
  private static KEY = 'cbp.gmp.tabKey';

  get hasKey(): boolean {
    return this.mem.length > 0 || this.readSession().length > 0;
  }

  get(): string {
    return this.mem || this.readSession();
  }

  set(key: string, rememberForTab: boolean): void {
    this.mem = key.trim();
    try {
      if (rememberForTab && this.mem) sessionStorage.setItem(SessionApiKeyVault.KEY, this.mem);
      else sessionStorage.removeItem(SessionApiKeyVault.KEY);
    } catch { /* storage disabled: memory-only */ }
  }

  clear(): void {
    this.mem = '';
    try { sessionStorage.removeItem(SessionApiKeyVault.KEY); } catch { /* ignore */ }
  }

  private readSession(): string {
    try { return sessionStorage.getItem(SessionApiKeyVault.KEY) ?? ''; } catch { return ''; }
  }
}

function qualityToSSE(q: BackdropQuality): number {
  return q === 'high' ? 6 : q === 'performance' ? 24 : 12;
}

export class GoogleTilesBackdrop {
  readonly anchor = new THREE.Group();
  readonly vault = new SessionApiKeyVault();
  private tiles: TilesRenderer | null = null;
  private regionPlugin: LoadRegionPlugin | null = null;
  private region: SphereRegion | null = null;
  private reorientation: ReorientationPlugin | null = null;
  private cfg: EnvironmentConfig = cloneEnvironmentConfig(DEFAULT_ENVIRONMENT);
  private loadedModels = 0;
  private lastError = '';
  private streaming = false;
  private sessionStarted = false;
  private attr: Array<{ type: string; value: string }> = [];
  private ogcCopyright = '';
  private onLine = true;
  private generation = 0;
  private onlineHandler = (): void => { this.onLine = true; if (this.tiles && this.cfg.enabled) this.tiles.resetFailedTiles(); };
  private offlineHandler = (): void => { this.onLine = false; };

  constructor(private renderer: THREE.WebGLRenderer, private camera: THREE.PerspectiveCamera) {
    this.anchor.name = 'readonly-3d-tiles-backdrop';
    this.anchor.visible = false;
    // Read-only: never selectable/editable; participates in opaque depth pass as real geometry.
    this.anchor.userData.readOnlyGoogleBackdrop = true;
    this.anchor.raycast = () => undefined;
    if (typeof window !== 'undefined') {
      this.onLine = navigator.onLine;
      window.addEventListener('online', this.onlineHandler);
      window.addEventListener('offline', this.offlineHandler);
    }
  }

  get config(): EnvironmentConfig { return cloneEnvironmentConfig(this.cfg); }
  get active(): boolean { return this.cfg.enabled && this.tiles !== null; }

  private byteBudget(): { min: number; max: number } {
    const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 4;
    const mobile = /Android|iPhone|iPad/i.test(navigator.userAgent);
    const maxMB = mobile || mem <= 4 ? 192 : mem >= 8 ? 512 : 320;
    return { min: maxMB * 0.5 * 1024 * 1024, max: maxMB * 1024 * 1024 };
  }

  /**
   * Enables the backdrop. For provider 'google' a user-supplied Map Tiles API key is required;
   * network/session creation is delegated to the official GoogleCloudAuthPlugin.
   */
  async enable(cfg: EnvironmentConfig, apiKey?: string, rememberKey = false): Promise<void> {
    const err = validateGeoSelection(cfg.geo);
    if (err) throw new Error(err); // validate BEFORE storing keys or opening any network session
    if (apiKey !== undefined) this.vault.set(apiKey, rememberKey);
    this.disable(false);
    const gen = ++this.generation;
    this.cfg = sanitizeEnvironmentConfig({ ...cfg, enabled: true });
    this.lastError = '';
    this.loadedModels = 0;
    this.sessionStarted = false;

    const isGoogle = this.cfg.provider === 'google';
    const key = this.vault.get();
    if (isGoogle && !key) throw new Error('Enter your own Google Maps Platform API key (Map Tiles API enabled).');
    if (isGoogle && !this.onLine) {
      this.cfg.enabled = false;
      throw new Error('You are offline. Google Photorealistic 3D Tiles require connectivity for the initial session; the procedural city remains available offline.');
    }

    const url = isGoogle ? 'https://tile.googleapis.com/v1/3dtiles/root.json' : this.cfg.customUrl;
    if (!url) throw new Error('Provide an OGC 3D Tiles tileset.json URL.');
    const tiles = new TilesRenderer(url);
    this.tiles = tiles;
    tiles.errorTarget = qualityToSSE(this.cfg.geo.quality);
    tiles.maxDepth = 24;
    const budget = this.byteBudget();
    tiles.lruCache.minBytesSize = budget.min;
    tiles.lruCache.maxBytesSize = budget.max;
    tiles.lruCache.unloadPercent = 0.25;
    // Explicitly session-only: no service-worker/cache-storage writes.
    tiles.fetchOptions = { cache: 'no-store', credentials: 'omit' };
    tiles.setCamera(this.camera);
    tiles.setResolutionFromRenderer(this.camera, this.renderer);

    if (isGoogle) {
      tiles.registerPlugin(new GoogleCloudAuthPlugin({
        apiToken: key,
        autoRefreshToken: true,
        logoUrl: GOOGLE_LOGO_URL,
        useRecommendedSettings: false, // keep our explicit SSE/quality tier
        sessionOptions: { mapType: 'photorealistic', language: 'en-US', region: 'US' },
      }));
    }
    this.reorientation = new ReorientationPlugin(isGoogle
      ? { lat: THREE.MathUtils.degToRad(this.cfg.geo.latDeg), lon: THREE.MathUtils.degToRad(this.cfg.geo.lonDeg), height: 0, recenter: true }
      : { up: '+z', recenter: false }); // 3D Tiles local frame is +Z-up; preserve authored ground pivot (no sphere-center sink)
    tiles.registerPlugin(this.reorientation);
    this.regionPlugin = new LoadRegionPlugin();
    tiles.registerPlugin(this.regionPlugin);
    this.region = new SphereRegion({
      sphere: new THREE.Sphere(new THREE.Vector3(0, 0, 0), this.cfg.geo.radiusKm * 1000),
      errorTarget: qualityToSSE(this.cfg.geo.quality),
      mask: true,
    });
    this.regionPlugin.addRegion(this.region);

    if (!isGoogle) {
      // Surface OGC tileset copyrights through the same live attribution pipeline as Google credits.
      const self = this;
      tiles.registerPlugin({
        name: 'CBP_OGC_ATTRIBUTION',
        getAttributions(target: Array<{ type: string; value: string }>) {
          if (self.ogcCopyright && tiles.visibleTiles.size > 0) target.push({ type: 'string', value: self.ogcCopyright });
        },
      });
    }
    tiles.addEventListener('load-root-tileset', ({ tileset }) => {
      this.sessionStarted = true;
      const copyright = (tileset as { asset?: { copyright?: string } })?.asset?.copyright;
      if (typeof copyright === 'string') this.ogcCopyright = copyright;
    });
    tiles.addEventListener('tiles-load-start', () => { this.streaming = true; });
    tiles.addEventListener('tiles-load-end', () => { this.streaming = false; });
    tiles.addEventListener('load-model', ({ scene }) => {
      this.loadedModels++;
      scene.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (mesh.isMesh) {
          mesh.castShadow = false; // real-world shadows come from the city's own sun/CSM budget
          mesh.receiveShadow = true;
          mesh.userData.readOnlyGoogleBackdrop = true;
          mesh.raycast = () => undefined; // hard guarantee: backdrop never intercepts editing picks
        }
        o.layers.set(0);
      });
    });
    tiles.addEventListener('load-error', ({ error }) => {
      const msg = error instanceof Error ? error.message : String(error);
      // Never echo URLs (they may carry session tokens) into logs/status.
      this.lastError = /401|403|PERMISSION|API key/i.test(msg)
        ? 'Google Map Tiles API rejected the request (check API key, billing & Map Tiles API access).'
        : !this.onLine ? 'Connection lost — retaining session tiles in memory; procedural fallback active beyond loaded tiles.'
        : 'Tile streaming error. Check connectivity, API quota, or tileset URL.';
    });

    this.anchor.add(tiles.group);
    this.anchor.visible = true;
    this.positionAnchor(this.cfg.anchorX, 0, this.cfg.anchorZ);
    tiles.update();
    if (gen !== this.generation) { tiles.dispose(); return; }
  }

  positionAnchor(x: number, y: number, z: number): void {
    this.anchor.position.set(x, y, z);
    this.cfg.anchorX = x;
    this.cfg.anchorZ = z;
  }

  /** World-space AABB of the streamed backdrop (diagnostics / placement verification). */
  worldBounds(): { min: [number, number, number]; max: [number, number, number] } | null {
    if (!this.tiles || this.loadedModels === 0) return null;
    const box = new THREE.Box3().setFromObject(this.anchor);
    if (box.isEmpty()) return null;
    return { min: box.min.toArray() as [number, number, number], max: box.max.toArray() as [number, number, number] };
  }

  /** Per-frame camera + attribution sync. */
  update(): void {
    const t = this.tiles;
    if (!t || !this.cfg.enabled) return;
    t.setCamera(this.camera);
    t.setResolutionFromRenderer(this.camera, this.renderer);
    t.update();
    if (this.loadedModels > 0 || this.sessionStarted) {
      this.attr = t.getAttributions().map((a) => ({ type: String(a.type), value: String(a.value) }));
    }
  }

  get status(): BackdropStatus {
    const t = this.tiles;
    const pending = t ? ((t.downloadQueue as unknown as { items?: unknown[] })?.items?.length ?? 0) : 0;
    const visible = t?.visibleTiles.size ?? 0;
    const usedBytes = t ? ((t.lruCache as unknown as { cachedBytes?: number; usedBytes?: number }).cachedBytes ?? (t.lruCache as unknown as { usedBytes?: number }).usedBytes ?? 0) : 0;
    let state: BackdropStatus['state'] = 'off';
    if (this.cfg.enabled && t) {
      if (this.lastError && visible === 0) state = 'error';
      else if (!this.onLine) state = 'offline';
      else if (!this.sessionStarted) state = 'connecting';
      else if (this.streaming || pending > 0) state = 'streaming';
      else state = 'ready';
    }
    return {
      state,
      message: this.lastError || (state === 'connecting' ? 'Creating Map Tiles session & fetching root tileset…'
        : state === 'offline' ? 'Offline — previously streamed in-memory tiles remain visible; reconnect to continue.'
        : state === 'ready' ? 'Streaming region up to date.'
        : state === 'streaming' ? `Streaming photorealistic tiles (${visible} visible, ${pending} queued)…` : 'Backdrop disabled.'),
      visibleTiles: visible,
      pendingDownloads: pending,
      loadedModels: this.loadedModels,
      progress01: !t ? 0 : state === 'ready' ? 1 : this.streaming || pending > 0 ? Math.min(0.96, visible / Math.max(1, visible + pending)) : this.sessionStarted ? 0.15 : 0.05,
      online: this.onLine,
      cachedBytesEstimateMB: Math.round((usedBytes / (1024 * 1024)) * 10) / 10,
      provider: t ? this.cfg.provider : 'none',
      attributions: this.cfg.enabled ? this.attr.slice() : [],
    };
  }

  retry(): void {
    if (this.tiles) { this.lastError = ''; this.tiles.resetFailedTiles(); }
  }

  /** Disposes all streamed GPU/heap resources (terms-compliant: nothing persisted). */
  disable(clearConfig = true): void {
    this.generation++;
    if (this.tiles) {
      this.anchor.remove(this.tiles.group);
      try { this.tiles.dispose(); } catch { /* already disposed */ }
    }
    this.tiles = null;
    this.region = null;
    this.regionPlugin = null;
    this.reorientation = null;
    this.attr = [];
    this.ogcCopyright = '';
    this.loadedModels = 0;
    this.streaming = false;
    this.sessionStarted = false;
    this.anchor.visible = false;
    if (clearConfig) this.cfg.enabled = false;
  }

  dispose(): void {
    this.disable();
    this.vault.clear();
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onlineHandler);
      window.removeEventListener('offline', this.offlineHandler);
    }
  }
}
