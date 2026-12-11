import {
  CHUNK_SIZE,
  MAP_SIZE,
  TICKS_PER_DAY,
  TICKS_PER_YEAR,
  type DisasterFrequency,
  type DisasterKind,
  type Id,
  type VehicleKind,
} from '../core/types';
import { clamp, clamp01 } from '../core/math';
import { getBuildingDef, ROAD_DEFS } from '../config/catalog';
import type { Rng } from '../core/rng';
import type { BuildingInstance, BuildingManager } from '../buildings/manager';
import { edgesNearPoint, updateEdgeEnvironmentBlocks, type RoadBlockage, type RoadGraph } from '../roads/graph';
import { cellIndex, sampleHeight, waterDepthAtCell, worldToCellX, worldToCellZ, type TerrainState } from '../world/terrain';
import type { WeatherState } from '../world/weather';

export interface ActiveDisaster {
  id: Id;
  kind: DisasterKind;
  x: number;
  z: number;
  prevX: number;
  prevZ: number;
  radius: number;
  intensity: number; // 0..1
  startTick: number;
  durationTicks: number;
  heading: number;
  speedPerTick: number;
  buildingId: Id;
  edgeId: Id;
  blockageKey: string;
  state: 'active' | 'recovering' | 'resolved';
  responders: Id[];
  damageDone: number;
  label: string;
}

export interface DisasterNotice {
  type: 'fire_started' | 'fire_extinguished' | 'disaster' | 'building_damaged' | 'accident' | 'accident_cleared' | 'recovery';
  title: string;
  detail: string;
  severity: 'info' | 'warning' | 'danger' | 'success';
  x: number;
  z: number;
  buildingId?: Id;
  edgeId?: Id;
  disaster?: DisasterKind;
}

export interface EmergencyHost {
  dispatchEmergency(
    kind: 'fire' | 'health' | 'police' | 'maintenance',
    target: { buildingId?: Id; edgeId?: Id; x: number; z: number; s?: number; dir?: 0 | 1 },
    disasterId: Id,
  ): Id | null;
}

const FREQ_PER_YEAR: Record<DisasterFrequency, number> = { off: 0, low: 0.35, normal: 1.1, high: 2.8 };

export class DisasterSystem {
  frequency: DisasterFrequency;
  readonly active: ActiveDisaster[] = [];
  cameraShake01 = 0;
  totalEvents = 0;
  totalExtinguished = 0;
  totalAccidents = 0;
  totalRecovered = 0;
  private floodTargetOffset = 0;
  private lastFloodEventTick = -99999;

  constructor(frequency: DisasterFrequency = 'low') {
    this.frequency = frequency;
  }

