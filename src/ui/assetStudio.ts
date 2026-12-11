import type { AssetLibrary } from '../assets3d/library';
import type { AssetCategory, AssetDef } from '../assets3d/catalog';
import type { ModelTool } from '../app/modelTool';
import { esc, icon } from './icons';

export interface AssetStudioHooks {
  library(): AssetLibrary;
  tool(): ModelTool;
  onAction(act: string, el: HTMLElement): void;
  onOpenEnvironment(): void;
  onImportFiles(files: FileList): void;
}

/** Searchable 3D Asset Studio palette + floating placed-model inspector bar. */
export class AssetStudio {
  readonly root: HTMLDivElement;
  readonly inspector: HTMLDivElement;
  private gridEl!: HTMLDivElement;
  private catsEl!: HTMLDivElement;
  private optionsEl!: HTMLDivElement;
  private searchEl!: HTMLInputElement;
  private fileEl!: HTMLInputElement;
  private query = '';
  private category: AssetCategory | 'all' | 'imported' = 'all';
  private thumbQueue: string[] = [];
  private thumbTimer = 0;
  private lastInspectorKey = '';
  isOpen = false;

  constructor(parent: HTMLElement, private h: AssetStudioHooks) {
    this.root = document.createElement('div');
    this.root.id = 'asset-studio';
    this.root.className = 'palette panel-glass asset-studio';
    this.root.hidden = true;
    this.root.innerHTML = `
      <header class="palette-head">
        <strong>${icon('build', 15)} Asset Studio <span class="as-count" id="as-count"></span></strong>
        <div class="as-head-actions">
          <button class="icon-btn" data-act="env-open" title="Google Photorealistic 3D Tiles environment (read-only)" aria-label="3D Earth environment">${icon('map', 15)}</button>
          <button class="icon-btn" data-act="asset-import" title="Import GLB, glTF, FBX or OBJ model" aria-label="Import 3D model">${icon('upload', 15)}</button>
          <button class="icon-btn" data-act="asset-close" title="Close Asset Studio (Esc)" aria-label="Close Asset Studio">${icon('close', 14)}</button>
        </div>
      </header>
      <div class="palette-body">
        <input id="asset-search" class="as-search" type="search" placeholder="Search towers, houses, buses, trees…" autocomplete="off" aria-label="Search 3D assets" />
        <div class="as-cats" id="as-cats"></div>
        <div class="as-options" id="as-options"></div>
        <div class="as-grid" id="as-grid"></div>
        <p class="as-legal">PBR = original CC0 procedural models · GLB = bundled KayKit CC0 · Imports stay on this device. Google 3D Tiles are a read-only backdrop, never editable assets.</p>
      </div>
      <input id="asset-file" type="file" accept=".glb,.gltf,.fbx,.obj,.mtl" multiple hidden />`;
    parent.appendChild(this.root);
    this.gridEl = this.root.querySelector('#as-grid')!;
    this.catsEl = this.root.querySelector('#as-cats')!;
    this.optionsEl = this.root.querySelector('#as-options')!;
    this.searchEl = this.root.querySelector('#asset-search')!;
    this.fileEl = this.root.querySelector('#asset-file')!;

    this.inspector = document.createElement('div');
    this.inspector.id = 'model-inspector';
    this.inspector.className = 'model-inspector panel-glass';
    this.inspector.hidden = true;
    parent.appendChild(this.inspector);

    this.root.addEventListener('input', (e) => {
      if ((e.target as HTMLElement).id === 'asset-search') {
        this.query = this.searchEl.value;
        this.renderGrid();
      }
    });
    this.fileEl.addEventListener('change', () => {
      if (this.fileEl.files?.length) this.h.onImportFiles(this.fileEl.files);
      this.fileEl.value = '';
    });
  }

  open(): void {
    this.isOpen = true;
    this.root.hidden = false;
    this.renderAll();
  }

  close(): void {
    this.isOpen = false;
    this.root.hidden = true;
    this.thumbQueue = [];
    if (this.thumbTimer) { clearTimeout(this.thumbTimer); this.thumbTimer = 0; }
    // Do not keep a second WebGL context alive during gameplay (Android memory budget).
    this.h.library().releaseThumbnailRenderer();
  }

  triggerImport(): void { this.fileEl.click(); }

  setCategory(c: AssetCategory | 'all' | 'imported'): void {
    this.category = c;
    this.renderCats();
    this.renderGrid();
  }

  renderAll(): void {
    this.renderCats();
    this.renderOptions();
    this.renderGrid();
  }

  private renderCats(): void {
    this.catsEl.innerHTML = this.h.library().categories().map((c) =>
      `<button class="chip-toggle ${this.category === c.id ? 'on' : ''}" data-act="asset-cat:${c.id}" title="Filter: ${esc(c.label)}">${esc(c.label)}</button>`,
    ).join('');
  }

