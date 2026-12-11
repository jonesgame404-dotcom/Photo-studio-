import {
  CHALLENGES,
  GRAPHICS_PRESETS,
  MAP_DEFS,
  MODE_CONFIGS,
} from '../sim/config/catalog';
import type { ChallengeId, DisasterFrequency, GameMode, GraphicsPreset, MapId } from '../sim/core/types';
import type { NewGameConfig } from '../sim/world/world';
import type { SaveManager, SaveSlotId, UiSettings } from '../persistence/saves';
import { formatMoney } from '../app/tools';
import { esc, icon } from './icons';
import { DEFAULT_REALISM, REALISM_TIERS, type RealismSettings, type RealismTier } from '../realism/settings';
import { environmentBody, environmentStatusHtml, type EnvironmentBridge } from './environmentDialog';
import { validateGeoSelection, type BackdropQuality } from '../tiles/environmentConfig';

export interface DialogHandlers {
  onNewGame(cfg: NewGameConfig): void | Promise<void>;
  onSave(slot: SaveSlotId): Promise<void>;
  onLoad(slot: SaveSlotId): Promise<void>;
  onDelete(slot: SaveSlotId): Promise<void>;
  onExport(): Promise<void>;
  onImport(file: File): Promise<void>;
  onSettingsChanged(s: UiSettings): void;
  onResume(): void;
  onRenameCity(name: string): void;
  onReturnToMenu(): void;
  onShowSaveLoad(mode: 'save' | 'load'): void;
  getSettings(): UiSettings;
  saves(): SaveManager;
  hasActiveCity(): boolean;
  toast(msg: string, kind?: 'info' | 'success' | 'warning' | 'danger', detail?: string): void;
}

export type DialogKind = 'none' | 'menu' | 'new' | 'saves' | 'settings' | 'help' | 'pause' | 'confirm' | 'rename' | 'environment';

const MODE_ORDER: GameMode[] = ['career', 'sandbox', 'realistic', 'creative', 'challenge'];
const PRESETS: Array<GraphicsPreset | 'auto'> = ['auto', 'low', 'medium', 'high', 'ultra'];

export class DialogManager {
  readonly root: HTMLDivElement;
  kind: DialogKind = 'none';
  private lastFocus: HTMLElement | null = null;
  private confirmCb: (() => void) | null = null;
  private savesMode: 'save' | 'load' = 'save';
  private menuTab: 'continue' | 'new' | 'load' = 'continue';
  env: EnvironmentBridge | null = null;
  envTab: 'google' | 'ogc' = 'google';
  private envBusy = false;

  constructor(parent: HTMLElement, private h: DialogHandlers) {
    this.root = document.createElement('div');
    this.root.className = 'modal-layer';
    this.root.hidden = true;
    this.root.setAttribute('data-modal-host', '');
    parent.appendChild(this.root);
    this.root.addEventListener('click', (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>('[data-dlg]');
      if (!el || el.hasAttribute('disabled')) return;
      const act = el.dataset.dlg!;
      void this.dispatch(act, el);
    });
    this.root.addEventListener('change', (e) => {
      const el = e.target as HTMLInputElement | HTMLSelectElement;
      if (el.id === 'import-file' && el instanceof HTMLInputElement && el.files?.[0]) {
        const f = el.files[0];
        el.value = '';
        void this.h.onImport(f);
      }
    });
    window.addEventListener('keydown', (e) => {
      if (this.kind === 'none') return;
      if (e.key === 'Tab') this.trapFocus(e);
    });
  }

  get isOpen(): boolean { return this.kind !== 'none'; }

  open(kind: Exclude<DialogKind, 'none'>, opts?: { saveMode?: 'save' | 'load'; menuTab?: 'continue' | 'new' | 'load'; onConfirm?: () => void; message?: string; title?: string }): void {
    if (this.kind === 'none') this.lastFocus = document.activeElement as HTMLElement | null;
    this.kind = kind;
    if (opts?.saveMode) this.savesMode = opts.saveMode;
    if (opts?.menuTab) this.menuTab = opts.menuTab;
    if (kind === 'confirm') this.confirmCb = opts?.onConfirm ?? null;
    this.root.hidden = false;
    if (kind === 'saves') void this.renderSaves();
    else if (kind === 'menu') void this.renderMenu(opts?.message, opts?.title);
    else if (kind === 'new') this.renderNew();
    else if (kind === 'settings') this.renderSettings();
    else if (kind === 'help') this.renderHelp();
    else if (kind === 'pause') this.renderPause();
    else if (kind === 'confirm') this.renderConfirm(opts?.title ?? 'Are you sure?', opts?.message ?? '');
    else if (kind === 'rename') this.renderRename(opts?.title ?? '');
    else if (kind === 'environment') this.renderEnvironment();
    this.focusFirst();
  }

  close(): void {
    this.kind = 'none';
    this.root.hidden = true;
    this.root.innerHTML = '';
    this.lastFocus?.focus?.();
    this.lastFocus = null;
  }