  /** Manual trigger (sandbox tools, missions, tests) — uses same physics as random events. */
  trigger(
    kind: DisasterKind,
    ctx: { tick: number; buildings: BuildingManager; roads: RoadGraph; terrain: TerrainState; weather: WeatherState; rng: Rng; alloc: () => Id; host: EmergencyHost },
    at?: { x: number; z: number },
  ): ActiveDisaster | null {
    const { tick, buildings, roads, terrain, rng, alloc } = ctx;
    if (kind === 'fire') {
      const target = at ? this.nearestBuilding(buildings, at.x, at.z) : this.pickFireBuilding(buildings, rng);
      if (!target) return null;
      if (target.fire > 5) return null;
      target.fire = Math.max(target.fire, 18);
      const d: ActiveDisaster = {
        id: alloc(), kind, x: target.x, z: target.z, prevX: target.x, prevZ: target.z,
        radius: Math.max(10, getBuildingDef(target.defId).width * 0.6), intensity: 0.35,
        startTick: tick, durationTicks: 9999, heading: 0, speedPerTick: 0,
        buildingId: target.id, edgeId: 0, blockageKey: '', state: 'active', responders: [], damageDone: 0,
        label: `Structure fire at ${getBuildingDef(target.defId).name}`,
      };
      this.active.push(d);
      this.totalEvents++;
      const vid = ctx.host.dispatchEmergency('fire', { buildingId: target.id, x: target.x, z: target.z }, d.id);
      if (vid !== null) d.responders.push(vid);
      return d;
    }

    if (kind === 'accident') {
      const cand = at
        ? edgesNearPoint(roads, at, 40).filter((e) => e.roadClass !== 'ped_path' && e.roadClass !== 'cycle_path')
        : Array.from(roads.edges.values()).filter((e) => e.vehicleCount > 0 && e.roadClass !== 'ped_path' && e.roadClass !== 'cycle_path');
      if (!cand.length) return null;
      const e = at ? cand[0] : cand[rng.int(0, cand.length - 1)];
      const dir: 0 | 1 = rng.chance(0.5) ? 0 : 1;
      const s = rng.range(10, Math.max(11, e.length - 10));
      const smp = this.pointOn(e.points, e.cum, s);
      const def = getBuildingDefSafeRoad(e.roadClass);
      const lanes = dir === 0 ? def.fwd : def.back;
      const lane = lanes > 1 ? rng.int(0, lanes - 1) : -1;
      const key = `acc-${alloc()}`;
      const severity = rng.range(0.4, 0.85);
      const bl: RoadBlockage = {
        id: Math.abs(hashCode(key)) || 1, reason: 'accident', dir, lane,
        s0: Math.max(0, s - 5), s1: Math.min(e.length, s + 5),
        untilTick: tick + rng.int(90, 170),
      };
      e.blockages.push(bl);
      roads._dirtyEdges.add(e.id);
      const d: ActiveDisaster = {
        id: alloc(), kind, x: smp.x, z: smp.z, prevX: smp.x, prevZ: smp.z,
        radius: 8, intensity: severity, startTick: tick, durationTicks: bl.untilTick - tick,
        heading: 0, speedPerTick: 0, buildingId: 0, edgeId: e.id, blockageKey: String(bl.id),
        state: 'active', responders: [], damageDone: 0, label: `Road collision on ${def.name}`,
      };
      this.active.push(d);
      this.totalEvents++;
      this.totalAccidents++;
      const vid = ctx.host.dispatchEmergency(severity > 0.6 ? 'health' : 'police', { edgeId: e.id, x: smp.x, z: smp.z, s, dir }, d.id);
      if (vid !== null) {
        bl.responderVehicleId = vid;
        d.responders.push(vid);
      }
      return d;
    }

    const center = at ?? this.pickUnlockedPoint(terrain, rng);
    const id = alloc();
    if (kind === 'flood') {
      this.floodTargetOffset = Math.max(this.floodTargetOffset, rng.range(1.0, 2.2));
      this.lastFloodEventTick = tick;
      const d: ActiveDisaster = {
        id, kind, x: center.x, z: center.z, prevX: center.x, prevZ: center.z, radius: 220,
        intensity: this.floodTargetOffset / 2.2, startTick: tick, durationTicks: rng.int(360, 720),
        heading: 0, speedPerTick: 0, buildingId: 0, edgeId: 0, blockageKey: '', state: 'active', responders: [],
        damageDone: 0, label: 'River & storm-surge flooding',
      };
      this.active.push(d);
      this.totalEvents++;
      return d;
    }
    if (kind === 'tornado') {
      const heading = rng.range(0, Math.PI * 2);
      const d: ActiveDisaster = {
        id, kind, x: center.x, z: center.z, prevX: center.x, prevZ: center.z, radius: rng.range(20, 34),
        intensity: rng.range(0.65, 1), startTick: tick, durationTicks: rng.int(70, 120),
        heading, speedPerTick: rng.range(1.8, 3.2), buildingId: 0, edgeId: 0, blockageKey: '', state: 'active', responders: [],
        damageDone: 0, label: 'Tornado touchdown',
      };
      this.active.push(d);
      this.totalEvents++;
      const vid = ctx.host.dispatchEmergency('maintenance', { x: center.x, z: center.z }, d.id);
      if (vid !== null) d.responders.push(vid);
      return d;
    }
    if (kind === 'earthquake') {
      const mag = rng.range(0.55, 1);
      const d: ActiveDisaster = {
        id, kind, x: center.x, z: center.z, prevX: center.x, prevZ: center.z, radius: 420,
        intensity: mag, startTick: tick, durationTicks: 18,
        heading: 0, speedPerTick: 0, buildingId: 0, edgeId: 0, blockageKey: '', state: 'active', responders: [],
        damageDone: 0, label: `Earthquake (intensity ${(mag * 8).toFixed(1)})`,
      };
      this.active.push(d);
      this.totalEvents++;
      this.applyEarthquake(d, buildings, roads, rng);
      return d;
    }
    // Severe storm cell: high wind + lightning risk for a few game hours.
    const d: ActiveDisaster = {
      id, kind: 'storm', x: center.x, z: center.z, prevX: center.x, prevZ: center.z, radius: 260,
      intensity: rng.range(0.6, 1), startTick: tick, durationTicks: rng.int(50, 110),
      heading: ctx.weather.windDirRad, speedPerTick: 0.8, buildingId: 0, edgeId: 0, blockageKey: '', state: 'active', responders: [],
      damageDone: 0, label: 'Severe thunderstorm cell',
    };
    this.active.push(d);
    this.totalEvents++;
    return d;
  }