  private renderOptions(): void {
    const t = this.h.tool();
    const s = t.snap;
    this.optionsEl.innerHTML = `
      <div class="stepper-row"><span>Snap</span><div class="seg-mini">
        <button class="${s.roadSnap ? 'active' : ''}" data-act="asset-snap:road" aria-pressed="${s.roadSnap}" title="Align to nearest road frontage">Road</button>
        <button class="${s.gridSnap ? 'active' : ''}" data-act="asset-snap:grid" aria-pressed="${s.gridSnap}" title="Snap to world grid">Grid</button>
        <button class="${s.angleSnap ? 'active' : ''}" data-act="asset-snap:angle" aria-pressed="${s.angleSnap}" title="Snap rotation to 15°">15°</button>
        <button class="${t.continuous ? 'active' : ''}" data-act="asset-continuous" aria-pressed="${t.continuous}" title="Keep placing copies until Esc">Multi</button>
      </div></div>
      <div class="as-place-controls">
        <span class="as-pc-label">${t.mode === 'placing' ? 'Placing' : 'New model'}</span>
        <button class="icon-btn" data-act="asset-rot:-15" title="Rotate −15° (T)" aria-label="Rotate counterclockwise">${icon('rotate', 15)}</button>
        <button class="icon-btn" data-act="asset-rot:15" title="Rotate +15° (R)" aria-label="Rotate clockwise" style="transform:scaleX(-1)">${icon('rotate', 15)}</button>
        <button class="step-btn" data-act="asset-scale:-0.1" title="Scale down">−</button>
        <span class="as-val" id="as-scale-val">${t.placeScale.toFixed(1)}×</span>
        <button class="step-btn" data-act="asset-scale:0.1" title="Scale up">+</button>
        <button class="step-btn" data-act="asset-elev:-2" title="Lower elevation 2 m">▼</button>
        <span class="as-val" id="as-elev-val">${t.placeElev}m</span>
        <button class="step-btn" data-act="asset-elev:2" title="Raise elevation 2 m">▲</button>
        ${this.h.tool().hasClipboard ? `<button class="chip-toggle" data-act="asset-paste" title="Paste copied model at camera target (Ctrl+V)">Paste</button>` : ''}
      </div>`;
  }

  private badgeFor(a: AssetDef): string {
    if (a.source === 'procedural-pbr') return 'PBR';
    if (a.source === 'user-import') return a.format.toUpperCase();
    return 'CC0 GLB';
  }

  private renderGrid(): void {
    const lib = this.h.library();
    const list = lib.search(this.query, this.category);
    const countEl = this.root.querySelector('#as-count');
    if (countEl) countEl.textContent = `${list.length}`;
    if (!list.length) {
      this.gridEl.innerHTML = `<div class="as-empty">No assets match “${esc(this.query)}”.<br/><button class="btn sm" data-act="asset-import">${icon('upload', 14)} Import GLB / glTF / FBX / OBJ</button></div>`;
      return;
    }
    const replacing = this.h.tool().replacingId !== null;
    this.gridEl.innerHTML = list.slice(0, 240).map((a) => `
      <button class="as-card" data-act="asset-pick:${esc(a.id)}" title="${esc(`${a.name} — ${a.attribution}`)}">
        <span class="as-thumb" data-thumb="${esc(a.id)}"><span class="as-thumb-fallback">${icon(a.category === 'trees' || a.category === 'plants' ? 'terrain' : a.category === 'vehicles' || a.category === 'buses' ? 'transit' : 'build', 26)}</span></span>
        <span class="as-card-name">${esc(a.name)}</span>
        <span class="as-card-meta"><em class="as-badge ${a.source}">${this.badgeFor(a)}</em>${Math.round(a.footprint[0])}×${Math.round(a.footprint[1])}m${a.height >= 10 ? ` · ${Math.round(a.height)}m` : ''}</span>
      </button>`).join('') + (replacing ? `<div class="as-replacing">Picking a replacement… <button class="chip-toggle" data-act="asset-cancel-replace">Cancel</button></div>` : '');
    this.thumbQueue = list.slice(0, 48).map((a) => a.id);
    this.pumpThumbnails();
  }

  private pumpThumbnails(): void {
    if (this.thumbTimer) return;
    const step = () => {
      this.thumbTimer = 0;
      if (!this.isOpen) return;
      const id = this.thumbQueue.shift();
      if (!id) return;
      void this.h.library().thumbnail(id).then((url) => {
        const host = this.gridEl.querySelector<HTMLElement>(`[data-thumb="${CSS.escape(id)}"]`);
        if (host) host.innerHTML = `<img src="${url}" alt="" loading="lazy" draggable="false" />`;
      }).catch(() => undefined).finally(() => {
        if (this.thumbQueue.length) this.thumbTimer = window.setTimeout(step, 16);
      });
    };
    this.thumbTimer = window.setTimeout(step, 0);
  }