  /** Esc / Cancel button: returns true when a dialog consumed it. */
  back(): boolean {
    if (this.kind === 'none') return false;
    if (this.kind === 'menu' && !this.h.hasActiveCity()) return true; // stay on start screen
    if (this.kind === 'new' || this.kind === 'saves') {
      if (this.h.hasActiveCity()) this.close();
      else this.open('menu');
      return true;
    }
    if (this.kind === 'pause') { this.close(); this.h.onResume(); return true; }
    this.close();
    return true;
  }

  private shell(title: string, body: string, opts: { wide?: boolean; closable?: boolean; footer?: string } = {}): void {
    this.root.innerHTML = `
      <div class="modal-backdrop" ${opts.closable !== false ? 'data-dlg="close"' : ''}></div>
      <section class="modal-card ${opts.wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <header class="modal-head">
          <h2>${esc(title)}</h2>
          ${opts.closable !== false ? `<button class="icon-btn" data-dlg="close" aria-label="Close dialog">${icon('close')}</button>` : ''}
        </header>
        <div class="modal-body">${body}</div>
        ${opts.footer ? `<footer class="modal-foot">${opts.footer}</footer>` : ''}
      </section>`;
  }

  private async dispatch(act: string, el: HTMLElement): Promise<void> {
    switch (act) {
      case 'close': this.back(); break;
      case 'menu-continue':
        if (this.h.hasActiveCity()) { this.close(); this.h.onResume(); }
        break;
      case 'menu-new': this.open('new'); break;
      case 'menu-load': this.open('saves', { saveMode: 'load' }); break;
      case 'pause': this.open('pause'); break;
      case 'resume': this.close(); this.h.onResume(); break;
      case 'save-mode': this.savesMode = 'save'; await this.renderSaves(); break;
      case 'load-mode': this.savesMode = 'load'; await this.renderSaves(); break;
      case 'open-save': this.open('saves', { saveMode: 'save' }); break;
      case 'open-load': this.open('saves', { saveMode: 'load' }); break;
      case 'settings': this.open('settings'); break;
      case 'open-environment': this.open('environment'); break;
      case 'help': this.open('help'); break;
      case 'rename-save': {
        const inp = this.root.querySelector<HTMLInputElement>('#rename-input');
        const v = (inp?.value ?? '').trim().slice(0, 32);
        if (v) { this.h.onRenameCity(v); this.close(); }
        break;
      }
      case 'main-menu': this.open('menu'); break;
      case 'confirm-yes': {
        const cb = this.confirmCb;
        this.close();
        cb?.();
        break;
      }
      case 'new-start': {
        const cfg = this.readNewForm();
        if (!cfg) return;
        const btn = el as HTMLButtonElement;
        btn.disabled = true;
        btn.textContent = 'Generating terrain…';
        await new Promise((r) => setTimeout(r, 30));
        try { await this.h.onNewGame(cfg); this.close(); }
        catch (err) {
          btn.disabled = false;
          btn.textContent = 'Create City';
          this.h.toast(err instanceof Error ? err.message : 'Failed to create city', 'danger');
        }
        break;
      }
      case 'export': await this.h.onExport(); break;
      case 'import': this.root.querySelector<HTMLInputElement>('#import-file')?.click(); break;
      case 'settings-preset': {
        const v = el.dataset.value as GraphicsPreset | 'auto';
        this.updateSettings({ preset: v, autoQuality: v === 'auto' ? true : this.h.getSettings().autoQuality });
        this.renderSettings();
        break;
      }
      case 'settings-toggle': {
        const key = el.dataset.key as keyof UiSettings;
        const cur = this.h.getSettings();
        this.updateSettings({ [key]: !cur[key] } as Partial<UiSettings>);
        this.renderSettings();
        break;
      }
      case 'settings-realism-tier': {
        const base = this.h.getSettings().realism ?? DEFAULT_REALISM;
        this.updateSettings({ realism: { ...base, tier: el.dataset.value as RealismTier } });
        this.renderSettings();
        break;
      }
      case 'settings-realism-toggle': {
        const base = this.h.getSettings().realism ?? DEFAULT_REALISM;
        const key = el.dataset.key as keyof RealismSettings;
        this.updateSettings({ realism: { ...base, [key]: !base[key] } });
        this.renderSettings();
        break;
      }
      case 'settings-photo-season': {
        const base = this.h.getSettings().realism ?? DEFAULT_REALISM;
        const v = el.dataset.value ?? 'auto';
        this.updateSettings({ realism: { ...base, photoSeason: v === 'auto' ? null : (v as RealismSettings['photoSeason']) } });
        this.renderSettings();
        break;
      }
      case 'settings-photo-auto': {
        const base = this.h.getSettings().realism ?? DEFAULT_REALISM;
        this.updateSettings({ realism: { ...base, photoHour: null } });
        this.renderSettings();
        break;
      }
      case 'env-enable': {
        if (!this.env || this.envBusy) break;
        const geo = this.readEnvGeo();
        if (!geo) break;
        const key = this.root.querySelector<HTMLInputElement>('#env-key')?.value.trim() ?? '';
        const remember = this.root.querySelector<HTMLInputElement>('#env-remember')?.checked ?? false;
        if (!key && !this.env.hasStoredKey()) { this.h.toast('Enter your Google Maps Platform API key first.', 'warning'); break; }
        await this.runEnv(() => this.env!.enableGoogle(geo, key, remember));
        break;
      }
      case 'env-custom-enable': {
        if (!this.env || this.envBusy) break;
        const geo = this.readEnvGeo();
        if (!geo) break;
        const url = this.root.querySelector<HTMLInputElement>('#env-url')?.value.trim() ?? '';
        if (!url) { this.h.toast('Enter a tileset.json URL.', 'warning'); break; }
        await this.runEnv(() => this.env!.enableOgc(url, geo));
        break;
      }
      case 'env-disable': this.env?.disable(); this.renderEnvironment(); break;
      case 'env-recenter': this.env?.recenter(); this.h.toast('3D Earth region anchored at the camera target.', 'info'); break;
      case 'env-retry': this.env?.retry(); this.renderEnvironment(); break;
      case 'env-clear-key': this.env?.clearKey(); this.renderEnvironment(); this.h.toast('Session API key cleared.', 'info'); break;
      case 'settings-autosave': {
        const sec = Number(el.dataset.value) as UiSettings['autosaveSeconds'];
        this.updateSettings({ autosaveSeconds: sec });
        this.renderSettings();
        break;
      }
      default: {
        if (act.startsWith('env-tab:')) { this.envTab = act.slice(8) === 'ogc' ? 'ogc' : 'google'; this.renderEnvironment(); }
        else if (act.startsWith('save-slot:')) {
          const slot = act.slice(10) as SaveSlotId;
          if (this.savesMode === 'save') await this.h.onSave(slot);
          else await this.h.onLoad(slot);
          if (this.kind === 'saves') await this.renderSaves();
        } else if (act.startsWith('del-slot:')) {
          const slot = act.slice(9) as SaveSlotId;
          await this.h.onDelete(slot);
          if (this.kind === 'saves') await this.renderSaves();
        } else if (act.startsWith('continue-slot:')) {
          await this.h.onLoad(act.slice(14) as SaveSlotId);
        }
      }
    }
  }

