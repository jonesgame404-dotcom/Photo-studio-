import {
  BUILDING_DEFS,
  INFO_OVERLAYS,
  MILESTONES,
  OVERLAY_DEFS,
  ROAD_DEFS,
  ZONE_DEFS,
  dollarsToCents,
  type BuildingDef,
} from '../sim/config/catalog';
import type {
  BuildingCategory,
  InfraKind,
  OverlayId,
  RoadClassId,
  RoadToolMode,
  TerrainToolId,
  TransitMode,
  ZoneType,
} from '../sim/core/types';
import { ZONE } from '../sim/core/types';
import { INFRA_DEFS } from '../sim/utilities/infra';
import { TRANSIT_MODE_DEFS } from '../sim/transit/system';
import { GameWorld } from '../sim/world/world';
import type { RenderStats } from '../render/cityRenderer';
import { elevLabel, formatMoney, type ToolController, type ToolGroup } from '../app/tools';
import type { UiSettings } from '../persistence/saves';
import { esc, icon } from './icons';
import { Minimap } from './minimap';
import type { CityRenderer } from '../render/cityRenderer';
import type { ConnectionKind, ConnectionRouteStyle } from '../sim/world/connectionPlanner';

export type PaletteId = 'none' | ToolGroup | 'overlays' | 'models';

export interface HudCallbacks {
  world(): GameWorld | null;
  tools(): ToolController;
  settings(): UiSettings;
  onAction(action: string, el: HTMLElement): void;
  onChange(action: string, el: HTMLInputElement | HTMLSelectElement): void;
}

interface ToastItem {
  id: number;
  el: HTMLDivElement;
  timer: number;
}

const RAIL: Array<{ id: PaletteId; icon: string; label: string; key?: string }> = [
  { id: 'inspect', icon: 'inspect', label: 'Inspect' },
  { id: 'roads', icon: 'roads', label: 'Roads' },
  { id: 'connect', icon: 'infra', label: 'A→B Connect' },
  { id: 'zones', icon: 'zones', label: 'Zoning' },
  { id: 'buildings', icon: 'build', label: 'Build' },
  { id: 'models', icon: 'areas', label: '3D Assets' },
  { id: 'infra', icon: 'infra', label: 'Networks' },
  { id: 'transit', icon: 'transit', label: 'Transit' },
  { id: 'terrain', icon: 'terrain', label: 'Landscape' },
  { id: 'areas', icon: 'areas', label: 'Areas' },
  { id: 'bulldoze', icon: 'bulldoze', label: 'Bulldoze' },
];

const MGMT: Array<{ id: string; icon: string; label: string }> = [
  { id: 'overlays', icon: 'overlays', label: 'Overlays' },
  { id: 'drawer:economy', icon: 'economy', label: 'Economy' },
  { id: 'drawer:progress', icon: 'chart', label: 'Goals' },
  { id: 'drawer:districts', icon: 'map', label: 'Districts' },
  { id: 'drawer:disasters', icon: 'warning', label: 'Disasters' },
  { id: 'drawer:history', icon: 'undo', label: 'History' },
];

const BUILD_CATS: Array<{ id: BuildingCategory | 'all'; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'power', label: 'Power' },
  { id: 'water', label: 'Water' },
  { id: 'waste', label: 'Waste' },
  { id: 'education', label: 'Edu' },
  { id: 'health', label: 'Health' },
  { id: 'police', label: 'Police' },
  { id: 'fire', label: 'Fire' },
  { id: 'transport', label: 'Transit' },
  { id: 'park', label: 'Parks' },
  { id: 'gov', label: 'Civic' },
  { id: 'telecom', label: 'Telecom' },
  { id: 'parking', label: 'Parking' },
  { id: 'landmark', label: 'Landmarks' },
];

const TERRAIN_GROUPS: Array<{ label: string; tools: Array<[TerrainToolId, string]> }> = [
  { label: 'Shape', tools: [['raise', 'Raise'], ['lower', 'Lower'], ['smooth', 'Smooth'], ['soften', 'Soften'], ['level', 'Level'], ['flatten', 'Flatten'], ['hill', 'Hill'], ['mountain', 'Mountain']] },
  { label: 'Water & coast', tools: [['water', 'Water'], ['lake', 'Lake basin'], ['river', 'River'], ['beach', 'Beach']] },
  { label: 'Vegetation', tools: [['trees', 'Trees'], ['forest', 'Forest'], ['rocks', 'Rocks'], ['clear_veg', 'Clear veg.']] },
  { label: 'Surface paint', tools: [['paint_grass', 'Grass'], ['paint_soil', 'Soil'], ['paint_rock', 'Rock'], ['paint_sand', 'Sand']] },
];

export class Hud {
  readonly root: HTMLDivElement;
  readonly minimap: Minimap;
  private topEl!: HTMLDivElement;
  private railEl!: HTMLElement;
  private paletteEl!: HTMLElement;
  private stripEl!: HTMLDivElement;
  private legendEl!: HTMLDivElement;
  private toastEl!: HTMLDivElement;
  private minimapWrap!: HTMLDivElement;
  private perfEl!: HTMLButtonElement;
  private contextBanner!: HTMLDivElement;
  palette: PaletteId = 'none';
  paletteCollapsed = false;
  buildCat: BuildingCategory | 'all' = 'all';
  buildQuery = '';
  showMinimap = true;
  showGrid = false;
  showZones = false;
  undergroundXray = false;
  cinematic = false;
  private lastTopKey = '';
  private lastPaletteKey = '';
  private lastStripKey = '';
  private lastLegendKey = '';
  private toasts: ToastItem[] = [];
  private toastSeq = 1;
  private lastRailKey = '';

  constructor(
    parent: HTMLElement,
    private cb: HudCallbacks,
    renderer: CityRenderer,
  ) {
    this.root = document.createElement('div');
    this.root.id = 'hud';
    this.root.innerHTML = `
      <div id="topbar" class="topbar panel-glass"></div>
      <nav id="rail" class="rail panel-glass" aria-label="City tools"></nav>
      <section id="palette" class="palette panel-glass" hidden aria-label="Tool options"></section>
      <div id="legend" class="legend panel-glass" hidden></div>
      <div id="minimap-wrap" class="minimap-wrap panel-glass">
        <div class="minimap-head"><span>Map</span><button class="mini-x" data-act="toggle-minimap" aria-label="Hide minimap">×</button></div>
      </div>
      <div id="toolstrip" class="toolstrip panel-glass"></div>
      <div id="toasts" class="toasts" aria-live="polite"></div>
      <div id="context-banner" class="context-banner" hidden role="alert"></div>
      <div class="rotate-hint" aria-hidden="true">${icon('rotate', 16)} Rotate to landscape for the full build workspace</div>`;
    parent.appendChild(this.root);
    this.topEl = this.root.querySelector('#topbar')!;
    this.railEl = this.root.querySelector('#rail')!;
    this.paletteEl = this.root.querySelector('#palette')!;
    this.stripEl = this.root.querySelector('#toolstrip')!;
    this.legendEl = this.root.querySelector('#legend')!;
    this.toastEl = this.root.querySelector('#toasts')!;
    this.minimapWrap = this.root.querySelector('#minimap-wrap')!;
    this.contextBanner = this.root.querySelector('#context-banner')!;

    this.minimap = new Minimap(
      () => this.cb.world() ?? new GameWorld({ mapId: 'plains', seed: 1, mode: 'creative' }),
      renderer,
      () => this.invalidate(),
    );
    this.minimapWrap.appendChild(this.minimap.canvas);

    this.root.addEventListener('click', (e) => {
      const el = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
      if (!el || el.hasAttribute('disabled')) return;
      e.stopPropagation();
      this.cb.onAction(el.dataset.act!, el);
    });
    this.root.addEventListener('change', (e) => {
      const el = e.target as HTMLInputElement | HTMLSelectElement;
      if (el.dataset.hchange) this.cb.onChange(el.dataset.hchange, el);
    });
    this.root.addEventListener('input', (e) => {
      const el = e.target as HTMLInputElement;
      if (el.id === 'build-search') {
        this.buildQuery = el.value;
        this.renderBuildCards();
      } else if (el.dataset.liveOut) {
        const out = this.paletteEl.querySelector(`#${CSS.escape(el.dataset.liveOut)}`);
        if (out) out.textContent = `${el.value}${el.dataset.suffix ?? ''}`;
      }
      if (el.dataset.hinput) this.cb.onChange(el.dataset.hinput, el);
    });
  }