  step(ctx: {
    tick: number;
    buildings: BuildingManager;
    roads: RoadGraph;
    terrain: TerrainState;
    weather: WeatherState;
    rng: Rng;
    host: EmergencyHost;
    alloc: () => Id;
    shelters: number;
  }): DisasterNotice[] {
    const notes: DisasterNotice[] = [];
    const { tick, buildings, roads, terrain, weather, rng, host } = ctx;
    this.cameraShake01 = Math.max(0, this.cameraShake01 - 0.04);

    // Natural event generation (daily draw scaled by frequency & actual city exposure).
    if (this.frequency !== 'off' && tick % TICKS_PER_DAY === 37 && buildings.buildings.size > 3) {
      const perDay = FREQ_PER_YEAR[this.frequency] / 365;
      if (rng.chance(perDay)) {
        const roll = rng.float();
        const kind: DisasterKind = roll < 0.42 ? 'fire' : roll < 0.68 ? 'accident' : roll < 0.82 && (terrain.mapId === 'river' || terrain.mapId === 'coast' || terrain.mapId === 'islands') ? 'flood' : roll < 0.93 ? 'tornado' : 'earthquake';
        const d = this.trigger(kind, ctx);
        if (d) notes.push(this.noticeForStart(d));
      }
      // Congestion & wet-weather collisions are genuine traffic outcomes, separate from rare disasters.
      const busy = Array.from(roads.edges.values()).filter((e) => e.vehicleCount >= 2 && (e.congestion > 0.45 || weather.precipitation01 > 0.4));
      if (busy.length && rng.chance(Math.min(0.22, busy.length * 0.012 * (1 + weather.precipitation01)))) {
        const e = busy[rng.int(0, busy.length - 1)];
        const mid = e.points[Math.floor(e.points.length / 2)];
        const d = this.trigger('accident', ctx, { x: mid.x, z: mid.z });
        if (d) notes.push(this.noticeForStart(d));
      }
    }

    // Flood level relaxation toward target (rises fast, recedes slowly; emergency shelters speed recovery).
    if (tick - this.lastFloodEventTick > 260 && weather.precipitation01 < 0.25) this.floodTargetOffset = Math.max(0, this.floodTargetOffset - 0.002);
    if (weather.kind === 'storm' && weather.precipitation01 > 0.7 && (terrain.mapId === 'river' || terrain.mapId === 'coast' || terrain.mapId === 'islands') && this.frequency !== 'off') {
      this.floodTargetOffset = Math.min(1.8, this.floodTargetOffset + 0.0035 * weather.precipitation01);
      this.lastFloodEventTick = tick;
    }
    const prevFlood = terrain.floodOffset;
    terrain.floodOffset = terrain.floodOffset < this.floodTargetOffset
      ? Math.min(this.floodTargetOffset, terrain.floodOffset + 0.012)
      : Math.max(this.floodTargetOffset, terrain.floodOffset - (0.004 + ctx.shelters * 0.001));
    if (Math.abs(terrain.floodOffset - prevFlood) > 0.005 && tick % 12 === 0) {
      updateEdgeEnvironmentBlocks(roads, terrain, tick);
    }

    // Active disaster progression.
    for (let i = this.active.length - 1; i >= 0; i--) {
      const d = this.active[i];
      d.prevX = d.x; d.prevZ = d.z;
      const age = tick - d.startTick;

      if (d.kind === 'fire') {
        const b = buildings.buildings.get(d.buildingId);
        if (!b || b.status === 'rubble' || b.fire <= 0.2) {
          if (b && b.status !== 'rubble') {
            b.fire = 0;
            d.state = 'recovering';
            this.totalExtinguished++;
            notes.push({
              type: 'fire_extinguished', title: 'Fire extinguished', severity: 'success',
              detail: `${getBuildingDef(b.defId).name} saved with ${Math.round(b.damage)}% damage.`, x: d.x, z: d.z, buildingId: b.id,
            });
          }
          this.active.splice(i, 1);
          continue;
        }
        if (age % 20 === 0 && d.responders.length === 0) {
          const vid = host.dispatchEmergency('fire', { buildingId: b.id, x: b.x, z: b.z }, d.id);
          if (vid !== null) d.responders.push(vid);
        }
        // Unsuppressed growth; rain slows spread slightly.
        const def = getBuildingDef(b.defId);
        const suppression = b.fireCoverage * 0.35;
        const growth = (0.65 * def.fireRisk * (1 - suppression) - weather.precipitation01 * 0.25);
        // If a fire engine is on scene, ServiceDispatcher reduces fire strongly; base drift applies otherwise.
        b.fire = clamp(b.fire + growth * 0.35, 0, 100);
        if (b.fire > 30) {
          b.damage = clamp(b.damage + b.fire * 0.006, 0, 100);
          b.condition = clamp(b.condition - b.fire * 0.004, 0, 100);
          d.damageDone += b.fire * 0.006;
          buildings.markDirty(b.id);
        }
        d.intensity = b.fire / 100;
        // Wind-driven spread to neighboring structures.
        if (b.fire > 55 && age % 16 === 0 && rng.chance(0.16 + weather.wind01 * 0.15)) {
          for (const nb of buildings.queryAabb(b.x - 30, b.z - 30, b.x + 30, b.z + 30, b.id)) {
            if (nb.fire <= 0 && nb.status !== 'rubble' && Math.hypot(nb.x - b.x, nb.z - b.z) < 26 + weather.wind01 * 10) {
              nb.fire = 12;
              const child = this.trigger('fire', ctx, { x: nb.x, z: nb.z });
              if (child) notes.push(this.noticeForStart(child));
              break;
            }
          }
        }
        if (b.damage >= 100) {
          b.status = 'rubble';
          b.fire = 0;
          buildings.markDirty(b.id);
          notes.push({ type: 'building_damaged', title: 'Building destroyed by fire', severity: 'danger', detail: `${def.name} collapsed into rubble. Clear or rebuild it.`, x: b.x, z: b.z, buildingId: b.id, disaster: 'fire' });
          this.active.splice(i, 1);
        }
      } else if (d.kind === 'tornado') {
        d.x += Math.cos(d.heading) * d.speedPerTick;
        d.z += Math.sin(d.heading) * d.speedPerTick;
        d.heading += Math.sin(age * 0.15) * 0.03;
        d.intensity = clamp01(1 - age / d.durationTicks);
        const r = d.radius + 14;
        for (const b of buildings.queryAabb(d.x - r, d.z - r, d.x + r, d.z + r)) {
          if (b.status === 'rubble') continue;
          const dist = Math.hypot(b.x - d.x, b.z - d.z);
          if (dist < d.radius + Math.max(6, getBuildingDef(b.defId).width * 0.4)) {
            const dmg = (1 - dist / (d.radius + 16)) * d.intensity * 2.4;
            b.damage = clamp(b.damage + Math.max(0.15, dmg), 0, 100);
            b.condition = clamp(b.condition - Math.max(0.1, dmg * 0.7), 0, 100);
            d.damageDone += dmg;
            buildings.markDirty(b.id);
          }
        }
        for (const e of edgesNearPoint(roads, d, d.radius + 8)) {
          if (!e.blockages.some((bl) => bl.reason === 'debris' && Math.abs(bl.s0 - e.length * 0.5) < d.radius)) {
            e.blockages.push({
              id: d.id * 100 + e.id, reason: 'debris', dir: rng.chance(0.5) ? 0 : 1, lane: -1,
              s0: Math.max(0, e.length * 0.5 - 6), s1: Math.min(e.length, e.length * 0.5 + 6),
              untilTick: tick + 240,
            });
            roads._dirtyEdges.add(e.id);
          }
        }
        if (age % 24 === 0) {
          const vid = host.dispatchEmergency('maintenance', { x: d.x, z: d.z }, d.id);
          if (vid !== null) d.responders.push(vid);
        }
        if (age >= d.durationTicks) {
          d.state = 'recovering';
          notes.push({ type: 'recovery', title: 'Tornado dissipated', severity: 'warning', detail: 'Recovery crews are clearing debris and repairing damaged structures.', x: d.x, z: d.z, disaster: 'tornado' });
          this.active.splice(i, 1);
        }
      } else if (d.kind === 'earthquake') {
        this.cameraShake01 = Math.max(this.cameraShake01, d.intensity * (1 - age / d.durationTicks));
        if (age % 6 === 0) {
          for (const b of buildings.buildings.values()) {
            if (b.damage > 45 && b.fire <= 0 && rng.chance(0.02 * d.intensity)) {
              const f = this.trigger('fire', ctx, { x: b.x, z: b.z });
              if (f) notes.push(this.noticeForStart(f));
            }
          }
        }
        if (age >= d.durationTicks) {
          d.state = 'recovering';
          notes.push({ type: 'recovery', title: 'Aftershocks subsided', severity: 'warning', detail: 'Inspect damaged buildings, clear blocked roads and dispatch repair crews.', x: d.x, z: d.z, disaster: 'earthquake' });
          this.active.splice(i, 1);
        }
      } else if (d.kind === 'flood') {
        d.intensity = clamp01(terrain.floodOffset / 2);
        if (tick % 24 === 0) {
          for (const b of buildings.buildings.values()) {
            if (b.status === 'rubble') continue;
            const ground = sampleHeight(terrain, b.x, b.z);
            const cellDepth = waterDepthAtCell(terrain, cellIndex(worldToCellX(b.x), worldToCellZ(b.z)));
            // Water surface above natural ground minus any raised foundation/plinth (b.y - ground).
            const depth = Math.max(0, ground + cellDepth - Math.max(ground, b.y));
            if (depth > 0.45) {
              b.damage = clamp(b.damage + Math.min(1.2, depth * 0.25), 0, 92);
              b.abandonmentTicks += 30;
              buildings.markDirty(b.id);
              d.damageDone += depth * 0.2;
            }
          }
        }
        if (age > d.durationTicks && terrain.floodOffset < 0.12) {
          this.totalRecovered++;
          notes.push({ type: 'recovery', title: 'Floodwaters receded', severity: 'success', detail: 'Roads have reopened where decks are above water; water-damaged buildings need repair.', x: d.x, z: d.z, disaster: 'flood' });
          this.active.splice(i, 1);
        } else if (age > d.durationTicks * 3) {
          this.active.splice(i, 1);
        }
      } else if (d.kind === 'storm') {
        d.x += Math.cos(d.heading) * d.speedPerTick;
        d.z += Math.sin(d.heading) * d.speedPerTick;
        if (age % 18 === 0 && rng.chance(0.12 * d.intensity)) {
          const target = this.pickFireBuilding(buildings, rng);
          if (target && Math.hypot(target.x - d.x, target.z - d.z) < d.radius * 1.4) {
            const f = this.trigger('fire', ctx, { x: target.x, z: target.z });
            if (f) notes.push({ ...this.noticeForStart(f), title: 'Lightning ignition', detail: `${f.label} after a lightning strike.` });
          }
        }
        if (age >= d.durationTicks) this.active.splice(i, 1);
      } else if (d.kind === 'accident') {
        const e = roads.edges.get(d.edgeId);
        const blId = Number(d.blockageKey);
        const bl = e?.blockages.find((b) => b.id === blId);
        if (!e || !bl || tick >= bl.untilTick) {
          if (e && bl) {
            e.blockages = e.blockages.filter((b) => b.id !== blId);
            roads._dirtyEdges.add(e.id);
          }
          this.totalRecovered++;
          notes.push({ type: 'accident_cleared', title: 'Collision cleared', severity: 'info', detail: 'Normal traffic flow is resuming.', x: d.x, z: d.z, edgeId: d.edgeId });
          this.active.splice(i, 1);
        } else if (age % 25 === 0 && d.responders.length === 0) {
          const vid = host.dispatchEmergency(d.intensity > 0.6 ? 'health' : 'police', { edgeId: e.id, x: d.x, z: d.z, s: bl.s0 + 5, dir: bl.dir }, d.id);
          if (vid !== null) {
            bl.responderVehicleId = vid;
            d.responders.push(vid);
          }
        }
      }
    }
    return notes;
  }