  private updateSettings(patch: Partial<UiSettings>): void {
    const next = { ...this.h.getSettings(), ...patch };
    this.h.onSettingsChanged(next);
  }

  private async renderMenu(message?: string, title = 'CITY BUILDER PRO'): Promise<void> {
    const recent = await this.h.saves().getMostRecent();
    const hasCity = this.h.hasActiveCity();
    const body = `
      <div class="brand-hero">
        <div class="brand-kicker">Deterministic 3D city simulation</div>
        <p class="brand-sub">Roads, zoning, utilities, citizens, transit, budgets, weather and disasters — running live in your browser.</p>
      </div>
      ${message ? `<div class="notice warn">${esc(message)}</div>` : ''}
      <div class="menu-actions">
        ${hasCity ? `<button class="btn primary lg" data-dlg="menu-continue">${icon('play')} Continue current city</button>` : ''}
        ${recent ? `<button class="btn lg" data-dlg="continue-slot:${recent.slotId}">${icon('save')} Load latest: ${esc(recent.meta?.cityName ?? recent.slotId)} <span class="muted">${recent.meta ? `pop ${recent.meta.population.toLocaleString()}` : ''}</span></button>` : ''}
        <button class="btn ${!hasCity && !recent ? 'primary' : ''} lg" data-dlg="menu-new">${icon('plus')} New city</button>
        <button class="btn lg" data-dlg="menu-load">${icon('upload')} Load / import save</button>
        <div class="row gap">
          <button class="btn grow" data-dlg="settings">${icon('settings')} Settings</button>
          <button class="btn grow" data-dlg="help">${icon('help')} Controls &amp; guide</button>
        </div>
      </div>`;
    this.shell(title, body, { closable: hasCity });
  }