  invalidate(): void {
    this.lastTopKey = '';
    this.lastPaletteKey = '';
    this.lastStripKey = '';
    this.lastLegendKey = '';
    this.lastRailKey = '';
    this.minimap.invalidate();
  }

  setPalette(id: PaletteId, forceOpen = false): void {
    if (forceOpen) this.paletteCollapsed = false;
    this.palette = id;
    if (id === 'none' || id === 'models') this.paletteEl.hidden = true;
    this.lastPaletteKey = '';
    this.update(true);
  }

  toast(message: string, kind: 'info' | 'success' | 'warning' | 'danger' = 'info', detail?: string): void {
    // Coalesce identical messages within a short window.
    const existing = this.toasts.find((t) => t.el.dataset.msg === `${message}|${detail ?? ''}`);
    if (existing) {
      existing.el.classList.remove('fade');
      window.clearTimeout(existing.timer);
      existing.timer = window.setTimeout(() => this.removeToast(existing.id), kind === 'danger' ? 7000 : 4200);
      return;
    }
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.dataset.msg = `${message}|${detail ?? ''}`;
    el.innerHTML = `<span class="toast-ico">${icon(kind === 'success' ? 'check' : kind === 'danger' || kind === 'warning' ? 'warning' : 'bell', 16)}</span>
      <span class="toast-text"><strong>${esc(message)}</strong>${detail ? `<small>${esc(detail)}</small>` : ''}</span>
      <button class="mini-x" data-toast-close aria-label="Dismiss">×</button>`;
    el.querySelector('[data-toast-close]')?.addEventListener('click', () => {
      const item = this.toasts.find((t) => t.el === el);
      if (item) this.removeToast(item.id);
    });
    this.toastEl.appendChild(el);
    const id = this.toastSeq++;
    const timer = window.setTimeout(() => this.removeToast(id), kind === 'danger' ? 7000 : kind === 'warning' ? 5500 : 4000);
    this.toasts.push({ id, el, timer });
    while (this.toasts.length > 4) this.removeToast(this.toasts[0].id);
  }

  private removeToast(id: number): void {
    const idx = this.toasts.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const [t] = this.toasts.splice(idx, 1);
    window.clearTimeout(t.timer);
    t.el.classList.add('fade');
    window.setTimeout(() => t.el.remove(), 180);
  }

  setContextBanner(msg: string | null): void {
    this.contextBanner.hidden = !msg;
    if (msg) this.contextBanner.innerHTML = `${icon('warning', 16)} <span>${esc(msg)}</span>`;
  }

  setCinematic(on: boolean): void {
    this.cinematic = on;
    this.root.classList.toggle('cinematic', on);
  }

  update(force = false, stats?: RenderStats, activeDrawer = 'none'): void {
    const w = this.cb.world();
    this.root.classList.toggle('no-world', !w);
    if (!w) {
      this.topEl.innerHTML = '';
      this.paletteEl.hidden = true;
      this.stripEl.hidden = true;
      this.railEl.hidden = true;
      this.minimapWrap.hidden = true;
      this.legendEl.hidden = true;
      return;
    }
    this.railEl.hidden = false;
    this.stripEl.hidden = false;
    this.minimapWrap.hidden = !this.showMinimap;
    this.updateRail(w, activeDrawer, force);
    this.updateTop(w, force);
    this.updatePalette(w, force);
    this.updateStrip(w, stats, force);
    this.updateLegend(w, force);
    if (this.showMinimap) this.minimap.draw(performance.now(), force);
  }

  private updateRail(w: GameWorld, activeDrawer: string, force: boolean): void {
    const t = this.cb.tools();
    const key = `${this.palette}:${this.paletteCollapsed}:${t.state.kind}:${activeDrawer}:${w.disasters.active.length}`;
    if (!force && key === this.lastRailKey) return;
    this.lastRailKey = key;
    const btn = (id: string, ic: string, label: string, active: boolean, badge = '') =>
      `<button class="rail-btn ${active ? 'active' : ''}" data-act="${id}" title="${esc(label)}" aria-pressed="${active}">
        ${icon(ic, 20)}<span>${esc(label)}</span>${badge}
      </button>`;
    this.railEl.innerHTML =
      RAIL.map((r) => btn(`pal:${r.id}`, r.icon, r.label, this.palette === r.id || (r.id === 'inspect' && t.state.kind === 'inspect'))).join('') +
      '<div class="rail-sep"></div>' +
      MGMT.map((m) => {
        const actId = m.id === 'overlays' ? 'pal:overlays' : m.id;
        const active = m.id === 'overlays' ? this.palette === 'overlays' || w.activeOverlay !== 'none' : activeDrawer === m.id.slice(7);
        const badge = m.id === 'drawer:disasters' && w.disasters.active.length ? `<i class="rail-badge">${w.disasters.active.length}</i>` : '';
        return btn(actId, m.icon, m.label, active, badge);
      }).join('');
  }