  /** Called by ServiceDispatcher when a responder works at an incident site. */
  applyResponderWork(disasterId: Id, tick: number, buildings: BuildingManager, roads: RoadGraph, amount = 1): boolean {
    const d = this.active.find((x) => x.id === disasterId);
    if (!d) return false;
    if (d.kind === 'fire') {
      const b = buildings.buildings.get(d.buildingId);
      if (!b) return false;
      b.fire = Math.max(0, b.fire - 4.5 * amount);
      buildings.markDirty(b.id);
      return b.fire <= 0.2;
    }
    if (d.kind === 'accident') {
      const e = roads.edges.get(d.edgeId);
      const bl = e?.blockages.find((x) => x.id === Number(d.blockageKey));
      if (bl) {
        bl.untilTick = Math.min(bl.untilTick, tick + Math.max(0, Math.round(18 - amount * 4)));
        if (bl.untilTick <= tick) {
          e!.blockages = e!.blockages.filter((x) => x.id !== bl.id);
          roads._dirtyEdges.add(e!.id);
          return true;
        }
      }
    }
    return false;
  }

  private applyEarthquake(d: ActiveDisaster, buildings: BuildingManager, roads: RoadGraph, rng: Rng): void {
    this.cameraShake01 = d.intensity;
    for (const b of buildings.buildings.values()) {
      if (b.status === 'rubble') continue;
      const def = getBuildingDef(b.defId);
      const dist = Math.hypot(b.x - d.x, b.z - d.z);
      const att = clamp01(1 - dist / (d.radius * 1.4));
      const vulnerability = (def.height > 40 ? 1.25 : def.height > 18 ? 1 : 0.72) * (1.25 - b.condition / 250);
      const dmg = Math.max(0, (att * d.intensity * 55 - rng.range(0, 22)) * vulnerability);
      if (dmg > 2) {
        b.damage = clamp(b.damage + dmg, 0, 100);
        b.condition = clamp(b.condition - dmg * 0.65, 0, 100);
        d.damageDone += dmg;
        buildings.markDirty(b.id);
      }
    }
    for (const e of roads.edges.values()) {
      const mid = e.points[Math.floor(e.points.length / 2)];
      const dist = Math.hypot(mid.x - d.x, mid.z - d.z);
      if (dist > d.radius * 1.3) continue;
      const hasSpan = e.spans.some((sp) => sp.kind === 'bridge' || sp.kind === 'tunnel' || sp.kind === 'elevated');
      if (hasSpan && rng.chance(0.18 * d.intensity * (1 - dist / (d.radius * 1.5)))) {
        e.condition = clamp(e.condition - rng.range(15, 40), 20, 100);
        const s = rng.range(8, Math.max(9, e.length - 8));
        e.blockages.push({
          id: d.id * 1000 + e.id, reason: 'quake', dir: rng.chance(0.5) ? 0 : 1, lane: -1,
          s0: Math.max(0, s - 6), s1: Math.min(e.length, s + 6), untilTick: d.startTick + 360,
        });
        roads._dirtyEdges.add(e.id);
      }
    }
  }