  private renderNew(): void {
    const maps = Object.values(MAP_DEFS).map((m) => `
      <label class="choice-card map-choice">
        <input type="radio" name="ng-map" value="${esc(m.id)}" ${m.id === 'plains' ? 'checked' : ''}/>
        <span class="choice-top"><strong>${esc(m.name)}</strong><span class="pill">${esc(m.tags.join(" · "))}</span></span>
        <span class="choice-desc">${esc(m.description)}</span>
      </label>`).join('');
    const modes = MODE_ORDER.map((id) => {
      const m = MODE_CONFIGS[id];
      return `<option value="${id}">${esc(m.name)} — ${m.unlimitedMoney ? 'unlimited funds' : `$${m.startingCash.toLocaleString()} start`}${m.allUnlocked ? ', all unlocked' : ''}</option>`;
    }).join('');
    const chs = Object.values(CHALLENGES).map((c) => `<option value="${c.id}">${esc(c.name)} (${c.targetPopulation.toLocaleString()} pop by day ${c.deadlineDays})</option>`).join('');
    const body = `
      <form id="ng-form" class="form-grid" onsubmit="return false">
        <div class="row gap wrap">
          <label class="field grow">City name<input id="ng-name" maxlength="32" value="Meridian Bay" autocomplete="off"/></label>
          <label class="field small">Seed<input id="ng-seed" type="number" min="1" max="2147483647" value="2026"/></label>
        </div>
        <div class="field"><span class="field-label">Map</span><div class="choice-grid">${maps}</div></div>
        <div class="row gap wrap">
          <label class="field grow">Game mode<select id="ng-mode">${modes}</select></label>
          <label class="field grow">Disasters<select id="ng-disasters">
            <option value="off">Off</option><option value="low">Low</option><option value="normal" selected>Normal</option><option value="high">High</option>
          </select></label>
        </div>
        <label class="field">Challenge (Challenge mode)<select id="ng-challenge">
          <option value="none">None — free play</option>${chs}
        </select></label>
        <label class="check-row"><input id="ng-snow" type="checkbox" checked/> Allow winter snow cover</label>
        <div id="ng-mode-desc" class="notice">${esc(MODE_CONFIGS.career.description)}</div>
      </form>`;
    this.shell('New City', body, {
      wide: true,
      footer: `<button class="btn" data-dlg="${this.h.hasActiveCity() ? 'close' : 'main-menu'}">Back</button><button class="btn primary" data-dlg="new-start">${icon('check')} Create City</button>`,
    });
    const sel = this.root.querySelector<HTMLSelectElement>('#ng-mode');
    const chSel = this.root.querySelector<HTMLSelectElement>('#ng-challenge');
    const desc = this.root.querySelector<HTMLDivElement>('#ng-mode-desc');
    const sync = () => {
      const id = sel?.value as GameMode;
      if (desc) {
        const ch = chSel?.value as ChallengeId;
        desc.textContent = id === 'challenge' && ch !== 'none'
          ? CHALLENGES[ch].description
          : MODE_CONFIGS[id]?.description ?? '';
      }
      if (id === 'challenge' && chSel && chSel.value === 'none') {
        chSel.value = 'flood-valley';
        if (desc) desc.textContent = CHALLENGES['flood-valley'].description;
        const map = this.root.querySelector<HTMLInputElement>('input[name="ng-map"][value="river"]');
        if (map) map.checked = true;
        const dis = this.root.querySelector<HTMLSelectElement>('#ng-disasters');
        if (dis) dis.value = CHALLENGES[(chSel.value as Exclude<ChallengeId, 'none'>)].disasters;
      }
    };
    sel?.addEventListener('change', sync);
    chSel?.addEventListener('change', () => {
      const ch = chSel.value as ChallengeId;
      if (ch !== 'none') {
        if (sel) sel.value = 'challenge';
        const map = this.root.querySelector<HTMLInputElement>(`input[name="ng-map"][value="${CHALLENGES[ch].mapId}"]`);
        if (map) map.checked = true;
        const dis = this.root.querySelector<HTMLSelectElement>('#ng-disasters');
        if (dis) dis.value = CHALLENGES[ch].disasters;
      }
      sync();
    });
  }

  private readNewForm(): NewGameConfig | null {
    const nameEl = this.root.querySelector<HTMLInputElement>('#ng-name');
    const seedEl = this.root.querySelector<HTMLInputElement>('#ng-seed');
    const mapEl = this.root.querySelector<HTMLInputElement>('input[name="ng-map"]:checked');
    const modeEl = this.root.querySelector<HTMLSelectElement>('#ng-mode');
    const disEl = this.root.querySelector<HTMLSelectElement>('#ng-disasters');
    const chEl = this.root.querySelector<HTMLSelectElement>('#ng-challenge');
    const snowEl = this.root.querySelector<HTMLInputElement>('#ng-snow');
    const name = (nameEl?.value ?? '').trim().slice(0, 32) || 'New Meridian';
    const seed = Math.max(1, Math.min(2147483647, Math.floor(Number(seedEl?.value) || 2026)));
    const mode = (modeEl?.value ?? 'career') as GameMode;
    const challenge = mode === 'challenge' ? ((chEl?.value && chEl.value !== 'none' ? chEl.value : 'flood-valley') as ChallengeId) : 'none';
    return {
      cityName: name,
      seed,
      mapId: (mapEl?.value ?? 'plains') as MapId,
      mode,
      challenge,
      disasters: (disEl?.value ?? 'normal') as DisasterFrequency,
      allowSnow: snowEl?.checked ?? true,
    };
  }

