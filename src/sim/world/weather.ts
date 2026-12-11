import {
  DAYS_PER_MONTH,
  MONTHS_PER_YEAR,
  TICKS_PER_DAY,
  TICK_MINUTES,
  type Season,
  type WeatherKind,
} from '../core/types';
import { clamp, clamp01, fbm2, lerp, smoothstep } from '../core/math';
import type { Rng } from '../core/rng';

export interface WeatherState {
  kind: WeatherKind;
  season: Season;
  temperatureC: number;
  cloud01: number;
  precipitation01: number;
  wind01: number;
  windDirRad: number;
  fog01: number;
  wetness01: number;
  snowCover01: number;
  daylight01: number;
  night01: number;
  sunAzimuth: number;
  sunElevation: number;
  hourOfDay: number;
  /** Day of month (1..30). */
  day: number;
  /** Day of year (1..360), for seasonal curves and diagnostics. */
  dayOfYear: number;
  month: number;
  year: number;
  sinceChangeTicks: number;
  targetCloud: number;
  targetWind: number;
  severeStorm: boolean;
  allowSnow: boolean;
}

export function createWeather(seed: number, startTick = 0, allowSnow = true): WeatherState {
  const w: WeatherState = {
    kind: 'clear',
    season: 'spring',
    temperatureC: 18,
    cloud01: 0.25,
    precipitation01: 0,
    wind01: 0.35,
    windDirRad: (seed % 628) / 100,
    fog01: 0,
    wetness01: 0,
    snowCover01: 0,
    daylight01: 1,
    night01: 0,
    sunAzimuth: 0,
    sunElevation: 1,
    hourOfDay: 8,
    day: 1,
    dayOfYear: 1,
    month: 1,
    year: 1,
    sinceChangeTicks: 0,
    targetCloud: 0.3,
    targetWind: 0.35,
    severeStorm: false,
    allowSnow,
  };
  updateCalendarAndSun(w, startTick);
  return w;
}

export function updateCalendarAndSun(w: WeatherState, tick: number): void {
  const dayIndex = Math.floor(tick / TICKS_PER_DAY);
  w.day = (dayIndex % DAYS_PER_MONTH) + 1;
  w.dayOfYear = (dayIndex % (DAYS_PER_MONTH * MONTHS_PER_YEAR)) + 1;
  w.month = Math.floor(dayIndex / DAYS_PER_MONTH) % MONTHS_PER_YEAR + 1;
  w.year = Math.floor(dayIndex / (DAYS_PER_MONTH * MONTHS_PER_YEAR)) + 1;
  w.season = w.month >= 3 && w.month <= 5 ? 'spring' : w.month >= 6 && w.month <= 8 ? 'summer' : w.month >= 9 && w.month <= 11 ? 'autumn' : 'winter';
  w.hourOfDay = ((tick % TICKS_PER_DAY) * TICK_MINUTES) / 60;

  // Seasonal day length & solar path.
  const yearFrac = ((w.month - 1) * DAYS_PER_MONTH + ((dayIndex) % DAYS_PER_MONTH)) / (DAYS_PER_MONTH * MONTHS_PER_YEAR);
  const decl = Math.sin((yearFrac - 0.22) * Math.PI * 2) * 0.38;
  const solarAngle = ((w.hourOfDay - 6) / 24) * Math.PI * 2; // sunrise ~6h, sunset ~18h +/- season
  const elev = Math.sin(solarAngle) * (0.92 - Math.abs(decl) * 0.35) + decl * 0.18;
  w.sunElevation = elev;
  w.daylight01 = smoothstep(-0.12, 0.22, elev);
  w.night01 = 1 - smoothstep(-0.18, 0.12, elev);
  w.sunAzimuth = solarAngle + Math.PI * 0.15;
}