  private noticeForStart(d: ActiveDisaster): DisasterNotice {
    if (d.kind === 'fire') {
      return { type: 'fire_started', title: 'Building fire!', severity: 'danger', detail: d.label, x: d.x, z: d.z, buildingId: d.buildingId, disaster: 'fire' };
    }
    if (d.kind === 'accident') {
      return { type: 'accident', title: 'Road accident', severity: 'warning', detail: d.label, x: d.x, z: d.z, edgeId: d.edgeId, disaster: 'accident' };
    }
    return { type: 'disaster', title: d.label, severity: 'danger', detail: 'Emergency services have been alerted. Follow progress in the Alerts & Disasters panel.', x: d.x, z: d.z, disaster: d.kind };
  }

  private pickFireBuilding(buildings: BuildingManager, rng: Rng): BuildingInstance | null {
    const eligible: Array<{ b: BuildingInstance; w: number }> = [];
    let total = 0;
    for (const b of buildings.buildings.values()) {
      if (b.status !== 'active' && b.status !== 'damaged') continue;
      if (b.fire > 0) continue;
      const def = getBuildingDef(b.defId);
      if (def.category === 'fire') continue;
      if (def.category === 'park' || def.visual.shape === 'parking') continue;
      const waste = def.garbageKgDay > 0 ? clamp01(b.wasteKg / Math.max(100, def.garbageKgDay * 6)) : 0;
      const w = Math.max(0.05, def.fireRisk * (1.15 - b.fireCoverage * 0.7) * (1 + waste * 0.8 + b.damage / 150));
      eligible.push({ b, w });
      total += w;
    }
    if (!eligible.length) return null;
    let r = rng.float() * total;
    for (const e of eligible) {
      r -= e.w;
      if (r <= 0) return e.b;
    }
    return eligible[eligible.length - 1].b;
  }