  private async renderSaves(): Promise<void> {
    this.shell(this.savesMode === 'save' ? 'Save City' : 'Load City', '<div class="loading-line">Reading save slots…</div>', {
      wide: true,
      footer: `<div class="row gap wrap grow">
        <button class="btn" data-dlg="export">${icon('download')} Export file</button>
        <button class="btn" data-dlg="import">${icon('upload')} Import file</button>
        <input id="import-file" type="file" accept=".cbpsave,.json,.txt" hidden/>
        <span class="spacer"></span>
        <button class="btn" data-dlg="close">${this.h.hasActiveCity() ? 'Done' : 'Back'}</button>
      </div>`,
    });
    const list = await this.h.saves().listSlots();
    if (this.kind !== 'saves') return;
    const row = (s: (typeof list)[number]) => {
      const m = s.meta;
      const isAuto = s.slotId.startsWith('auto');
      const canSave = this.savesMode === 'save' && !isAuto;
      const canLoad = s.occupied;
      const when = s.savedAt ? new Date(s.savedAt).toLocaleString() : '';
      return `<div class="save-row ${s.recoveredFrom ? 'recovered' : ''}">
        <div class="save-info">
          <div class="save-title"><strong>${esc(slotLabel(s.slotId))}</strong>${s.recoveredFrom ? `<span class="pill warn">recovered from ${esc(s.recoveredFrom)}</span>` : ''}</div>
          ${m ? `<div class="save-meta">${esc(m.cityName)} · ${esc(m.mapId)} · pop ${m.population.toLocaleString()} · ${formatMoney(m.balanceCents)} · Y${m.year} M${m.month} D${m.day}</div>
          <div class="save-sub">${esc(when)} · ${m.buildings} buildings · ${m.roads} roads · ${Math.floor((m.playSeconds ?? 0) / 60)}m played${s.corrupted ? " · CHECKSUM ERROR" : ""}</div>` : '<div class="save-sub muted">Empty slot</div>'}
        </div>
        <div class="save-actions">
          ${canSave ? `<button class="btn primary sm" data-dlg="save-slot:${s.slotId}" ${this.h.hasActiveCity() ? '' : 'disabled title="Create a city first"'}>${m ? 'Overwrite' : 'Save'}</button>` : ''}
          <button class="btn sm" data-dlg="save-slot:${s.slotId}" ${canLoad ? '' : `disabled title="${s.error ? esc(s.error) : 'Slot is empty'}"`}>Load</button>
          ${s.occupied ? `<button class="icon-btn danger" data-dlg="del-slot:${s.slotId}" aria-label="Delete ${esc(slotLabel(s.slotId))}" title="Delete save">${icon('trash', 16)}</button>` : ''}
        </div>
      </div>`;
    };
    const body = `
      <div class="seg-tabs">
        <button class="seg ${this.savesMode === 'save' ? 'active' : ''}" data-dlg="save-mode" ${this.h.hasActiveCity() ? '' : 'disabled title="Create or load a city first"'}>Save</button>
        <button class="seg ${this.savesMode === 'load' ? 'active' : ''}" data-dlg="load-mode">Load</button>
      </div>
      <div class="save-list">${list.filter((s) => !s.slotId.startsWith('auto')).map(row).join('')}</div>
      <div class="section-label">Automatic rotation (checksummed, two-phase commit)</div>
      <div class="save-list">${list.filter((s) => s.slotId.startsWith('auto')).map(row).join('')}</div>`;
    const mb = this.root.querySelector('.modal-body');
    if (mb) mb.innerHTML = body;
  }