export function stepWeather(w: WeatherState, rng: Rng, tick: number, seed: number): { changed: boolean; stormStarted: boolean } {
  updateCalendarAndSun(w, tick);
  w.sinceChangeTicks++;
  let changed = false;
  let stormStarted = false;

  // Smooth atmospheric noise + weather front transitions every 3-9 game hours.
  const frontNoise = fbm2(tick / 260, 3.7, seed + 991, 3);
  if (w.sinceChangeTicks >= 30 && rng.chance(0.055)) {
    w.sinceChangeTicks = 0;
    const roll = clamp01(frontNoise * 0.8 + rng.range(-0.2, 0.25));
    const cold = w.season === 'winter' && w.allowSnow;
    let next: WeatherKind = 'clear';
    if (roll > 0.86 && rng.chance(w.season === 'summer' ? 0.45 : 0.3)) next = 'storm';
    else if (cold && roll > 0.62) next = 'snow';
    else if (roll > 0.66) next = 'rain';
    else if (roll < 0.16 && w.wetness01 > 0.25) next = 'fog';
    else if (roll > 0.44) next = 'cloudy';
    if (next !== w.kind) {
      stormStarted = next === 'storm';
      w.kind = next;
      changed = true;
    }
    w.targetCloud = next === 'clear' ? rng.range(0.05, 0.25) : next === 'cloudy' ? rng.range(0.55, 0.8) : next === 'fog' ? 0.5 : rng.range(0.82, 1);
    w.targetWind = next === 'storm' ? rng.range(0.78, 1) : next === 'rain' || next === 'snow' ? rng.range(0.4, 0.7) : rng.range(0.15, 0.5);
    w.severeStorm = next === 'storm';
  }

  w.cloud01 = lerp(w.cloud01, clamp01(w.targetCloud + (frontNoise - 0.5) * 0.2), 0.08);
  w.wind01 = lerp(w.wind01, w.targetWind, 0.06);
  w.windDirRad += Math.sin(tick / 180 + seed) * 0.004;
  const precipTarget = w.kind === 'storm' ? 0.95 : w.kind === 'rain' || w.kind === 'snow' ? 0.6 : 0;
  w.precipitation01 = lerp(w.precipitation01, precipTarget, 0.12);
  const fogTarget = w.kind === 'fog' ? 0.8 : w.kind === 'rain' ? 0.18 : 0;
  w.fog01 = lerp(w.fog01, fogTarget, 0.06);
  const wetTarget = w.precipitation01 > 0.2 && w.kind !== 'snow' ? 1 : 0;
  w.wetness01 = clamp01(w.wetness01 + (wetTarget > w.wetness01 ? 0.05 : -0.004 * w.daylight01));
  const snowTarget = w.kind === 'snow' || (w.temperatureC < -1 && w.wetness01 > 0.4) ? 1 : w.temperatureC > 3 ? 0 : w.snowCover01;
  w.snowCover01 = clamp01(w.snowCover01 + (snowTarget > w.snowCover01 ? 0.03 : -0.008));

  const seasonalBase = w.season === 'summer' ? 27 : w.season === 'spring' ? 17 : w.season === 'autumn' ? 12 : w.allowSnow ? 2 : 9;
  const diurnal = (w.daylight01 - 0.5) * 7;
  const targetTemp = seasonalBase + diurnal - w.cloud01 * 2.5 - w.precipitation01 * 3;
  w.temperatureC = lerp(w.temperatureC, targetTemp, 0.04);
  if (!w.allowSnow) w.snowCover01 = 0;
  return { changed, stormStarted };
}

export function weatherSpeedMultiplier(w: WeatherState): number {
  let m = 1;
  if (w.kind === 'rain') m -= 0.08 * w.precipitation01;
  else if (w.kind === 'storm') m -= 0.18 * w.precipitation01;
  else if (w.kind === 'snow') m -= 0.22;
  m -= w.fog01 * 0.12;
  return clamp(m, 0.65, 1);
}

export function serializeWeather(w: WeatherState): WeatherState {
  return { ...w };
}