  private updateTop(w: GameWorld, force: boolean): void {
    const h = w.hudSummary();
    const key = [
      h.cityName, h.balanceCents, h.monthlyNetCents, h.population, Math.round(h.happiness),
      h.day, h.month, h.year, Math.floor(h.hourOfDay), h.weather, Math.round(h.temperatureC),
      h.speedIndex, h.milestoneIndex, h.alerts, h.canUndo, h.canRedo, h.activeDisasters,
      Math.round(h.demand.res * 10), Math.round(h.demand.com * 10), Math.round(h.demand.ind * 10),
      (h.power.demandKw > h.power.capKw + 1 || h.water.demand > h.water.cap + 1) ? 'u' : '', this.cb.settings().showHints,
    ].join('|');
    if (!force && key === this.lastTopKey) return;
    this.lastTopKey = key;
    const ms = MILESTONES[h.milestoneIndex] ?? MILESTONES[0];
    const next = MILESTONES[h.milestoneIndex + 1];
    const msPct = next ? Math.min(100, (h.population / Math.max(1, next.population)) * 100) : 100;
    const hh = Math.floor(h.hourOfDay);
    const mm = Math.floor((h.hourOfDay - hh) * 60);
    const netCls = h.monthlyNetCents >= 0 ? 'pos' : 'neg';
    const demand = h.demand;
    const dBar = (v: number, color: string, label: string) => {
      const pct = Math.round(Math.max(-1, Math.min(1, v)) * 50);
      return `<span class="rci-bar" title="${label} demand ${Math.round(v * 100)}%"><i class="up" style="height:${Math.max(0, pct)}%;background:${color}"></i><i class="dn" style="height:${Math.max(0, -pct)}%;background:${color}"></i></span>`;
    };
    const speeds: Array<[number, string, string]> = [[1, '1×', 'play'], [2, '3×', 'ff1'], [3, '8×', 'ff2']];
    this.topEl.innerHTML = `
      <button class="icon-btn brand-btn" data-act="open-pause" title="Menu / pause" aria-label="Open menu">${icon('menu', 20)}</button>
      <button class="city-name" data-act="rename-city" title="Rename city"><strong>${esc(h.cityName)}</strong><small>${esc(w.mode.name)}${w.economy.challenge !== 'none' ? ' · Challenge' : ''}</small></button>
      <button class="hud-chip money" data-act="drawer:economy" title="Treasury & monthly budget">
        <span class="chip-val ${h.balanceCents < 0 ? 'neg' : ''}">${formatMoney(h.balanceCents)}</span>
        <small class="${netCls}">${h.monthlyNetCents >= 0 ? '+' : ''}${formatMoney(h.monthlyNetCents)}/mo</small>
      </button>
      <button class="hud-chip" data-act="drawer:stats" title="Population & employment">
        ${icon('people', 15)}<span class="chip-val">${h.population.toLocaleString()}</span>
        <small>${Math.round(h.unemployment * 100)}% unemp.</small>
      </button>
      <button class="hud-chip optional-md" data-act="drawer:stats" title="Average citizen happiness">
        ${icon('happiness', 15)}<span class="chip-val">${Math.round(h.happiness)}%</span>
      </button>
      <div class="rci-mini optional-lg" title="Demand: Residential / Commercial / Industrial">
        ${dBar(demand.res, '#6fcf73', 'Residential')}${dBar(demand.com, '#4aa3df', 'Commercial')}${dBar(demand.ind, '#e0b44c', 'Industrial')}
      </div>
      <button class="hud-chip optional-md" data-act="drawer:progress" title="Milestone progress">
        <span class="chip-val">${esc(ms.name)}</span>
        <span class="tiny-meter"><i style="width:${msPct}%"></i></span>
      </button>
      <div class="hud-chip date-chip optional-lg" title="Date & weather">
        <span class="chip-val">Y${h.year} M${h.month} D${h.day}</span>
        <small>${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')} · ${esc(h.weather)} ${Math.round(h.temperatureC)}°C</small>
      </div>
      ${h.power.demandKw > h.power.capKw + 1 || h.water.demand > h.water.cap + 1 ? `<button class="icon-btn warn" data-act="pal:overlays" title="Utility shortage — inspect overlays">${icon('warning', 17)}</button>` : ''}
      <button class="icon-btn ${h.alerts || h.activeDisasters ? 'has-badge' : ''}" data-act="drawer:events" title="City events & alerts" aria-label="Events${h.alerts ? `, ${h.alerts} unread` : ''}">
        ${icon('bell', 18)}${h.alerts ? `<i class="num-badge">${Math.min(99, h.alerts)}</i>` : ''}
      </button>
      <div class="top-spacer"></div>
      <button class="icon-btn" data-act="undo" ${h.canUndo || w.customModels.canUndo ? '' : 'disabled title="Nothing to undo"'} title="Undo (Ctrl+Z)" aria-label="Undo">${icon('undo', 18)}</button>
      <button class="icon-btn" data-act="redo" ${h.canRedo || w.customModels.canRedo ? '' : 'disabled title="Nothing to redo"'} title="Redo (Ctrl+Y)" aria-label="Redo">${icon('redo', 18)}</button>
      <div class="speed-group" role="group" aria-label="Simulation speed">
        <button class="speed-btn ${h.speedIndex === 0 ? 'active' : ''}" data-act="pause" title="Pause (Space)" aria-label="${h.speedIndex === 0 ? 'Paused' : 'Pause'}">${icon(h.speedIndex === 0 ? 'play' : 'pause', 16)}</button>
        ${speeds.map(([idx, label, ic]) => `<button class="speed-btn ${h.speedIndex === idx ? 'active' : ''}" data-act="speed:${idx}" title="Speed ${label} (${idx})">${icon(ic, 14)}<span>${label}</span></button>`).join('')}
      </div>
      <button class="icon-btn optional-md" data-act="quick-save" title="Quick save (Ctrl+S)" aria-label="Quick save">${icon('save', 18)}</button>
      <button class="icon-btn" data-act="open-settings" title="Graphics & settings" aria-label="Settings">${icon('settings', 18)}</button>`;
  }

  private updatePalette(w: GameWorld, force: boolean): void {
    if (this.palette === 'models') { this.paletteEl.hidden = true; return; }
    if (this.palette === 'none' || this.palette === 'inspect') {
      this.paletteEl.hidden = true;
      return;
    }
    const t = this.cb.tools();
    const s = t.state;
    const key = [
      this.palette, this.paletteCollapsed, s.kind, s.roadClass, s.roadMode, s.elevation,
      s.parallelCount, s.parallelGap, s.gridRows, s.gridCols, s.roundaboutRadius,
      s.snap.snapNodes, s.snap.snapEdges, s.snap.angleSnap, s.snap.gridSnap,
      s.zone, s.zoneBrush, s.brushSize, s.districtId, s.buildingDefId, Math.round(s.buildingAngle * 10), s.snapBuildingToRoad,
      s.infraKind, s.terrainTool, s.terrainRadius, Math.round(s.terrainStrength * 20), s.terrainFalloff, s.terrainUseTarget, s.terrainTargetHeight,
      s.connectionKind, s.connectionStyle, s.connectionAvoidWater, s.maxGradePct, t.pendingConnection ? `${t.pendingConnection.preview.ok}:${t.pendingConnection.preview.costCents}` : '', s.transitMode, s.transitLoop,
      this.buildCat, w.maxMilestone, w.activeOverlay, this.showGrid, this.showZones, this.undergroundXray,
      w.terrain.unlocked.join(''), Math.round(w.economy.balanceCents / 10000),
    ].join('|');
    if (!force && key === this.lastPaletteKey) return;
    const search = this.paletteEl.querySelector<HTMLInputElement>('#build-search');
    const keepFocus = search && document.activeElement === search ? search.selectionStart : null;
    this.lastPaletteKey = key;

    const title = this.paletteTitle();
    let body = '';
    if (this.paletteCollapsed) {
      this.paletteEl.innerHTML = `<header class="palette-head slim"><strong>${esc(title)}</strong><button class="icon-btn" data-act="pal-expand" aria-label="Expand tool options">${icon('plus', 15)}</button></header>`;
      this.paletteEl.hidden = false;
      this.paletteEl.classList.add('collapsed');
      return;
    }
    this.paletteEl.classList.remove('collapsed');
    if (this.palette === 'roads') body = this.roadsPalette(w);
    else if (this.palette === 'connect') body = this.connectionPalette(w);
    else if (this.palette === 'zones') body = this.zonesPalette(w);
    else if (this.palette === 'buildings') body = this.buildPalette(w);
    else if (this.palette === 'infra') body = this.infraPalette(w);
    else if (this.palette === 'transit') body = this.transitPalette(w);
    else if (this.palette === 'terrain') body = this.terrainPalette();
    else if (this.palette === 'areas') body = this.areasPalette(w);
    else if (this.palette === 'bulldoze') body = this.bulldozePalette();
    else if (this.palette === 'overlays') body = this.overlaysPalette(w);

    this.paletteEl.innerHTML = `<header class="palette-head">
      <strong>${esc(title)}</strong>
      <div class="row gap-xs">
        <button class="icon-btn" data-act="pal-collapse" title="Collapse" aria-label="Collapse options">${icon('minus', 14)}</button>
        <button class="icon-btn" data-act="pal-close" title="Close & inspect (Esc)" aria-label="Close options">${icon('close', 14)}</button>
      </div></header>
      <div class="palette-body">${body}</div>`;
    this.paletteEl.hidden = false;
    if (keepFocus !== null) {
      const ns = this.paletteEl.querySelector<HTMLInputElement>('#build-search');
      if (ns) { ns.focus(); ns.setSelectionRange(keepFocus, keepFocus); }
    }
  }