  private renderSettings(): void {
    const s = this.h.getSettings();
    const r: RealismSettings = { ...DEFAULT_REALISM, ...(s.realism ?? {}) };
    const tierNames: Record<RealismTier, string> = { off: 'Off', balanced: 'Balanced', high: 'High', ultra: 'Ultra' };
    const seasons = ['auto', 'spring', 'summer', 'autumn', 'winter'] as const;
    const realismSection = `
      <div class="field"><span class="field-label">Realistic 3D — PBR atmosphere</span>
        <div class="choice-grid four">${REALISM_TIERS.map((t) => `<button class="choice-btn ${r.tier === t ? 'active' : ''}" data-dlg="settings-realism-tier" data-value="${t}">${tierNames[t]}</button>`).join('')}</div>
        <div class="hint-text">Physical sky &amp; image-based lighting, reflective glass &amp; water, HDR tone mapping${r.tier === 'off' ? ' (currently standard rendering)' : ''}. High/Ultra add ambient occlusion &amp; volumetric clouds.</div>
      </div>
      ${r.tier !== 'off' ? `
      ${toggleRow('ambientOcclusion', 'Ground-truth ambient occlusion (GTAO)', 'Contact shadows in corners, under bridges & between buildings.', r.ambientOcclusion, 'settings-realism-toggle')}
      ${toggleRow('bloom', 'HDR bloom', 'Soft light bleed on sun glints, night windows & headlights.', r.bloom, 'settings-realism-toggle')}
      ${toggleRow('volumetricClouds', 'Volumetric clouds', 'Raymarched cloud layer lit by the sun (High / Ultra).', r.volumetricClouds, 'settings-realism-toggle')}
      ${toggleRow('reflectiveWater', 'Physically based water', 'Fresnel sky reflections, GGX sun glints & depth absorption.', r.reflectiveWater, 'settings-realism-toggle')}
      ${toggleRow('seasonalPBR', 'Seasonal snow & rain wetness', 'Snow settles on roofs/terrain; rain darkens & polishes surfaces.', r.seasonalPBR, 'settings-realism-toggle')}
      ${toggleRow('colorGrading', 'Cinematic color grading & vignette', 'Subtle filmic contrast, saturation & warm/cool balance.', r.colorGrading, 'settings-realism-toggle')}
      ${toggleRow('occlusionCulling', 'Hardware occlusion culling (WebGL2)', 'Depth-prepass bounding-box queries hide placed towers blocked by foreground buildings.', r.occlusionCulling, 'settings-realism-toggle')}
      ${toggleRow('antialiasing', 'SMAA anti-aliasing', 'Smooth edges when post-processing is active.', r.antialiasing, 'settings-realism-toggle')}
      <div class="field"><span class="field-label">Photo mode — time &amp; season preview</span>
        <label class="field">Time of day <strong id="photo-hour-val">${r.photoHour === null ? 'Auto (simulation)' : `${r.photoHour.toFixed(1)}h`}</strong>
          <input id="set-photo-hour" type="range" min="0" max="24" step="0.5" value="${r.photoHour ?? 12}"/>
        </label>
        <button class="btn sm" data-dlg="settings-photo-auto">Use simulation clock</button>
        <div class="choice-grid five" style="margin-top:8px">${seasons.map((se) => `<button class="choice-btn ${(r.photoSeason ?? 'auto') === se ? 'active' : ''}" data-dlg="settings-photo-season" data-value="${se}">${se[0].toUpperCase() + se.slice(1)}</button>`).join('')}</div>
      </div>` : ''}`;
    const body = `
      <div class="field"><span class="field-label">Graphics quality</span>
        <div class="choice-grid five">${PRESETS.map((p) => `<button class="choice-btn ${s.preset === p ? 'active' : ''}" data-dlg="settings-preset" data-value="${p}">${p === 'auto' ? 'Auto' : p[0].toUpperCase() + p.slice(1)}</button>`).join('')}</div>
        <div class="hint-text">${presetSummary(s.preset)}</div>
      </div>
      ${toggleRow('autoQuality', 'Adaptive resolution & LOD', 'Steps render scale down when sustained FPS drops; steps back up when headroom returns.', s.autoQuality)}
      ${realismSection}
      <button class="btn" data-dlg="open-environment">${icon('map')} Google 3D Earth &amp; geographic backdrop…</button>
      <div class="field"><span class="field-label">Autosave interval</span>
        <div class="choice-grid four">${([0, 60, 120, 300] as const).map((v) => `<button class="choice-btn ${s.autosaveSeconds === v ? 'active' : ''}" data-dlg="settings-autosave" data-value="${v}">${v === 0 ? 'Off' : `${v / 60} min`}</button>`).join('')}</div>
      </div>
      ${toggleRow('invertZoom', 'Invert wheel / pinch zoom', 'Reverses zoom direction.', s.invertZoom)}
      ${toggleRow('showHints', 'Show tool hints & shortcuts', 'Displays contextual guidance in the bottom tool bar.', s.showHints)}
      <label class="field">Camera pan speed <strong id="pan-val">${s.cameraPanSpeed.toFixed(1)}×</strong>
        <input id="set-pan" type="range" min="0.5" max="2" step="0.1" value="${s.cameraPanSpeed}"/>
      </label>`;
    this.shell('Settings', body, { footer: '<button class="btn primary" data-dlg="close">Done</button>' });
    this.root.querySelector<HTMLInputElement>('#set-photo-hour')?.addEventListener('input', (e) => {
      const v = Number((e.target as HTMLInputElement).value);
      const lbl = this.root.querySelector('#photo-hour-val');
      if (lbl) lbl.textContent = `${v.toFixed(1)}h`;
      const base = this.h.getSettings().realism ?? DEFAULT_REALISM;
      this.updateSettings({ realism: { ...base, photoHour: v } });
    });
    this.root.querySelector<HTMLInputElement>('#set-pan')?.addEventListener('input', (e) => {
      const v = Number((e.target as HTMLInputElement).value);
      const lbl = this.root.querySelector('#pan-val');
      if (lbl) lbl.textContent = `${v.toFixed(1)}×`;
      this.updateSettings({ cameraPanSpeed: v });
    });
  }

  private readEnvGeo(): { latDeg: number; lonDeg: number; radiusKm: number; quality: BackdropQuality } | null {
    const q = (id: string) => this.root.querySelector<HTMLInputElement | HTMLSelectElement>(id)?.value ?? '';
    const latDeg = Number(q('#env-lat')), lonDeg = Number(q('#env-lon'));
    const radiusKm = Number(q('#env-radius')) || 2;
    const quality = (q('#env-quality') || 'balanced') as BackdropQuality;
    if (!Number.isFinite(latDeg) || !Number.isFinite(lonDeg)) { this.h.toast('Enter valid latitude / longitude.', 'warning'); return null; }
    const geo = { latDeg, lonDeg, radiusKm, quality };
    const invalid = validateGeoSelection(geo);
    if (invalid) { this.h.toast(invalid, 'warning'); return null; }
    return geo;
  }

  private async runEnv(fn: () => Promise<void>): Promise<void> {
    this.envBusy = true;
    this.updateEnvironmentStatus();
    try {
      await fn();
      if (this.kind === 'environment') this.renderEnvironment();
      this.h.toast('3D Earth backdrop enabled — streaming selected area.', 'success', 'Read-only · attribution shown on-screen · procedural terrain remains outside the region.');
    } catch (err) {
      this.h.toast('Could not enable 3D backdrop', 'danger', err instanceof Error ? err.message : String(err));
      if (this.kind === 'environment') this.renderEnvironment();
    } finally {
      this.envBusy = false;
    }
  }

