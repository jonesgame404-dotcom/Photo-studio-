import type { AssetLibrary } from '../assets3d/library';
import { ASSET_CATEGORIES, ASSET_GROUPS, type AssetCategory, type AssetDef, type AssetGroup, type CategoryFilter } from '../assets3d/catalog';
import { ModelArchive, type ArchiveCandidate } from '../assets3d/archive';
import { RemoteDownloadManager, type PreparedRemoteModel } from '../assets3d/downloads';
import { ASSET_SOURCES, RemoteCatalog, VERIFIED_PACKS, filterRemoteAssets, formatBytes, type ProviderId, type RemoteAsset } from '../assets3d/remote';
import type { BuiltAsset } from '../assets3d/pbrModels';
import type { ModelTool } from '../app/modelTool';
import type { PlacedModel } from '../realism/customModels';
import { AssetPreview } from './assetPreview';
import { esc, icon } from './icons';

export interface AssetStudioHooks {
  library(): AssetLibrary;
  tool(): ModelTool;
  placedModels(): PlacedModel[];
  onAction(act: string, el: HTMLElement): void;
  onOpenEnvironment(): void;
  onAssetReady(def: AssetDef, place: boolean): void;
  toast(message: string, kind?: 'info' | 'success' | 'warning' | 'danger', detail?: string): void;
}

type StudioTab = 'local' | 'online' | 'manager' | 'sources';
type OnlineProvider = 'direct' | 'polyhaven' | 'kaykit' | 'sketchfab' | 'packs';
type ManagerFilter = 'all' | 'downloaded' | 'imported' | 'favorites' | 'recent' | 'custom' | 'duplicates';
const QUICK_CATS: CategoryFilter[] = ['all','houses','apartments','skyscrapers','commercial','roads','bridges','vehicles','trees','parks','airports','railway-stations','imported','favorites','custom'];

/** Functional asset browser, verified downloader, ZIP importer and on-device Asset Manager. */
export class AssetStudio {
  readonly root: HTMLDivElement;
  readonly inspector: HTMLDivElement;
  readonly preview: AssetPreview;
  readonly catalog = new RemoteCatalog();
  readonly downloads = new RemoteDownloadManager(this.catalog);
  private gridEl!: HTMLDivElement;
  private catsEl!: HTMLDivElement;
  private optionsEl!: HTMLDivElement;
  private controlsEl!: HTMLDivElement;
  private statusEl!: HTMLDivElement;
  private downloadsEl!: HTMLDivElement;
  private searchEl!: HTMLInputElement;
  private fileEl!: HTMLInputElement;
  private archiveEl!: HTMLDivElement;
  private query = '';
  private category: CategoryFilter = 'all';
  private onlineCategory: AssetCategory | 'all' = 'all';
  private onlineGroup: AssetGroup | 'all' = 'all';
  private provider: OnlineProvider = 'direct';
  private quality: '1k' | '2k' = '1k';
  private managerFilter: ManagerFilter = 'all';
  private tab: StudioTab = 'local';
  private remote: RemoteAsset[] = [];
  private remoteFiltered: RemoteAsset[] = [];
  private remoteById = new Map<string, RemoteAsset>();
  private remotePage = 0;
  private remoteToken = 0;
  private managerToken = 0;
  private remoteTimer = 0;
  private thumbQueue: string[] = [];
  private thumbTimer = 0;
  private lastInspectorKey = '';
  private archive: ModelArchive | null = null;
  private archiveCandidates: ArchiveCandidate[] = [];
  private archivePreferred = new Set<string>();
  private archiveProvider: 'kenney' | 'quaternius' | 'custom' = 'custom';
  private archiveBusy = false;
  isOpen = false;

  constructor(parent: HTMLElement, private h: AssetStudioHooks) {
    this.root = document.createElement('div');
    this.root.id = 'asset-studio'; this.root.className = 'palette panel-glass asset-studio'; this.root.hidden = true;
    this.root.innerHTML = `
      <header class="palette-head">
        <strong>${icon('build', 15)} Asset Studio <span class="as-count" id="as-count"></span></strong>
        <div class="as-head-actions">
          <button class="icon-btn" data-act="env-open" title="3D Earth environment (read-only)" aria-label="3D Earth environment">${icon('map', 15)}</button>
          <button class="icon-btn" data-act="asset-import" title="Import GLB, glTF, FBX, OBJ or a model ZIP pack" aria-label="Import models or ZIP pack">${icon('upload', 15)}</button>
          <button class="icon-btn" data-act="asset-close" title="Close Asset Studio (Esc)" aria-label="Close Asset Studio">${icon('close', 14)}</button>
        </div>
      </header>
      <nav class="as-tabs" aria-label="Asset workspaces">
        <button data-act="asset-tab:local" class="on">My Assets</button>
        <button data-act="asset-tab:online">Online Library</button>
        <button data-act="asset-tab:manager">Manager</button>
        <button data-act="asset-tab:sources">Sources <span>8</span></button>
      </nav>
      <div class="palette-body">
        <input id="asset-search" class="as-search" type="search" placeholder="Search buildings, roads, vehicles, trees…" autocomplete="off" aria-label="Search 3D assets" />
        <div id="as-browser-controls"></div>
        <div class="as-cats" id="as-cats"></div>
        <div class="as-options" id="as-options"></div>
        <div id="as-status" class="as-status" role="status" aria-live="polite"></div>
        <div id="as-downloads" class="as-downloads"></div>
        <div class="as-grid" id="as-grid"></div>
        <p class="as-legal" id="as-legal"></p>
      </div>
      <input id="asset-file" type="file" accept=".zip,.glb,.gltf,.fbx,.obj,.mtl,.bin,.png,.jpg,.jpeg,.webp" multiple hidden />
      <div id="as-archive" class="as-archive" hidden></div>`;
    parent.appendChild(this.root);
    this.gridEl = this.root.querySelector('#as-grid')!;
    this.catsEl = this.root.querySelector('#as-cats')!;
    this.optionsEl = this.root.querySelector('#as-options')!;
    this.controlsEl = this.root.querySelector('#as-browser-controls')!;
    this.statusEl = this.root.querySelector('#as-status')!;
    this.downloadsEl = this.root.querySelector('#as-downloads')!;
    this.searchEl = this.root.querySelector('#asset-search')!;
    this.fileEl = this.root.querySelector('#asset-file')!;
    this.archiveEl = this.root.querySelector('#as-archive')!;
    this.preview = new AssetPreview(parent, {
      library: () => h.library(),
      onImport: (p, tpl, place) => this.importPrepared(p, place, tpl),
      toast: (...args) => h.toast(...args),
    });
    this.preview.root.addEventListener('click', (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
      if (!el || el.hasAttribute('disabled')) return;
      e.stopPropagation(); this.h.onAction(el.dataset.act!, el);
    });
    this.inspector = document.createElement('div');
    this.inspector.id = 'model-inspector'; this.inspector.className = 'model-inspector panel-glass'; this.inspector.hidden = true;
    parent.appendChild(this.inspector);

    this.root.addEventListener('input', (e) => {
      const el = e.target as HTMLInputElement;
      if (el.id === 'asset-search') {
        this.query = this.searchEl.value; this.remotePage = 0;
        if (this.tab === 'online') { clearTimeout(this.remoteTimer); this.remoteTimer = window.setTimeout(() => void this.loadRemote(), 280); }
        else this.renderGrid();
      }
    });
    this.root.addEventListener('change', (e) => {
      const el = e.target as HTMLSelectElement;
      if (el.id === 'as-all-categories') this.setCategory(el.value as CategoryFilter);
      if (el.id === 'as-online-category') { this.onlineCategory = el.value as AssetCategory | 'all'; this.remotePage = 0; this.applyRemoteFilter(); }
      if (el.id === 'as-online-group') { this.onlineGroup = el.value as AssetGroup | 'all'; this.onlineCategory = 'all'; this.remotePage = 0; this.renderBrowserControls(); this.applyRemoteFilter(); }
    });
    this.root.addEventListener('dragstart', (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>('[data-drag-asset]');
      if (el && e.dataTransfer) { e.dataTransfer.setData('application/x-cbp-asset', el.dataset.dragAsset!); e.dataTransfer.effectAllowed = 'copy'; }
    });
    this.root.addEventListener('error', (e) => {
      const img = e.target as HTMLImageElement;
      if (img.tagName === 'IMG' && img.dataset.remoteThumb) { img.hidden = true; img.parentElement?.classList.add('thumb-error'); }
    }, true);
    this.fileEl.addEventListener('change', () => {
      if (this.fileEl.files?.length) void this.processFiles(Array.from(this.fileEl.files));
      this.fileEl.value = '';
    });
    this.downloads.subscribe(() => { if (this.isOpen) this.renderDownloads(); });
  }