  private paletteTitle(): string {
    switch (this.palette) {
      case 'roads': return 'Roads & Junctions';
      case 'connect': return 'A→B Connection Studio';
      case 'zones': return 'Zoning & Demand';
      case 'buildings': return 'City Services & Ploppables';
      case 'infra': return 'Utility & Rail Networks';
      case 'transit': return 'Transit Line Builder';
      case 'terrain': return 'Landscaping';
      case 'areas': return 'Map Expansion';
      case 'bulldoze': return 'Bulldoze';
      case 'overlays': return 'Data Overlays';
      default: return 'Tools';
    }
  }

  private lockMs(w: GameWorld, ms: number): boolean {
    return ms > w.maxMilestone;
  }

  private stepper(label: string, actMinus: string, actPlus: string, value: string, minDis = false, maxDis = false): string {
    return `<div class="stepper-row"><span>${esc(label)}</span><div class="stepper">
      <button class="step-btn" data-act="${actMinus}" ${minDis ? 'disabled title="Minimum value"' : ''} aria-label="Decrease ${esc(label)}">−</button>
      <b>${esc(value)}</b>
      <button class="step-btn" data-act="${actPlus}" ${maxDis ? 'disabled title="Maximum value"' : ''} aria-label="Increase ${esc(label)}">+</button>
    </div></div>`;
  }

  private elevRow(w: GameWorld): string {
    const s = this.cb.tools().state;
    const levels: Array<[-1 | 0 | 1 | 2, string]> = [[-1, 'Tunnel'], [0, 'Ground'], [1, '+6m'], [2, '+12m']];
    return `<div class="stepper-row"><span>Elevation</span><div class="seg-mini">${levels.map(([lv, lb]) => `<button class="${s.elevation === lv ? 'active' : ''}" data-act="elev:${lv}" title="${elevLabel(lv)}">${lb}</button>`).join('')}</div></div>`;
  }

  private roadsPalette(w: GameWorld): string {
    const s = this.cb.tools().state;
    const modes: Array<[RoadToolMode | 'demolish', string]> = [
      ['straight', 'Straight'], ['curved', 'Curved'], ['freeform', 'Freeform'], ['grid', 'Grid'],
      ['parallel', 'Parallel'], ['roundabout', 'Roundabout'], ['upgrade', 'Upgrade'], ['replace', 'Replace'], ['elevation', 'Elevation'], ['demolish', 'Demolish'],
    ];
    const roads = Object.values(ROAD_DEFS).map((d) => {
      const locked = this.lockMs(w, d.milestone);
      const sel = s.kind !== 'road_demolish' && s.roadClass === d.id;
      const lanes = d.id === 'ped_path' ? 'Walk' : d.id === 'cycle_path' ? 'Bike' : `${d.lanesFwd}+${d.lanesBack}`;
      return `<button class="asset-card ${sel ? 'active' : ''}" data-act="road-class:${d.id}" ${locked ? `disabled title="Unlocks at ${esc(MILESTONES[d.milestone]?.name ?? `MS${d.milestone}`)}"` : ''}>
        <span class="asset-top"><strong>${esc(d.name)}</strong>${locked ? `<i class="lock-pill">MS${d.milestone}</i>` : `<span class="asset-cost">$${d.costPerM}/m</span>`}</span>
        <span class="asset-sub">${lanes} · ${d.speedKmh} km/h${d.hasTram ? ' · tram' : d.hasBikeLane ? ' · bike' : ''}</span>
      </button>`;
    }).join('');
    let extra = '';
    if (s.roadMode === 'parallel') {
      extra = this.stepper('Parallel roads', 'par-n:-1', 'par-n:1', String(s.parallelCount), s.parallelCount <= 1, s.parallelCount >= 3) +
        this.stepper('Clear gap', 'par-gap:-4', 'par-gap:4', `${s.parallelGap}m`, s.parallelGap <= 4, s.parallelGap >= 40);
    } else if (s.roadMode === 'grid') {
      extra = this.stepper('Rows', 'grid-r:-1', 'grid-r:1', String(s.gridRows), s.gridRows <= 2, s.gridRows >= 8) +
        this.stepper('Columns', 'grid-c:-1', 'grid-c:1', String(s.gridCols), s.gridCols <= 2, s.gridCols >= 8);
    } else if (s.roadMode === 'roundabout') {
      extra = this.stepper('Island radius', 'rb-r:-2', 'rb-r:2', `${s.roundaboutRadius}m`, s.roundaboutRadius <= 14, s.roundaboutRadius >= 36) +
        '<div class="hint-text">Tap center, then 1–6 arm endpoints, then Finish — or tap center then Finish for a 4-arm layout.</div>';
    } else if (s.roadMode === 'upgrade') {
      extra = `<div class="hint-text">Select the target road type above, then tap an existing road. Current tool target: <b>${esc(ROAD_DEFS[s.roadClass].name)}</b>.</div>`;
    }
    const snaps: Array<[keyof typeof s.snap, string]> = [['snapNodes', 'Nodes'], ['snapEdges', 'Edges'], ['angleSnap', 'Angles'], ['gridSnap', 'Grid']];
    return `
      <div class="chip-scroll">${modes.map(([m, label]) => {
        const active = m === 'demolish' ? s.kind === 'road_demolish' : s.kind === 'road' && s.roadMode === m;
        const locked = m === 'roundabout' && this.lockMs(w, 3);
        return `<button class="chip-toggle ${active ? 'on' : ''}" data-act="road-mode:${m}" ${locked ? 'disabled title="Roundabouts unlock at Town (MS3)"' : ''}>${label}</button>`;
      }).join('')}</div>
      <button class="btn sm primary wide" data-act="pal:connect">${icon('infra', 14)} Obstacle-aware A→B auto connector</button>
      ${this.elevRow(w)}
      <label class="range-row">Max slope <b id="road-grade-out">${s.maxGradePct}%</b><input type="range" min="4" max="20" step="1" value="${s.maxGradePct}" data-hinput="road-grade" data-live-out="road-grade-out" data-suffix="%"/></label>
      <div class="stepper-row"><span>Snap</span><div class="seg-mini">${snaps.map(([k, lb]) => `<button class="${s.snap[k] ? 'active' : ''}" data-act="snap:${k}" aria-pressed="${s.snap[k]}">${lb}</button>`).join('')}</div></div>
      ${extra}
      <div class="asset-grid">${roads}</div>`;
  }