  renderEnvironment(): void {
    if (!this.env) { this.shell('3D Earth Environment', '<p>Backdrop service unavailable.</p>'); return; }
    const cfg = this.env.getConfig();
    const st = this.env.getStatus();
    const body = environmentBody(cfg, st, this.env.hasStoredKey(), this.envTab);
    const footer = `
      ${st.state !== 'off' ? `<button class="btn" data-dlg="env-recenter" title="Move the streamed region to the current camera target">Anchor at camera</button>
      <button class="btn" data-dlg="env-retry">Retry failed tiles</button>
      <button class="btn danger" data-dlg="env-disable">Disable &amp; free memory</button>` : ''}
      ${this.env.hasStoredKey() ? '<button class="btn sm" data-dlg="env-clear-key" title="Forget the tab-session API key">Forget key</button>' : ''}
      <button class="btn primary" data-dlg="${this.envTab === 'google' ? 'env-enable' : 'env-custom-enable'}">${st.state === 'off' ? 'Stream this area' : 'Apply &amp; restart stream'}</button>`;
    this.shell('Google 3D Earth Environment', body, { wide: true, footer });
    this.root.querySelector<HTMLSelectElement>('#env-preset')?.addEventListener('change', (e) => {
      const v = (e.target as HTMLSelectElement).value;
      if (!v) return;
      const [lat, lon] = v.split(',');
      const li = this.root.querySelector<HTMLInputElement>('#env-lat');
      const lo = this.root.querySelector<HTMLInputElement>('#env-lon');
      if (li) li.value = lat;
      if (lo) lo.value = lon;
    });
  }

  /** Called by the frame loop while the dialog is open: live progress without clobbering inputs. */
  updateEnvironmentStatus(): void {
    if (this.kind !== 'environment' || !this.env) return;
    const host = this.root.querySelector('#env-status');
    if (host) host.innerHTML = environmentStatusHtml(this.env.getStatus(), this.env.getConfig());
  }

  private renderPause(): void {
    const body = `<div class="menu-actions">
      <button class="btn primary lg" data-dlg="resume">${icon('play')} Resume</button>
      <button class="btn lg" data-dlg="open-save">${icon('save')} Save city</button>
      <button class="btn lg" data-dlg="open-load">${icon('upload')} Load city</button>
      <button class="btn lg" data-dlg="settings">${icon('settings')} Graphics &amp; settings</button>
      <button class="btn lg" data-dlg="help">${icon('help')} Controls &amp; guide</button>
      <button class="btn lg" data-dlg="menu-new">${icon('plus')} New city</button>
      <button class="btn lg" data-dlg="main-menu">${icon('menu')} Title / recent save</button>
    </div>`;
    this.shell('Paused', body);
  }

  private renderConfirm(title: string, message: string): void {
    this.shell(title, `<p>${esc(message)}</p>`, {
      footer: '<button class="btn" data-dlg="close">Cancel</button><button class="btn danger" data-dlg="confirm-yes">Confirm</button>',
    });
  }

