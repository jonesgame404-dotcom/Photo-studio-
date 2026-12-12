/**
 * Shared simulation types & fixed-tick constants.
 * Pure data only: no DOM, Three.js, or wall-clock dependencies.
 */

export type Id = number;

export interface Vec2 {
  x: number;
  z: number;
}

export interface Vec3 extends Vec2 {
  y: number;
}

/** Fixed simulation step: 1 tick = 6 in-game minutes (10 ticks/hour, 240 ticks/day). */
export const TICK_MINUTES = 6;
export const TICKS_PER_HOUR = 10;
/** New cities begin at 08:00 on Day 1 so first load is in morning daylight. */
export const START_TICK = 8 * TICKS_PER_HOUR;
export const TICKS_PER_DAY = 24 * TICKS_PER_HOUR; // 240
export const DAYS_PER_MONTH = 30;
export const MONTHS_PER_YEAR = 12;
export const TICKS_PER_MONTH = TICKS_PER_DAY * DAYS_PER_MONTH; // 7,200
export const TICKS_PER_YEAR = TICKS_PER_MONTH * MONTHS_PER_YEAR; // 86,400
/** Real seconds represented by one tick at 1x: 4 ticks/sec -> 1 game day per real minute. */
export const TICKS_PER_SECOND = [0, 4, 12, 32] as const;
export type SimSpeed = 0 | 1 | 2 | 3;

/** World cell = 4m x 4m; chunk = 32x32 cells = 128m x 128m. */
export const CELL_SIZE = 4;
export const CHUNK_CELLS = 32;
export const CHUNK_SIZE = CELL_SIZE * CHUNK_CELLS; // 128m
export const MAP_CHUNKS = 9; // full map 9x9 chunks = 1152m x 1152m (expandable area grid)
export const MAP_CELLS = MAP_CHUNKS * CHUNK_CELLS; // 288 cells
export const MAP_SIZE = MAP_CELLS * CELL_SIZE; // 1152m
export const INITIAL_UNLOCK_RADIUS = 1; // center +/-1 chunk => 3x3 unlocked at start

export type MapId = 'plains' | 'river' | 'lakes' | 'islands' | 'coast';
export type GameMode = 'career' | 'sandbox' | 'realistic' | 'creative' | 'challenge';
export type ChallengeId = 'none' | 'flood-valley' | 'tight-budget' | 'green-metropolis';
export type GraphicsPreset = 'low' | 'medium' | 'high' | 'ultra';
export type Season = 'spring' | 'summer' | 'autumn' | 'winter';
export type WeatherKind = 'clear' | 'cloudy' | 'rain' | 'storm' | 'fog' | 'snow';
export type DisasterFrequency = 'off' | 'low' | 'normal' | 'high';
export type DisasterKind = 'fire' | 'flood' | 'tornado' | 'earthquake' | 'storm' | 'accident';

export type ZoneType =
  | 0 // none
  | 1 // residential low
  | 2 // residential medium
  | 3 // residential high
  | 4 // commercial
  | 5 // industrial
  | 6 // office
  | 7 // mixed use
  | 8; // special development

export const ZONE = {
  NONE: 0 as ZoneType,
  RES_LOW: 1 as ZoneType,
  RES_MED: 2 as ZoneType,
  RES_HIGH: 3 as ZoneType,
  COMMERCIAL: 4 as ZoneType,
  INDUSTRIAL: 5 as ZoneType,
  OFFICE: 6 as ZoneType,
  MIXED: 7 as ZoneType,
  SPECIAL: 8 as ZoneType,
};

export type ZonePaintTool = 'square' | 'circle' | 'line' | 'marquee' | 'fill';
export type RoadToolMode =
  | 'straight'
  | 'curved'
  | 'freeform'
  | 'grid'
  | 'parallel'
  | 'connect'
  | 'replace'
  | 'roundabout'
  | 'upgrade'
  | 'elevation';

export type RoadClassId =
  | 'two_lane'
  | 'one_way'
  | 'four_lane'
  | 'six_lane'
  | 'asymmetric'
  | 'service'
  | 'ped_street'
  | 'tram_avenue'
  | 'highway'
  | 'highway_three'
  | 'ramp'
  | 'ped_path'
  | 'cycle_path';

export type ElevationLevel = -1 | 0 | 1 | 2; // tunnel (-8m), ground, +6m, +12m
export type JunctionControl = 'priority' | 'signals' | 'stop' | 'roundabout' | 'custom';

export type InfraKind = 'power_line' | 'water_pipe' | 'rail' | 'metro_tunnel' | 'ship_channel';

export type VehicleKind =
  | 'car'
  | 'motorcycle'
  | 'truck'
  | 'bus'
  | 'tram'
  | 'taxi'
  | 'ambulance'
  | 'fire_engine'
  | 'police'
  | 'garbage_truck'
  | 'recycling_truck'
  | 'hearse'
  | 'maintenance'
  | 'metro_train'
  | 'passenger_train'
  | 'cargo_train'
  | 'airplane'
  | 'ship'
  | 'bicycle'
  | 'pedestrian';

