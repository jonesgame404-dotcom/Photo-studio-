import {
  BUILDING_DEFS,
  CHALLENGES,
  DEFAULT_SERVICE_BUDGETS,
  dollarsToCents,
  MILESTONES,
  ROAD_DEFS,
  getBuildingDef,
} from '../sim/config/catalog';
import type { DisasterFrequency, DisasterKind, JunctionControl, ServiceDepartment } from '../sim/core/types';
import { TRANSIT_MODE_DEFS } from '../sim/transit/system';
import { INFRA_DEFS } from '../sim/utilities/infra';
import type { GameWorld } from '../sim/world/world';
import type { SelectionState } from '../render/previewView';
import type { RenderStats } from '../render/cityRenderer';
import { formatMoney } from '../app/tools';
import { esc, icon } from './icons';

export type DrawerTab = 'none' | 'economy' | 'progress' | 'districts' | 'transit' | 'disasters' | 'stats' | 'events' | 'history';

export interface PanelContext {
  world: GameWorld;
  selection: SelectionState;
  renderStats: RenderStats;
  eventFilter: 'all' | 'alerts';
  disasterAim: DisasterKind | null;
}

const POLICY_LABELS: Record<string, [string, string]> = {
  recycling: ['Recycling', 'Separates recyclables; needs recycling capacity'],
  bikeFriendly: ['Bike Friendly', 'Encourages cycling on connected lanes'],
  greenEnergy: ['Green Energy', 'Incentivizes clean local power'],
  smokeBan: ['Smokestack Ban', 'Cuts heavy industry emissions & tax yield'],
  freeTransit: ['Free Transit', 'Boosts ridership; city subsidizes fares'],
  trafficCalming: ['Traffic Calming', 'Lower speeds, less noise & higher safety'],
  smallBusiness: ['Small Business Grants', 'Supports local commercial growth'],
  highriseBan: ['High-Rise Ban', 'Caps growable upgrades at Level 1'],
};

const DEPT_LABELS: Record<ServiceDepartment, string> = {
  power: 'Power', water: 'Water & Sewage', waste: 'Waste', education: 'Education',
  health: 'Healthcare', police: 'Police', fire: 'Fire & Rescue', transit: 'Public Transit',
  parks: 'Parks & Leisure', gov: 'Administration', telecom: 'Telecom',
};

export class SidePanels {
  readonly inspectorEl: HTMLElement;
  readonly drawerEl: HTMLElement;
  tab: DrawerTab = 'none';
  private lastInspectorKey = '';
  private lastDrawerKey = '';
  private chartsDrawnFor = '';

  constructor(
    parent: HTMLElement,
    private getCtx: () => PanelContext,
    private dispatch: (action: string, el: HTMLElement) => void,
    private onInteract: () => void,
  ) {
    this.inspectorEl = document.createElement('aside');
    this.inspectorEl.className = 'inspector panel-glass';
    this.inspectorEl.hidden = true;
    this.inspectorEl.setAttribute('aria-label', 'Selection inspector');

    this.drawerEl = document.createElement('aside');
    this.drawerEl.className = 'drawer panel-glass';
    this.drawerEl.hidden = true;
    this.drawerEl.setAttribute('aria-label', 'City management');

    parent.append(this.inspectorEl, this.drawerEl);
    for (const root of [this.inspectorEl, this.drawerEl]) {
      root.addEventListener('click', (e) => {
        const el = (e.target as HTMLElement).closest<HTMLElement>('[data-pact]');
        if (!el || el.hasAttribute('disabled')) return;
        this.dispatch(el.dataset.pact!, el);
      });
      root.addEventListener('change', (e) => {
        const el = e.target as HTMLInputElement | HTMLSelectElement;
        const act = el.dataset.pchange;
        if (act) this.dispatch(act, el);
      });
      root.addEventListener('input', (e) => {
        const el = e.target as HTMLInputElement;
        if (el.dataset.liveOut) {
          const out = root.querySelector(`#${CSS.escape(el.dataset.liveOut)}`);
          if (out) out.textContent = `${el.value}${el.dataset.suffix ?? ''}`;
        }
      });
    }
  }