  private renderHelp(): void {
    this.shell('Controls & City Guide', `
      <div class="help-grid">
        <section>
          <h3>Touch (landscape)</h3>
          <ul>
            <li><strong>Inspect tool:</strong> one-finger drag pans; two-finger drag pans, pinch zooms, twist rotates.</li>
            <li><strong>Build / paint tools:</strong> tap to place or set road endpoints; drag paints zones, sculpts terrain, or draws freeform/grid roads. Hold with two fingers to cancel a stroke and pan/zoom instead.</li>
            <li><strong>Chains:</strong> tap <em>Finish</em> (or double-tap) to complete multi-stop transit lines, waypoint networks, or roundabout arms. <em>Cancel</em> discards uncommitted previews.</li>
          </ul>
          <h3>Mouse</h3>
          <ul>
            <li>Left-click applies the active tool; left-drag paints/marquees (with Inspect, left-drag pans).</li>
            <li>Right-drag rotates/tilts; middle-drag pans; wheel zooms toward cursor.</li>
            <li>Right-click cancels or finishes a multi-point chain.</li>
          </ul>
        </section>
        <section>
          <h3>Keyboard</h3>
          <div class="kbd-table">
            <span><kbd>W A S D</kbd> / <kbd>↑↓←→</kbd></span><span>Pan camera (<kbd>Shift</kbd> fast)</span>
            <span><kbd>Q</kbd> / <kbd>E</kbd></span><span>Rotate camera · <kbd>Wheel</kbd>/<kbd>+ −</kbd> zoom</span>
            <span><kbd>Space</kbd> · <kbd>1–4</kbd></span><span>Toggle pause · <kbd>1</kbd> pause / resume · <kbd>2–4</kbd> = 1× / 3× / 8× (4 / 12 / 32 ticks/s)</span>
            <span><kbd>Ctrl/⌘ Z</kbd> · <kbd>Ctrl/⌘ Y</kbd></span><span>Undo · Redo (ID-stable, reversible)</span>
            <span><kbd>R</kbd> / <kbd>T</kbd></span><span>Rotate placement or selected ploppable</span>
            <span><kbd>[</kbd> / <kbd>]</kbd></span><span>Road / rail elevation down / up</span>
            <span><kbd>Enter</kbd> · <kbd>Esc</kbd></span><span>Finish chain · cancel / close</span>
            <span><kbd>Del</kbd> · <kbd>F</kbd></span><span>Bulldoze selected · focus selected (<kbd>Shift F</kbd> city)</span>
            <span><kbd>G</kbd> · <kbd>V</kbd> · <kbd>M</kbd> · <kbd>C</kbd></span><span>Chunk grid · zones · minimap · cinematic HUD</span>
            <span><kbd>Ctrl/⌘ S</kbd> · <kbd>Ctrl/⌘ O</kbd></span><span>Quick-save · load quick-save</span>
          </div>
        </section>
      </div>
      <section class="guide-block">
        <h3>First 10 minutes</h3>
        <ol>
          <li>Lay a <strong>Two-Lane Road</strong> (Roads → Straight). All growable homes and workplaces need road frontage.</li>
          <li>Place a <strong>Wind Turbine</strong> or <strong>Coal Plant</strong>, a <strong>Water Pump</strong> near clean water plus a <strong>Water Tower</strong>, and an <strong>Outfall</strong> downstream (Build → Power / Water). Wind turbines distribute locally; distant consumers need a substation + power lines (Hamlet) and pipes.</li>
          <li>Paint <strong>Residential</strong>, some <strong>Commercial</strong>, and <strong>Industrial</strong> cells beside roads. Downwind of homes keeps industry pollution away.</li>
          <li>Keep speed at 1×–3× while construction completes, add a landfill, clinic, school and bus stops as funds allow, and check <strong>Economy</strong> before taking a loan.</li>
        </ol>
        <p class="hint-text">Time scale: 1 simulation tick = 6 in-game minutes (10 ticks/hour, 240/day, 7,200/month). Vehicle integration advances up to 15 real-equivalent seconds per tick (24× traffic time compression) so commuting and congestion stay responsive on mobile hardware.</p>
      </section>`, {
      wide: true,
      footer: '<button class="btn primary" data-dlg="close">Got it</button>',
    });
  }

  private renderRename(current: string): void {
    this.shell('Rename City', `<form onsubmit="return false"><label class="field">City name<input id="rename-input" maxlength="32" value="${esc(current)}" autocomplete="off"/></label></form>`, {
      footer: '<button class="btn" data-dlg="close">Cancel</button><button class="btn primary" data-dlg="rename-save">Save name</button>',
    });
    const inp = this.root.querySelector<HTMLInputElement>('#rename-input');
    inp?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void this.dispatch('rename-save', inp); } });
    requestAnimationFrame(() => { inp?.focus(); inp?.select(); });
  }

  private focusFirst(): void {
    requestAnimationFrame(() => {
      const first = this.root.querySelector<HTMLElement>('.modal-card button:not([disabled]), .modal-card input:not([disabled]), .modal-card select:not([disabled])');
      first?.focus();
    });
  }

  private trapFocus(e: KeyboardEvent): void {
    const items = Array.from(this.root.querySelectorAll<HTMLElement>('.modal-card button:not([disabled]), .modal-card input:not([disabled]), .modal-card select:not([disabled])'));
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { last.focus(); e.preventDefault(); }
    else if (!e.shiftKey && document.activeElement === last) { first.focus(); e.preventDefault(); }
  }
}

function slotLabel(id: SaveSlotId): string {
  switch (id) {
    case 'slot-1': return 'Slot 1';
    case 'slot-2': return 'Slot 2';
    case 'slot-3': return 'Slot 3';
    case 'quick': return 'Quick Save';
    case 'auto-1': return 'Autosave A';
    case 'auto-2': return 'Autosave B';
  }
}

function toggleRow(key: string, title: string, desc: string, on: boolean, action = 'settings-toggle'): string {
  return `<button class="toggle-row" data-dlg="${action}" data-key="${esc(key)}" role="switch" aria-checked="${on}">
    <span><strong>${esc(title)}</strong><small>${esc(desc)}</small></span>
    <span class="switch ${on ? 'on' : ''}"><span></span></span>
  </button>`;
}

function presetSummary(p: UiSettings['preset']): string {
  if (p === 'auto') return 'Starts at Balanced and adapts pixel ratio, shadow distance, traffic & particle caps to hold frame rate.';
  const c = GRAPHICS_PRESETS[p];
  return `Pixel ratio ≤${c.pixelRatioCap}× · ${c.shadows ? `${c.shadowMapSize}px shadows (${c.shadowDistance}m)` : 'shadows off'} · draw ${c.drawDistance}m · up to ${c.maxVehiclesRendered} vehicles & ${c.maxPedestriansRendered} pedestrians · ${c.waterHighQuality ? 'HQ' : 'fast'} water.`;
}