/** Bitmask of vehicle classes allowed on a lane. */
export const VEH_MASK = {
  CAR: 1 << 0,
  MOTO: 1 << 1,
  TRUCK: 1 << 2,
  BUS: 1 << 3,
  TAXI: 1 << 4,
  EMERGENCY: 1 << 5,
  SERVICE: 1 << 6,
  TRAM: 1 << 7,
  BIKE: 1 << 8,
  PED: 1 << 9,
  ALL_ROAD:
    (1 << 0) | (1 << 1) | (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5) | (1 << 6),
} as const;

export function vehicleMaskFor(kind: VehicleKind): number {
  switch (kind) {
    case 'car':
      return VEH_MASK.CAR;
    case 'motorcycle':
      return VEH_MASK.MOTO;
    case 'truck':
      return VEH_MASK.TRUCK;
    case 'bus':
      return VEH_MASK.BUS;
    case 'tram':
      return VEH_MASK.TRAM;
    case 'taxi':
      return VEH_MASK.TAXI;
    case 'ambulance':
    case 'fire_engine':
    case 'police':
      return VEH_MASK.EMERGENCY;
    case 'garbage_truck':
    case 'recycling_truck':
    case 'hearse':
    case 'maintenance':
      return VEH_MASK.SERVICE | VEH_MASK.TRUCK;
    case 'bicycle':
      return VEH_MASK.BIKE;
    case 'pedestrian':
      return VEH_MASK.PED;
    default:
      return 0;
  }
}

export function isEmergency(kind: VehicleKind): boolean {
  return kind === 'ambulance' || kind === 'fire_engine' || kind === 'police';
}

export type TripPurpose =
  | 'work'
  | 'school'
  | 'home'
  | 'shop'
  | 'leisure'
  | 'health'
  | 'freight'
  | 'service'
  | 'emergency'
  | 'evacuation';

export type TravelMode =
  | 'walk'
  | 'bike'
  | 'car'
  | 'taxi'
  | 'bus'
  | 'tram'
  | 'metro'
  | 'train'
  | 'ferry'
  | 'flight';

export type TransitMode = 'bus' | 'tram' | 'metro' | 'train' | 'cargoTrain' | 'ferry' | 'flight' | 'taxi';

export type EducationLevel = 0 | 1 | 2 | 3; // uneducated, primary, secondary, university
export type AgeGroup = 0 | 1 | 2 | 3; // child, teen/student, adult, senior

export type ServiceDepartment =
  | 'power'
  | 'water'
  | 'waste'
  | 'education'
  | 'health'
  | 'police'
  | 'fire'
  | 'transit'
  | 'parks'
  | 'gov'
  | 'telecom';

export type BuildingCategory =
  | 'growable'
  | 'power'
  | 'water'
  | 'waste'
  | 'telecom'
  | 'education'
  | 'health'
  | 'police'
  | 'fire'
  | 'gov'
  | 'park'
  | 'landmark'
  | 'transport'
  | 'parking';

export type BuildingStatus = 'constructing' | 'active' | 'damaged' | 'abandoned' | 'rubble';

export type OverlayId =
  | 'none'
  | 'electricity'
  | 'water'
  | 'traffic'
  | 'transport'
  | 'population'
  | 'education'
  | 'healthcare'
  | 'crime'
  | 'fire'
  | 'pollution'
  | 'noise'
  | 'landValue'
  | 'employment'
  | 'happiness'
  | 'density'
  | 'zoning'
  | 'roadNetwork'
  | 'sewage'
  | 'garbage'
  | 'police'
  | 'groundwater'
  | 'resources'
  | 'tourism'
  | 'economy';

export type BrushFalloff = 'smooth' | 'linear' | 'constant';
export type IndustrySpecialization = 'none' | 'agriculture' | 'forestry' | 'ore' | 'oil' | 'tourism';

export type TerrainToolId =
  | 'raise'
  | 'lower'
  | 'smooth'
  | 'level'
  | 'flatten'
  | 'soften'
  | 'hill'
  | 'mountain'
  | 'water'
  | 'lake'
  | 'river'
  | 'beach'
  | 'trees'
  | 'forest'
  | 'rocks'
  | 'clear_veg'
  | 'paint_grass'
  | 'paint_soil'
  | 'paint_rock'
  | 'paint_sand';

export type SelectTarget =
  | { kind: 'none' }
  | { kind: 'building'; id: Id }
  | { kind: 'road'; id: Id }
  | { kind: 'junction'; id: Id }
  | { kind: 'vehicle'; id: Id }
  | { kind: 'citizen'; id: Id }
  | { kind: 'transitLine'; id: Id }
  | { kind: 'transitStop'; id: Id }
  | { kind: 'district'; id: Id }
  | { kind: 'cell'; x: number; z: number };

export interface ValidationIssue {
  code: string;
  message: string;
  x?: number;
  z?: number;
}

export interface ValidationResult {
  ok: boolean;
  costCents: number;
  refundCents: number;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

export function emptyValidation(): ValidationResult {
  return { ok: true, costCents: 0, refundCents: 0, errors: [], warnings: [] };
}

export const ELEVATION_HEIGHT: Record<ElevationLevel, number> = {
  [-1]: -8,
  [0]: 0,
  [1]: 6,
  [2]: 12,
};
export const MIN_VERTICAL_CLEARANCE = 5.2;
export const WATER_LEVEL = 0;
