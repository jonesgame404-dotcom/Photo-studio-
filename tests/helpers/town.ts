import { ZONE, type Id, type InfraKind, type MapId, type ZoneType } from '../../src/sim/core/types';
import type { BuildingInstance } from '../../src/sim/buildings/manager';
import { GameWorld } from '../../src/sim/world/world';

export interface TownStats {
  mapId: MapId;
  roads: number;
  ploppables: number;
  zonedCells: number;
  busLineId: number | null;
  poweredShare: number;
  wateredShare: number;
}

/**
 * Builds a small town on REAL map terrain using only public preview/commit APIs:
 *  1. Sparse road grid inside starting unlocked chunks.
 *  2. Ploppables placed along actual road-normal curb offsets BEFORE zoning consumes frontage.
 *  3. Explicit power_line & water_pipe hookups between facility IDs.
 *  4. Frontage R/C/I zoning + a non-loop 3-stop bus line.
 */
export function buildTown(mapId: MapId = 'plains', seed = 2026, mode: 'sandbox' | 'career' = 'sandbox'): { world: GameWorld; stats: TownStats } {
  const w = new GameWorld({ mapId, seed, mode, disasters: 'off', cityName: `Soak ${mapId}` });
  w.setSpeed(0);

  const roadCandidates: Array<[number, number, number, number]> = [
    [-96, 0, 96, 0], [0, -88, 0, 88],
    [-96, -40, 96, -40], [-96, 40, 96, 40],
    [-48, -88, -48, 88], [48, -88, 48, 88],
    [-88, -72, 88, -72], [-88, 72, 88, 72],
  ];
  for (const [x0, z0, x1, z1] of roadCandidates) {
    w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: x0, z: z0 }, end: { x: x1, z: z1 } });
  }
  const roads = w.roads.edges.size;

  // Curb-offset candidate points derived from committed road polylines.
  const curbSpots: Array<[number, number]> = [];
  const tightSpots: Array<[number, number]> = [];
  for (const e of Array.from(w.roads.edges.values()).sort((a, b) => a.id - b.id)) {
    const pts = e.points;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const len = Math.hypot(dx, dz);
      if (len < 8) continue;
      const tx = dx / len, tz = dz / len;
      const nx = -tz, nz = tx;
      for (const u of [0.3, 0.5, 0.7]) {
        const px = a.x + dx * u, pz = a.z + dz * u;
        for (const side of [1, -1]) {
          for (const off of [22, 26, 30]) curbSpots.push([px + nx * off * side, pz + nz * off * side]);
          for (const off of [8, 10]) tightSpots.push([px + nx * off * side, pz + nz * off * side]);
        }
      }
    }
  }
  const lattice: Array<[number, number]> = [];
  for (let z = -96; z <= 96; z += 10) for (let x = -104; x <= 104; x += 10) lattice.push([x, z]);

  let ploppables = 0;
  const place = (defId: string, candidates: Array<[number, number]>): BuildingInstance | null => {
    for (const [x, z] of candidates) {
      const r = w.placeBuilding({ defId, x, z, snapToRoad: true });
      if (r.committed && r.buildingId) {
        ploppables++;
        const b = w.buildings.buildings.get(r.buildingId)!;
        b.status = 'active';
        b.progressTicks = 9999;
        return b;
      }
    }
    return null;
  };

  const turbines: BuildingInstance[] = [];
  for (let i = 0; i < 3; i++) {
    const t = place('wind_turbine', [...curbSpots, ...lattice]);
    if (t) turbines.push(t);
  }
  const substation = place('substation', [...curbSpots, ...lattice]);
  const pump = place('water_pump', [...curbSpots, ...lattice]);
  const tower = place('water_tower', [...curbSpots, ...lattice]);
  const clinic = place('clinic', [...curbSpots, ...lattice]);
  const school = place('elementary_school', [...curbSpots, ...lattice]);
  const fire = place('fire_station', [...curbSpots, ...lattice]);
  place('police_station', [...curbSpots, ...lattice]);
  place('pocket_park', [...curbSpots, ...lattice]);
  place('landfill', [...curbSpots.slice().reverse(), ...lattice.slice().reverse()]);

  // Shoreline candidates: land cells adjacent to natural water (for outfall).
  const shoreSpots: Array<[number, number]> = [];
  for (let cz = 1; cz < 287 && shoreSpots.length < 250; cz += 2) {
    for (let cx = 1; cx < 287 && shoreSpots.length < 250; cx += 2) {
      const i = cz * 288 + cx;
      const chunk = Math.floor(cz / 32) * 9 + Math.floor(cx / 32);
      if (!w.terrain.unlocked[chunk]) continue;
      const h = w.terrain.height[i];
      if (h < w.terrain.baseWaterSurface[i]) continue;
      const nearWet = w.terrain.baseWaterSurface[i - 1] > w.terrain.height[i - 1]
        || w.terrain.baseWaterSurface[i + 1] > w.terrain.height[i + 1]
        || w.terrain.baseWaterSurface[i - 288] > w.terrain.height[i - 288]
        || w.terrain.baseWaterSurface[i + 288] > w.terrain.height[i + 288];
      if (nearWet) shoreSpots.push([cx * 4 - 576 + 2, cz * 4 - 576 + 2]);
    }
  }
  const sewage = place('sewage_outfall', shoreSpots)
    ?? place('treatment_plant', [...curbSpots.slice().reverse(), ...lattice.slice().reverse()]);

  const link = (kind: InfraKind, a: BuildingInstance | null, b: BuildingInstance | null): void => {
    if (!a || !b || a.id === b.id) return;
    const mid = { x: (a.x + b.x) * 0.5, z: (a.z + b.z) * 0.5 };
    const direct = w.buildInfra(kind, [{ x: a.x, z: a.z }, { x: b.x, z: b.z }], 0, a.id, b.id);
    if (!direct.committed) w.buildInfra(kind, [{ x: a.x, z: a.z }, mid, { x: b.x, z: b.z }], 0, a.id, b.id);
  };
  const hub = substation ?? clinic ?? school ?? fire ?? tower ?? pump;
  for (const t of turbines) if (hub) link('power_line', t, hub);
  if (turbines[0] && pump) link('power_line', turbines[0], pump);
  if (hub && pump) link('power_line', hub, pump);
  if (pump && tower) link('water_pipe', pump, tower);
  if (pump && hub) link('water_pipe', pump, hub);
  if (sewage && hub) link('water_pipe', sewage, hub);
  if (sewage && tower) link('water_pipe', sewage, tower);
  if (sewage && pump) link('water_pipe', sewage, pump);
  w.utilities.invalidate();

  // Frontage zoning after civic footprints are established.
  const zoneBrushes: Array<[ZoneType, number, number, number, number]> = [
    [ZONE.RES_LOW, -88, -34, -12, -10], [ZONE.RES_LOW, 12, 10, 88, 34],
    [ZONE.RES_LOW, -88, 10, -12, 34], [ZONE.COMMERCIAL, 12, -28, 44, -10],
    [ZONE.INDUSTRIAL, -88, 48, -40, 66], [ZONE.COMMERCIAL, 12, -66, 44, -46],
    [ZONE.RES_LOW, -42, -66, -12, -46], [ZONE.INDUSTRIAL, 52, 48, 86, 66],
  ];
  for (const [zone, x0, z0, x1, z1] of zoneBrushes) {
    w.applyZoneBrush({ tool: 'marquee', zone, x: x0, z: z0, endX: x1, endZ: z1 });
  }
  let zonedCells = 0;
  for (let i = 0; i < w.zones.zone.length; i++) if (w.zones.zone[i] !== ZONE.NONE) zonedCells++;

  const stops: Id[] = [];
  for (const [x, z] of tightSpots) {
    const s = place('bus_stop', [[x, z]]);
    if (s) stops.push(s.id);
    if (stops.length >= 3) break;
  }
  let busLineId: number | null = null;
  if (stops.length >= 3) {
    const usedIds = new Set<Id>([...w.buildings.buildings.keys(), ...w.transit.lines.keys()]);
    let nextId = 900_000;
    const allocLineId = () => { while (usedIds.has(nextId)) nextId++; const id = nextId++; usedIds.add(id); return id; };
    const up = w.transit.upsertLine(
      { mode: 'bus', stops: stops.slice(0, 3), loop: false, active: true, name: 'Soak Crosstown' },
      { buildings: w.buildings, roads: w.roads, terrain: w.terrain, infra: w.infra, tick: w.tick },
      allocLineId,
    );
    busLineId = up.line?.id ?? null;
  }

  const u = w.utilities.totals;
  return {
    world: w,
    stats: {
      mapId,
      roads,
      ploppables,
      zonedCells,
      busLineId,
      poweredShare: u.consumerBuildings > 0 ? u.poweredBuildings / u.consumerBuildings : 1,
      wateredShare: u.consumerBuildings > 0 ? u.wateredBuildings / u.consumerBuildings : 1,
    },
  };
}