  /** Updates the floating inspector for the currently selected placed model. */
  refreshInspector(force = false): void {
    const t = this.h.tool();
    const m = t.selected;
    if (!m) {
      if (!this.inspector.hidden) { this.inspector.hidden = true; this.inspector.innerHTML = ''; this.lastInspectorKey = ''; }
      return;
    }
    const lib = this.h.library();
    const def = lib.get(m.assetId);
    const key = `${m.id}:${m.assetId}:${Math.round(m.rotY * 100)}:${m.scale}:${m.elevOffset}:${Math.round(m.x)}:${Math.round(m.z)}`;
    if (!force && key === this.lastInspectorKey) return;
    this.lastInspectorKey = key;
    this.inspector.hidden = false;
    const deg = Math.round(((m.rotY * 180) / Math.PI) % 360 + 360) % 360;
    this.inspector.innerHTML = `
      <div class="mi-head">
        <div class="mi-title"><strong>${esc(m.label ?? def?.name ?? m.assetId)}</strong>
          <small>${esc(def?.category ?? '')} · ${Math.round(m.x)}, ${Math.round(m.z)} · ${def?.format.toUpperCase() ?? ''}</small></div>
        <button class="icon-btn" data-act="asset-focus" title="Focus camera on model (F)" aria-label="Focus model">${icon('target', 16)}</button>
        <button class="icon-btn" data-act="asset-deselect" title="Done (Esc)" aria-label="Deselect model">${icon('close', 15)}</button>
      </div>
      <div class="mi-row">
        <span class="mi-group" role="group" aria-label="Move and rotate">
          <button class="icon-btn" data-act="asset-move-hint" title="Drag the model on the map to move it">${icon('inspect', 15)}<span class="mi-lbl">Drag</span></button>
          <button class="icon-btn" data-act="asset-rot:-15" title="Rotate −15° (T)" aria-label="Rotate counterclockwise">${icon('rotate', 15)}</button>
          <span class="as-val">${deg}°</span>
          <button class="icon-btn" data-act="asset-rot:15" title="Rotate +15° (R)" aria-label="Rotate clockwise" style="transform:scaleX(-1)">${icon('rotate', 15)}</button>
        </span>
        <span class="mi-group" role="group" aria-label="Scale">
          <button class="step-btn" data-act="asset-scale:-0.1" ${def && !def.scalable ? 'disabled title="Fixed real-world scale asset"' : 'title="Scale down"'}>−</button>
          <span class="as-val">${m.scale.toFixed(1)}×</span>
          <button class="step-btn" data-act="asset-scale:0.1" ${def && !def.scalable ? 'disabled title="Fixed real-world scale asset"' : 'title="Scale up"'}>+</button>
        </span>
        <span class="mi-group" role="group" aria-label="Elevation">
          <button class="step-btn" data-act="asset-elev:-2" title="Lower 2 m (PgDn)">▼</button>
          <span class="as-val">${m.elevOffset}m</span>
          <button class="step-btn" data-act="asset-elev:2" title="Raise 2 m (PgUp)">▲</button>
        </span>
      </div>
      <div class="mi-row mi-actions">
        <button class="chip-toggle" data-act="asset-copy" title="Copy model (Ctrl+C)">Copy</button>
        <button class="chip-toggle" data-act="asset-duplicate" title="Duplicate (Ctrl+D)">Duplicate</button>
        <button class="chip-toggle" data-act="asset-replace" title="Replace with another library asset">Replace</button>
        <button class="chip-toggle" data-act="asset-info" title="Model details, dimensions & license">Inspect</button>
        <button class="chip-toggle danger" data-act="asset-delete" title="Delete model (Delete)">${icon('trash', 13)} Delete</button>
      </div>
      <div class="mi-details" id="mi-details" hidden>
        <p><strong>${esc(def?.name ?? m.assetId)}</strong> — ${esc(def?.attribution ?? '')}</p>
        <p>Footprint ${(def?.footprint[0] ?? 0).toFixed(1)} × ${(def?.footprint[1] ?? 0).toFixed(1)} m · height ${(def?.height ?? 0).toFixed(1)} m · scale ${m.scale.toFixed(2)}× · elevation +${m.elevOffset} m · ID #${m.id}</p>
        <p>License: ${esc(def?.license ?? 'Unknown')} · Source: ${esc(def?.source ?? '')} · Placed tick ${m.placedTick}. Editable original/CC0 asset (not Google Maps geometry).</p>
      </div>`;
  }

  toggleDetails(): void {
    const d = this.inspector.querySelector('#mi-details');
    if (d) (d as HTMLElement).hidden = !(d as HTMLElement).hidden;
  }

  refreshOptionsValues(): void {
    const t = this.h.tool();
    const sv = this.root.querySelector('#as-scale-val');
    const ev = this.root.querySelector('#as-elev-val');
    if (sv) sv.textContent = `${t.placeScale.toFixed(1)}×`;
    if (ev) ev.textContent = `${t.placeElev}m`;
  }

  dispose(): void {
    if (this.thumbTimer) clearTimeout(this.thumbTimer);
    this.root.remove();
    this.inspector.remove();
  }
}