  private connectionPalette(w: GameWorld): string {
    const t = this.cb.tools();
    const s = t.state;
    const modes: Array<[ConnectionKind, string, string, number]> = [
      ['road', 'Road', 'Auto intersections & building/curb snaps', 0],
      ['highway', 'Highway', 'Automatic street ramps; no at-grade street crossings', 2],
      ['pedestrian', 'Walk path', 'Genuine pedestrian lane graph', 0],
      ['bicycle', 'Bike path', 'Dedicated cycle lane graph', 1],
      ['bridge', 'Elevated bridge', 'Vertical clearance + graded approaches', 1],
      ['tunnel', 'Road tunnel', 'Underground 3D clearance', 2],
      ['water_pipe', 'Water + sewage', 'Snaps pumps, treatment & existing pipes', 0],
      ['power_line', 'Electricity', 'Plants → substations → lines → consumers', 1],
      ['rail', 'Passenger / cargo rail', 'Continuous track & 4% grade limit', 2],
      ['metro_tunnel', 'Metro tunnel', 'Connect real metro stations underground', 3],
      ['ship_channel', 'Ship channel', 'Navigable-water route for ferries/ships', 1],
    ];
    const styles: Array<[ConnectionRouteStyle, string]> = [['shortest', 'Auto shortest'], ['straight', 'Straight only'], ['curved', 'Curved']];
    const customRoad = s.connectionKind === 'road' || s.connectionKind === 'bridge' || s.connectionKind === 'tunnel';
    const pending = t.pendingConnection;
    const c = pending?.preview.connection;
    const review = pending ? `<div class="notice ${pending.preview.ok && pending.preview.affordable ? '' : 'warn'} connection-review">
      <strong>${pending.preview.ok ? 'Route ready — nothing built yet' : 'Route needs adjustment'}</strong>
      ${pending.preview.ok && c ? `<div class="stat-grid compact"><span>Length<b>${c.lengthMeters.toFixed(0)} m</b></span><span>Cost<b>${formatMoney(pending.preview.costCents)}</b></span><span>Max slope<b>${c.maxSlopePct.toFixed(1)}%</b></span><span>Elevation<b>${Math.abs(c.maxElevationM - c.minElevationM) < 0.5 ? `${c.minElevationM.toFixed(1)} m` : `${c.minElevationM.toFixed(1)}…${c.maxElevationM.toFixed(1)}m`}</b></span><span>Bridge / tunnel<b>${Math.round(c.bridgeMeters)} / ${Math.round(c.tunnelMeters)}m</b></span><span>Est. travel<b>${Math.round(c.estimatedTravelSeconds)}s</b></span></div>` : `<p>${esc(pending.preview.errors[0]?.message ?? 'Insufficient funds')}</p>`}
      <div class="row gap-xs"><button class="btn sm primary grow" data-act="conn-confirm" title="${pending.preview.ok && pending.preview.affordable ? 'Commit this validated route' : esc(pending.preview.errors[0]?.message ?? 'Route is not affordable or valid')}" ${pending.preview.ok && pending.preview.affordable ? '' : 'disabled'}>${icon('finish', 14)} Confirm construction</button><button class="btn sm" data-act="conn-cancel">Cancel</button></div>
    </div>` : '';
    return `${review}
      <div class="seg-mini wide-seg">${styles.map(([id, label]) => `<button class="${s.connectionStyle === id ? 'active' : ''}" data-act="conn-style:${id}">${label}</button>`).join('')}</div>
      <div class="asset-grid connect-grid">${modes.map(([id, label, sub, ms]) => `<button class="asset-card ${s.connectionKind === id ? 'active' : ''}" data-act="conn-kind:${id}" ${this.lockMs(w, ms) ? `disabled title="Unlocks at milestone ${ms}"` : ''}><span class="asset-top"><strong>${label}</strong>${this.lockMs(w, ms) ? `<i class="lock-pill">MS${ms}</i>` : ''}</span><span class="asset-sub">${sub}</span></button>`).join('')}</div>
      ${customRoad ? `<label class="select-row">Road class<select data-hchange="conn-road-class">${Object.values(ROAD_DEFS).filter((d) => !d.highwayOnly || d.id === 'highway').map((d) => `<option value="${d.id}" ${s.roadClass === d.id ? 'selected' : ''} ${d.milestone > w.maxMilestone ? 'disabled' : ''}>${esc(d.name)} · ${d.width}m</option>`).join('')}</select></label>` : ''}
      ${s.connectionKind !== 'metro_tunnel' && s.connectionKind !== 'water_pipe' && s.connectionKind !== 'ship_channel' ? this.elevRow(w) : ''}
      <label class="range-row">Grade ceiling <b id="conn-grade-out">${s.maxGradePct}%</b><input type="range" min="4" max="20" step="1" value="${s.maxGradePct}" data-hinput="conn-grade" data-live-out="conn-grade-out" data-suffix="%"/></label>
      <div class="row gap-xs wrap"><button class="chip-toggle ${s.connectionAvoidWater ? 'on' : ''}" data-act="conn-avoid-water" aria-pressed="${s.connectionAvoidWater}">Avoid water crossings</button><button class="chip-toggle ${s.snap.snapEdges ? 'on' : ''}" data-act="snap:snapEdges">Network snap</button></div>
      <div class="hint-text">Tap A then B, or drag A→B. Auto shortest routes around real 3D obstacles, validates terrain/clearance, and previews the exact patch before confirmation. Enter confirms · Esc cancels.</div>`;
  }

