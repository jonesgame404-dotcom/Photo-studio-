import type { GraphicsPreset } from '../sim/core/types';
import type { DisasterFrequency, DisasterKind, JunctionControl, OverlayId, RoadClassId, RoadToolMode, TerrainToolId, TransitMode, ZonePaintTool, ZoneType } from '../sim/core/types';
import { TICKS_PER_SECOND } from '../sim/core/types';
import { BUILDING_DEFS, MILESTONES, ROAD_DEFS, ZONE_DEFS, getBuildingDef } from '../sim/config/catalog';
import type { Id } from '../sim/core/types';
import { ROAD_ADDON_COST_PER_M, dollarsToCents } from '../sim/config/catalog';
import { nearestRoadEdge } from '../sim/roads/graph';
import type { RoadAddons, RoadRules } from '../sim/roads/graph';
import { GameWorld, type NewGameConfig } from '../sim/world/world';
import { CityRenderer, type FrameInteraction, type RenderStats } from '../render/cityRenderer';
import type { SelectionState } from '../render/previewView';
import { InputRouter, type InputAction, type ScreenPoint, type TapInfo } from '../input/inputRouter';
import {
  AutosaveController,
  BrowserStore,
  DEFAULT_SETTINGS,
  SaveManager,
  loadSettings,
  saveSettings,
  type SaveSlotId,
  type UiSettings,
} from '../persistence/saves';
import { ToolController, formatMoney, type ActionFeedback, type ToolGroup, type ToolKind } from './tools';
import { Hud, type PaletteId } from '../ui/hud';
import { SidePanels, type DrawerTab } from '../ui/panels';
import { DialogManager } from '../ui/dialogs';
import type { TaxRates } from '../sim/economy/economy';
import { ModelTool } from './modelTool';
import { AssetStudio } from '../ui/assetStudio';
import type { CategoryFilter } from '../assets3d/catalog';
import { groundY } from '../realism/customModels';
import { sanitizeEnvironmentConfig, validateGeoSelection, type GeoSelection } from '../tiles/environmentConfig';
import { esc } from '../ui/icons';

interface AndroidSaveBridge {
  beginExport(token: string, filename: string, mime: string, totalChunks: number): string;
  writeExportChunk(token: string, txId: string, index: number, chunk: string): void;
  finishExport(token: string, txId: string): void;
}

const HUD_EXACT = new Set([
  'open-pause', 'open-settings', 'rename-city', 'pause', 'undo', 'redo', 'quick-save',
  'zone-dezone', 'zone-district', 'b-snap-road', 'tr-loop', 'areas-aim', 'doz-all', 'doz-roads',
  'toggle-zones', 'toggle-grid', 'toggle-xray', 'toggle-minimap', 'toggle-cinematic',
  'tool-finish', 'tool-cancel', 'tool-inspect', 'pal-collapse', 'pal-expand', 'pal-close',
  'asset-close', 'asset-import', 'asset-continuous', 'asset-paste', 'asset-focus', 'asset-deselect',
  'asset-move-hint', 'asset-copy', 'asset-duplicate', 'asset-replace', 'asset-info', 'asset-delete',
  'asset-cancel-replace', 'asset-save-custom', 'env-open', 'conn-confirm', 'conn-cancel', 'conn-avoid-water', 'terr-use-target',
]);
const HUD_PREFIX = [
  'pal:', 'drawer:', 'speed:', 'road-class:', 'road-mode:', 'elev:', 'snap:', 'par-n:', 'par-gap:',
  'grid-r:', 'grid-c:', 'rb-r:', 'zone-type:', 'zone-brush:', 'brush-size:', 'build-cat:', 'build-def:',
  'b-angle:', 'infra-kind:', 'tr-mode:', 'terr-tool:', 'terr-falloff:', 'conn-kind:', 'conn-style:', 'unlock-idx:', 'overlay:',
  'asset-cat:', 'asset-pick:', 'asset-snap:', 'asset-rot:', 'asset-scale:', 'asset-elev:',
  'asset-tab:', 'asset-online:', 'asset-dl:', 'asset-mgr:', 'asset-view:', 'asset-archive:',
];
const PANEL_EXACT = new Set([
  'focus-sel', 'close-inspector', 'close-drawer', 'b-upgrade', 'b-rot-cw', 'b-rot-ccw', 'b-repair', 'b-demolish', 'b-move', 'b-duplicate', 'b-copy', 'b-replace', 'b-replace-def',
  'rd-demolish', 'jn-crosswalks', 'infra-demolish', 'dist-new', 'dist-paint', 'transit-new',
  'hist-undo', 'hist-redo', 'dis-cancel-aim', 'ev-nofocus', 'run-integrity', 'copy-digest', 'rd-speed',
]);
const PANEL_PREFIX = [
  'rd-rule:', 'rd-addon:', 'rd-elev:', 'rd-node:', 'jn-control:', 'select-road:', 'tax:', 'budget:',
  'loan-take:', 'loan-repay:', 'dist-select-paint:', 'dist-del:', 'dist-policy:', 'line-del:',
  'line-toggle:', 'line-fare:', 'dis-freq:', 'dis-here:', 'dis-aim:', 'focus-xz:', 'ev-filter:',
];
const DLG_EXACT = new Set([
  'close', 'menu-continue', 'menu-new', 'menu-load', 'pause', 'resume', 'save-mode', 'load-mode',
  'open-save', 'open-load', 'settings', 'help', 'main-menu', 'confirm-yes', 'new-start', 'export',
  'import', 'settings-preset', 'settings-toggle', 'settings-autosave', 'rename-save',
  'settings-realism-tier', 'settings-realism-toggle', 'settings-photo-season', 'settings-photo-auto',
  'open-environment', 'env-enable', 'env-custom-enable', 'env-disable', 'env-recenter', 'env-retry', 'env-clear-key',
]);
const DLG_PREFIX = ['save-slot:', 'del-slot:', 'continue-slot:', 'env-tab:'];

export function isKnownAction(act: string, kind: 'hud' | 'panel' | 'dlg'): boolean {
  if (kind === 'hud') return HUD_EXACT.has(act) || HUD_PREFIX.some((p) => act.startsWith(p) && act.length > p.length);
  if (kind === 'panel') return PANEL_EXACT.has(act) || PANEL_PREFIX.some((p) => act.startsWith(p) && act.length > p.length);
  return DLG_EXACT.has(act) || DLG_PREFIX.some((p) => act.startsWith(p) && act.length > p.length);
}

export class AppController {
  world: GameWorld;
  readonly renderer: CityRenderer;
  readonly saves: SaveManager;
  readonly autosave: AutosaveController;
  readonly tools: ToolController;
  readonly modelTool: ModelTool;
  readonly assetStudio: AssetStudio;
  readonly hud: Hud;
  readonly panels: SidePanels;
  readonly dialogs: DialogManager;
  readonly input: InputRouter;
  selection: SelectionState = { kind: 'none', id: 0 };
  settings: UiSettings = { ...DEFAULT_SETTINGS };
  eventFilter: 'all' | 'alerts' = 'all';
  disasterAim: DisasterKind | null = null;
  simStepMs = 0;
  simStepsLastFrame = 0;
  lastSimEventSeq = 0;
  private viewport: HTMLDivElement;
  private rafId = 0;
  private lastFrameMs = 0;
  private lastHudMs = 0;
  private lastPanelMs = 0;
  private lastHoverKey = '';
  private buildingClipboard: { id: Id; defId: string; angle: number } | null = null;
  private replaceDefId = '';
  private speedBeforeModal = 1;
  private readyPromise: Promise<void>;
  private booted = false;
  private modelDragging = false;
  private attributionEl!: HTMLDivElement;
  private lastEnvSync = 0;
  private lastAttrKey = '';
  private onVisibilityTrim = (): void => { if (document.hidden) this.renderer.trimMemory(false); };
  private onPageHideTrim = (): void => { this.renderer.trimMemory(true); };