export function assertWorldInvariants(w: GameWorld): void {
  const issues = w.validateIntegrity();
  if (issues.length > 0) throw new Error(`Integrity issues at tick ${w.tick}: ${issues.join('; ')}`);
  for (const b of w.buildings.buildings.values()) {
    for (const [k, v] of [['x', b.x], ['y', b.y], ['z', b.z], ['damage', b.damage], ['condition', b.condition], ['fire', b.fire], ['occupancy', b.occupancy]] as const) {
      if (!Number.isFinite(v)) throw new Error(`Building #${b.id} non-finite ${k}: ${v}`);
    }
    if (b.damage < 0 || b.damage > 100 || b.condition < 0 || b.condition > 100 || b.fire < 0 || b.fire > 100) {
      throw new Error(`Building #${b.id} out-of-range state: dmg=${b.damage} cond=${b.condition} fire=${b.fire}`);
    }
    if (b.occupancy < 0 || b.workers < 0) throw new Error(`Building #${b.id} negative occupancy/workers`);
  }
  if (!Number.isFinite(w.economy.balanceCents)) throw new Error('Treasury NaN');
  let activeVehicles = 0;
  for (const v of w.traffic.vehicles.values()) {
    if (!v.active) continue;
    activeVehicles++;
    if (![v.x, v.y, v.z, v.s, v.speed].every(Number.isFinite)) throw new Error(`Vehicle #${v.id} non-finite kinematics`);
    if (v.speed < -0.01) throw new Error(`Vehicle #${v.id} negative speed ${v.speed}`);
  }
  if (w.traffic.vehicles.size > Math.max(2048, activeVehicles * 4 + 512)) {
    throw new Error(`Vehicle pool grew unbounded: ${w.traffic.vehicles.size} pooled vs ${activeVehicles} active`);
  }
}