  private zonesPalette(w: GameWorld): string {
    const s = this.cb.tools().state;
    const d = w.zones.demand;
    const demandBar = (label: string, v: number, color: string) => {
      const pos = Math.max(0, v) * 50, neg = Math.max(0, -v) * 50;
      return `<div class="demand-row"><span>${label}</span><div class="demand-track"><i class="zero"></i><i class="pos" style="left:50%;width:${pos}%;background:${color}"></i><i class="neg-bar" style="right:50%;width:${neg}%;background:${color};opacity:.55"></i></div><b>${Math.round(v * 100)}</b></div>`;
    };
    const zones = Object.values(ZONE_DEFS).filter((z) => z.zone !== ZONE.NONE).map((z) => {
      const locked = this.lockMs(w, z.milestone);
      const active = s.kind === 'zone' && s.zone === z.zone;
      return `<button class="zone-btn ${active ? 'active' : ''}" data-act="zone-type:${z.zone}" ${locked ? `disabled title="Unlocks at ${esc(MILESTONES[z.milestone]?.name ?? `MS${z.milestone}`)}"` : ''} style="--zc:${esc(z.color)}">
        <i></i><span>${esc(z.short)}</span>${locked ? `<small>MS${z.milestone}</small>` : ''}
      </button>`;
    }).join('');
    const brushes: Array<[typeof s.zoneBrush, string]> = [['marquee', 'Marquee'], ['square', 'Square'], ['circle', 'Circle'], ['line', 'Line'], ['fill', 'Fill']];
    return `
      <div class="demand-box">
        ${demandBar('Res', d.res, '#6fcf73')}
        ${demandBar('Com', d.com, '#4aa3df')}
        ${demandBar('Ind', d.ind, '#e0b44c')}
        ${demandBar('Off', d.off, '#58c6c8')}
      </div>
      <div class="zone-grid">${zones}</div>
      <div class="row gap-xs wrap">
        <button class="chip-toggle ${s.kind === 'dezone' ? 'on' : ''}" data-act="zone-dezone">De-zone</button>
        <button class="chip-toggle ${s.kind === 'district_paint' ? 'on' : ''}" data-act="zone-district" ${w.maxMilestone < 1 ? 'disabled title="Districts unlock at Hamlet (MS1)"' : ''}>District paint</button>
        <button class="chip-toggle ${this.showZones ? 'on' : ''}" data-act="toggle-zones">Show zones</button>
      </div>
      <div class="stepper-row"><span>Brush</span><div class="seg-mini">${brushes.map(([b, lb]) => `<button class="${s.zoneBrush === b ? 'active' : ''}" data-act="zone-brush:${b}">${lb}</button>`).join('')}</div></div>
      ${this.stepper('Brush size', 'brush-size:-1', 'brush-size:1', `${s.brushSize} cells`, s.brushSize <= 1, s.brushSize >= 12)}
      <div class="hint-text">Growables need road frontage, power and water. Level 2 needs land value &gt;44 + Village; Level 3 needs land value &gt;66 + Metropolis.</div>`;
  }

  private buildPalette(w: GameWorld): string {
    const s = this.cb.tools().state;
    void w;
    return `
      <div class="row gap-xs">
        <input id="build-search" class="search-input" type="search" placeholder="Filter buildings…" value="${esc(this.buildQuery)}" aria-label="Filter buildings"/>
        <button class="icon-btn ${s.snapBuildingToRoad ? 'active' : ''}" data-act="b-snap-road" title="Snap plopped buildings to nearby road frontage" aria-pressed="${s.snapBuildingToRoad}">${icon('roads', 16)}</button>
        <button class="icon-btn" data-act="b-angle:-15" title="Rotate −15° (T)" aria-label="Rotate counterclockwise">${icon('rotate', 16)}</button>
        <button class="icon-btn" data-act="b-angle:15" title="Rotate +15° (R)" aria-label="Rotate clockwise" style="transform:scaleX(-1)">${icon('rotate', 16)}</button>
      </div>
      <div class="chip-scroll cats">${BUILD_CATS.map((c) => `<button class="chip-toggle ${this.buildCat === c.id ? 'on' : ''}" data-act="build-cat:${c.id}">${esc(c.label)}</button>`).join('')}</div>
      <div id="build-cards" class="asset-grid">${this.buildCardsHtml(this.cb.world()!)}</div>`;
  }

  renderBuildCards(): void {
    const w = this.cb.world();
    const host = this.paletteEl.querySelector('#build-cards');
    if (w && host) host.innerHTML = this.buildCardsHtml(w);
  }

  private buildCardsHtml(w: GameWorld): string {
    const q = this.buildQuery.trim().toLowerCase();
    const s = this.cb.tools().state;
    const list = Object.values(BUILDING_DEFS)
      .filter((d) => !d.growableZone && d.category !== 'growable')
      .filter((d) => this.buildCat === 'all' || d.category === this.buildCat)
      .filter((d) => !q || d.name.toLowerCase().includes(q) || d.subcategory.toLowerCase().includes(q) || d.description.toLowerCase().includes(q))
      .sort((a, b) => a.milestone - b.milestone || a.category.localeCompare(b.category) || a.cost - b.cost);
    if (!list.length) return '<div class="hint-text">No buildings match this filter.</div>';
    return list.map((d) => this.buildingCard(w, d, s.kind === 'building' && s.buildingDefId === d.id)).join('');
  }

  private buildingCard(w: GameWorld, d: BuildingDef, active: boolean): string {
    const locked = this.lockMs(w, d.milestone);
    const stats: string[] = [];
    if (d.powerKw > 0) stats.push(`+${d.powerKw} kW`);
    else if (d.powerKw < 0) stats.push(`${Math.abs(d.powerKw)} kW`);
    if (d.waterM3Day > 0) stats.push(`+${d.waterM3Day} m³/d`);
    if (d.treatsSewage && d.sewageM3Day > 0) stats.push(`${d.sewageM3Day} m³/d treat`);
    if (d.serviceCapacity > 0) stats.push(`cap ${d.serviceCapacity}`);
    if (d.fleetSize > 0) stats.push(`${d.fleetSize} ${d.fleetKind?.replace(/_/g, ' ')}`);
    if (d.wasteProcessKgDay > 0) stats.push(`${Math.round(d.wasteProcessKgDay / 1000)} t/d`);
    if (d.transitModes.length) stats.push(d.transitModes.join('/'));
    if (d.radius > 0 && stats.length < 3) stats.push(`r ${Math.round(d.radius)}m`);
    if (d.needsShore) stats.push('shore');
    if (d.requiresSurfaceWater) stats.push('surface water');
    const cost = Math.round(dollarsToCents(d.cost) * w.buildCostMult);
    return `<button class="asset-card ${active ? 'active' : ''}" data-act="build-def:${esc(d.id)}" ${locked ? `disabled title="Unlocks at ${esc(MILESTONES[d.milestone]?.name ?? `MS${d.milestone}`)}"` : ''} title="${esc(d.description)}">
      <span class="asset-top"><strong>${esc(d.name)}</strong>${locked ? `<i class="lock-pill">MS${d.milestone}</i>` : `<span class="asset-cost">${formatMoney(cost)}</span>`}</span>
      <span class="asset-sub">${stats.slice(0, 3).map(esc).join(' · ') || `${d.width}×${d.depth}m`}</span>
      <span class="asset-foot">${d.upkeep ? `$${d.upkeep}/mo · ` : ''}${esc(d.subcategory)}</span>
    </button>`;
  }