  constructor(readonly mount: HTMLElement) {
    this.viewport = document.createElement('div');
    this.viewport.id = 'viewport';
    mount.appendChild(this.viewport);

    this.world = new GameWorld({ mapId: 'plains', seed: 2026, mode: 'career', cityName: 'Meridian Bay', disasters: 'normal' });
    this.world.setSpeed(1);
    this.speedBeforeModal = 1;

    this.saves = new SaveManager(new BrowserStore());
    this.renderer = new CityRenderer(this.viewport, {
      preset: 'medium',
      autoQuality: true,
      onContextLost: () => {
        this.hud.setContextBanner('Graphics context lost — simulation paused. Waiting for WebGL recovery…');
        this.speedBeforeModal = this.world.speedIndex || 1;
        this.world.setSpeed(0);
      },
      onContextRestored: () => {
        this.hud.setContextBanner(null);
        this.hud.invalidate();
        this.hud.toast('WebGL context restored — all scene resources rebuilt.', 'success');
      },
      onAutoScale: (scale) => {
        if (scale < 1) this.hud.toast(`Adaptive quality: render scale ${Math.round(scale * 100)}% to hold frame rate.`, 'info');
        this.hud.invalidate();
      },
    });

    this.tools = new ToolController({
      world: () => this.world,
      renderer: () => this.renderer,
      dragIntentFor: (kind) => (kind === 'inspect' || kind === 'transit_line' || kind === 'unlock_chunk' ? 'pan' : 'tool'),
      onFeedback: (f) => this.onToolFeedback(f),
      onChanged: () => { /* state read during next HUD tick */ },
    });

    this.hud = new Hud(mount, {
      world: () => this.world,
      tools: () => this.tools,
      settings: () => this.settings,
      onAction: (a, el) => this.onHudAction(a, el),
      onChange: (a, el) => this.onHudChange(a, el),
    }, this.renderer);

    this.modelTool = new ModelTool({
      world: () => this.world,
      renderer: () => this.renderer,
      library: () => this.renderer.assetLibrary,
      toast: (m, k, d) => this.hud.toast(m, k ?? 'info', d),
      changed: () => { this.assetStudio?.refreshOptionsValues(); this.assetStudio?.refreshInspector(true); this.hud.invalidate(); },
    });
    this.assetStudio = new AssetStudio(mount, {
      library: () => this.renderer.assetLibrary,
      tool: () => this.modelTool,
      onAction: (a, el) => this.onHudAction(a, el),
      onOpenEnvironment: () => this.openEnvironmentDialog(),
      placedModels: () => Array.from(this.world.customModels.models.values()),
      onAssetReady: (def, place) => {
        if (!place) return;
        if (this.modelTool.replacingId !== null) void this.modelTool.applyReplacement(def.id).then(() => this.assetStudio.renderAll());
        else { void this.modelTool.beginPlace(def.id); this.assetStudio.renderAll(); }
      },
      toast: (m, k, d) => this.hud.toast(m, k ?? 'info', d),
    });
    this.renderer.customModelView.onMissingAssets = (ids) => {
      this.hud.toast(`${ids.length} placed 3D asset${ids.length === 1 ? ' is' : 's are'} missing or unreadable.`, 'warning', `${ids.slice(0, 3).join(', ')} — open Asset Studio → Manager to replace or re-import.`);
    };
    // Asset Studio lives outside #hud so it keeps its own scroll/search state; route its actions too.
    const routeStudio = (e: Event) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
      if (!el || el.hasAttribute('disabled')) return;
      e.stopPropagation();
      this.onHudAction(el.dataset.act!, el);
    };
    this.assetStudio.root.addEventListener('click', routeStudio);
    this.assetStudio.inspector.addEventListener('click', routeStudio);
    document.addEventListener('visibilitychange', this.onVisibilityTrim);
    window.addEventListener('pagehide', this.onPageHideTrim);