  private nearestBuilding(buildings: BuildingManager, x: number, z: number): BuildingInstance | null {
    let best: BuildingInstance | null = null;
    let bd = 60;
    for (const b of buildings.queryAabb(x - 60, z - 60, x + 60, z + 60)) {
      const d = Math.hypot(b.x - x, b.z - z);
      if (d < bd && b.status !== 'rubble') { best = b; bd = d; }
    }
    return best;
  }

  private pickUnlockedPoint(t: TerrainState, rng: Rng): { x: number; z: number } {
    for (let tries = 0; tries < 20; tries++) {
      const x = rng.range(-MAP_SIZE * 0.4, MAP_SIZE * 0.4);
      const z = rng.range(-MAP_SIZE * 0.4, MAP_SIZE * 0.4);
      if (t.unlocked[Math.max(0, Math.min(t.unlocked.length - 1, Math.floor((z + MAP_SIZE / 2) / CHUNK_SIZE) * 9 + Math.floor((x + MAP_SIZE / 2) / CHUNK_SIZE)))]) return { x, z };
    }
    return { x: 0, z: 0 };
  }

  private pointOn(pts: readonly { x: number; y: number; z: number }[], cum: readonly number[], s: number): { x: number; y: number; z: number } {
    for (let i = 0; i < pts.length - 1; i++) {
      if (s <= cum[i + 1]) {
        const f = clamp01((s - cum[i]) / Math.max(0.001, cum[i + 1] - cum[i]));
        return { x: pts[i].x + (pts[i + 1].x - pts[i].x) * f, y: pts[i].y + (pts[i + 1].y - pts[i].y) * f, z: pts[i].z + (pts[i + 1].z - pts[i].z) * f };
      }
    }
    return { ...pts[pts.length - 1] };
  }

