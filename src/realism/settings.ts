import type { Season } from '../sim/core/types';
import type { WeatherState } from '../sim/world/weather';
import { clamp01, smoothstep } from '../sim/core/math';

export type RealismTier = 'off' | 'balanced' | 'high' | 'ultra';
export const REALISM_TIERS: RealismTier[] = ['off', 'balanced', 'high', 'ultra'];

export interface RealismSettings {
  tier: RealismTier;
  ambientOcclusion: boolean;
  bloom: boolean;
  volumetricClouds: boolean;
  reflectiveWater: boolean;
  seasonalPBR: boolean;
  colorGrading: boolean;
  antialiasing: boolean;
  /** WebGL2 conservative occlusion queries for large placed 3D assets. */
  occlusionCulling: boolean;
  /** Visual-only time-of-day override (0..24) for photo mode; null follows the simulation clock. */
  photoHour: number | null;
  /** Visual-only season override; null follows the simulation calendar. */
  photoSeason: Season | null;
}

export const DEFAULT_REALISM: RealismSettings = {
  tier: 'off',
  ambientOcclusion: true,
  bloom: true,
  volumetricClouds: true,
  reflectiveWater: true,
  seasonalPBR: true,
  colorGrading: true,
  antialiasing: true,
  occlusionCulling: true,
  photoHour: null,
  photoSeason: null,
};

export interface ResolvedRealism {
  enabled: boolean;
  sky: boolean;
  ao: boolean;
  aoSamples: number;
  bloom: boolean;
  bloomStrength: number;
  clouds: boolean;
  cloudSteps: number;
  water: boolean;
  seasonal: boolean;
  grading: boolean;
  smaa: boolean;
}

export function resolveRealism(s: RealismSettings): ResolvedRealism {
  const enabled = s.tier !== 'off';
  const high = s.tier === 'high' || s.tier === 'ultra';
  const ultra = s.tier === 'ultra';
  return {
    enabled,
    sky: enabled,
    ao: enabled && s.ambientOcclusion && s.tier !== 'balanced',
    aoSamples: ultra ? 16 : 8,
    bloom: enabled && s.bloom,
    bloomStrength: ultra ? 0.42 : 0.32,
    clouds: enabled && s.volumetricClouds && s.tier !== 'balanced',
    cloudSteps: ultra ? 20 : 12,
    water: enabled && s.reflectiveWater,
    seasonal: enabled && s.seasonalPBR,
    grading: enabled && s.colorGrading,
    smaa: enabled && s.antialiasing,
  };
}

/** Software rasterizers (CI / SwiftShader / llvmpipe) default off; real mobile/desktop GPUs default High. */
export function defaultRealismTierForRenderer(rendererName: string): RealismTier {
  const n = rendererName.toLowerCase();
  if (/swiftshader|llvmpipe|softpipe|software|basic render|microsoft basic/.test(n)) return 'off';
  if (!n || n === 'unknown') return 'balanced';
  return 'high';
}

export function normalizeRealism(raw?: Partial<RealismSettings> | null, rendererName = 'unknown'): RealismSettings {
  const base: RealismSettings = { ...DEFAULT_REALISM, tier: defaultRealismTierForRenderer(rendererName) };
  if (!raw) return base;
  const tier = REALISM_TIERS.includes(raw.tier as RealismTier) ? (raw.tier as RealismTier) : base.tier;
  return {
    ...base,
    ...raw,
    occlusionCulling: raw.occlusionCulling !== false,
    tier,
    photoHour: typeof raw.photoHour === 'number' && Number.isFinite(raw.photoHour) ? Math.min(24, Math.max(0, raw.photoHour)) : null,
    photoSeason: raw.photoSeason === 'spring' || raw.photoSeason === 'summer' || raw.photoSeason === 'autumn' || raw.photoSeason === 'winter' ? raw.photoSeason : null,
  };
}

export interface VisualWeather {
  sunElevation: number;
  sunAzimuth: number;
  daylight01: number;
  night01: number;
  cloud01: number;
  fog01: number;
  precipitation01: number;
  wetness01: number;
  snowCover01: number;
  season: Season;
  hourOfDay: number;
}

/** Pure visual-weather projection applying optional photo-mode hour/season overrides. */
export function visualWeather(w: WeatherState, s: Pick<RealismSettings, 'photoHour' | 'photoSeason'>): VisualWeather {
  const season = s.photoSeason ?? w.season;
  let hour = w.hourOfDay;
  let elev = w.sunElevation;
  let az = w.sunAzimuth;
  let day = w.daylight01;
  let night = w.night01;
  if (s.photoHour !== null || s.photoSeason !== null) {
    if (s.photoHour !== null) hour = s.photoHour;
    const month = s.photoSeason === 'spring' ? 4 : s.photoSeason === 'summer' ? 7 : s.photoSeason === 'autumn' ? 10 : s.photoSeason === 'winter' ? 1 : w.month;
    const yearFrac = ((month - 1) * 30 + 15) / 360;
    const decl = Math.sin((yearFrac - 0.22) * Math.PI * 2) * 0.38;
    const solarAngle = ((hour - 6) / 24) * Math.PI * 2;
    elev = Math.sin(solarAngle) * (0.92 - Math.abs(decl) * 0.35) + decl * 0.18;
    az = solarAngle + Math.PI * 0.15;
    day = smoothstep(-0.12, 0.22, elev);
    night = 1 - smoothstep(-0.18, 0.12, elev);
  }
  let snow = w.snowCover01;
  if (s.photoSeason === 'winter' && w.allowSnow) snow = Math.max(snow, 0.72);
  else if (s.photoSeason && s.photoSeason !== 'winter') snow = 0;
  return {
    sunElevation: elev,
    sunAzimuth: az,
    daylight01: clamp01(day),
    night01: clamp01(night),
    cloud01: clamp01(w.cloud01),
    fog01: clamp01(w.fog01),
    precipitation01: clamp01(w.precipitation01),
    wetness01: clamp01(Math.max(w.wetness01, w.precipitation01 * 0.7)),
    snowCover01: clamp01(snow),
    season,
    hourOfDay: hour,
  };
}