  private hasFocusedField(el: HTMLElement): boolean {
    const a = document.activeElement;
    if (!a || !el.contains(a)) return false;
    const tag = a.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag !== 'INPUT') return false;
    const type = (a as HTMLInputElement).type;
    return type !== 'range' && type !== 'checkbox' && type !== 'button';
  }

  openDrawer(tab: Exclude<DrawerTab, 'none'>): void {
    if (this.tab === tab && !this.drawerEl.hidden) { this.closeDrawer(); return; }
    this.tab = tab;
    this.drawerEl.hidden = false;
    this.lastDrawerKey = '';
    this.refresh(true);
    this.onInteract();
  }

  closeDrawer(): void {
    this.tab = 'none';
    this.drawerEl.hidden = true;
    this.lastDrawerKey = '';
  }

  invalidate(): void {
    this.lastInspectorKey = '';
    this.lastDrawerKey = '';
  }

  refresh(force = false): void {
    const ctx = this.getCtx();
    this.refreshInspector(ctx, force);
    if (this.tab !== 'none' && !this.drawerEl.hidden) this.refreshDrawer(ctx, force);
  }

  private refreshInspector(ctx: PanelContext, force: boolean): void {
    const { world: w, selection: sel } = ctx;
    if (sel.kind === 'none' || !sel.id || this.tab !== 'none') {
      if (!this.inspectorEl.hidden) { this.inspectorEl.hidden = true; this.lastInspectorKey = ''; }
      return;
    }
    const key = `${sel.kind}:${sel.id}:${Math.floor(w.tick / 10)}:${w.buildings.version}:${w.roads.version}:${w.economy.balanceCents}`;
    if (!force && key === this.lastInspectorKey) return;
    if (!force && this.hasFocusedField(this.inspectorEl)) return;
    this.lastInspectorKey = key;
    let html = '';
    if (sel.kind === 'building') html = this.buildingHtml(w, sel.id);
    else if (sel.kind === 'road') html = this.roadHtml(w, sel.id);
    else if (sel.kind === 'node') html = this.nodeHtml(w, sel.id);
    else if (sel.kind === 'infra') html = this.infraHtml(w, sel.id);
    else if (sel.kind === 'transit') html = this.vehicleHtml(w, sel.id);
    if (!html) { this.inspectorEl.hidden = true; return; }
    this.inspectorEl.innerHTML = html;
    this.inspectorEl.hidden = false;
  }

  private head(title: string, sub: string): string {
    return `<header class="panel-head"><div><h3>${esc(title)}</h3><span class="panel-sub">${esc(sub)}</span></div>
      <div class="row gap-xs">
        <button class="icon-btn" data-pact="focus-sel" title="Focus camera (F)" aria-label="Focus camera">${icon('target', 16)}</button>
        <button class="icon-btn" data-pact="close-inspector" title="Close" aria-label="Close inspector">${icon('close', 16)}</button>
      </div></header>`;
  }

  private buildingHtml(w: GameWorld, id: number): string {
    const b = w.buildings.buildings.get(id);
    if (!b) return '';
    const info = w.inspectBuilding(id)!;
    const def = getBuildingDef(b.defId);
    const statusTone = b.fire > 3 ? 'danger' : b.status === 'active' ? 'ok' : b.status === 'constructing' ? 'warn' : 'muted';
    const bar = (label: string, pct: number, cls = '') => `<div class="meter-row ${cls}"><span>${esc(label)}</span><div class="meter"><i style="width:${Math.max(0, Math.min(100, pct))}%"></i></div><b>${Math.round(pct)}%</b></div>`;
    const cov = info.coverage as Record<string, number>;
    const problems = (info.problems as string[]);
    const up = w.buildings.previewUpgrade(id, w.terrain, w.roads, w.maxMilestone, w.buildCostMult);
    const canManage = !b.growable;
    const actions: string[] = [];
    if (b.level < 3) {
      actions.push(`<button class="btn sm grow" data-pact="b-upgrade" ${up.ok ? '' : `disabled title="${esc(up.errors[0]?.message ?? 'Upgrade unavailable')}"`}>Upgrade to Lv.${b.level + 1} · ${formatMoney(up.costCents)}</button>`);
    }
    actions.push(`<button class="btn sm" data-pact="b-move" title="Relocate while preserving building ID and links">${icon('target', 14)} Move</button>`);
    actions.push(`<button class="btn sm" data-pact="b-copy" title="Copy building (Ctrl+C, then Ctrl+V)">Copy</button>`);
    if (canManage) {
      actions.push(`<button class="btn sm" data-pact="b-rot-ccw" title="Rotate −15°">${icon('rotate', 14)} −15°</button>`);
      actions.push(`<button class="btn sm" data-pact="b-rot-cw" title="Rotate +15°">+15°</button>`);
      actions.push(`<button class="btn sm" data-pact="b-duplicate">Duplicate</button>`);
      const replacements = Object.values(BUILDING_DEFS).filter((d) => d.id !== def.id && d.category === def.category && d.milestone <= w.maxMilestone && (!b.occupancy || d.residents >= b.occupancy));
      if (replacements.length) {
        actions.push(`<label class="inline-field grow">Replace with <select data-pchange="b-replace-def">${replacements.map((d) => `<option value="${d.id}">${esc(d.name)} · ${formatMoney(Math.max(150, d.cost - def.cost * 0.55) * 100)}</option>`).join('')}</select></label><button class="btn sm" data-pact="b-replace">Replace</button>`);
      }
    }
    if (b.damage >= 35 || b.condition < 75) {
      const need = Math.max(b.damage, 100 - b.condition);
      const repCost = Math.round(dollarsToCents(Math.max(50, def.cost * (need / 100) * 0.35)) * w.buildCostMult);
      const repOk = b.status !== 'rubble' && need >= 1 && (w.economy.canAfford(repCost) || w.mode.unlimitedMoney);
      const repReason = b.status === 'rubble' ? 'Rubble must be cleared' : need < 1 ? 'Already in good condition' : `Repairs cost ${formatMoney(repCost)}`;
      actions.push(`<button class="btn sm warn" data-pact="b-repair" ${repOk ? '' : `disabled title="${esc(repReason)}"`}>Repair · ${formatMoney(repCost)}</button>`);
    }
    actions.push(`<button class="btn sm danger" data-pact="b-demolish">${icon('trash', 14)} Demolish</button>`);

    return `${this.head(def.name, `${b.growable ? `Level ${b.level} growable` : def.category.toUpperCase()} · #${b.id}`)}
      <div class="panel-body">
        <div class="status-line"><span class="pill ${statusTone}">${esc(b.status)}${b.status === 'constructing' ? ` ${Math.round((b.progressTicks / Math.max(1, def.buildTicks)) * 100)}%` : ''}</span><span class="muted">District: ${esc(info.district)}</span></div>
        ${def.description ? `<p class="panel-desc">${esc(def.description)}</p>` : ''}
        <div class="kv-grid">
          ${def.residents ? `<span>Residents</span><b>${b.occupancy} / ${info.residentCap}</b>` : ''}
          ${Number(info.jobCap) > 0 ? `<span>Jobs filled</span><b>${b.workers} / ${info.jobCap}</b>` : ''}
          <span>Condition</span><b>${Math.round(b.condition)}%</b>
          ${def.upkeep ? `<span>Upkeep</span><b>$${def.upkeep.toLocaleString()}/mo</b>` : ''}
          ${def.powerKw !== 0 ? `<span>Power</span><b>${def.powerKw > 0 ? `+${def.powerKw} kW output` : `${Math.abs(def.powerKw)} kW need`} · ${Math.round(b.powerRatio * 100)}%</b>` : ''}
          ${b.wasteKg > 0 || def.garbageKgDay ? `<span>Waste stored</span><b>${Math.round(b.wasteKg)} kg</b>` : ''}
          ${b.goodsTonnes > 0.05 ? `<span>Goods stock</span><b>${b.goodsTonnes.toFixed(1)} t</b>` : ''}
          ${b.visitors > 0 ? `<span>Visitors</span><b>${Math.round(b.visitors)}</b>` : ''}
        </div>
        ${bar('Happiness', b.happiness)}
        ${bar('Land value', b.landValue)}
        ${bar('Power', b.powerRatio * 100, b.powered ? '' : 'bad')}
        ${bar('Water', b.waterRatio * 100, b.watered ? '' : 'bad')}
        <div class="section-label">Service reach</div>
        <div class="chip-grid">
          ${(['education', 'health', 'police', 'fire', 'parks', 'transit', 'internet'] as const).map((k) => `<span class="mini-chip ${cov[k] >= 0.6 ? 'good' : cov[k] > 0.15 ? 'mid' : 'low'}">${k} ${Math.round((cov[k] ?? 0) * 100)}%</span>`).join('')}
        </div>
        ${problems.length || b.fire > 1 ? `<div class="notice ${b.fire > 1 ? 'danger' : 'warn'}">${b.fire > 1 ? `Active fire (${Math.round(b.fire)}%) — fire crews ${w.services.tasks.size ? 'dispatched/working' : 'needed'}. ` : ''}${problems.map((p) => esc(p.replace(/_/g, ' '))).join(' · ')}</div>` : ''}
        ${up.warnings?.length && b.growable ? `<div class="hint-text">${esc(up.warnings[0].message)}</div>` : ''}
      </div>
      <footer class="panel-actions wrap">${actions.join('')}</footer>`;
  }

  private roadHtml(w: GameWorld, id: number): string {
    const e = w.roads.edges.get(id);
    if (!e) return '';
    const info = w.inspectRoad(id)!;
    const def = ROAD_DEFS[e.roadClass];
    const r = e.rules;
    const a = e.addons;
    const ruleToggles: Array<[string, string, boolean]> = [
      ['noTrucks', 'No trucks', r.noTrucks],
      ['busPriority', 'Bus priority', r.busPriority],
      ['noLeft', 'No left turn', r.noLeft],
      ['noUTurn', 'No U-turn', r.noUTurn],
    ];
    const addonToggles: Array<[string, string, boolean]> = [
      ['sidewalk', 'Sidewalk', a.sidewalk],
      ['bike', 'Bike lane', a.bike],
      ['trees', 'Street trees', a.trees],
      ['barrier', 'Median barrier', a.barrier],
      ['parking', 'On-street parking', a.parking],
    ];
    return `${this.head(def.name, `${Math.round(e.length)}m · #${e.id}`)}
      <div class="panel-body">
        <div class="kv-grid">
          <span>Lanes (fwd/back)</span><b>${esc(info.lanes)}</b>
          <span>Elevation</span><b>${e.elevation === -1 ? 'Tunnel' : e.elevation === 0 ? 'Ground' : `+${e.elevation === 1 ? 6 : 12}m`}</b>
          <span>Condition</span><b>${Math.round(e.condition)}%</b>
          <span>Vehicles now</span><b>${e.vehicleCount}</b>
          <span>Avg speed / limit</span><b>${Math.round(e.avgSpeedKmh)} / ${r.speedKmh} km/h</b>
          <span>Volume / capacity</span><b>${Math.round(e.congestion * 100)}%</b>
        </div>
        ${e.blockages.length ? `<div class="notice danger">${e.blockages.map((b) => `${esc(b.reason)} blocking dir ${b.dir}${b.lane >= 0 ? ` lane ${b.lane + 1}` : ''}`).join(' · ')}</div>` : ''}
        <div class="section-label">Traffic rules</div>
        <label class="range-row">Speed limit <b id="rd-spd-out">${r.speedKmh} km/h</b>
          <input type="range" min="20" max="${Math.max(def.speedKmh, r.speedKmh)}" step="5" value="${r.speedKmh}" data-pchange="rd-speed" data-live-out="rd-spd-out" data-suffix=" km/h"/>
        </label>
        <div class="chip-grid">${ruleToggles.map(([k, label, on]) => `<button class="chip-toggle ${on ? 'on' : ''}" data-pact="rd-rule:${k}" aria-pressed="${on}">${esc(label)}</button>`).join('')}</div>
        <div class="section-label">Street additions</div>
        <div class="chip-grid">${addonToggles.map(([k, label, on]) => `<button class="chip-toggle ${on ? 'on' : ''}" data-pact="rd-addon:${k}" aria-pressed="${on}" ${def.highwayOnly && (k === 'sidewalk' || k === 'parking' || k === 'bike') ? 'disabled title="Not available on limited-access roads"' : ''}>${esc(label)}</button>`).join('')}</div>
      </div>
      <footer class="panel-actions wrap">
        <button class="btn sm" data-pact="rd-elev:-1" ${e.elevation <= -1 ? 'disabled title="Already at lowest level"' : ''}>Lower</button>
        <button class="btn sm" data-pact="rd-elev:1" ${e.elevation >= 2 ? 'disabled title="Already at highest level"' : ''}>Elevate</button>
        <button class="btn sm" data-pact="rd-node:a">Junction A</button>
        <button class="btn sm" data-pact="rd-node:b">Junction B</button>
        <button class="btn sm danger" data-pact="rd-demolish">${icon('trash', 14)} Demolish</button>
      </footer>`;
  }

  private nodeHtml(w: GameWorld, id: number): string {
    const n = w.roads.nodes.get(id);
    if (!n) return '';
    const controls: Array<[JunctionControl, string]> = [
      ['priority', 'Priority / Yield'],
      ['stop', 'All-way Stop'],
      ['signals', 'Traffic Signals'],
      ['roundabout', 'Roundabout'],
    ];
    return `${this.head('Junction', `${n.edges.length} connected segment${n.edges.length === 1 ? '' : 's'} · node #${n.id}`)}
      <div class="panel-body">
        <div class="section-label">Control type</div>
        <div class="stack-sm">${controls.map(([c, label]) => {
          const locked = (c === 'signals' || c === 'roundabout') && w.economy.milestoneIndex < 3 && !w.mode.allUnlocked;
          return `<button class="choice-btn ${n.control === c ? 'active' : ''}" data-pact="jn-control:${c}" ${n.edges.length < 3 && c !== 'priority' ? 'disabled title="Needs at least 3 connected roads"' : ''} ${locked ? 'disabled title="Unlocks at Town (Milestone 3)"' : ''}>${esc(label)}${locked ? ' · MS3' : ''}</button>`;
        }).join('')}</div>
        <button class="toggle-row compact" data-pact="jn-crosswalks" role="switch" aria-checked="${n.crosswalks}">
          <span><strong>Marked crosswalks</strong><small>Pedestrian scramble phase &amp; safe crossing</small></span>
          <span class="switch ${n.crosswalks ? 'on' : ''}"><span></span></span>
        </button>
        <div class="section-label">Connected roads</div>
        <div class="stack-sm">${n.edges.map((eid) => {
          const e = w.roads.edges.get(eid);
          return e ? `<button class="list-row" data-pact="select-road:${eid}"><span>${esc(ROAD_DEFS[e.roadClass].name)}</span><span class="muted">${Math.round(e.length)}m · ${e.vehicleCount} veh</span></button>` : '';
        }).join('')}</div>
      </div>`;
  }

  private infraHtml(w: GameWorld, id: number): string {
    const l = w.infra.lines.get(id);
    if (!l) return '';
    return `${this.head(INFRA_DEFS[l.kind].name, `${Math.round(l.length)}m · #${l.id}`)}
      <div class="panel-body">
        <div class="kv-grid">
          <span>Condition</span><b>${Math.round(l.condition)}%</b>
          <span>Elevation</span><b>${l.elevation < 0 ? 'Underground' : l.elevation > 0 ? 'Elevated' : 'Surface'}</b>
          <span>Upkeep</span><b>$${(l.length * INFRA_DEFS[l.kind].upkeepPerMMonth).toFixed(1)}/mo</b>
        </div>
        <p class="hint-text">Toggle Power / Water / Transit overlays to inspect buried utility traces.</p>
      </div>
      <footer class="panel-actions"><button class="btn sm danger grow" data-pact="infra-demolish">${icon('trash', 14)} Remove line</button></footer>`;
  }

  private vehicleHtml(w: GameWorld, id: number): string {
    const v = w.inspectVehicle(id);
    if (!v) return '';
    const line = v.lineId ? w.transit.lines.get(Number(v.lineId)) : null;
    return `${this.head(String(v.kind).replace(/_/g, ' '), `Vehicle #${id}`)}
      <div class="panel-body">
        <div class="kv-grid">
          <span>Speed / desired</span><b>${(Number(v.speedMps) * 3.6).toFixed(0)} / ${(Number(v.desiredSpeed) * 3.6).toFixed(0)} km/h</b>
          <span>Riders</span><b>${v.passengers} / ${v.capacity}</b>
          <span>State</span><b>${esc(v.state)}${v.stoppedTicks ? ` (${v.stoppedTicks}t stopped)` : ''}</b>
          <span>Distance</span><b>${Math.round(Number(v.distanceM))} m</b>
          ${line ? `<span>Line</span><b>${esc(line.name)}</b>` : ''}
        </div>
      </div>`;
  }

  private refreshDrawer(ctx: PanelContext, force: boolean): void {
    const w = ctx.world;
    const key = `${this.tab}:${Math.floor(w.tick / 20)}:${w.economy.balanceCents}:${w.economy.history.length}:${w.zones.version}:${w.transit.lines.size}:${w.events.all().length}:${w.disasters.active.length}:${ctx.eventFilter}:${ctx.disasterAim ?? ''}:${w.history.redoable().length}`;
    if (!force && key === this.lastDrawerKey) return;
    if (!force && this.hasFocusedField(this.drawerEl)) return;
    this.lastDrawerKey = key;
    const titles: Record<Exclude<DrawerTab, 'none'>, string> = {
      economy: 'Economy, Taxes & Loans',
      progress: 'Milestones & Missions',
      districts: 'Districts & Policies',
      transit: 'Public Transit',
      disasters: 'Disasters & Resilience',
      stats: 'City Statistics',
      events: 'City Event Log',
      history: 'Construction History',
    };
    const t = this.tab as Exclude<DrawerTab, 'none'>;
    let body = '';
    if (t === 'economy') body = this.economyHtml(w);
    else if (t === 'progress') body = this.progressHtml(w);
    else if (t === 'districts') body = this.districtsHtml(w);
    else if (t === 'transit') body = this.transitHtml(w);
    else if (t === 'disasters') body = this.disastersHtml(ctx);
    else if (t === 'stats') body = this.statsHtml(ctx);
    else if (t === 'events') body = this.eventsHtml(ctx);
    else if (t === 'history') body = this.historyHtml(w);

    this.drawerEl.innerHTML = `<header class="panel-head"><h3>${titles[t]}</h3>
      <button class="icon-btn" data-pact="close-drawer" aria-label="Close panel">${icon('close', 16)}</button></header>
      <div class="panel-body">${body}</div>`;

    if (t === 'stats') this.drawCharts(w);
  }

  private historyHtml(w: GameWorld): string {
    const entries = w.constructionHistory();
    const done = entries.filter((e) => !e.undone).length;
    const canUndo = w.history.executed().length > 0;
    const canRedo = w.history.redoable().length > 0;
    return `<div class="row gap-xs" style="margin-bottom:8px">
      <button class="btn sm grow" data-pact="hist-undo" title="${canUndo ? 'Undo the latest command' : 'No applied commands to undo'}" ${canUndo ? '' : 'disabled'}>${icon('undo', 14)} Undo</button>
      <button class="btn sm grow" data-pact="hist-redo" title="${canRedo ? 'Redo the last undone command' : 'Nothing to redo'}" ${canRedo ? '' : 'disabled'}>${icon('rotate', 14)} Redo</button>
    </div>
    <div class="hint-text" style="margin-bottom:8px">${done} applied command${done === 1 ? '' : 's'} in the reversible session stack (latest first). Terrain, districts, A→B connections, edits and marquee demolition are all single atomic entries.</div>
    <div class="chip-grid" style="gap:6px">${entries.length ? entries.slice(-60).reverse().map((e) => `<div class="event-row ${e.undone ? '' : 'success'}" style="${e.undone ? 'opacity:.6' : ''}"><strong>#${e.seq} ${esc(e.label)}${e.undone ? ' · undone' : ''}</strong><span class="muted">tick ${e.tick} · ${e.costCents ? `cost ${formatMoney(e.costCents)}` : e.refundCents ? `refund ${formatMoney(e.refundCents)}` : 'no cost'}</span></div>`).join('') : '<div class="hint-text">No construction commands yet.</div>'}</div>`;
  }

  private economyHtml(w: GameWorld): string {
    const e = w.economy;
    const proj = e.monthlyProjectionCents();
    const taxes: Array<['res' | 'com' | 'ind' | 'off', string]> = [['res', 'Residential'], ['com', 'Commercial'], ['ind', 'Industrial'], ['off', 'Office']];
    const tiers = e.availableLoanTiers();
    return `
      <div class="stat-cards three">
        <div class="stat-card"><span>Treasury</span><b>${formatMoney(e.balanceCents)}</b></div>
        <div class="stat-card"><span>Projected / mo</span><b class="${proj.net >= 0 ? 'pos' : 'neg'}">${proj.net >= 0 ? '+' : ''}${formatMoney(proj.net)}</b></div>
        <div class="stat-card"><span>Debt</span><b>${formatMoney(e.totalDebtCents)}</b></div>
      </div>
      <div class="hint-text">Projection: ${formatMoney(proj.income)} income − ${formatMoney(proj.expense)} upkeep/loans/fuel. Last closed month: <b class="${e.lastMonthNetCents >= 0 ? 'pos' : 'neg'}">${e.lastMonthNetCents >= 0 ? '+' : ''}${formatMoney(e.lastMonthNetCents)}</b>.</div>
      <div class="section-label">Tax rates</div>
      ${taxes.map(([k, label]) => `<label class="range-row">${label} <b id="tax-${k}-out">${e.taxRates[k]}%</b>
        <input type="range" min="0" max="25" step="1" value="${e.taxRates[k]}" data-pchange="tax:${k}" data-live-out="tax-${k}-out" data-suffix="%"/></label>`).join('')}
      <div class="section-label">Service budgets</div>
      ${(Object.keys(DEFAULT_SERVICE_BUDGETS) as ServiceDepartment[]).map((d) => `<label class="range-row">${DEPT_LABELS[d]} <b id="bdg-${d}-out">${e.serviceBudgets[d]}%</b>
        <input type="range" min="50" max="150" step="5" value="${e.serviceBudgets[d]}" data-pchange="budget:${d}" data-live-out="bdg-${d}-out" data-suffix="%"/></label>`).join('')}
      <div class="section-label">Active loans (${e.loans.length})</div>
      ${e.loans.length ? e.loans.map((l) => `<div class="list-row"><span><b>${formatMoney(l.remainingCents)}</b> left <small class="muted">@ ${l.annualRatePct}% · ${l.monthsRemaining} mo · ${formatMoney(l.monthlyPaymentCents)}/mo</small></span>
        <button class="btn sm" data-pact="loan-repay:${l.id}" ${e.canAfford(l.remainingCents) || w.mode.unlimitedMoney ? '' : 'disabled title="Insufficient treasury to repay principal"'}>Repay early</button></div>`).join('') : '<div class="hint-text">No outstanding debt.</div>'}
      <div class="section-label">Credit tiers</div>
      ${tiers.map((t) => `<div class="list-row"><span><b>${formatMoney(t.amountCents)}</b> <small class="muted">${t.annualRatePct}% APR · ${t.months} mo · ${formatMoney(t.monthlyPaymentCents)}/mo</small>${!t.allowed ? `<small class="neg block">${esc(t.reason ?? 'Locked')}</small>` : ''}</span>
        <button class="btn sm" data-pact="loan-take:${t.index}" ${t.allowed ? '' : `disabled title="${esc(t.reason ?? 'Unavailable')}"`}>Borrow</button></div>`).join('')}
      <div class="section-label">Monthly history</div>
      ${e.history.length ? `<table class="mini-table"><thead><tr><th>Period</th><th>Income</th><th>Expense</th><th>Net</th></tr></thead><tbody>
        ${e.history.slice(-8).reverse().map((h) => `<tr><td>Y${h.year} M${h.month}</td><td>${formatMoney(h.incomeCents)}</td><td>${formatMoney(h.expenseCents)}</td><td class="${h.netCents >= 0 ? 'pos' : 'neg'}">${formatMoney(h.netCents)}</td></tr>`).join('')}
      </tbody></table>` : '<div class="hint-text">First monthly close after 7,200 ticks (30 in-game days).</div>'}
      <div class="section-label">Recent ledger</div>
      <div class="ledger-list">${w.economy.ledger.recent(10).reverse().map((l) => `<div class="ledger-row"><span>${esc(l.reason)}</span><b class="${l.amountCents >= 0 ? 'pos' : 'neg'}">${l.amountCents >= 0 ? '+' : ''}${formatMoney(l.amountCents)}</b></div>`).join('') || '<span class="muted">No transactions yet.</span>'}</div>`;
  }

  private progressHtml(w: GameWorld): string {
    const e = w.economy;
    const pop = w.population.totals.citizens;
    const ch = e.challenge !== 'none' ? CHALLENGES[e.challenge] : null;
    return `
      ${ch ? `<div class="notice ${e.challengeCompleted ? 'ok' : e.challengeFailed ? 'danger' : ''}">
        <strong>${esc(ch.name)}</strong> — ${esc(ch.description)}
        <div class="progress-line"><div class="meter"><i style="width:${Math.min(100, (pop / ch.targetPopulation) * 100)}%"></i></div>
        <span>${pop.toLocaleString()} / ${ch.targetPopulation.toLocaleString()} · Day ${Math.floor(w.tick / 240) + 1} / ${ch.deadlineDays} · ${e.challengeCompleted ? 'COMPLETED' : e.challengeFailed ? 'FAILED' : 'Active'}</span></div>
      </div>` : ''}
      <div class="section-label">Milestones (current: ${esc(MILESTONES[e.milestoneIndex]?.name ?? 'Outpost')})</div>
      <div class="stack-sm">${MILESTONES.map((m) => {
        const reached = m.index <= e.milestoneIndex;
        const next = m.index === e.milestoneIndex + 1;
        return `<div class="ms-card ${reached ? 'done' : next ? 'next' : ''}">
          <div class="row between"><strong>${m.index}. ${esc(m.name)}</strong><span class="pill">${reached ? (m.grant ? `+${formatMoney(m.grant * 100)}` : 'Start') : `${m.population.toLocaleString()} pop`}</span></div>
          <div class="ms-unlocks">${m.unlocks.map((u) => esc(u)).join(' · ')}</div>
        </div>`;
      }).join('')}</div>
      <div class="section-label">Career missions (${e.missions.filter((m) => m.completed).length}/${e.missions.length})</div>
      ${e.missions.length ? `<div class="stack-sm">${e.missions.map((m) => `<div class="ms-card ${m.completed ? 'done' : ''}">
        <div class="row between"><strong>${m.completed ? '✓ ' : ''}${esc(m.title)}</strong><span class="pill">+${formatMoney(m.rewardCents)}</span></div>
        <div class="hint-text">${esc(m.detail)}</div>
        <div class="progress-line"><div class="meter"><i style="width:${Math.min(100, (m.progress / Math.max(1, m.target)) * 100)}%"></i></div><span>${Math.floor(m.progress)} / ${m.target}</span></div>
      </div>`).join('')}</div>` : '<div class="hint-text">Missions are enabled in Career mode.</div>'}`;
  }

  private districtsHtml(w: GameWorld): string {
    const ds = Array.from(w.zones.districts.values()).sort((a, b) => a.id - b.id);
    return `
      <div class="row gap wrap">
        <button class="btn primary sm" data-pact="dist-new">${icon('plus', 14)} New district</button>
        <button class="btn sm" data-pact="dist-paint" ${ds.length ? '' : 'disabled title="Create a district first"'}>${icon('zones', 14)} Paint selected district</button>
      </div>
      ${ds.length ? ds.map((d) => {
        let cells = 0;
        for (let i = 0; i < w.zones.districtOf.length; i++) if (w.zones.districtOf[i] === d.id) cells++;
        return `<div class="dist-card">
          <div class="row between"><span class="dist-name"><i style="background:${esc(d.color)}"></i><strong>${esc(d.name)}</strong><small class="muted">${cells} cells</small></span>
            <span class="row gap-xs"><button class="btn xs" data-pact="dist-select-paint:${d.id}">Paint</button><button class="icon-btn danger" data-pact="dist-del:${d.id}" title="Delete district" aria-label="Delete ${esc(d.name)}">${icon('trash', 14)}</button></span></div>
          <div class="chip-grid">${Object.entries(POLICY_LABELS).map(([k, [label, tip]]) => {
            const on = d.policies[k as keyof typeof d.policies];
            return `<button class="chip-toggle ${on ? 'on' : ''}" data-pact="dist-policy:${d.id}:${k}" aria-pressed="${on}" title="${esc(tip)}">${esc(label)}</button>`;
          }).join('')}</div>
        </div>`;
      }).join('') : '<div class="hint-text">Districts unlock at Hamlet (80 residents) and apply local policies to zoned cells and buildings.</div>'}`;
  }

  private transitHtml(w: GameWorld): string {
    const lines = Array.from(w.transit.lines.values()).sort((a, b) => a.id - b.id);
    return `
      <button class="btn primary sm" data-pact="transit-new">${icon('plus', 14)} Build / edit lines on map</button>
      <div class="section-label">Lines (${lines.length})</div>
      ${lines.length ? lines.map((l) => {
        const md = TRANSIT_MODE_DEFS[l.mode];
        return `<div class="dist-card">
          <div class="row between"><span class="dist-name"><i style="background:${esc(l.color)}"></i><strong>${esc(l.name)}</strong><small class="muted">${esc(md.name)} · ${l.stops.length} stops · ${l.loop ? 'loop' : 'ping-pong'}</small></span>
            <button class="icon-btn danger" data-pact="line-del:${l.id}" title="Delete line" aria-label="Delete ${esc(l.name)}">${icon('trash', 14)}</button></div>
          <div class="kv-grid">
            <span>Onboard / waiting</span><b>${l.onboard} / ${l.waiting}</b>
            <span>Total boardings</span><b>${l.totalBoardings.toLocaleString()}</b>
            <span>Fleet / cap</span><b>${l.roadVehicleIds.length + l.guidedVehicleIds.length} / ${l.maxVehicles}</b>
            <span>Fare revenue</span><b>${formatMoney(l.revenueCents)}</b>
          </div>
          <div class="row gap wrap">
            <button class="btn xs ${l.active ? '' : 'warn'}" data-pact="line-toggle:${l.id}">${l.active ? 'Active — pause line' : 'Paused — activate'}</button>
            <label class="inline-field">Fare $<input type="number" min="0" max="20" step="0.20" value="${(l.fareCents / 100).toFixed(2)}" data-pchange="line-fare:${l.id}"/></label>
          </div>
        </div>`;
      }).join('') : '<div class="hint-text">Place stops/stations under Build → Transport, then choose Transit → line builder and tap stops in order. Bus (MS0), Taxi &amp; Harbor (MS1), Rail (MS2), Metro (MS3), Tram (MS4), Flights (MS5).</div>'}`;
  }

  private disastersHtml(ctx: PanelContext): string {
    const w = ctx.world;
    const freqs: Array<[DisasterFrequency, string]> = [['off', 'Off'], ['low', 'Low'], ['normal', 'Normal'], ['high', 'High']];
    const kinds: Array<[DisasterKind, string, string]> = [
      ['fire', 'Structure Fire', 'Ignites a building at target'],
      ['accident', 'Road Collision', 'Blocks a lane until cleared'],
      ['flood', 'Flash Flood', 'Raises water & blocks low roads'],
      ['storm', 'Severe Storm', 'Wind, rain & lightning damage'],
      ['tornado', 'Tornado', 'Moving destructive funnel'],
      ['earthquake', 'Earthquake', 'Damages structures & roads in radius'],
    ];
    return `
      <div class="field"><span class="field-label">Random disaster frequency</span>
        <div class="choice-grid four">${freqs.map(([f, label]) => `<button class="choice-btn ${w.disasters.frequency === f ? 'active' : ''}" data-pact="dis-freq:${f}">${label}</button>`).join('')}</div>
      </div>
      ${ctx.disasterAim ? `<div class="notice warn">Aim mode: tap the map to trigger <strong>${esc(ctx.disasterAim)}</strong>, or <button class="btn xs" data-pact="dis-cancel-aim">cancel</button>.</div>` : ''}
      <div class="section-label">Active emergencies (${w.disasters.active.length})</div>
      ${w.disasters.active.length ? w.disasters.active.map((d) => `<div class="list-row"><span><b>${esc(d.label)}</b><small class="muted block">${Math.round(d.intensity * 100)}% intensity · r=${Math.round(d.radius)}m · ${d.responders.length} responder(s)</small></span><button class="btn xs" data-pact="focus-xz:${Math.round(d.x)}:${Math.round(d.z)}">Focus</button></div>`).join('') : '<div class="hint-text">No active disasters. Extinguished fires: ' + w.disasters.totalExtinguished + '.</div>'}
      <div class="section-label">Scenario / sandbox triggers</div>
      <div class="stack-sm">${kinds.map(([k, label, desc]) => `<div class="list-row"><span><b>${label}</b><small class="muted block">${desc}</small></span>
        <span class="row gap-xs"><button class="btn xs" data-pact="dis-here:${k}" title="Trigger at camera center">Here</button><button class="btn xs" data-pact="dis-aim:${k}">Aim…</button></span></div>`).join('')}</div>`;
  }

  private statsHtml(ctx: PanelContext): string {
    const w = ctx.world;
    const h = w.hudSummary();
    const p = w.population.totals;
    const t = w.traffic.stats;
    const rs = ctx.renderStats;
    return `
      <div class="stat-cards two">
        <div class="stat-card"><span>Citizens</span><b>${h.population.toLocaleString()}</b><small>${p.households} households · ${Math.round(h.unemployment * 100)}% unemployed</small></div>
        <div class="stat-card"><span>Education</span><b>${[p.edu0 ?? 0, p.edu1 ?? 0, p.edu2 ?? 0, p.edu3 ?? 0].map((n) => Math.round(n)).join(' / ')}</b><small>Uneducated / Primary / Secondary / Univ.</small></div>
        <div class="stat-card"><span>Power</span><b>${Math.round(h.power.usedKw)} / ${Math.round(h.power.capKw)} kW</b><small>${Math.round(h.power.demandKw)} kW connected demand</small></div>
        <div class="stat-card"><span>Water / Sewage</span><b>${Math.round(h.water.used)} / ${Math.round(h.water.cap)}</b><small>Sewage ${Math.round(h.sewage.treated)} / ${Math.round(h.sewage.load)} m³/day</small></div>
        <div class="stat-card"><span>Traffic flow</span><b>${Math.round((1 - h.traffic.congestion) * 100)}%</b><small>${h.traffic.vehicles} vehicles · ${Math.round(h.traffic.avgSpeedKmh)} km/h avg · ${t.watchdogRecoveries ?? 0} recoveries</small></div>
        <div class="stat-card"><span>Waste</span><b>${h.waste.storedTonnes.toFixed(1)} / ${h.waste.capTonnes.toFixed(0)} t</b><small>${Math.round(h.waste.generatedKgDay)} kg/day generated</small></div>
      </div>
      <div class="section-label">Monthly population &amp; cashflow</div>
      <canvas id="chart-pop" class="chart-canvas" width="560" height="150"></canvas>
      <canvas id="chart-cash" class="chart-canvas" width="560" height="150"></canvas>
      <div class="section-label">Renderer &amp; simulation</div>
      <div class="kv-grid">
        <span>FPS / p95 CPU</span><b>${rs.fps.toFixed(0)} fps · ${rs.p95Ms.toFixed(1)} ms</b>
        <span>Draw calls / tris</span><b>${rs.drawCalls} · ${(rs.triangles / 1000).toFixed(1)}k</b>
        <span>Vehicles / peds drawn</span><b>${rs.vehicles} / ${rs.pedestrians}</b>
        <span>Buildings near / far</span><b>${rs.buildingsNear} / ${rs.buildingsFar}</b>
        <span>Render scale</span><b>${Math.round(rs.autoScale * 100)}% @ ${rs.pixelRatio.toFixed(2)}×</b>
        <span>WebGL2</span><b>${rs.webgl2 ? 'Yes' : 'WebGL1 fallback'}</b>
      </div>
      <div class="renderer-name">${esc(rs.rendererName)}</div>
      <div class="row gap wrap" style="margin-top:8px">
        <button class="btn sm" data-pact="run-integrity">${icon('check', 14)} Validate world integrity</button>
        <button class="btn sm" data-pact="copy-digest">Copy state digest</button>
      </div>
      <div class="hint-text" id="integrity-out">Digest: ${esc(w.digest().slice(0, 24))}… · tick ${w.tick}</div>`;
  }

  private eventsHtml(ctx: PanelContext): string {
    const w = ctx.world;
    const all = w.events.recent(80).reverse();
    const items = ctx.eventFilter === 'alerts' ? all.filter((e) => e.severity === 'warning' || e.severity === 'danger' || e.type === 'disaster' || e.type === 'fire_started' || e.type === 'milestone' || e.type === 'mission') : all;
    return `
      <div class="seg-tabs">
        <button class="seg ${ctx.eventFilter === 'all' ? 'active' : ''}" data-pact="ev-filter:all">All</button>
        <button class="seg ${ctx.eventFilter === 'alerts' ? 'active' : ''}" data-pact="ev-filter:alerts">Alerts &amp; milestones</button>
      </div>
      <div class="event-list">${items.length ? items.map((e) => `<button class="event-row ${e.severity}" data-pact="${e.x !== undefined && e.z !== undefined ? `focus-xz:${Math.round(e.x)}:${Math.round(e.z)}` : 'ev-nofocus'}" ${e.x === undefined ? 'disabled title="No map location"' : ''}>
        <span class="ev-top"><strong>${esc(e.title)}</strong><small>t${e.tick}</small></span>
        <span class="ev-detail">${esc(e.detail)}</span>
      </button>`).join('') : '<div class="hint-text">No events yet.</div>'}</div>`;
  }

  private drawCharts(w: GameWorld): void {
    const hist = w.economy.history;
    const key = `${hist.length}:${w.population.totals.citizens}`;
    if (key === this.chartsDrawnFor) return;
    this.chartsDrawnFor = key;
    drawSeries(this.drawerEl.querySelector<HTMLCanvasElement>('#chart-pop'), hist.map((h) => h.population), '#7dd3a0', `Population (latest ${w.population.totals.citizens})`);
    drawSeries(this.drawerEl.querySelector<HTMLCanvasElement>('#chart-cash'), hist.map((h) => h.netCents / 100), '#7cc4f5', `Monthly net ($, zero line)`, true);
  }
}

function drawSeries(canvas: HTMLCanvasElement | null, values: number[], color: string, label: string, zeroLine = false): void {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = 'rgba(8,14,22,0.5)';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#aebdcc';
  ctx.font = '20px system-ui, sans-serif';
  ctx.fillText(label, 12, 26);
  if (values.length < 2) {
    ctx.fillStyle = '#7f90a2';
    ctx.font = '18px system-ui, sans-serif';
    ctx.fillText('Collecting monthly samples — close 2 months to plot history.', 12, H / 2 + 10);
    return;
  }
  let min = Math.min(...values), max = Math.max(...values);
  if (zeroLine) { min = Math.min(min, 0); max = Math.max(max, 0); }
  if (max - min < 1e-6) { max += 1; min -= 1; }
  const pad = 14, top = 36;
  const yOf = (v: number) => H - pad - ((v - min) / (max - min)) * (H - top - pad);
  if (zeroLine && min < 0 && max > 0) {
    ctx.strokeStyle = 'rgba(255,255,255,0.25)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(pad, yOf(0)); ctx.lineTo(W - pad, yOf(0)); ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  values.forEach((v, i) => {
    const x = pad + (i / (values.length - 1)) * (W - pad * 2);
    if (i === 0) ctx.moveTo(x, yOf(v)); else ctx.lineTo(x, yOf(v));
  });
  ctx.stroke();
}

void BUILDING_DEFS;
void icon;