    this.viewport.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types.includes('application/x-cbp-asset')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }
    });
    this.viewport.addEventListener('drop', (e) => {
      const id = e.dataTransfer?.getData('application/x-cbp-asset');
      if (!id || !this.renderer.assetLibrary.get(id)) return;
      e.preventDefault();
      const rect = this.viewport.getBoundingClientRect();
      const g = this.renderer.screenToGroundLocal(e.clientX - rect.left, e.clientY - rect.top, this.world);
      if (!g) return;
      const def = this.renderer.assetLibrary.get(id)!;
      this.modelTool.placeElev = def.defaultElev ?? 0;
      void this.modelTool.placeAt(id, g.x, g.z, def.defaultRotY ?? 0, def.defaultScale ?? 1, true).then((m) => {
        this.modelTool.select(m.id); this.hud.toast(`Placed ${def.name}.`, 'success');
      }).catch((err) => this.hud.toast('Cannot place dropped model', 'warning', err instanceof Error ? err.message : String(err)));
    });

    this.panels = new SidePanels(
      mount,
      () => ({ world: this.world, selection: this.selection, renderStats: this.renderer.stats, eventFilter: this.eventFilter, disasterAim: this.disasterAim }),
      (a, el) => this.onPanelAction(a, el),
      () => { this.tools.cancel(true); },
    );

    this.dialogs = new DialogManager(mount, {
      saves: () => this.saves,
      getSettings: () => this.settings,
      hasActiveCity: () => this.booted && !!this.world,
      toast: (m, k) => this.hud.toast(m, k === 'warning' ? 'warning' : k === 'danger' ? 'danger' : k === 'success' ? 'success' : 'info'),
      onNewGame: (cfg) => this.newGame(cfg),
      onSave: (slot) => this.saveToSlot(slot),
      onLoad: (slot) => this.loadFromSlot(slot),
      onDelete: async (slot) => { await this.saves.delete(slot); this.hud.toast(`Deleted ${slot.replace('-', ' ')}.`, 'info'); },
      onExport: () => this.exportSave(),
      onImport: (f) => this.importSave(f),
      onSettingsChanged: (s) => this.applySettings(s),
      onResume: () => this.resumeFromPause(),
      onReturnToMenu: () => this.openPause(true),
      onShowSaveLoad: (mode) => this.dialogs.open('saves', { saveMode: mode }),
      onRenameCity: (name) => {
        this.world.config.cityName = name;
        this.hud.invalidate();
        this.hud.toast(`City renamed to ${name}.`, 'success');
      },
    });

    this.attributionEl = document.createElement('div');
    this.attributionEl.id = 'tiles-attributions';
    this.attributionEl.hidden = true;
    mount.appendChild(this.attributionEl);

    this.dialogs.env = {
      getConfig: () => this.renderer.tilesBackdrop.active ? this.renderer.tilesBackdrop.config : this.world.environment,
      getStatus: () => this.renderer.tilesBackdrop.status,
      hasStoredKey: () => this.renderer.tilesBackdrop.vault.hasKey,
      enableGoogle: async (geo: GeoSelection, key: string, remember: boolean) => {
        const invalid = validateGeoSelection(geo);
        if (invalid) throw new Error(invalid);
        const cfg = sanitizeEnvironmentConfig({ ...this.world.environment, provider: 'google', geo, anchorX: this.renderer.target.x, anchorZ: this.renderer.target.z });
        await this.renderer.tilesBackdrop.enable(cfg, key, remember);
        this.renderer.tilesBackdrop.positionAnchor(cfg.anchorX, groundY(this.world, cfg.anchorX, cfg.anchorZ) + 1.2, cfg.anchorZ);
        this.world.environment = this.renderer.tilesBackdrop.config;
        this.syncEnvironmentUi(true);
      },
      enableOgc: async (url: string, geo: GeoSelection) => {
        const invalid = validateGeoSelection(geo);
        if (invalid) throw new Error(invalid);
        const cfg = sanitizeEnvironmentConfig({ ...this.world.environment, provider: 'ogc', customUrl: url, geo, anchorX: this.renderer.target.x, anchorZ: this.renderer.target.z });
        await this.renderer.tilesBackdrop.enable(cfg);
        this.renderer.tilesBackdrop.positionAnchor(cfg.anchorX, groundY(this.world, cfg.anchorX, cfg.anchorZ) + 0.4, cfg.anchorZ);
        this.world.environment = this.renderer.tilesBackdrop.config;
        this.syncEnvironmentUi(true);
      },
      disable: () => {
        this.renderer.tilesBackdrop.disable();
        this.world.environment = { ...this.world.environment, enabled: false };
        this.syncEnvironmentUi(true);
      },
      recenter: () => {
        const x = this.renderer.target.x, z = this.renderer.target.z;
        this.renderer.tilesBackdrop.positionAnchor(x, groundY(this.world, x, z) + 1.2, z);
        this.world.environment = this.renderer.tilesBackdrop.config;
      },
      retry: () => this.renderer.tilesBackdrop.retry(),
      clearKey: () => this.renderer.tilesBackdrop.vault.clear(),
    };

    this.autosave = new AutosaveController(this.saves, this.settings.autosaveSeconds, (msg, kind) => {
      this.hud.toast(msg, kind);
    });

    this.input = new InputRouter(this.renderer.canvas, {
      dragIntent: () => (this.modelTool.mode === 'placing' ? 'pan' : this.modelTool.active ? 'tool' : this.tools.dragIntent),
      isModalOpen: () => this.dialogs.isOpen,
      onTap: (t) => this.onTap(t),
      onSecondaryTap: () => { if (!this.dialogs.isOpen) { if (this.modelTool.cancel()) return; if (this.disasterAim) this.disasterAim = null; else this.tools.secondaryTap(); } },
      onDoubleTap: (t) => { if (!this.dialogs.isOpen) this.tools.doubleTap(t.x, t.y); },
      onLongPress: (t) => {
        if (this.dialogs.isOpen || this.modelTool.active) return;
        const g = this.renderer.screenToGroundLocal(t.x, t.y, this.world);
        if (!g) return;
        this.tools.cancel();
        this.selectAt(g.x, g.z);
        if (this.selection.kind !== 'none') this.hud.toast('Selected — use the inspector to move, copy, replace, or demolish.', 'info');
      },
      onHover: (p) => this.onHover(p),
      onStrokeStart: (s) => { if (this.dialogs.isOpen) return; this.modelDragging = this.modelTool.strokeStart(s.x, s.y); if (!this.modelDragging) this.tools.strokeStart(s.x, s.y, s.shiftKey); },
      onStrokeMove: (s) => { if (this.dialogs.isOpen) return; if (this.modelDragging) this.modelTool.strokeMove(s.x, s.y); else this.tools.strokeMove(s.x, s.y); },
      onStrokeEnd: (s) => { if (this.dialogs.isOpen) return; if (this.modelDragging) { this.modelDragging = false; this.modelTool.strokeEnd(); } else this.tools.strokeEnd(s.x, s.y); },
      onStrokeCancel: () => { if (this.modelDragging) { this.modelDragging = false; this.modelTool.strokeCancel(); } else this.tools.strokeCancel(); },
      onPan: (dx, dy) => { const k = this.settings.cameraPanSpeed; this.renderer.panBy(dx * k, dy * k); },
      onRotate: (dx, dy) => this.renderer.rotateBy(dx, dy),
      onZoom: (f, anchor) => {
        const factor = this.settings.invertZoom ? 1 / f : f;
        const r = this.renderer.canvas.getBoundingClientRect();
        this.renderer.zoomBy(factor, { x: r.left + anchor.x, y: r.top + anchor.y }, this.world);
      },
      onAction: (a) => this.onKeyAction(a),
    });

    this.renderer.bindWorld(this.world);
    this.renderer.focusOn(0, 0, 230);
    this.readyPromise = this.boot();
  }

  get ready(): Promise<void> { return this.readyPromise; }

  private async boot(): Promise<void> {
    try { this.settings = { ...DEFAULT_SETTINGS, ...(await loadSettings(this.saves.store)) }; } catch { /* defaults */ }
    this.applySettings(this.settings, false);
    await this.renderer.assetsReady;
    this.autosave.intervalSeconds = this.settings.autosaveSeconds;
    this.booted = true;
    this.lastFrameMs = performance.now();
    this.hud.update(true);
    this.dialogs.open('menu');
    this.rafId = requestAnimationFrame(this.frame);
  }

  // ================================= LIFECYCLE =================================

  async newGame(cfg: NewGameConfig): Promise<void> {
    const w = new GameWorld(cfg);
    this.bindNewWorld(w);
    this.autosave.playSeconds = 0;
    this.dialogs.close();
    this.hud.toast(`Welcome to ${w.config.cityName} — ${w.mode.name} on ${w.terrain.mapId}.`, 'success', w.mode.missions ? 'Open Goals for career missions.' : undefined);
  }

  private bindNewWorld(w: GameWorld): void {
    this.tools.cancel(true);
    this.modelTool.reset();
    this.assetStudio.close();
    this.modelDragging = false;
    this.world = w;
    this.selection = { kind: 'none', id: 0 };
    this.disasterAim = null;
    const allEvents = w.events.all();
    this.lastSimEventSeq = allEvents.length > 0 ? allEvents[allEvents.length - 1].seq : 0;
    this.renderer.bindWorld(w);
    this.restoreEnvironmentBackdrop(w);
    this.renderer.focusOn(0, 0, 230);
    this.panels.closeDrawer();
    this.panels.invalidate();
    this.hud.setPalette('none');
    this.hud.setContextBanner(null);
    this.hud.invalidate();
    this.tools.activate({ kind: 'inspect', group: 'inspect', label: 'Inspect' });
    this.hud.update(true);
  }

  async saveToSlot(slot: SaveSlotId): Promise<void> {
    const prev = this.world.speedIndex;
    if (prev > 0) this.world.setSpeed(0);
    try {
      const s = await this.saves.save(slot, this.world, this.autosave.playSeconds);
      this.settings = { ...this.settings, lastSlot: slot };
      void saveSettings(this.saves.store, this.settings);
      this.hud.toast(`Saved ${this.world.config.cityName} to ${slot.replace('-', ' ')}.`, 'success', s.recoveredFrom ? `Previous copy recovered from ${s.recoveredFrom}` : undefined);
    } catch (err) {
      this.hud.toast('Save failed', 'danger', err instanceof Error ? err.message : String(err));
    } finally {
      if (prev > 0 && !this.dialogs.isOpen) this.world.setSpeed(prev);
    }
  }

  async loadFromSlot(slot: SaveSlotId): Promise<void> {
    try {
      const { world, summary } = await this.saves.load(slot);
      this.bindNewWorld(world);
      this.autosave.restorePlaySeconds(summary.meta?.playSeconds ?? 0);
      this.dialogs.close();
      this.hud.toast(`Loaded ${world.config.cityName} from ${slot.replace('-', ' ')}.`, 'success', summary.recoveredFrom ? `Recovered from ${summary.recoveredFrom} after checksum check.` : undefined);
    } catch (err) {
      this.hud.toast(`Could not load ${slot.replace('-', ' ')}`, 'danger', err instanceof Error ? err.message : String(err));
    }
  }

  async exportSave(): Promise<void> {
    try {
      const text = await this.saves.exportText(this.world, this.autosave.playSeconds);
      const safe = this.world.config.cityName.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '') || 'city';
      const filename = `${safe}-Y${this.world.weather.year}M${this.world.weather.month}D${this.world.weather.day}.cbpsave`;
      const bridge = (window as unknown as { AndroidSaveBridge?: AndroidSaveBridge }).AndroidSaveBridge;
      if (bridge?.beginExport) {
        // Android WebView: stream base64 chunks to Java, then let the user pick a SAF destination.
        // exportText() yields ASCII-only 'CBPG1:/CBPS1:' + base64, so fixed-width
        // UTF-16 slicing can never split a surrogate pair across bridge messages.
        const CHUNK = 49152;
        const total = Math.max(1, Math.ceil(text.length / CHUNK));
        const token = window.__cbpNativeToken?.() ?? '';
        const tx = bridge.beginExport(token, filename, 'text/plain', total);
        if (!tx) throw new Error('Android export bridge is busy.');
        for (let i = 0; i < total; i++) bridge.writeExportChunk(token, tx, i, text.slice(i * CHUNK, (i + 1) * CHUNK));
        bridge.finishExport(token, tx);
        this.hud.toast('Choose where to save your .cbpsave file.', 'info');
        return;
      }
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      this.hud.toast('Exported checksummed .cbpsave file.', 'success');
    } catch (err) {
      this.hud.toast('Export failed', 'danger', err instanceof Error ? err.message : String(err));
    }
  }

  async importSave(file: File): Promise<void> {
    try {
      if (file.size > 64 * 1024 * 1024) throw new Error('File exceeds 64 MB limit.');
      let text: string;
      try { text = await file.text(); }
      catch { throw new Error('Could not read the selected file. Re-select the .cbpsave file and try again.'); }
      const { world, summary } = await this.saves.importText(text);
      this.bindNewWorld(world);
      this.autosave.restorePlaySeconds(summary.meta?.playSeconds ?? 0);
      this.dialogs.close();
      this.hud.toast(`Imported ${world.config.cityName} (${file.name}).`, 'success');
    } catch (err) {
      this.hud.toast('Import rejected', 'danger', err instanceof Error ? err.message : String(err));
    }
  }

  applySettings(s: UiSettings, persist = true): void {
    this.settings = { ...s };
    if (s.preset === 'auto') {
      this.renderer.applyPreset('medium');
      this.renderer.setAutoQuality(true);
    } else {
      this.renderer.setAutoQuality(s.autoQuality);
      this.renderer.applyPreset(s.preset as GraphicsPreset);
    }
    this.renderer.applyRealismSettings(s.realism);
    if (this.autosave) this.autosave.intervalSeconds = s.autosaveSeconds;
    if (persist) void saveSettings(this.saves.store, this.settings).catch(() => undefined);
    this.hud.invalidate();
  }

  private openPause(titleMenu = false): void {
    this.speedBeforeModal = this.world.speedIndex || 1;
    this.world.setSpeed(0);
    this.dialogs.open(titleMenu ? 'menu' : 'pause');
    this.hud.invalidate();
  }

  private resumeFromPause(): void {
    if (this.world.speedIndex === 0) this.world.setSpeed(this.speedBeforeModal || 1);
    this.hud.invalidate();
  }

  // ================================= FRAME LOOP =================================

  private frame = (now: number): void => {
    this.rafId = requestAnimationFrame(this.frame);
    const rawDt = (now - this.lastFrameMs) / 1000;
    this.lastFrameMs = now;
    if (document.hidden) return;
    const dt = Math.max(0, Math.min(0.1, rawDt || 0));

    const modalPauses = this.dialogs.kind === 'pause' || this.dialogs.kind === 'menu';
    if (!modalPauses && !this.renderer.stats.contextLost) {
      const t0 = performance.now();
      this.simStepsLastFrame = this.world.advanceRealSeconds(dt, 20);
      if (this.simStepsLastFrame > 0) {
        const ms = performance.now() - t0;
        this.simStepMs += (ms / this.simStepsLastFrame - this.simStepMs) * 0.1;
      }
    } else {
      this.simStepsLastFrame = 0;
    }
    this.autosave.update(this.world, dt, this.dialogs.isOpen);
    this.input.update(dt);

    const interaction: FrameInteraction = {
      ghost: this.tools.ghost,
      brush: this.tools.brush,
      selection: this.selection,
      showZones: this.hud.showZones,
      showGrid: this.hud.showGrid,
      undergroundXray: this.hud.undergroundXray,
      cinematic: this.hud.cinematic,
    };
    const stats = this.renderer.render(this.world, this.world.tickAlpha, dt, interaction);

    this.scanSimEvents();
    if (now - this.lastHudMs > 180) {
      this.lastHudMs = now;
      this.hud.update(false, stats, this.panels.tab);
    }
    if (now - this.lastEnvSync > 500) { this.lastEnvSync = now; this.syncEnvironmentUi(); }
    this.assetStudio.inspector.classList.toggle('cinematic-hidden', this.hud.cinematic);
    this.assetStudio.refreshInspector();
    if (now - this.lastPanelMs > 450) {
      this.lastPanelMs = now;
      this.panels.refresh();
    }
  };

  private scanSimEvents(): void {
    const all = this.world.events.all();
    for (let i = all.length - 1; i >= 0; i--) {
      const e = all[i];
      if (e.seq <= this.lastSimEventSeq) break;
      if (e.severity === 'danger' || e.type === 'milestone' || e.type === 'mission' || e.type === 'disaster' || e.type === 'fire_started' || e.type === 'fire_extinguished' || e.type === 'area_unlocked') {
        const kind = e.severity === 'danger' ? 'danger' : e.severity === 'warning' ? 'warning' : e.severity === 'success' || e.type === 'milestone' || e.type === 'mission' ? 'success' : 'info';
        this.hud.toast(e.title, kind, e.detail);
      }
    }
    if (all.length) this.lastSimEventSeq = Math.max(this.lastSimEventSeq, all[all.length - 1].seq);
  }

  // ================================= POINTER =================================

  private onTap(t: TapInfo): void {
    if (this.dialogs.isOpen) return;
    if (this.modelTool.active) { this.modelTool.tap(t.x, t.y, t.shiftKey); return; }
    if (this.tools.state.kind === 'inspect') {
      const mid = this.renderer.pickCustomModelLocal(t.x, t.y);
      if (mid !== null) { this.selection = { kind: 'none', id: 0 }; this.panels.invalidate(); this.modelTool.select(mid); return; }
    }
    const g = this.renderer.screenToGroundLocal(t.x, t.y, this.world);
    if (!g) return;
    if (this.disasterAim) {
      const kind = this.disasterAim;
      const ok = this.world.triggerDisaster(kind, { x: g.x, z: g.z });
      this.hud.toast(ok ? `Triggered ${kind} at target.` : `Could not trigger ${kind} here.`, ok ? 'warning' : 'danger', ok ? 'Responders will dispatch from active facilities.' : 'Try a building/road or valid terrain target.');
      this.disasterAim = null;
      this.panels.invalidate();
      return;
    }
    if (this.tools.state.kind === 'inspect') {
      this.selectAt(g.x, g.z);
      return;
    }
    this.tools.tap(t.x, t.y, t.shiftKey);
  }

  private selectAt(x: number, z: number): void {
    const hit = this.world.pickAt(x, z);
    // Prefer junction when tapping right on a multi-way node.
    const near = nearestRoadEdge(this.world.roads, { x, z }, 14);
    if (near && hit.kind !== 'vehicle' && hit.kind !== 'building') {
      for (const nid of [near.edge.a, near.edge.b]) {
        const n = this.world.roads.nodes.get(nid);
        if (n && n.edges.length >= 3 && Math.hypot(n.x - x, n.z - z) <= Math.max(5, ROAD_DEFS[near.edge.roadClass].width * 0.45)) {
          this.selection = { kind: 'node', id: nid };
          this.panels.closeDrawer();
          this.panels.invalidate();
          return;
        }
      }
    }
    if (hit.kind === 'building') this.selection = { kind: 'building', id: hit.id };
    else if (hit.kind === 'road') this.selection = { kind: 'road', id: hit.id };
    else if (hit.kind === 'vehicle') this.selection = { kind: 'transit', id: hit.id };
    else if (hit.kind === 'infra') this.selection = { kind: 'infra', id: hit.id };
    else this.selection = { kind: 'none', id: 0 };
    this.panels.closeDrawer();
    this.panels.invalidate();
    this.panels.refresh(true);
  }

  private onHover(p: ScreenPoint | null): void {
    if (this.dialogs.isOpen) return;
    if (this.modelTool.mode === 'placing') { if (p) this.modelTool.hover(p.x, p.y); return; }
    if (!p) { this.tools.clearHover(); this.lastHoverKey = ''; return; }
    const key = `${Math.round(p.x)}:${Math.round(p.y)}`;
    if (key === this.lastHoverKey) return;
    this.lastHoverKey = key;
    this.tools.hover(p.x, p.y);
  }

  private onToolFeedback(f: ActionFeedback): void {
    const money = f.committed && (f.costCents || f.refundCents)
      ? [f.costCents ? `Cost ${formatMoney(f.costCents)}` : '', f.refundCents ? `Refund ${formatMoney(f.refundCents)}` : ''].filter(Boolean).join(' · ')
      : undefined;
    this.hud.toast(f.message, f.ok ? (f.committed ? 'success' : 'info') : 'danger', [money, f.detail].filter(Boolean).join(' — ') || undefined);
    if (!f.ok && 'vibrate' in navigator) { try { navigator.vibrate?.(25); } catch { /* unsupported */ } }
    this.hud.invalidate();
    this.panels.invalidate();
  }

  // ================================= HUD ACTIONS =================================

  private onHudAction(act: string, _el: HTMLElement): void {
    const t = this.tools;
    const s = t.state;
    const w = this.world;
    const num = (a: string) => Number(a.split(':')[1]);
    const arg = (a: string) => a.slice(a.indexOf(':') + 1);

    if (act.startsWith('pal:')) {
      const id = arg(act) as PaletteId;
      this.panels.closeDrawer();
      this.selection = { kind: 'none', id: 0 };
      this.openPalette(id);
      return;
    }
    if (act.startsWith('drawer:')) {
      const tab = arg(act) as Exclude<DrawerTab, 'none'>;
      this.hud.setPalette('none');
      if (tab === 'events' && w.events.unreadAlerts > 0) {
        this.eventFilter = 'alerts';
        w.events.markAlertsRead();
      }
      this.panels.openDrawer(tab);
      this.hud.invalidate();
      return;
    }
    switch (act) {
      case 'env-open': this.openEnvironmentDialog(); return;
      case 'asset-close': this.openPalette('inspect'); return;
      case 'asset-import': this.assetStudio.triggerImport(); return;
      case 'asset-continuous': this.modelTool.continuous = !this.modelTool.continuous; this.assetStudio.renderAll(); return;
      case 'asset-paste': this.modelTool.pasteAt(); return;
      case 'asset-copy': this.modelTool.copy(); this.assetStudio.renderAll(); return;
      case 'asset-duplicate': this.modelTool.duplicate(); return;
      case 'asset-delete': this.modelTool.remove(); return;
      case 'asset-replace': {
        const id = this.modelTool.selectedId;
        if (id !== null) { this.modelTool.beginReplace(id); this.openPalette('models'); this.assetStudio.renderAll(); }
        return;
      }
      case 'asset-cancel-replace': this.modelTool.cancel(); this.assetStudio.renderAll(); return;
      case 'asset-info': this.assetStudio.toggleDetails(); return;
      case 'asset-save-custom': {
        const m = this.modelTool.selected;
        if (m) void this.renderer.assetLibrary.saveCustomPreset(m).then((def) => {
          this.hud.toast(`Saved custom asset: ${def.name}`, 'success', 'Reusable scale, rotation and elevation preset added to My Assets → Custom.');
          this.assetStudio.renderAll();
        }).catch((e) => this.hud.toast('Could not save custom asset', 'danger', e instanceof Error ? e.message : String(e)));
        return;
      }
      case 'asset-deselect': this.modelTool.select(null); return;
      case 'asset-focus': { const m = this.modelTool.selected; if (m) this.renderer.focusOn(m.x, m.z, Math.min(this.renderer.distance, 120)); return; }
      case 'asset-move-hint': this.hud.toast('Drag the selected model with one finger or left mouse. Two fingers pan/zoom; R/T rotate.', 'info'); return;
      case 'open-pause': this.openPause(); return;
      case 'open-settings': this.dialogs.open('settings'); return;
      case 'rename-city': this.dialogs.open('rename', { title: w.config.cityName }); return;
      case 'pause': w.togglePause(); break;
      case 'undo': {
        const r = w.undo();
        this.hud.toast(r.ok ? `Undid: ${r.label}` : 'Nothing undone', r.ok ? 'info' : 'warning', r.error);
        this.afterWorldEdit(); return;
      }
      case 'redo': {
        const r = w.redo();
        this.hud.toast(r.ok ? `Redid: ${r.label}` : 'Nothing redone', r.ok ? 'info' : 'warning', r.error);
        this.afterWorldEdit(); return;
      }
      case 'quick-save': void this.saveToSlot('quick'); return;
      case 'zone-dezone': t.activate({ kind: 'dezone', group: 'zones', label: 'De-zone' }); break;
      case 'zone-district': {
        if (!s.districtId) {
          const list = Array.from(w.zones.districts.values());
          if (list.length) t.adjust({ districtId: list[0].id });
          else { const d = w.createDistrict(); t.adjust({ districtId: d.id }); this.hud.toast(`Created ${d.name} — paint it on the map.`, 'info'); }
        }
        t.activate({ kind: 'district_paint', group: 'zones', label: 'District Paint' }); break;
      }
      case 'b-snap-road': t.adjust({ snapBuildingToRoad: !s.snapBuildingToRoad }); return;
      case 'tr-loop': t.adjust({ transitLoop: !s.transitLoop }); return;
      case 'areas-aim': t.activate({ kind: 'unlock_chunk', group: 'areas', label: 'Unlock Area' }); this.hud.showGrid = true; break;
      case 'doz-all': t.activate({ kind: 'bulldoze', group: 'bulldoze', label: 'Bulldoze' }); break;
      case 'doz-roads': t.activate({ kind: 'road_demolish', group: 'bulldoze', label: 'Demolish Roads' }); break;
      case 'toggle-zones': this.hud.showZones = !this.hud.showZones; break;
      case 'toggle-grid': this.hud.showGrid = !this.hud.showGrid; break;
      case 'toggle-xray': this.hud.undergroundXray = !this.hud.undergroundXray; break;
      case 'toggle-minimap': this.hud.showMinimap = !this.hud.showMinimap; break;
      case 'toggle-cinematic': this.hud.setCinematic(!this.hud.cinematic); return;
      case 'conn-confirm': t.confirmConnection(); return;
      case 'conn-cancel': t.cancel(); return;
      case 'conn-avoid-water': t.adjust({ connectionAvoidWater: !s.connectionAvoidWater }); break;
      case 'terr-use-target': t.adjust({ terrainUseTarget: !s.terrainUseTarget }); break;
      case 'tool-finish': t.finishChain(); return;
      case 'tool-cancel': t.cancel(); return;
      case 'tool-inspect': this.openPalette('inspect'); return;
      case 'pal-collapse': this.hud.paletteCollapsed = true; break;
      case 'pal-expand': this.hud.paletteCollapsed = false; break;
      case 'pal-close': this.openPalette('inspect'); return;
      default: break;
    }

    if (/^asset-(tab|online|dl|mgr|view|archive):/.test(act)) { void this.assetStudio.handleAction(act); return; }
    if (act.startsWith('asset-cat:')) { this.assetStudio.setCategory(arg(act) as CategoryFilter); return; }
    else if (act.startsWith('asset-pick:')) {
      const id = arg(act);
      if (this.modelTool.replacingId !== null) { void this.modelTool.applyReplacement(id).then(() => this.assetStudio.renderAll()); }
      else { void this.modelTool.beginPlace(id); this.assetStudio.renderAll(); this.hud.toast('Tap the map to place. Drag after placing to move; R/T rotates.', 'info'); }
      return;
    }
    else if (act.startsWith('asset-snap:')) {
      const k = arg(act);
      const sn = this.modelTool.snap;
      if (k === 'road') sn.roadSnap = !sn.roadSnap;
      else if (k === 'grid') sn.gridSnap = !sn.gridSnap;
      else if (k === 'angle') sn.angleSnap = !sn.angleSnap;
      this.assetStudio.renderAll();
      return;
    }
    else if (act.startsWith('asset-rot:')) { this.modelTool.rotate((num(act) * Math.PI) / 180); return; }
    else if (act.startsWith('asset-scale:')) { this.modelTool.adjustScale(num(act)); this.assetStudio.refreshOptionsValues(); return; }
    else if (act.startsWith('asset-elev:')) { this.modelTool.adjustElevation(num(act)); this.assetStudio.refreshOptionsValues(); return; }
    if (act.startsWith('speed:')) w.setSpeed(num(act));
    else if (act.startsWith('road-class:')) {
      const rc = arg(act) as RoadClassId;
      if (s.kind === 'road' && (s.roadMode === 'upgrade' || s.roadMode === 'replace')) t.adjust({ roadClass: rc });
      else t.activate({ kind: 'road', group: 'roads', label: ROAD_DEFS[rc].name, roadClass: rc, roadMode: s.roadMode === 'upgrade' || s.roadMode === 'replace' || s.roadMode === 'elevation' ? 'straight' : s.roadMode });
    } else if (act.startsWith('road-mode:')) {
      const m = arg(act) as RoadToolMode | 'demolish';
      if (m === 'demolish') t.activate({ kind: 'road_demolish', group: 'roads', label: 'Demolish Roads' });
      else t.activate({ kind: 'road', group: 'roads', label: `${m[0].toUpperCase()}${m.slice(1)} Road`, roadMode: m });
    } else if (act.startsWith('elev:')) t.adjust({ elevation: num(act) as -1 | 0 | 1 | 2 });
    else if (act.startsWith('snap:')) {
      const k = arg(act) as keyof typeof s.snap;
      t.adjust({ snap: { ...s.snap, [k]: !s.snap[k] } });
    } else if (act.startsWith('par-n:')) t.adjust({ parallelCount: clampInt(s.parallelCount + num(act), 1, 3) });
    else if (act.startsWith('par-gap:')) t.adjust({ parallelGap: clampInt(s.parallelGap + num(act), 4, 40) });
    else if (act.startsWith('grid-r:')) t.adjust({ gridRows: clampInt(s.gridRows + num(act), 2, 8) });
    else if (act.startsWith('grid-c:')) t.adjust({ gridCols: clampInt(s.gridCols + num(act), 2, 8) });
    else if (act.startsWith('rb-r:')) t.adjust({ roundaboutRadius: clampInt(s.roundaboutRadius + num(act), 14, 36) });
    else if (act.startsWith('zone-type:')) {
      const z = Number(arg(act)) as ZoneType;
      t.activate({ kind: 'zone', group: 'zones', label: ZONE_DEFS[z].name, zone: z });
      this.hud.showZones = true;
    } else if (act.startsWith('zone-brush:')) t.adjust({ zoneBrush: arg(act) as ZonePaintTool });
    else if (act.startsWith('brush-size:')) t.adjust({ brushSize: clampInt(s.brushSize + num(act), 1, 12) });
    else if (act.startsWith('build-cat:')) { this.hud.buildCat = arg(act) as typeof this.hud.buildCat; this.hud.invalidate(); }
    else if (act.startsWith('build-def:')) {
      const id = arg(act);
      t.activate({ kind: 'building', group: 'buildings', label: BUILDING_DEFS[id]?.name ?? id, buildingDefId: id });
    } else if (act.startsWith('b-angle:')) t.rotatePlacement((num(act) * Math.PI) / 180);
    else if (act.startsWith('infra-kind:')) {
      const k = arg(act) as import('../sim/core/types').InfraKind;
      t.activate({ kind: 'infra', group: 'infra', label: k.replace(/_/g, ' '), infraKind: k });
    } else if (act.startsWith('conn-kind:')) {
      const kind = arg(act) as import('../sim/world/connectionPlanner').ConnectionKind;
      const elevation = kind === 'bridge' ? Math.max(1, s.elevation) as typeof s.elevation : kind === 'tunnel' || kind === 'metro_tunnel' ? -1 : s.elevation;
      t.activate({ kind: 'connection', group: 'connect', label: `A→B ${kind.replace(/_/g, ' ')}`, connectionKind: kind, elevation });
    } else if (act.startsWith('conn-style:')) {
      t.adjust({ connectionStyle: arg(act) as import('../sim/world/connectionPlanner').ConnectionRouteStyle });
    } else if (act.startsWith('terr-falloff:')) {
      t.adjust({ terrainFalloff: arg(act) as import('../sim/core/types').BrushFalloff });
    } else if (act.startsWith('tr-mode:')) {
      const m = arg(act) as TransitMode;
      t.activate({ kind: 'transit_line', group: 'transit', label: `${m} line`, transitMode: m });
    } else if (act.startsWith('terr-tool:')) {
      const id = arg(act) as TerrainToolId;
      t.activate({ kind: 'terrain', group: 'terrain', label: `Terrain: ${id.replace(/_/g, ' ')}`, terrainTool: id });
    } else if (act.startsWith('unlock-idx:')) {
      const idx = num(act);
      const res = w.unlockChunk(idx);
      this.onToolFeedback({ ok: res.committed, committed: res.committed, message: res.committed ? `Unlocked area ${idx + 1}` : res.errors[0]?.message ?? 'Area locked', costCents: res.costCents });
    } else if (act.startsWith('overlay:')) {
      w.setOverlay(arg(act) as OverlayId);
      if (arg(act) === 'zoning') this.hud.showZones = true;
    }
    this.hud.update(true, this.renderer.stats, this.panels.tab);
  }

  private onHudChange(act: string, el: HTMLInputElement | HTMLSelectElement): void {
    const v = Number((el as HTMLInputElement).value);
    if (act === 'terr-radius') {
      this.tools.adjust({ terrainRadius: Math.max(8, Math.min(72, v)) });
      const out = this.hud.root.querySelector('#tr-rad-out');
      if (out) out.textContent = `${v}m`;
    } else if (act === 'terr-strength') {
      this.tools.adjust({ terrainStrength: Math.max(0.1, Math.min(1, v)) });
      const out = this.hud.root.querySelector('#tr-str-out');
      if (out) out.textContent = `${Math.round(v * 100)}%`;
    } else if (act === 'terr-target') {
      this.tools.adjust({ terrainTargetHeight: clampInt(v, -12, 70) });
    } else if (act === 'road-grade' || act === 'conn-grade') {
      this.tools.adjust({ maxGradePct: clampInt(v, 4, 20) });
    } else if (act === 'conn-road-class') {
      const rc = el.value as import('../sim/core/types').RoadClassId;
      if (ROAD_DEFS[rc]) this.tools.adjust({ roadClass: rc });
    }
  }

  private openPalette(id: PaletteId): void {
    if (id !== 'models') { this.assetStudio.close(); if (this.modelTool.replacingId === null) this.modelTool.cancel(); }
    if (id === 'models') {
      this.tools.cancel(true);
      this.tools.activate({ kind: 'inspect', group: 'inspect', label: 'Inspect' });
      this.selection = { kind: 'none', id: 0 };
      this.hud.setPalette('models', true);
      this.assetStudio.open();
      return;
    }
    const t = this.tools;
    const s = t.state;
    if (id === 'inspect' || id === 'none') {
      t.activate({ kind: 'inspect', group: 'inspect', label: 'Inspect' });
      this.hud.setPalette('none');
      return;
    }
    this.hud.setPalette(id, true);
    switch (id) {
      case 'connect':
        if (s.kind !== 'connection') t.activate({ kind: 'connection', group: 'connect', label: 'A→B Connection', connectionKind: s.connectionKind });
        break;
      case 'roads':
        if (s.group !== 'roads' || (s.kind !== 'road' && s.kind !== 'road_demolish')) t.activate({ kind: 'road', group: 'roads', label: `${ROAD_DEFS[s.roadClass].name}`, roadMode: 'straight' });
        break;
      case 'zones':
        if (s.group !== 'zones') t.activate({ kind: 'zone', group: 'zones', label: ZONE_DEFS[s.zone].name, zone: s.zone });
        this.hud.showZones = true;
        break;
      case 'buildings':
        t.activate({ kind: 'building', group: 'buildings', label: BUILDING_DEFS[s.buildingDefId]?.name ?? 'Place Building', buildingDefId: s.buildingDefId });
        break;
      case 'infra':
        t.activate({ kind: 'infra', group: 'infra', label: 'Networks', infraKind: s.infraKind });
        break;
      case 'transit':
        t.activate({ kind: 'transit_line', group: 'transit', label: 'Transit Line', transitMode: s.transitMode });
        break;
      case 'terrain':
        t.activate({ kind: 'terrain', group: 'terrain', label: `Terrain: ${s.terrainTool.replace(/_/g, ' ')}`, terrainTool: s.terrainTool });
        break;
      case 'areas':
        t.activate({ kind: 'unlock_chunk', group: 'areas', label: 'Unlock Area' });
        this.hud.showGrid = true;
        break;
      case 'bulldoze':
        t.activate({ kind: 'bulldoze', group: 'bulldoze', label: 'Bulldoze' });
        break;
      case 'overlays':
        t.activate({ kind: 'inspect', group: 'inspect', label: 'Inspect' });
        break;
    }
    this.hud.update(true, this.renderer.stats, this.panels.tab);
  }

  // ================================= PANEL ACTIONS =================================

  private onPanelAction(act: string, el: HTMLElement): void {
    const w = this.world;
    const sel = this.selection;
    const parts = act.split(':');
    const head = parts[0];
    const a1 = parts[1];
    const a2 = parts[2];

    switch (act) {
      case 'hist-undo': this.onHudAction('undo', el); return;
      case 'hist-redo': this.onHudAction('redo', el); return;
      case 'close-inspector': this.selection = { kind: 'none', id: 0 }; this.panels.invalidate(); this.panels.refresh(true); return;
      case 'close-drawer': this.panels.closeDrawer(); this.hud.invalidate(); return;
      case 'focus-sel': this.focusSelection(); return;
      case 'b-upgrade': if (sel.kind === 'building') this.reportSimple(w.upgradeBuilding(sel.id), 'Building upgraded'); break;
      case 'b-rot-cw': case 'b-rot-ccw':
        if (sel.kind === 'building') {
          const b = w.buildings.buildings.get(sel.id);
          if (b) this.reportSimple(w.rotateBuilding(sel.id, b.angle + (act === 'b-rot-cw' ? 1 : -1) * Math.PI / 12), 'Building rotated');
        }
        break;
      case 'b-repair': if (sel.kind === 'building') this.reportSimple(w.repairBuilding(sel.id), 'Building repaired'); break;
      case 'b-move':
        if (sel.kind === 'building') { this.beginBuildingEdit(sel.id, 'move'); }
        return;
      case 'b-duplicate':
        if (sel.kind === 'building') { this.beginBuildingEdit(sel.id, 'duplicate'); }
        return;
      case 'b-copy':
        if (sel.kind === 'building') { const b = w.buildings.buildings.get(sel.id); if (b) { this.buildingClipboard = { id: b.id, defId: b.defId, angle: b.angle }; this.hud.toast(`Copied ${getBuildingDef(b.defId).name}. Press Ctrl+V to place a duplicate.`, 'success'); } }
        return;
      case 'b-replace-def': this.replaceDefId = (el as HTMLSelectElement).value; return;
      case 'b-replace': {
        if (sel.kind === 'building') {
          const b = w.buildings.buildings.get(sel.id);
          const target = this.replaceDefId || Object.values(BUILDING_DEFS).find((d) => b && d.id !== b.defId && d.category === getBuildingDef(b.defId).category && d.milestone <= w.maxMilestone)?.id;
          if (b && target) {
            const res = w.commitBuildingEdit(sel.id, 'replace', { defId: target });
            this.hud.toast(res.committed ? `Replaced with ${getBuildingDef(target).name}` : res.errors[0]?.message ?? 'Replacement blocked', res.committed ? 'success' : 'danger');
            if (res.committed) this.afterWorldEdit();
          }
        }
        return;
      }
      case 'b-demolish': if (sel.kind === 'building') this.demolishSelected(); return;
      case 'rd-demolish': case 'infra-demolish': this.demolishSelected(); return;
      case 'jn-crosswalks':
        if (sel.kind === 'node') {
          const n = w.roads.nodes.get(sel.id);
          if (n) this.reportSimple(w.updateJunction(n.id, n.control, !n.crosswalks), 'Crosswalks updated');
        }
        break;
      case 'rd-speed':
        if (sel.kind === 'road' && el instanceof HTMLInputElement) {
          this.reportSimple(w.updateRoadRules([sel.id], { speedKmh: Number(el.value) }), 'Speed limit updated');
        }
        break;
      case 'dist-new': {
        const d = w.createDistrict();
        this.tools.adjust({ districtId: d.id });
        this.hud.toast(`Created ${d.name}.`, 'success', 'Use Paint to draw its boundary.');
        break;
      }
      case 'dist-paint': {
        const first = this.tools.state.districtId || Array.from(w.zones.districts.keys())[0];
        if (first) this.startDistrictPaint(first);
        break;
      }
      case 'transit-new': this.panels.closeDrawer(); this.openPalette('transit'); return;
      case 'dis-cancel-aim': this.disasterAim = null; break;
      case 'ev-nofocus': return;
      case 'run-integrity': {
        const issues = w.validateIntegrity();
        const out = this.panels.drawerEl.querySelector('#integrity-out');
        const msg = issues.length ? `${issues.length} issue(s): ${issues.slice(0, 3).join(' | ')}` : `Integrity OK at tick ${w.tick} · ${w.buildings.buildings.size} buildings · ${w.roads.edges.size} edges`;
        if (out) out.textContent = msg;
        this.hud.toast(issues.length ? 'Integrity issues found' : 'World integrity check passed', issues.length ? 'danger' : 'success', issues[0]);
        return;
      }
      case 'copy-digest': {
        const d = `${w.digest()} @ tick ${w.tick}`;
        if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(d).then(() => this.hud.toast('State digest copied.', 'success')).catch(() => this.hud.toast(d, 'info'));
        else this.hud.toast(d, 'info');
        return;
      }
      default: break;
    }

    if (head === 'b') { /* handled above */ }
    else if (head === 'rd-rule' && sel.kind === 'road') {
      const e = w.roads.edges.get(sel.id);
      if (e) {
        const k = a1 as keyof RoadRules;
        this.reportSimple(w.updateRoadRules([sel.id], { [k]: !e.rules[k] }), 'Road rule updated');
      }
    } else if (head === 'rd-addon' && sel.kind === 'road') {
      const e = w.roads.edges.get(sel.id);
      if (e) {
        const k = a1 as keyof RoadAddons;
        const turningOn = !e.addons[k];
        const perM = (ROAD_ADDON_COST_PER_M as Record<string, number>)[k] ?? 0;
        const cost = turningOn ? Math.round(dollarsToCents(perM * e.length) * w.buildCostMult) : 0;
        if (turningOn && cost > 0 && !w.economy.canAfford(cost) && !w.mode.unlimitedMoney) {
          this.hud.toast(`Adding ${k} costs ${formatMoney(cost)} — insufficient funds.`, 'danger');
          return;
        }
        const r = w.updateRoadRules([sel.id], {}, { [k]: turningOn });
        this.reportSimple(r, turningOn ? `Added ${k}${cost ? ` (${formatMoney(cost)})` : ''}` : `Removed ${k}`);
      }
    } else if (head === 'rd-elev' && sel.kind === 'road') {
      const e = w.roads.edges.get(sel.id);
      if (e) {
        const target = Math.max(-1, Math.min(2, e.elevation + Number(a1))) as -1 | 0 | 1 | 2;
        const r = w.changeRoadElevation([sel.id], target);
        this.hud.toast(r.ok ? 'Road elevation changed.' : 'Elevation change blocked', r.ok ? 'success' : 'danger', r.errors[0]?.message);
      }
    } else if (head === 'rd-node' && sel.kind === 'road') {
      const e = w.roads.edges.get(sel.id);
      if (e) { this.selection = { kind: 'node', id: a1 === 'a' ? e.a : e.b }; this.panels.invalidate(); }
    } else if (head === 'jn-control' && sel.kind === 'node') {
      const n = w.roads.nodes.get(sel.id);
      if (n) this.reportSimple(w.updateJunction(n.id, a1 as JunctionControl, n.crosswalks), 'Junction control updated');
    } else if (head === 'select-road') {
      this.selection = { kind: 'road', id: Number(a1) }; this.panels.invalidate();
    } else if (head === 'tax' && el instanceof HTMLInputElement) {
      w.setTaxRate(a1 as keyof TaxRates, Number(el.value));
      this.hud.invalidate();
    } else if (head === 'budget' && el instanceof HTMLInputElement) {
      w.setServiceBudget(a1 as import('../sim/core/types').ServiceDepartment, Number(el.value));
      this.hud.invalidate();
    } else if (head === 'loan-take') {
      this.reportSimple(w.takeLoan(Number(a1)), 'Loan issued');
    } else if (head === 'loan-repay') {
      this.reportSimple(w.repayLoan(Number(a1)), 'Loan repaid');
    } else if (head === 'dist-select-paint') {
      this.startDistrictPaint(Number(a1)); return;
    } else if (head === 'dist-del') {
      this.reportSimple(w.deleteDistrict(Number(a1)), 'District deleted');
    } else if (head === 'dist-policy') {
      const r = w.setDistrictPolicy(Number(a1), a2 as Parameters<GameWorld['setDistrictPolicy']>[1], el.getAttribute('aria-pressed') !== 'true');
      this.reportSimple(r, 'District policy updated');
    } else if (head === 'line-del') {
      const r = w.removeTransitLine(Number(a1));
      this.hud.toast(r.ok ? 'Transit line deleted.' : 'Could not delete line.', r.ok ? 'info' : 'danger');
    } else if (head === 'line-toggle') {
      const l = w.transit.lines.get(Number(a1));
      if (l) {
        const r = w.saveTransitLine({ id: l.id, mode: l.mode, stops: l.stops, loop: l.loop, name: l.name, fareCents: l.fareCents, active: !l.active });
        this.hud.toast(r.ok ? `${l.name} ${l.active ? 'paused' : 'activated'}.` : 'Line update failed', r.ok ? 'success' : 'danger', r.preview.errors[0]?.message);
      }
    } else if (head === 'line-fare' && (el instanceof HTMLInputElement)) {
      const l = w.transit.lines.get(Number(a1));
      if (l) {
        const fare = Math.max(0, Math.min(2000, Math.round(Number(el.value) * 100)));
        const r = w.saveTransitLine({ id: l.id, mode: l.mode, stops: l.stops, loop: l.loop, name: l.name, fareCents: fare, active: l.active });
        this.hud.toast(r.ok ? `Fare set to ${formatMoney(fare)}.` : 'Fare update rejected', r.ok ? 'success' : 'danger', r.preview.errors[0]?.message);
      }
    } else if (head === 'dis-freq') {
      w.setDisasterFrequency(a1 as DisasterFrequency);
      this.hud.toast(`Disaster frequency: ${a1}.`, 'info');
    } else if (head === 'dis-here') {
      const kind = a1 as DisasterKind;
      const tgt = this.renderer.target;
      const ok = w.triggerDisaster(kind, { x: tgt.x, z: tgt.z });
      this.hud.toast(ok ? `Triggered ${kind} at camera target.` : `Cannot trigger ${kind} at camera target.`, ok ? 'warning' : 'danger', ok ? undefined : 'Use Aim… to pick a building, road, or valid terrain.');
    } else if (head === 'dis-aim') {
      this.disasterAim = a1 as DisasterKind;
      this.panels.closeDrawer();
      this.tools.activate({ kind: 'inspect', group: 'inspect', label: 'Inspect' });
      this.hud.toast(`Tap the map to trigger ${this.disasterAim}. Right-click / Esc cancels.`, 'warning');
      return;
    } else if (head === 'focus-xz') {
      this.renderer.focusOn(Number(a1), Number(a2), Math.min(this.renderer.distance, 150));
      this.panels.closeDrawer();
    } else if (head === 'ev-filter') {
      this.eventFilter = a1 === 'alerts' ? 'alerts' : 'all';
      if (this.eventFilter === 'alerts') this.world.events.markAlertsRead();
    }
    this.panels.invalidate();
    this.panels.refresh(true);
    this.hud.update(true, this.renderer.stats, this.panels.tab);
  }

  private startDistrictPaint(id: number): void {
    this.tools.adjust({ districtId: id });
    this.panels.closeDrawer();
    this.openPalette('zones');
    this.tools.activate({ kind: 'district_paint', group: 'zones', label: 'District Paint', districtId: id });
    this.hud.toast(`Painting ${this.world.zones.districts.get(id)?.name ?? 'district'} — drag on the map.`, 'info');
  }

  private beginBuildingEdit(id: Id, mode: 'move' | 'duplicate'): void {
    const b = this.world.buildings.buildings.get(id);
    if (!b) return;
    // Free the whole map (especially on phones) and frame the source lot.
    this.selection = { kind: 'none', id: 0 };
    this.panels.closeDrawer();
    this.panels.invalidate();
    this.panels.refresh(true);
    this.renderer.focusOn(b.x, b.z, 260);
    this.tools.startBuildingEdit(id, mode);
    this.hud.toast(mode === 'move' ? 'Aim at the new lot, tap to review, then Confirm.' : 'Aim at the copy location, tap to review, then Confirm.', 'info');
  }

  private reportSimple(r: { ok: boolean; error?: string }, okMsg: string): void {
    this.hud.toast(r.ok ? okMsg : r.error ?? 'Action unavailable', r.ok ? 'success' : 'danger');
    if (r.ok) this.afterWorldEdit();
  }

  private afterWorldEdit(): void {
    if (this.modelTool.selectedId !== null && !this.world.customModels.models.has(this.modelTool.selectedId)) this.modelTool.select(null);
    this.assetStudio.refreshInspector(true);
    this.hud.invalidate();
    this.panels.invalidate();
    this.hud.update(true, this.renderer.stats, this.panels.tab);
    this.panels.refresh(true);
  }

  private demolishSelected(): void {
    const w = this.world;
    const s = this.selection;
    if (s.kind === 'building' && s.id) {
      const r = w.demolishBuildings([s.id]);
      this.onToolFeedback({ ok: r.committed, committed: r.committed, message: r.committed ? 'Demolished building.' : r.errors[0]?.message ?? 'Demolition blocked', costCents: r.costCents, refundCents: r.refundCents });
      if (r.committed) this.selection = { kind: 'none', id: 0 };
    } else if (s.kind === 'road' && s.id) {
      const r = w.commitRoadDemolition([s.id]);
      this.onToolFeedback({ ok: r.committed, committed: r.committed, message: r.committed ? 'Demolished road.' : r.errors[0]?.message ?? 'Demolition blocked', costCents: r.costCents, refundCents: r.refundCents });
      if (r.committed) this.selection = { kind: 'none', id: 0 };
    } else if (s.kind === 'infra' && s.id) {
      const r = w.demolishInfra([s.id]);
      this.onToolFeedback({ ok: r.committed, committed: r.committed, message: r.committed ? 'Removed infrastructure line.' : r.errors[0]?.message ?? 'Removal blocked', refundCents: r.refundCents });
      if (r.committed) this.selection = { kind: 'none', id: 0 };
    } else {
      this.hud.toast('Select a building, road, or utility line first — or use Bulldoze.', 'info');
    }
    this.panels.invalidate();
  }

  private focusSelection(): void {
    const m = this.modelTool.selected;
    if (m) { this.renderer.focusOn(m.x, m.z, Math.min(this.renderer.distance, 120)); return; }
    const s = this.selection;
    const w = this.world;
    if (s.kind === 'building') {
      const b = w.buildings.buildings.get(s.id);
      if (b) this.renderer.focusOn(b.x, b.z, Math.min(this.renderer.distance, 110));
    } else if (s.kind === 'road') {
      const e = w.roads.edges.get(s.id);
      if (e) { const p = e.points[Math.floor(e.points.length / 2)]; this.renderer.focusOn(p.x, p.z, Math.min(this.renderer.distance, 150)); }
    } else if (s.kind === 'node') {
      const n = w.roads.nodes.get(s.id);
      if (n) this.renderer.focusOn(n.x, n.z, Math.min(this.renderer.distance, 100));
    } else if (s.kind === 'infra') {
      const l = w.infra.lines.get(s.id);
      if (l) { const p = l.points[Math.floor(l.points.length / 2)]; this.renderer.focusOn(p.x, p.z, 180); }
    } else if (s.kind === 'transit') {
      const v = w.traffic.vehicles.get(s.id);
      if (v) this.renderer.focusOn(v.x, v.z, Math.min(this.renderer.distance, 90));
    } else {
      this.renderer.focusOn(0, 0, 300);
    }
  }

  // ================================= KEYBOARD =================================

  private onKeyAction(a: InputAction): void {
    const w = this.world;
    if (a === 'cancel') {
      if (this.dialogs.back()) { this.hud.invalidate(); return; }
      if (this.modelTool.cancel()) return;
      if (this.disasterAim) { this.disasterAim = null; this.panels.invalidate(); return; }
      if (this.tools.cancel()) return;
      if (this.panels.tab !== 'none') { this.panels.closeDrawer(); this.hud.invalidate(); return; }
      if (this.selection.kind !== 'none') { this.selection = { kind: 'none', id: 0 }; this.panels.invalidate(); return; }
      if (this.hud.palette !== 'none') { this.openPalette('inspect'); return; }
      if (this.hud.cinematic) { this.hud.setCinematic(false); return; }
      this.openPause();
      return;
    }
    if (this.dialogs.isOpen) return;
    switch (a) {
      case 'pause': w.togglePause(); break;
      case 'speed-1': w.setSpeed(w.speedIndex === 0 ? 1 : 0); break;
      case 'speed-2': w.setSpeed(1); break;
      case 'speed-3': w.setSpeed(2); break;
      case 'speed-4': w.setSpeed(3); break;
      case 'undo': this.onHudAction('undo', this.mount); return;
      case 'redo': this.onHudAction('redo', this.mount); return;
      case 'demolish-selected': if (this.modelTool.selectedId !== null) { this.modelTool.remove(); return; } this.demolishSelected(); return;
      case 'model-copy':
        if (this.modelTool.selectedId !== null) { this.modelTool.copy(); return; }
        if (this.selection.kind === 'building') { this.onPanelAction('b-copy', this.mount); return; }
        this.modelTool.copy(); return;
      case 'model-paste':
        if (this.modelTool.active || !this.buildingClipboard) { this.modelTool.pasteAt(); return; }
        {
          const clip = this.buildingClipboard;
          const src = this.world.buildings.buildings.has(clip.id);
          if (src) this.beginBuildingEdit(clip.id, 'duplicate');
          else this.hud.toast('The copied source building no longer exists.', 'warning');
          return;
        }
      case 'model-duplicate':
        if (this.modelTool.selectedId === null && this.selection.kind === 'building') { this.beginBuildingEdit(this.selection.id, 'duplicate'); return; }
        this.modelTool.duplicate(); return;
      case 'rotate-building-cw':
      case 'rotate-building-ccw': {
        const delta = a === 'rotate-building-cw' ? Math.PI / 12 : -Math.PI / 12;
        if (this.modelTool.active) this.modelTool.rotate(delta);
        else if (this.tools.state.kind === 'building' || this.tools.state.kind === 'building_move') this.tools.rotatePlacement(delta);
        else if (this.selection.kind === 'building') this.onPanelAction(a === 'rotate-building-cw' ? 'b-rot-cw' : 'b-rot-ccw', this.mount);
        break;
      }
      case 'focus-selection': this.focusSelection(); break;
      case 'focus-city': this.renderer.focusOn(0, 0, 320); break;
      case 'toggle-grid': this.hud.showGrid = !this.hud.showGrid; break;
      case 'toggle-zones': this.hud.showZones = !this.hud.showZones; break;
      case 'toggle-cinematic': this.hud.setCinematic(!this.hud.cinematic); break;
      case 'toggle-minimap': this.hud.showMinimap = !this.hud.showMinimap; break;
      case 'elev-up': if (this.modelTool.active) this.modelTool.adjustElevation(2); else this.tools.stepElevation(1); break;
      case 'elev-down': if (this.modelTool.active) this.modelTool.adjustElevation(-2); else this.tools.stepElevation(-1); break;
      case 'finish-chain': this.tools.finishChain(); break;
      case 'help': this.dialogs.open('help'); break;
      case 'quick-save': void this.saveToSlot('quick'); break;
      case 'quick-load': void this.loadFromSlot('quick'); break;
    }
    this.hud.update(true, this.renderer.stats, this.panels.tab);
  }


  private openEnvironmentDialog(): void {
    this.dialogs.envTab = this.world.environment.provider === 'ogc' ? 'ogc' : 'google';
    this.dialogs.open('environment');
  }

  /** Restores a saved backdrop config without ever persisting keys or tile payloads. */
  private restoreEnvironmentBackdrop(w: GameWorld): void {
    this.renderer.tilesBackdrop.disable();
    this.syncEnvironmentUi(true);
    const env = w.environment;
    if (!env.enabled) return;
    const y = groundY(w, env.anchorX, env.anchorZ) + (env.provider === 'google' ? 1.2 : 0.4);
    if (env.provider === 'ogc' && env.customUrl) {
      void this.renderer.tilesBackdrop.enable(env).then(() => {
        if (this.world === w) this.renderer.tilesBackdrop.positionAnchor(env.anchorX, y, env.anchorZ);
      }).catch((err) => this.hud.toast('Saved 3D backdrop could not resume', 'warning', err instanceof Error ? err.message : String(err)));
    } else if (this.renderer.tilesBackdrop.vault.hasKey) {
      void this.renderer.tilesBackdrop.enable(env).then(() => {
        if (this.world === w) this.renderer.tilesBackdrop.positionAnchor(env.anchorX, y, env.anchorZ);
      }).catch(() => this.hud.toast('Google 3D backdrop paused — re-enter your API key in 3D Earth.', 'warning'));
    } else {
      this.hud.toast('This city uses a Google 3D Earth backdrop.', 'info', 'For security your API key is not saved — open Asset Studio → 3D Earth to resume streaming.');
    }
  }

  private syncEnvironmentUi(force = false): void {
    const st = this.renderer.tilesBackdrop.status;
    const show = st.state !== 'off' && (st.provider === 'google' || st.attributions.length > 0);
    this.attributionEl.hidden = !show;
    if (show) {
      const key = JSON.stringify(st.attributions) + st.provider;
      if (force || key !== this.lastAttrKey) {
        this.lastAttrKey = key;
        const logos = st.attributions.filter((a) => a.type === 'image');
        const credits = st.attributions.filter((a) => a.type === 'string').map((a) => a.value).filter(Boolean).join('; ');
        const logoHtml = logos.length
          ? logos.map((l) => `<img src="${esc(l.value)}" alt="Google" referrerpolicy="no-referrer" />`).join('')
          : st.provider === 'google' ? '<strong class="g-text-logo">Google</strong>' : '';
        this.attributionEl.innerHTML = `${logoHtml}<span>${esc(credits || (st.provider === 'google' ? 'Map data © Google' : '3D Tiles'))}</span>`;
      }
    } else this.lastAttrKey = '';
    this.dialogs.updateEnvironmentStatus();
  }

  // ================================= DIAGNOSTICS =================================

  auditButtons(): Array<{ text: string; issue: string }> {
    return Hud.auditContainer(this.mount, isKnownAction);
  }

  diagnostics(): Record<string, unknown> {
    const rs: RenderStats = this.renderer.stats;
    return {
      tick: this.world.tick,
      speedIndex: this.world.speedIndex,
      ticksPerSecond: TICKS_PER_SECOND[this.world.speedIndex],
      simStepMsAvg: Number(this.simStepMs.toFixed(3)),
      digest: this.world.digest(),
      integrity: this.world.validateIntegrity(),
      hud: this.world.hudSummary(),
      render: { ...rs },
      realism: this.renderer.realismInfo,
      environment: { config: this.world.environment, status: this.renderer.tilesBackdrop.status },
      assets: {
        mode: this.modelTool.mode,
        selectedId: this.modelTool.selectedId,
        placingAssetId: this.modelTool.placingAssetId,
        placed: this.world.customModels.models.size,
        librarySize: this.renderer.assetLibrary.list().length,
        cc0Loaded: this.renderer.assetLibrary.cc0Loaded,
        instancedModels: this.renderer.customModelView.instancedModels,
        animatedModels: this.renderer.customModelView.animatedModels,
        occlusionSupported: this.renderer.occlusionCuller.supported,
        occlusionEnabled: this.renderer.occlusionCuller.enabled,
      },
      palette: this.hud.palette,
      drawer: this.panels.tab,
      dialog: this.dialogs.kind,
      tool: this.tools.state.kind,
      buttonAudit: this.auditButtons(),
    };
  }

  /** Called on visibility/pagehide & Android onPause: writes an autosave without stealing pause state permanently. */
  async requestBackgroundSave(): Promise<boolean> {
    if (!this.booted || this.autosave.intervalSeconds === 0) return false;
    try { return await this.autosave.saveNow(this.world); } catch { return false; }
  }

  /** Hardware/Android Back & Esc share exact semantics; returns true when UI consumed it. */
  handleBack(): boolean {
    if (this.assetStudio.preview.isOpen) { this.assetStudio.preview.close(); return true; }
    if (this.dialogs.back()) { this.hud.invalidate(); return true; }
    if (this.modelTool.cancel()) return true;
    if (this.disasterAim) { this.disasterAim = null; this.panels.invalidate(); return true; }
    if (this.tools.hasChain) { this.tools.cancel(); return true; }
    if (this.panels.tab !== 'none') { this.panels.closeDrawer(); this.hud.invalidate(); return true; }
    if (this.selection.kind !== 'none') { this.selection = { kind: 'none', id: 0 }; this.panels.invalidate(); return true; }
    if (this.hud.palette !== 'none') { this.openPalette('inspect'); return true; }
    if (this.hud.cinematic) { this.hud.setCinematic(false); return true; }
    this.openPause();
    return true;
  }

  dispose(): void {
    cancelAnimationFrame(this.rafId);
    this.input.dispose();
    document.removeEventListener('visibilitychange', this.onVisibilityTrim);
    window.removeEventListener('pagehide', this.onPageHideTrim);
    this.assetStudio.dispose();
    this.attributionEl.remove();
    this.renderer.dispose();
    this.hud.root.remove();
    this.panels.inspectorEl.remove();
    this.panels.drawerEl.remove();
    this.dialogs.root.remove();
    this.viewport.remove();
  }
}

function clampInt(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, Math.round(v)));
}