  serialize(): unknown {
    return {
      frequency: this.frequency,
      active: this.active,
      totalEvents: this.totalEvents,
      totalExtinguished: this.totalExtinguished,
      totalAccidents: this.totalAccidents,
      totalRecovered: this.totalRecovered,
      floodTargetOffset: this.floodTargetOffset,
      lastFloodEventTick: this.lastFloodEventTick,
    };
  }

  deserialize(raw: any): void {
    this.frequency = raw?.frequency ?? this.frequency;
    this.active.length = 0;
    for (const d of raw?.active ?? []) this.active.push({ ...d, responders: [] });
    this.totalEvents = raw?.totalEvents ?? 0;
    this.totalExtinguished = raw?.totalExtinguished ?? 0;
    this.totalAccidents = raw?.totalAccidents ?? 0;
    this.totalRecovered = raw?.totalRecovered ?? 0;
    this.floodTargetOffset = raw?.floodTargetOffset ?? 0;
    this.lastFloodEventTick = raw?.lastFloodEventTick ?? -99999;
  }
}

function getBuildingDefSafeRoad(rc: string) {
  // Avoid importing catalog cycle at module init beyond ROAD_DEFS.
  const d = ROAD_DEF_LOOKUP[rc] ?? { name: rc, fwd: 1, back: 1 };
  return d;
}

const ROAD_DEF_LOOKUP: Record<string, { name: string; fwd: number; back: number }> = Object.fromEntries(
  Object.values(ROAD_DEFS).map((r) => [r.id, { name: r.name, fwd: r.lanesFwd, back: r.lanesBack }]),
);

function hashCode(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return h;
}


export type { VehicleKind, TICKS_PER_YEAR };