  private infraPalette(w: GameWorld): string {
    const s = this.cb.tools().state;
    const cards = (Object.keys(INFRA_DEFS) as InfraKind[]).map((k) => {
      const d = INFRA_DEFS[k];
      const locked = this.lockMs(w, d.milestone);
      const active = s.kind === 'infra' && s.infraKind === k;
      return `<button class="asset-card ${active ? 'active' : ''}" data-act="infra-kind:${k}" ${locked ? `disabled title="Unlocks at ${esc(MILESTONES[d.milestone]?.name ?? `MS${d.milestone}`)}"` : ''}>
        <span class="asset-top"><strong>${esc(d.name)}</strong>${locked ? `<i class="lock-pill">MS${d.milestone}</i>` : `<span class="asset-cost">$${d.costPerM}/m</span>`}</span>
        <span class="asset-sub">${d.needsWater ? 'Requires navigable water · ' : ''}attach ≤${d.attachRadius}m · $${d.upkeepPerMMonth}/m/mo</span>
      </button>`;
    }).join('');
    return `${this.elevRow(w)}
      <div class="asset-grid">${cards}</div>
      <div class="hint-text">Power lines connect plants/substations to buildings within 16m of pylons; water &amp; sewage pipes connect consumers within 15m. Buried traces appear in Power / Water / Transit overlays.</div>`;
  }

  private transitPalette(w: GameWorld): string {
    const s = this.cb.tools().state;
    const msFor: Record<TransitMode, number> = { bus: 0, taxi: 1, ferry: 1, train: 2, cargoTrain: 2, metro: 3, tram: 4, flight: 5 };
    return `
      <div class="chip-scroll">${(Object.keys(TRANSIT_MODE_DEFS) as TransitMode[]).map((m) => {
        const md = TRANSIT_MODE_DEFS[m];
        const locked = this.lockMs(w, msFor[m]);
        return `<button class="chip-toggle ${s.kind === 'transit_line' && s.transitMode === m ? 'on' : ''}" data-act="tr-mode:${m}" ${locked ? `disabled title="Unlocks at MS${msFor[m]}"` : ''}>
          <i class="dot" style="background:${esc(md.color)}"></i>${esc(md.name)}${md.capacity ? ` · ${md.capacity}` : ' · cargo'}
        </button>`;
      }).join('')}</div>
      <div class="row gap-xs wrap">
        <button class="chip-toggle ${s.transitLoop ? 'on' : ''}" data-act="tr-loop" aria-pressed="${s.transitLoop}">Loop route</button>
        <button class="btn xs primary" data-act="tool-finish">${icon('finish', 13)} Save line</button>
        <button class="btn xs" data-act="tool-cancel">Clear stops</button>
        <button class="btn xs" data-act="drawer:transit">Manage lines (${w.transit.lines.size})</button>
      </div>
      <div class="hint-text">Tap compatible stops/stations in order. ${esc(TRANSIT_MODE_DEFS[s.transitMode].name)} default fare ${formatMoney(TRANSIT_MODE_DEFS[s.transitMode].defaultFareCents)}. Place stops under Build → Transit.</div>`;
  }

  private terrainPalette(): string {
    const s = this.cb.tools().state;
    return TERRAIN_GROUPS.map((g) => `
      <div class="section-label">${esc(g.label)}</div>
      <div class="chip-grid">${g.tools.map(([id, lb]) => `<button class="chip-toggle ${s.kind === 'terrain' && s.terrainTool === id ? 'on' : ''}" data-act="terr-tool:${id}">${esc(lb)}</button>`).join('')}</div>`).join('') +
      `<label class="range-row">Radius <b id="tr-rad-out">${s.terrainRadius}m</b><input type="range" min="8" max="72" step="4" value="${s.terrainRadius}" data-hinput="terr-radius" data-live-out="tr-rad-out" data-suffix="m"/></label>
       <label class="range-row">Strength <b id="tr-str-out">${Math.round(s.terrainStrength * 100)}%</b><input type="range" min="0.1" max="1" step="0.05" value="${s.terrainStrength}" data-hinput="terr-strength" data-live-out="tr-str-out" data-pct="1"/></label>
       <div class="stepper-row"><span>Falloff</span><div class="seg-mini">${(['smooth', 'linear', 'constant'] as const).map((f) => `<button class="${s.terrainFalloff === f ? 'active' : ''}" data-act="terr-falloff:${f}">${f}</button>`).join('')}</div></div>
       <button class="chip-toggle ${s.terrainUseTarget ? 'on' : ''}" data-act="terr-use-target" aria-pressed="${s.terrainUseTarget}">Use explicit target elevation</button>
       <label class="range-row">Target <b id="terr-target-out">${s.terrainTargetHeight}m</b><input type="range" min="-12" max="70" step="1" value="${s.terrainTargetHeight}" data-hinput="terr-target" data-live-out="terr-target-out" data-suffix="m" ${s.terrainUseTarget ? '' : 'disabled'}/></label>
       <div class="hint-text">Level/Flatten sample terrain height at stroke start unless an explicit target is enabled. Lake target sets water surface elevation. Paint grass requires bare soil first. Terraforming near roads/buildings is validated before committing.</div>`;
  }

  private areasPalette(w: GameWorld): string {
    const total = w.terrain.unlocked.length;
    const open = w.terrain.unlocked.reduce((n, v) => n + (v ? 1 : 0), 0);
    const locked: string[] = [];
    for (let i = 0; i < total; i++) {
      if (w.terrain.unlocked[i]) continue;
      const pv = w.previewUnlockChunk(i);
      const kx = i % 9, kz = Math.floor(i / 9);
      locked.push(`<div class="list-row"><span>Area ${kx + 1}:${kz + 1} <small class="muted">128×128m</small></span>
        <button class="btn xs" data-act="unlock-idx:${i}" ${pv.ok && pv.affordable ? '' : `disabled title="${esc(pv.errors[0]?.message ?? (!pv.affordable ? 'Insufficient funds' : 'Locked'))}"`}>${pv.costCents ? formatMoney(pv.costCents) : 'Unlock'}</button></div>`);
    }
    return `
      <div class="row gap-xs wrap">
        <button class="chip-toggle on" data-act="areas-aim">${icon('areas', 14)} Tap locked area on map</button>
        <button class="chip-toggle ${this.showGrid ? 'on' : ''}" data-act="toggle-grid">128m chunk grid</button>
      </div>
      <div class="hint-text">${open} / ${total} areas unlocked. Locked land is dimmed; expansion must connect to owned territory.</div>
      <div class="stack-sm">${locked.slice(0, 12).join('') || '<div class="hint-text">Entire map unlocked.</div>'}</div>`;
  }

  private bulldozePalette(): string {
    const s = this.cb.tools().state;
    return `
      <div class="row gap-xs wrap">
        <button class="chip-toggle ${s.kind === 'bulldoze' ? 'on' : ''}" data-act="doz-all">${icon('bulldoze', 14)} Buildings, roads &amp; lines</button>
        <button class="chip-toggle ${s.kind === 'road_demolish' ? 'on' : ''}" data-act="doz-roads">Roads only</button>
      </div>
      <div class="notice warn">Tap an object or drag a marquee. Demolition refunds follow each asset's refund rate; occupied growables and active emergencies may be protected by the validator.</div>
      <button class="btn sm" data-act="undo">${icon('undo', 14)} Undo last command</button>`;
  }