  open(): void { this.isOpen = true; this.root.hidden = false; this.renderAll(); }
  close(): void {
    this.isOpen = false; this.root.hidden = true; this.thumbQueue = [];
    if (this.thumbTimer) { clearTimeout(this.thumbTimer); this.thumbTimer = 0; }
    this.preview.close(); this.h.library().releaseThumbnailRenderer();
  }
  triggerImport(provider: 'kenney' | 'quaternius' | 'custom' = 'custom'): void { this.archiveProvider = provider; this.fileEl.click(); }

  setCategory(c: CategoryFilter): void {
    this.category = c; this.tab = 'local'; this.renderTabs(); this.renderCats(); this.renderWorkspaceVisibility(); this.renderGrid();
  }
  setTab(tab: StudioTab): void {
    this.tab = tab; this.remotePage = 0; this.renderAll();
    if (tab === 'online') void this.loadRemote();
    if (tab === 'manager') void this.renderManager();
  }
  renderAll(): void {
    this.renderTabs(); this.renderBrowserControls(); this.renderCats(); this.renderOptions(); this.renderWorkspaceVisibility(); this.renderDownloads();
    if (this.tab === 'sources') this.renderSources();
    else if (this.tab === 'online') { if (this.remote.length) this.applyRemoteFilter(); else this.renderRemoteSkeleton(); }
    else if (this.tab === 'manager') void this.renderManager();
    else this.renderGrid();
    this.renderLegal();
  }
  private renderTabs(): void {
    this.root.classList.toggle('wide-studio', this.tab !== 'local');
    this.root.querySelectorAll<HTMLButtonElement>('.as-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.act === `asset-tab:${this.tab}`));
    this.searchEl.placeholder = this.tab === 'online' ? 'Search verified CC0 models or Sketchfab…' : this.tab === 'sources' ? 'Filter source status…' : 'Search buildings, roads, vehicles, trees…';
  }
  private renderWorkspaceVisibility(): void {
    this.catsEl.hidden = this.tab !== 'local';
    this.optionsEl.hidden = this.tab !== 'local';
    this.gridEl.classList.toggle('as-list', this.tab === 'manager' || this.tab === 'sources');
    this.gridEl.classList.toggle('remote-grid', this.tab === 'online');
    if (this.tab !== 'online') this.statusEl.innerHTML = '';
  }
  private categoryLabel(id: string): string { return ASSET_CATEGORIES.find((c) => c.id === id)?.label ?? ({ favorites: 'Favorites', recent: 'Recent', custom: 'Custom' }[id] ?? id); }

  private renderBrowserControls(): void {
    if (this.tab === 'online') {
      const providers: Array<[OnlineProvider, string]> = [['direct','Free direct'],['polyhaven','Poly Haven'],['kaykit','KayKit'],['packs','ZIP packs'],['sketchfab','Sketchfab browse']];
      const cats = this.onlineGroup === 'all' ? ASSET_CATEGORIES.filter((c) => !['all','imported'].includes(c.id)) : ASSET_GROUPS.find((g) => g.id === this.onlineGroup)!.categories.map((id) => ({ id, label: this.categoryLabel(id) }));
      this.controlsEl.innerHTML = `<div class="as-provider-row">${providers.map(([id, label]) => `<button class="chip-toggle ${this.provider === id ? 'on' : ''}" data-act="asset-online:provider:${id}">${label}</button>`).join('')}</div>
        <div class="as-filter-row"><select id="as-online-group" aria-label="Asset group">${ASSET_GROUPS.map((g) => `<option value="${g.id}" ${g.id === this.onlineGroup ? 'selected' : ''}>${esc(g.label)}</option>`).join('')}</select>
        <select id="as-online-category" aria-label="City category"><option value="all">All categories</option>${cats.map((c) => `<option value="${c.id}" ${c.id === this.onlineCategory ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}</select>
        ${this.provider !== 'sketchfab' && this.provider !== 'packs' ? `<button class="chip-toggle" data-act="asset-online:quality" title="Switch texture download resolution; 1K recommended for Android">Textures: ${this.quality.toUpperCase()}</button>` : ''}</div>`;
    } else if (this.tab === 'manager') {
      const filters: Array<[ManagerFilter,string]> = [['all','All saved'],['downloaded','Downloaded'],['imported','Imported'],['favorites','Favorites'],['recent','Recent'],['custom','Custom'],['duplicates','Duplicates']];
      this.controlsEl.innerHTML = `<div class="as-provider-row">${filters.map(([id,l]) => `<button class="chip-toggle ${this.managerFilter === id ? 'on' : ''}" data-act="asset-mgr:filter:${id}">${l}</button>`).join('')}</div><div id="as-storage" class="as-storage">Calculating device storage…</div>`;
    } else this.controlsEl.innerHTML = '';
  }

  private renderCats(): void {
    if (this.tab !== 'local') return;
    this.catsEl.innerHTML = QUICK_CATS.map((id) => `<button class="chip-toggle ${this.category === id ? 'on' : ''}" data-act="asset-cat:${id}" title="Filter: ${esc(this.categoryLabel(id))}">${esc(this.categoryLabel(id))}</button>`).join('') +
      `<select id="as-all-categories" class="as-cat-select" aria-label="All city categories"><option value="">All ${ASSET_CATEGORIES.length - 2} categories…</option>${ASSET_CATEGORIES.filter((c) => c.id !== 'all' && c.id !== 'imported').map((c) => `<option value="${c.id}" ${this.category === c.id ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}</select>`;
  }

  private renderOptions(): void {
    if (this.tab !== 'local') return;
    const t = this.h.tool(), s = t.snap;
    this.optionsEl.innerHTML = `
      <div class="stepper-row"><span>Snap</span><div class="seg-mini">
        <button class="${s.roadSnap ? 'active' : ''}" data-act="asset-snap:road" aria-pressed="${s.roadSnap}" title="Align to nearest road frontage">Road</button>
        <button class="${s.gridSnap ? 'active' : ''}" data-act="asset-snap:grid" aria-pressed="${s.gridSnap}" title="Snap to world grid">Grid</button>
        <button class="${s.angleSnap ? 'active' : ''}" data-act="asset-snap:angle" aria-pressed="${s.angleSnap}" title="Snap rotation to 15°">15°</button>
        <button class="${t.continuous ? 'active' : ''}" data-act="asset-continuous" aria-pressed="${t.continuous}" title="Keep placing copies until Esc">Multi</button>
      </div></div>
      <div class="as-place-controls"><span class="as-pc-label">${t.mode === 'placing' ? 'Placing — tap or drag on map' : 'New model'}</span>
        <button class="icon-btn" data-act="asset-rot:-15" title="Rotate −15° (T)" aria-label="Rotate counterclockwise">${icon('rotate', 15)}</button>
        <button class="icon-btn" data-act="asset-rot:15" title="Rotate +15° (R)" aria-label="Rotate clockwise" style="transform:scaleX(-1)">${icon('rotate', 15)}</button>
        <button class="step-btn" data-act="asset-scale:-0.1" title="Scale down">−</button><span class="as-val" id="as-scale-val">${t.placeScale.toFixed(1)}×</span><button class="step-btn" data-act="asset-scale:0.1" title="Scale up">+</button>
        <button class="step-btn" data-act="asset-elev:-2" title="Lower elevation 2 m">▼</button><span class="as-val" id="as-elev-val">${t.placeElev}m</span><button class="step-btn" data-act="asset-elev:2" title="Raise elevation 2 m">▲</button>
        ${t.hasClipboard ? `<button class="chip-toggle" data-act="asset-paste" title="Paste copied model at camera target (Ctrl+V)">Paste</button>` : ''}</div>`;
  }

  private badgeFor(a: AssetDef): string { return a.source === 'procedural-pbr' ? 'PBR' : a.source === 'custom-preset' ? 'CUSTOM' : a.provider ? `${a.provider.toUpperCase()} ✓` : a.format.toUpperCase(); }
  private renderGrid(): void {
    const lib = this.h.library(), list = lib.search(this.query, this.category);
    this.setCount(list.length);
    if (!list.length) {
      this.gridEl.innerHTML = `<div class="as-empty">No on-device assets match “${esc(this.query)}”.<br/><button class="btn sm" data-act="asset-tab:online">${icon('download', 14)} Search verified online models</button><button class="btn sm" data-act="asset-import">${icon('upload', 14)} Import file / ZIP</button></div>`;
      return;
    }
    const replacing = this.h.tool().replacingId !== null;
    this.gridEl.innerHTML = list.slice(0, 240).map((a) => `<article class="as-card">
      <button class="as-pick-area" data-act="asset-pick:${esc(a.id)}" data-drag-asset="${esc(a.id)}" draggable="true" title="Place ${esc(a.name)} — ${esc(a.attribution)}">
        <span class="as-thumb" data-thumb="${esc(a.id)}"><span class="as-thumb-fallback">${icon(a.group === 'environment' ? 'terrain' : a.group === 'vehicles' ? 'transit' : 'build', 26)}</span></span>
        <span class="as-card-name">${esc(a.name)}</span>
        <span class="as-card-meta"><em class="as-badge ${a.source}">${this.badgeFor(a)}</em>${a.footprint[0].toFixed(a.footprint[0] < 10 ? 1 : 0)}×${a.footprint[1].toFixed(a.footprint[1] < 10 ? 1 : 0)}m${a.defaultScale && a.defaultScale !== 1 ? ` · ${a.defaultScale.toFixed(1)}× preset` : ''}</span>
      </button><span class="as-card-tools"><button data-act="asset-mgr:preview:${esc(a.id)}" title="Interactive 3D preview">3D</button><button data-act="asset-mgr:favorite:${esc(a.id)}" class="${a.favorite ? 'fav' : ''}" title="${a.favorite ? 'Remove favorite' : 'Add favorite'}" aria-label="${a.favorite ? 'Unfavorite' : 'Favorite'} ${esc(a.name)}">★</button></span>
    </article>`).join('') + (replacing ? `<div class="as-replacing">Picking a replacement… <button class="chip-toggle" data-act="asset-cancel-replace">Cancel</button></div>` : '');
    this.queueThumbnails(list.slice(0, 48).map((a) => a.id));
  }

  private setCount(n: number): void { const el = this.root.querySelector('#as-count'); if (el) el.textContent = String(n); }
  private queueThumbnails(ids: string[]): void { this.thumbQueue = ids; this.pumpThumbnails(); }
  private pumpThumbnails(): void {
    if (this.thumbTimer) return;
    const step = () => {
      this.thumbTimer = 0; if (!this.isOpen) return;
      const id = this.thumbQueue.shift(); if (!id) return;
      void this.h.library().thumbnail(id).then((url) => {
        const host = this.root.querySelector<HTMLElement>(`[data-thumb="${CSS.escape(id)}"]`);
        if (host) host.innerHTML = `<img src="${url}" alt="" loading="lazy" draggable="false" />`;
      }).catch(() => undefined).finally(() => { if (this.thumbQueue.length) this.thumbTimer = window.setTimeout(step, 16); });
    };
    this.thumbTimer = window.setTimeout(step, 0);
  }

  private renderRemoteSkeleton(): void {
    this.setCount(0); this.statusEl.innerHTML = `<span class="spinner"></span> Loading official provider catalog…`;
    this.gridEl.innerHTML = '';
  }
  private async loadRemote(): Promise<void> {
    if (this.tab !== 'online') return;
    const token = ++this.remoteToken;
    this.renderRemoteSkeleton();
    try {
      let assets: RemoteAsset[] = [], errors: string[] = [];
      if (this.provider === 'direct') ({ assets, errors } = await this.catalog.direct());
      else if (this.provider === 'polyhaven') assets = await this.catalog.polyhaven();
      else if (this.provider === 'kaykit') assets = await this.catalog.kaykit();
      else if (this.provider === 'sketchfab') assets = await this.catalog.sketchfab(this.query);
      else assets = VERIFIED_PACKS;
      if (token !== this.remoteToken || this.tab !== 'online') return;
      this.remote = assets; this.remoteById = new Map(assets.map((a) => [a.id, a]));
      this.statusEl.innerHTML = errors.map((e) => `<div class="as-warning">${esc(e)} <button data-act="asset-online:retry" class="chip-toggle">Retry</button></div>`).join('');
      this.applyRemoteFilter();
    } catch (e) {
      if (token !== this.remoteToken) return;
      this.remote = []; this.remoteFiltered = []; this.setCount(0);
      this.statusEl.innerHTML = `<div class="as-warning">Catalog unavailable: ${esc(e instanceof Error ? e.message : String(e))} <button class="chip-toggle" data-act="asset-online:retry">Retry</button></div>`;
      this.gridEl.innerHTML = `<div class="as-empty">No cached result is presented as live data. Check your connection or use My Assets / Import ZIP offline.</div>`;
    }
  }
  private applyRemoteFilter(): void {
    if (this.tab !== 'online') return;
    this.remoteFiltered = filterRemoteAssets(this.remote, this.provider === 'sketchfab' ? '' : this.query, this.onlineCategory, this.onlineGroup);
    this.setCount(this.remoteFiltered.length); this.renderRemotePage();
  }
  private savedFor(a: RemoteAsset): AssetDef | undefined { return this.h.library().list().find((d) => d.provider === a.provider && this.h.library().getRecord(d.id)?.sourceId === a.id); }
  private renderRemotePage(): void {
    const perPage = 36, pages = Math.max(1, Math.ceil(this.remoteFiltered.length / perPage));
    this.remotePage = Math.max(0, Math.min(this.remotePage, pages - 1));
    const slice = this.remoteFiltered.slice(this.remotePage * perPage, (this.remotePage + 1) * perPage);
    if (!slice.length) { this.gridEl.innerHTML = `<div class="as-empty">No verified ${esc(this.provider)} results for this filter.<br/>Try “All city categories”, a broader term, or another source.</div>`; return; }
    this.gridEl.innerHTML = slice.map((a) => {
      const saved = a.kind === 'model' ? this.savedFor(a) : undefined;
      const stats = [a.polycount ? `${a.polycount.toLocaleString()} tris` : '', a.dimensions ? `${a.dimensions.map((n) => n.toFixed(n < 10 ? 1 : 0)).join('×')}m` : '', formatBytes(a.size)].filter(Boolean).join(' · ');
      const actions = a.kind === 'model'
        ? `<button class="chip-toggle" data-act="asset-online:preview:${esc(a.id)}">3D Preview</button><button class="chip-toggle on" data-act="asset-online:import:${esc(a.id)}">${saved ? 'Saved ✓' : 'Import'}</button><button class="chip-toggle" data-act="asset-online:place:${esc(a.id)}">Place</button>`
        : a.kind === 'pack'
          ? `<a class="chip-toggle" href="${esc(a.pageUrl)}" target="_blank" rel="noopener noreferrer">Official free pack ↗</a><button class="chip-toggle on" data-act="asset-online:zip:${a.provider}">Import downloaded ZIP</button>`
          : `<button class="chip-toggle" data-act="asset-online:external:${esc(a.id)}">3D Viewer</button><a class="chip-toggle" href="${esc(a.pageUrl)}" target="_blank" rel="noopener noreferrer">Model & license ↗</a>`;
      return `<article class="as-remote-card ${a.kind}">
        <div class="as-remote-thumb">${a.thumbnail ? `<img data-remote-thumb="1" src="${esc(a.thumbnail)}" alt="${esc(a.name)} preview" loading="lazy" referrerpolicy="no-referrer"/>` : `<span class="as-ondemand">${icon(a.group === 'environment' ? 'terrain' : a.group === 'vehicles' ? 'transit' : 'build', 30)}<small>Interactive 3D preview on demand</small></span>`}<em>${esc(a.license)}</em></div>
        <div class="as-remote-body"><strong title="${esc(a.name)}">${esc(a.name)}</strong><small>${esc(a.provider === 'kaykit' ? (a as RemoteAsset & { pack?: string }).pack ?? 'KayKit' : a.provider)} · ${a.formats.join('/').toUpperCase()} · ${esc(stats)}</small>
        <p>${esc(a.kind === 'external' ? `${a.attribution} · Sign-in required on Sketchfab to download.` : a.description)}</p>
        <div class="as-remote-actions">${actions}</div></div></article>`;
    }).join('') + (pages > 1 ? `<div class="as-pager"><button class="chip-toggle" data-act="asset-online:page:-1" ${this.remotePage === 0 ? 'disabled title="First page"' : ''}>← Previous</button><span>Page ${this.remotePage + 1} / ${pages} · ${this.remoteFiltered.length} verified results</span><button class="chip-toggle" data-act="asset-online:page:1" ${this.remotePage >= pages - 1 ? 'disabled title="Last page"' : ''}>Next →</button></div>` : '');
  }

  private renderDownloads(): void {
    const visible = this.downloads.list().filter((t) => t.state !== 'cancelled');
    this.downloadsEl.hidden = visible.length === 0;
    this.downloadsEl.innerHTML = visible.slice(-4).map((t) => {
      const id = encodeURIComponent(t.id), pct = t.total > 0 ? Math.min(100, (t.loaded / t.total) * 100) : 0;
      const control = ['downloading','resolving'].includes(t.state) ? `<button data-act="asset-dl:pause:${id}" title="Pause and retain downloaded bytes">Pause</button>`
        : t.state === 'paused' ? `<button data-act="asset-dl:resume:${id}" title="Resume using HTTP Range where supported">Resume</button>`
        : t.state === 'error' ? `<button data-act="asset-dl:retry:${id}" title="Retry from a clean state">Retry</button>` : '';
      return `<div class="as-download-task ${t.state}"><div><strong>${esc(t.asset.name)}</strong><span>${t.state === 'error' ? esc(t.error) : t.state === 'complete' ? 'Validated self-contained GLB ✓' : `${esc(t.currentFile)} · ${formatBytes(t.loaded)} / ${formatBytes(t.total)}`}</span></div>
        ${['downloading','paused','packing','validating'].includes(t.state) ? `<progress max="100" value="${t.total ? pct : 0}" aria-label="Download progress"></progress><small>${t.total ? `${pct.toFixed(0)}% · file ${t.fileIndex}/${t.fileCount}` : t.state}</small>` : ''}
        ${t.notice ? `<small>${esc(t.notice)}</small>` : ''}<div class="as-dl-actions">${control}${!['complete','packing','validating'].includes(t.state) ? `<button data-act="asset-dl:cancel:${id}" title="Cancel download">Cancel</button>` : `<button data-act="asset-dl:dismiss:${id}" title="Dismiss completed task">×</button>`}</div></div>`;
    }).join('');
  }

  private async startRemote(id: string, mode: 'preview' | 'import' | 'place'): Promise<void> {
    const asset = this.remoteById.get(id); if (!asset || asset.kind !== 'model') return;
    const saved = this.savedFor(asset);
    if (saved && mode !== 'preview') {
      if (mode === 'place') this.h.onAssetReady(saved, true);
      else this.h.toast(`${saved.name} is already in Asset Manager.`, 'info', 'Duplicate download skipped.');
      return;
    }
    this.statusEl.innerHTML = `<span class="spinner"></span> Resolving current official file URLs for ${esc(asset.name)}…`;
    try {
      const prepared = await this.downloads.download(asset, this.quality);
      if (mode === 'preview') { this.statusEl.innerHTML = ''; await this.preview.openRemote(prepared); }
      else await this.importPrepared(prepared, mode === 'place');
    } catch (e) {
      if ((e as Error).message !== 'Download cancelled.') this.statusEl.innerHTML = `<div class="as-warning">${esc(e instanceof Error ? e.message : String(e))}</div>`;
      else this.statusEl.innerHTML = '';
    }
  }
  private async importPrepared(prepared: PreparedRemoteModel, place: boolean, template?: BuiltAsset): Promise<void> {
    const { def, duplicate } = await this.h.library().importPreparedRemote(prepared, template);
    this.statusEl.innerHTML = '';
    this.h.toast(duplicate ? `${def.name} was already downloaded.` : `Imported ${def.name}`, duplicate ? 'info' : 'success',
      `${def.triangles?.toLocaleString() ?? '—'} triangles · LODs + PBR ready · ${def.license} · saved on this device.`);
    if (this.tab === 'online') this.renderRemotePage(); else if (this.tab === 'manager') await this.renderManager(); else this.renderGrid();
    if (place) this.h.onAssetReady(def, true);
  }

  private async renderManager(): Promise<void> {
    if (this.tab !== 'manager') return;
    const token = ++this.managerToken;
    this.renderBrowserControls();
    const lib = this.h.library(), placed = this.h.placedModels();
    const usage = new Map<string, number>(); for (const m of placed) usage.set(m.assetId, (usage.get(m.assetId) ?? 0) + 1);
    const missing = lib.missingAssets(usage.keys());
    const dupHashes = new Set(lib.duplicates().flatMap((d) => d.assets.map((a) => a.contentHash!)));
    let list = lib.list().filter((a) => a.source === 'user-import' || a.source === 'custom-preset' || (this.managerFilter === 'favorites' && a.favorite) || (this.managerFilter === 'recent' && a.lastUsedAt));
    if (this.managerFilter === 'downloaded') list = list.filter((a) => a.source === 'user-import' && !!a.provider);
    if (this.managerFilter === 'imported') list = list.filter((a) => a.source === 'user-import' && !a.provider);
    if (this.managerFilter === 'favorites') list = list.filter((a) => a.favorite);
    if (this.managerFilter === 'custom') list = list.filter((a) => a.source === 'custom-preset');
    if (this.managerFilter === 'duplicates') list = list.filter((a) => !!a.contentHash && dupHashes.has(a.contentHash));
    const tokens = this.query.toLowerCase().split(/\s+/).filter(Boolean);
    list = list.filter((a) => tokens.every((t) => `${a.name} ${a.category} ${a.license} ${a.provider ?? ''}`.toLowerCase().includes(t)));
    list.sort((a, b) => this.managerFilter === 'recent' ? (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) : a.name.localeCompare(b.name));
    this.setCount(list.length);
    const storage = await lib.storageUsage();
    if (this.tab !== 'manager' || token !== this.managerToken) return;
    const storeEl = this.root.querySelector('#as-storage');
    const usedPct = storage.quota ? Math.min(100, (storage.usage ?? 0) / storage.quota * 100) : 0;
    if (storeEl) storeEl.innerHTML = `<span>${storage.models} models + ${storage.presets} custom presets · <b>${formatBytes(storage.modelBytes + storage.thumbnailBytes)}</b> asset data</span><span>${storage.persistent ? 'IndexedDB persistent on this device' : '⚠ Memory-only fallback: export/save before closing'}${storage.quota ? ` · ${formatBytes(storage.usage)} / ${formatBytes(storage.quota)} browser quota` : ''}</span>${storage.quota ? `<progress max="100" value="${usedPct}"></progress>` : ''}`;
    const unused = lib.list().filter((a) => a.source === 'user-import' && !a.favorite && !usage.has(a.id)).length;
    this.statusEl.innerHTML = `${missing.length ? `<div class="as-warning">⚠ ${missing.length} placed asset${missing.length === 1 ? '' : 's'} missing/unloadable: ${missing.map(esc).join(', ')}. Re-download the source or replace the placed instance.</div>` : ''}
      <div class="as-manager-actions"><span>${lib.duplicates().length} duplicate group(s) detected by content hash</span><button class="chip-toggle danger" data-act="asset-mgr:delete-unused" ${unused === 0 ? 'disabled title="No unreferenced, non-favorite downloads to delete"' : `title="Delete ${unused} unreferenced non-favorite imports"`}>Delete unused (${unused})</button></div>`;
    if (!list.length) { this.gridEl.innerHTML = `<div class="as-empty">No assets in this Manager view.<br/><button class="btn sm" data-act="asset-tab:online">Download free CC0 models</button> <button class="btn sm" data-act="asset-import">Import files / ZIP</button></div>`; return; }
    this.gridEl.innerHTML = list.map((a) => {
      const n = usage.get(a.id) ?? 0, rec = lib.getRecord(a.id), err = lib.loadErrors.get(a.id);
      const removable = a.source === 'user-import' || a.source === 'custom-preset';
      return `<article class="as-manager-row ${err ? 'broken' : ''}"><span class="as-manager-thumb" data-thumb="${esc(a.id)}">${icon('build', 22)}</span>
        <div class="as-manager-info"><strong>${esc(a.name)} ${a.favorite ? '<em title="Favorite">★</em>' : ''}</strong><small>${esc(this.categoryLabel(a.category))} · ${this.badgeFor(a)} · ${formatBytes(a.downloadSize)} · ${n} placed${dupHashes.has(a.contentHash ?? '') ? ' · <b>DUPLICATE</b>' : ''}</small>
        <small>${a.triangles ? `${a.triangles.toLocaleString()} tris · ` : ''}${a.textureResolution ? `${a.textureResolution}px · ` : ''}${a.animations?.length ? `${a.animations.length} animations · ` : ''}${esc(a.license)}${err ? ` · <b>${esc(err)}</b>` : ''}</small>
        <small class="as-attribution">${esc(a.attribution)}${a.sourceUrl ? ` · <a href="${esc(a.sourceUrl)}" target="_blank" rel="noopener noreferrer">source ↗</a>` : ''}</small></div>
        <div class="as-manager-buttons"><button data-act="asset-pick:${esc(a.id)}" title="Place in city">Place</button><button data-act="asset-mgr:preview:${esc(a.id)}" title="3D preview">3D</button><button data-act="asset-mgr:favorite:${esc(a.id)}" class="${a.favorite ? 'fav' : ''}" title="Toggle favorite">★</button>
        ${removable ? `<button data-act="asset-mgr:delete:${esc(a.id)}" class="danger" ${n ? `disabled title="${n} placed instance(s) still use this asset; replace/delete them first"` : `title="Permanently delete from this device"`}>${icon('trash', 13)}</button>` : ''}</div>
        ${rec?.contentHash ? `<code title="SHA-256 content identity">${esc(rec.contentHash.slice(0, 14))}…</code>` : ''}</article>`;
    }).join('');
    this.queueThumbnails(list.slice(0, 40).map((a) => a.id));
  }

  private renderSources(): void {
    const q = this.query.toLowerCase();
    const sources = ASSET_SOURCES.filter((s) => !q || `${s.name} ${s.license} ${s.verified} ${s.limitation ?? ''}`.toLowerCase().includes(q));
    this.setCount(sources.length);
    const labels = { direct: 'NO-LOGIN DIRECT ✓', 'archive-import': 'OFFICIAL ZIP + IMPORT', 'browse-only': 'PUBLIC BROWSE · LOGIN TO DOWNLOAD', unavailable: 'URL VERIFICATION FAILED' };
    this.gridEl.innerHTML = sources.map((s) => `<article class="as-source-card ${s.mode}"><header><strong>${esc(s.name)}</strong><em>${labels[s.mode]}</em></header>
      <p>${esc(s.verified)}</p><small>${esc(s.license)} · ${esc(s.formats)}</small>${s.limitation ? `<p class="as-source-limit">${esc(s.limitation)}</p>` : ''}
      <footer><a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">Verify official site ↗</a>
      ${s.mode === 'direct' ? `<button class="chip-toggle on" data-act="asset-online:provider:${s.id}">Browse & import</button>` : s.mode === 'archive-import' ? `<button class="chip-toggle on" data-act="asset-online:zip:${s.id}">Choose downloaded ZIP</button>` : s.id === 'sketchfab' ? `<button class="chip-toggle" data-act="asset-online:provider:sketchfab">Live public search</button>` : ''}</footer></article>`).join('');
  }
  private renderLegal(): void {
    const el = this.root.querySelector('#as-legal'); if (!el) return;
    el.textContent = this.tab === 'online' ? 'Direct imports are limited to verified CC0 Poly Haven + pinned official KayKit URLs. Sketchfab is browse-only here; Kenney/Quaternius use their official free ZIPs. No logins, scraping or license bypass.'
      : this.tab === 'manager' ? 'Downloads and imports stay in this browser/device IndexedDB. Deleting an asset never deletes placed city instances silently; in-use assets are protected.'
      : this.tab === 'sources' ? 'Source status reflects verified public behavior. “Free to view” never means “directly downloadable”; per-model licenses always apply.'
      : 'PBR = original CC0 procedural · bundled KayKit CC0 · imported/downloaded models are playable LOD assets stored locally. Google 3D Tiles remain read-only.';
  }

  private async processFiles(files: File[]): Promise<void> {
    try {
      this.statusEl.innerHTML = `<span class="spinner"></span> Reading ${files.length} file(s) safely in memory…`;
      const archives = files.filter((f) => f.name.toLowerCase().endsWith('.zip'));
      if (archives.length > 1 || (archives.length === 1 && files.length > 1)) throw new Error('Select one ZIP pack at a time, or select loose model/dependency files together.');
      const entries: Array<[string, Uint8Array]> = [];
      if (archives.length) {
        this.archive = ModelArchive.fromZip(await archives[0].arrayBuffer());
      } else {
        for (const f of files) entries.push([f.webkitRelativePath || f.name, new Uint8Array(await f.arrayBuffer())]);
        this.archive = ModelArchive.fromFiles(Array.from(entries, ([path, bytes]) => ({ name: path, buffer: bytes.slice().buffer as ArrayBuffer })));
      }
      const candidates = this.archive.candidates();
      if (!candidates.length) throw new Error('No .glb, .gltf, .fbx or .obj models found in the selection.');
      this.archiveCandidates = candidates;
      const byBase = new Map<string, ArchiveCandidate[]>();
      for (const c of candidates) { const key = c.name.replace(/\.[^.]+$/, '').toLowerCase(); byBase.set(key, [...(byBase.get(key) ?? []), c]); }
      const rank = { glb: 0, gltf: 1, fbx: 2, obj: 3 };
      this.archivePreferred = new Set(Array.from(byBase.values(), (group) => group.sort((a, b) => rank[a.format] - rank[b.format])[0].path));
      this.statusEl.innerHTML = ''; this.renderArchiveDialog();
    } catch (e) { this.statusEl.innerHTML = `<div class="as-warning">${esc(e instanceof Error ? e.message : String(e))}</div>`; this.h.toast('Archive / file read failed', 'danger', e instanceof Error ? e.message : String(e)); }
  }

  private renderArchiveDialog(): void {
    this.root.classList.toggle('modal-open', !!this.archive);
    if (!this.archive) { this.archiveEl.hidden = true; return; }
    const defaults = this.archiveProvider === 'kenney' ? { license: 'CC0-1.0', attribution: 'Kenney asset pack (kenney.nl) — CC0' }
      : this.archiveProvider === 'quaternius' ? { license: 'CC0-1.0', attribution: 'Quaternius free Standard pack (quaternius.com) — CC0' }
      : { license: 'Unverified — user supplied', attribution: 'Player-supplied model; verify author, license and required attribution.' };
    this.archiveEl.hidden = false;
    this.archiveEl.innerHTML = `<section class="as-archive-card panel-glass" role="dialog" aria-modal="true" aria-label="Batch model import"><header><div><strong>Import ${this.archiveCandidates.length} model file${this.archiveCandidates.length === 1 ? '' : 's'}</strong><small>Preferred GLB/glTF variants preselected · maximum 100 per batch · self-contained offline storage</small></div><button class="icon-btn" data-act="asset-archive:close" title="Cancel import" aria-label="Cancel import">${icon('close', 14)}</button></header>
      <div class="as-archive-options"><label>Source pack<select id="archive-provider"><option value="custom" ${this.archiveProvider === 'custom' ? 'selected' : ''}>My own / other files</option><option value="kenney" ${this.archiveProvider === 'kenney' ? 'selected' : ''}>Kenney CC0 pack</option><option value="quaternius" ${this.archiveProvider === 'quaternius' ? 'selected' : ''}>Quaternius free Standard CC0</option></select></label>
      <label>Category<select id="archive-category"><option value="">Auto-detect per model</option>${ASSET_CATEGORIES.filter((c) => !['all','imported'].includes(c.id)).map((c) => `<option value="${c.id}">${esc(c.label)}</option>`).join('')}</select></label>
      <label>License<input id="archive-license" value="${esc(defaults.license)}" maxlength="120"/></label><label class="wide">Attribution / author<input id="archive-attribution" value="${esc(defaults.attribution)}" maxlength="300"/></label></div>
      <div class="as-archive-list">${this.archiveCandidates.slice(0, 300).map((c) => `<label><input type="checkbox" value="${esc(c.path)}" ${this.archivePreferred.has(c.path) ? 'checked' : ''}/><span>${esc(c.path)}</span><small>${c.format.toUpperCase()} · ${formatBytes(c.size + c.textureBytes)} · ${esc(this.categoryLabel(c.category))}</small></label>`).join('')}</div>
      <div id="archive-progress" class="as-status"></div><footer><button class="chip-toggle" data-act="asset-archive:preferred">Reset preferred selection</button><button class="btn primary sm" data-act="asset-archive:import">${icon('upload', 14)} Validate & import selected</button></footer></section>`;
    this.archiveEl.querySelector<HTMLSelectElement>('#archive-provider')?.addEventListener('change', (e) => {
      this.archiveProvider = (e.target as HTMLSelectElement).value as 'custom'; this.renderArchiveDialog();
    });
  }

  private async importArchiveSelection(): Promise<void> {
    if (!this.archive || this.archiveBusy) return;
    const checked = Array.from(this.archiveEl.querySelectorAll<HTMLInputElement>('.as-archive-list input:checked')).map((i) => i.value);
    if (!checked.length) { this.h.toast('Select at least one model.', 'warning'); return; }
    if (checked.length > 100) { this.h.toast('Batch limit is 100 models. Split the pack to stay within Android memory/storage budgets.', 'warning'); return; }
    const license = this.archiveEl.querySelector<HTMLInputElement>('#archive-license')!.value.trim() || 'Unverified — user supplied';
    const attribution = this.archiveEl.querySelector<HTMLInputElement>('#archive-attribution')!.value.trim() || 'Unattributed user-supplied model — verify license.';
    const cat = this.archiveEl.querySelector<HTMLSelectElement>('#archive-category')!.value as AssetCategory | '';
    const provider = this.archiveProvider === 'custom' ? undefined : this.archiveProvider;
    this.archiveBusy = true;
    let ok = 0, duplicates = 0; const errors: string[] = [];
    const progress = this.archiveEl.querySelector<HTMLDivElement>('#archive-progress')!;
    try {
      for (let i = 0; i < checked.length; i++) {
        const c = this.archiveCandidates.find((x) => x.path === checked[i])!;
        progress.innerHTML = `<progress max="${checked.length}" value="${i}"></progress> Validating ${i + 1}/${checked.length}: ${esc(c.name)}`;
        await new Promise((resolve) => setTimeout(resolve, 0));
        try {
          const file = this.archive.toImportedFile(c.path);
          const result = await this.h.library().importFileDetailed(file, {
            category: cat || c.category, topics: c.topics, license, attribution,
            provider, sourceId: provider ? `${provider}:${c.path}` : undefined, sourceUrl: provider ? ASSET_SOURCES.find((s) => s.id === provider)?.url : undefined,
          });
          if (result.duplicate) duplicates++; else ok++;
        } catch (e) { errors.push(`${c.name}: ${e instanceof Error ? e.message : String(e)}`); }
      }
      progress.innerHTML = `<span>${ok} imported · ${duplicates} duplicates skipped · ${errors.length} rejected</span>`;
      this.h.toast(`Batch complete: ${ok} imported, ${duplicates} already saved, ${errors.length} rejected.`, errors.length ? 'warning' : 'success', errors.slice(0, 3).join(' | ') || 'Every accepted model has PBR/LOD data and is available in gameplay.');
      this.archive = null; this.archiveEl.hidden = true; this.root.classList.remove('modal-open'); this.tab = 'manager'; this.managerFilter = 'all'; this.renderAll();
      if (errors.length) this.statusEl.innerHTML = `<div class="as-warning">${errors.slice(0, 8).map(esc).join('<br/>')}</div>`;
    } finally { this.archiveBusy = false; }
  }

  /** Routed by AppController; every button is covered by the global button audit. */
  async handleAction(act: string): Promise<void> {
    if (act.startsWith('asset-tab:')) { this.setTab(act.slice(10) as StudioTab); return; }
    if (act.startsWith('asset-view:')) { await this.preview.handleAction(act.slice(11)); return; }
    if (act.startsWith('asset-dl:')) {
      const rest = act.slice(9), colon = rest.indexOf(':'), cmd = rest.slice(0, colon), id = decodeURIComponent(rest.slice(colon + 1));
      if (cmd === 'pause') this.downloads.pause(id); else if (cmd === 'resume') this.downloads.resume(id);
      else if (cmd === 'cancel') this.downloads.cancel(id); else if (cmd === 'retry') {
        const t = this.downloads.list().find((x) => x.id === id); if (t) await this.startRemote(t.asset.id, 'import');
      } else if (cmd === 'dismiss') this.downloads.dismiss(id);
      this.renderDownloads(); return;
    }
    if (act.startsWith('asset-online:')) {
      const rest = act.slice(13), colon = rest.indexOf(':'), cmd = colon < 0 ? rest : rest.slice(0, colon), arg = colon < 0 ? '' : rest.slice(colon + 1);
      if (cmd === 'provider') { this.provider = arg as OnlineProvider; this.tab = 'online'; this.remote = []; this.remotePage = 0; this.renderAll(); await this.loadRemote(); }
      else if (cmd === 'quality') { this.quality = this.quality === '1k' ? '2k' : '1k'; this.renderBrowserControls(); }
      else if (cmd === 'retry') await this.loadRemote();
      else if (cmd === 'page') { this.remotePage += Number(arg); this.renderRemotePage(); this.gridEl.scrollTop = 0; }
      else if (cmd === 'zip') this.triggerImport(arg as 'kenney');
      else if (cmd === 'external') { const a = this.remoteById.get(arg); if (a) this.preview.openExternal(a); }
      else if (['preview','import','place'].includes(cmd)) await this.startRemote(arg, cmd as 'preview');
      return;
    }
    if (act.startsWith('asset-mgr:')) {
      const rest = act.slice(10), colon = rest.indexOf(':'), cmd = colon < 0 ? rest : rest.slice(0, colon), arg = colon < 0 ? '' : rest.slice(colon + 1);
      if (cmd === 'filter') { this.managerFilter = arg as ManagerFilter; await this.renderManager(); }
      else if (cmd === 'favorite') { await this.h.library().setFavorite(arg); this.renderAll(); }
      else if (cmd === 'preview') { const d = this.h.library().get(arg); if (d) await this.preview.openLocal(d); }
      else if (cmd === 'delete') {
        if (this.h.placedModels().some((m) => m.assetId === arg)) return;
        const d = this.h.library().get(arg); await this.h.library().deleteImport(arg); this.h.toast(`Deleted ${d?.name ?? 'asset'} from this device.`, 'info'); await this.renderManager();
      } else if (cmd === 'delete-unused') {
        const used = new Set(this.h.placedModels().map((m) => m.assetId));
        const n = await this.h.library().deleteUnused(used); this.h.toast(`Deleted ${n} unused non-favorite asset${n === 1 ? '' : 's'}.`, 'info'); await this.renderManager();
      }
      return;
    }
    if (act.startsWith('asset-archive:')) {
      const cmd = act.slice(14);
      if (cmd === 'close' && !this.archiveBusy) { this.archive = null; this.archiveEl.hidden = true; this.root.classList.remove('modal-open'); }
      else if (cmd === 'preferred') this.renderArchiveDialog();
      else if (cmd === 'import') await this.importArchiveSelection();
    }
  }

  refreshInspector(force = false): void {
    const t = this.h.tool(), m = t.selected;
    if (!m) { if (!this.inspector.hidden) { this.inspector.hidden = true; this.inspector.innerHTML = ''; this.lastInspectorKey = ''; } return; }
    const lib = this.h.library(), def = lib.get(m.assetId);
    const key = `${m.id}:${m.assetId}:${Math.round(m.rotY * 100)}:${m.scale}:${m.elevOffset}:${Math.round(m.x)}:${Math.round(m.z)}`;
    if (!force && key === this.lastInspectorKey) return;
    this.lastInspectorKey = key; this.inspector.hidden = false;
    const deg = Math.round(((m.rotY * 180) / Math.PI) % 360 + 360) % 360;
    this.inspector.innerHTML = `<div class="mi-head"><div class="mi-title"><strong>${esc(m.label ?? def?.name ?? `Missing: ${m.assetId}`)}</strong><small>${esc(def ? this.categoryLabel(def.category) : 'MISSING ASSET')} · ${Math.round(m.x)}, ${Math.round(m.z)} · ${def?.format.toUpperCase() ?? ''}</small></div>
      <button class="icon-btn" data-act="asset-focus" title="Focus camera on model (F)" aria-label="Focus model">${icon('target', 16)}</button><button class="icon-btn" data-act="asset-deselect" title="Done (Esc)" aria-label="Deselect model">${icon('close', 15)}</button></div>
      <div class="mi-row"><span class="mi-group" role="group" aria-label="Move and rotate"><button class="icon-btn" data-act="asset-move-hint" title="Drag the model on the map to move it">${icon('inspect', 15)}<span class="mi-lbl">Drag</span></button>
      <button class="icon-btn" data-act="asset-rot:-15" title="Rotate −15° (T)" aria-label="Rotate counterclockwise">${icon('rotate', 15)}</button><span class="as-val">${deg}°</span><button class="icon-btn" data-act="asset-rot:15" title="Rotate +15° (R)" aria-label="Rotate clockwise" style="transform:scaleX(-1)">${icon('rotate', 15)}</button></span>
      <span class="mi-group" role="group" aria-label="Scale"><button class="step-btn" data-act="asset-scale:-0.1" ${def && !def.scalable ? 'disabled title="Fixed real-world scale asset"' : 'title="Scale down"'}>−</button><span class="as-val">${m.scale.toFixed(1)}×</span><button class="step-btn" data-act="asset-scale:0.1" ${def && !def.scalable ? 'disabled title="Fixed real-world scale asset"' : 'title="Scale up"'}>+</button></span>
      <span class="mi-group" role="group" aria-label="Elevation"><button class="step-btn" data-act="asset-elev:-2" title="Lower 2 m (PgDn)">▼</button><span class="as-val">${m.elevOffset}m</span><button class="step-btn" data-act="asset-elev:2" title="Raise 2 m (PgUp)">▲</button></span></div>
      <div class="mi-row mi-actions"><button class="chip-toggle" data-act="asset-copy" title="Copy model (Ctrl+C)">Copy</button><button class="chip-toggle" data-act="asset-duplicate" title="Duplicate (Ctrl+D)">Duplicate</button><button class="chip-toggle" data-act="asset-replace" title="Replace with another library asset">Replace</button>
      <button class="chip-toggle" data-act="asset-save-custom" title="Save this placement, rotation and scale as a reusable custom asset">Save custom</button>${def ? `<button class="chip-toggle" data-act="asset-mgr:preview:${esc(def.id)}" title="Open interactive 3D preview">3D</button>` : ''}<button class="chip-toggle" data-act="asset-info" title="Model details, dimensions & license">Inspect</button><button class="chip-toggle danger" data-act="asset-delete" title="Delete model (Delete)">${icon('trash', 13)} Delete</button></div>
      <div class="mi-details" id="mi-details" hidden>${def ? `<p><strong>${esc(def.name)}</strong> — ${esc(def.attribution)}</p><p>Footprint ${def.footprint[0].toFixed(2)} × ${def.footprint[1].toFixed(2)} m · height ${def.height.toFixed(2)} m · ${def.triangles?.toLocaleString() ?? '—'} triangles · ${def.textureResolution ?? '—'}px textures · ${def.animations?.length ?? 0} animations · collision ${def.collision ?? 'solid'}.</p><p>License: ${esc(def.license)} · Source: ${esc(def.provider ?? def.source)} · scale ${m.scale.toFixed(2)}× · elevation +${m.elevOffset} m · ID #${m.id}</p>` : `<p class="as-warning">This saved city references <code>${esc(m.assetId)}</code>, which is missing from device storage. Replace it or re-import the original model.</p>`}</div>`;
  }
  toggleDetails(): void { const d = this.inspector.querySelector('#mi-details'); if (d) (d as HTMLElement).hidden = !(d as HTMLElement).hidden; }
  refreshOptionsValues(): void {
    const t = this.h.tool(), sv = this.root.querySelector('#as-scale-val'), ev = this.root.querySelector('#as-elev-val');
    if (sv) sv.textContent = `${t.placeScale.toFixed(1)}×`; if (ev) ev.textContent = `${t.placeElev}m`;
  }
  dispose(): void {
    if (this.thumbTimer) clearTimeout(this.thumbTimer); clearTimeout(this.remoteTimer);
    this.preview.dispose(); this.root.remove(); this.inspector.remove();
  }
}