  private overlaysPalette(w: GameWorld): string {
    const all: OverlayId[] = ['none', ...INFO_OVERLAYS];
    return `
      <div class="overlay-grid">${all.map((id) => {
        const d = OVERLAY_DEFS[id];
        const active = w.activeOverlay === id;
        const bg = id === 'none' ? '' : `background:linear-gradient(90deg, ${d.colors.join(',')})`;
        return `<button class="ov-btn ${active ? 'active' : ''}" data-act="overlay:${id}" title="${esc(d.description)}">
          ${id === 'none' ? '<i class="ov-none">∅</i>' : `<i class="ov-swatch" style="${bg}"></i>`}<span>${esc(d.short)}</span>
        </button>`;
      }).join('')}</div>
      <div class="row gap-xs wrap">
        <button class="chip-toggle ${this.undergroundXray ? 'on' : ''}" data-act="toggle-xray">Underground utilities</button>
        <button class="chip-toggle ${this.showZones ? 'on' : ''}" data-act="toggle-zones">Zone cells</button>
        <button class="chip-toggle ${this.showGrid ? 'on' : ''}" data-act="toggle-grid">Chunk grid</button>
      </div>`;
  }

  private updateStrip(w: GameWorld, stats: RenderStats | undefined, force: boolean): void {
    const t = this.cb.tools();
    const s = t.state;
    const hints = this.cb.settings().showHints;
    const key = `${s.kind}|${s.label}|${t.statusLine}|${t.hasChain}|${t.pendingConnection ? `${t.pendingConnection.preview.ok}:${t.pendingConnection.preview.costCents}` : ''}|${hints}|${stats ? Math.round(stats.fps) : 0}|${stats ? Math.round(stats.autoScale * 100) : 0}|${this.cinematic}`;
    if (!force && key === this.lastStripKey) return;
    this.lastStripKey = key;
    const pv = t.preview;
    const bad = pv ? (!pv.ok || !pv.affordable) : false;
    const net = pv ? pv.costCents - pv.refundCents : 0;
    const buttons: string[] = [];
    if (s.kind === 'building') {
      buttons.push(`<button class="strip-btn" data-act="b-angle:-15" title="Rotate −15° (T)">−15°</button>`);
      buttons.push(`<button class="strip-btn" data-act="b-angle:15" title="Rotate +15° (R)">+15°</button>`);
    }
    if (t.buildingEditPending) {
      buttons.push(`<button class="strip-btn primary" data-act="tool-finish" title="${bad ? 'Chosen lot is invalid or unaffordable' : 'Commit building edit'}" ${bad ? 'disabled' : ''}>${icon('finish', 14)} Confirm ${s.label.startsWith('Move') ? 'move' : 'duplicate'}</button>`);
      buttons.push(`<button class="strip-btn" data-act="tool-cancel">Cancel</button>`);
    } else if (t.pendingConnection) {
      buttons.push(`<button class="strip-btn primary" data-act="conn-confirm" title="${bad ? 'Resolve route errors or insufficient funds first' : 'Commit this validated A→B route'}" ${bad ? 'disabled' : ''}>${icon('finish', 14)} Confirm A→B</button>`);
      buttons.push(`<button class="strip-btn" data-act="conn-cancel">Cancel</button>`);
    } else if (t.hasChain) {
      buttons.push(`<button class="strip-btn primary" data-act="tool-finish">${icon('finish', 14)} Finish</button>`);
      buttons.push(`<button class="strip-btn" data-act="tool-cancel">Cancel</button>`);
    } else if (s.kind !== 'inspect') {
      buttons.push(`<button class="strip-btn" data-act="tool-inspect" title="Back to Inspect (Esc)">${icon('inspect', 14)} Done</button>`);
    }
    this.stripEl.innerHTML = `
      <div class="strip-tool"><span class="strip-kind">${esc(s.label)}</span>${pv && pv.ok && net !== 0 ? `<span class="cost-pill ${net > 0 ? '' : 'refund'}">${net > 0 ? '−' : '+'}${formatMoney(Math.abs(net))}</span>` : ''}</div>
      ${hints ? `<div class="strip-msg ${bad ? 'bad' : ''}">${esc(t.statusLine || 'Tap or drag on the map')}</div>` : '<div class="strip-msg"></div>'}
      <div class="strip-actions">${buttons.join('')}</div>
      <button class="perf-pill" id="perf-pill" data-act="drawer:stats" title="Open renderer & simulation statistics">${Math.round(stats?.fps ?? 60)} fps${stats && stats.autoScale < 1 ? ` · ${Math.round(stats.autoScale * 100)}%` : ''}</button>
      <button class="icon-btn optional-md" data-act="toggle-minimap" title="Minimap (M)" aria-label="Toggle minimap">${icon('map', 16)}</button>
      <button class="icon-btn" data-act="toggle-cinematic" title="Cinematic HUD (C)" aria-label="Toggle cinematic mode">${icon('target', 16)}</button>`;
    this.perfEl = this.stripEl.querySelector('#perf-pill')!;
    void w;
  }

  private updateLegend(w: GameWorld, force: boolean): void {
    const ov = w.activeOverlay;
    const key = `${ov}:${Math.floor(w.tick / 60)}`;
    if (!force && key === this.lastLegendKey) return;
    this.lastLegendKey = key;
    if (ov === 'none' || this.cinematic) { this.legendEl.hidden = true; return; }
    const d = OVERLAY_DEFS[ov];
    if (!d) { this.legendEl.hidden = true; return; }
    this.legendEl.innerHTML = `
      <div class="legend-head"><strong>${esc(d.name)}</strong><button class="mini-x" data-act="overlay:none" aria-label="Close overlay">×</button></div>
      <div class="legend-bar" style="background:linear-gradient(90deg, ${d.colors.join(',')})"></div>
      <div class="legend-ends"><span>${esc(d.lowLabel)}</span><span>${esc(d.highLabel)}</span></div>
      <div class="legend-desc">${esc(d.description)}</div>`;
    this.legendEl.hidden = false;
  }

  /**
   * Button audit: returns every enabled button inside HUD, inspector, drawer, or modal whose
   * action token is not present in `knownHud` / `knownPanel` / `knownDlg` prefixes & exact names,
   * plus any disabled button lacking an explanatory title.
   */
  static auditContainer(
    container: ParentNode,
    matches: (act: string, kind: 'hud' | 'panel' | 'dlg') => boolean,
  ): Array<{ text: string; issue: string }> {
    const problems: Array<{ text: string; issue: string }> = [];
    container.querySelectorAll<HTMLButtonElement>('button').forEach((b) => {
      const text = (b.textContent || b.getAttribute('aria-label') || '').trim();
      if (b.hasAttribute('data-toast-close') || b.classList.contains('mini-x') && !b.dataset.act) return;
      const kind: 'hud' | 'panel' | 'dlg' | null = b.dataset.act ? 'hud' : b.dataset.pact ? 'panel' : b.dataset.dlg ? 'dlg' : null;
      if (b.disabled) {
        if (!b.getAttribute('title')) problems.push({ text, issue: 'disabled button has no explanatory title' });
        return;
      }
      if (!kind) { problems.push({ text, issue: 'enabled button has no action attribute' }); return; }
      const act = b.dataset.act ?? b.dataset.pact ?? b.dataset.dlg ?? '';
      if (!matches(act, kind)) problems.push({ text, issue: `unhandled ${kind} action "${act}"` });
    });
    return problems;
  }
}
