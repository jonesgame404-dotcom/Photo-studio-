/**
 * Pure, serializable geographic backdrop configuration. Contains NO API keys, session tokens,
 * tile payloads, or renderer dependencies — safe to persist inside a city snapshot.
 */
export type BackdropQuality = 'performance' | 'balanced' | 'high';

export interface GeoSelection {
  latDeg: number;
  lonDeg: number;
  radiusKm: number;
  quality: BackdropQuality;
}

export interface EnvironmentConfig {
  enabled: boolean;
  provider: 'google' | 'ogc';
  geo: GeoSelection;
  /** Non-Google OGC tileset URL (self-hosted or local fixture). Never includes credentials. */
  customUrl?: string;
  anchorX: number;
  anchorZ: number;
}

export const DEFAULT_ENVIRONMENT: EnvironmentConfig = {
  enabled: false,
  provider: 'google',
  geo: { latDeg: 51.5074, lonDeg: -0.1278, radiusKm: 2, quality: 'balanced' },
  anchorX: 0,
  anchorZ: 0,
};

export const GEO_PRESETS: Array<{ name: string; lat: number; lon: number }> = [
  { name: 'London, UK', lat: 51.5074, lon: -0.1278 },
  { name: 'New York, USA', lat: 40.7128, lon: -74.006 },
  { name: 'Tokyo, Japan', lat: 35.6762, lon: 139.6503 },
  { name: 'Singapore', lat: 1.3521, lon: 103.8198 },
  { name: 'Dubai, UAE', lat: 25.2048, lon: 55.2708 },
  { name: 'Bengaluru, India', lat: 12.9716, lon: 77.5946 },
  { name: 'San Francisco, USA', lat: 37.7749, lon: -122.4194 },
  { name: 'Paris, France', lat: 48.8566, lon: 2.3522 },
  { name: 'Sydney, Australia', lat: -33.8688, lon: 151.2093 },
  { name: 'Hong Kong SAR', lat: 22.3193, lon: 114.1694 },
];

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function validateGeoSelection(g: GeoSelection): string | null {
  if (!Number.isFinite(g.latDeg) || g.latDeg < -85 || g.latDeg > 85) return 'Latitude must be between −85° and 85° (3D Tiles coverage excludes poles).';
  if (!Number.isFinite(g.lonDeg) || g.lonDeg < -180 || g.lonDeg > 180) return 'Longitude must be between −180° and 180°.';
  if (!Number.isFinite(g.radiusKm) || g.radiusKm < 0.25 || g.radiusKm > 50) return 'Area radius must be between 0.25 km and 50 km.';
  return null;
}

export function cloneEnvironmentConfig(c: EnvironmentConfig): EnvironmentConfig {
  return { ...c, geo: { ...c.geo } };
}

export function sanitizeEnvironmentConfig(raw: unknown): EnvironmentConfig {
  const d = DEFAULT_ENVIRONMENT;
  if (!raw || typeof raw !== 'object') return cloneEnvironmentConfig(d);
  const r = raw as Partial<EnvironmentConfig>;
  const geo = (r.geo ?? {}) as Partial<GeoSelection>;
  const out: EnvironmentConfig = {
    enabled: Boolean(r.enabled),
    provider: r.provider === 'ogc' ? 'ogc' : 'google',
    geo: {
      latDeg: Number.isFinite(geo.latDeg) ? clamp(geo.latDeg!, -85, 85) : d.geo.latDeg,
      lonDeg: Number.isFinite(geo.lonDeg) ? clamp(geo.lonDeg!, -180, 180) : d.geo.lonDeg,
      radiusKm: Number.isFinite(geo.radiusKm) ? clamp(geo.radiusKm!, 0.25, 50) : d.geo.radiusKm,
      quality: geo.quality === 'performance' || geo.quality === 'high' ? geo.quality : 'balanced',
    },
    anchorX: Number.isFinite(r.anchorX) ? clamp(r.anchorX!, -576, 576) : 0,
    anchorZ: Number.isFinite(r.anchorZ) ? clamp(r.anchorZ!, -576, 576) : 0,
  };
  if (typeof r.customUrl === 'string' && /^https?:\/\/|^\//.test(r.customUrl) && r.customUrl.length < 2048 && !/[?&](key|access_token|token)=/i.test(r.customUrl)) {
    out.customUrl = r.customUrl;
  }
  return out;
}

export interface BackdropStatus {
  state: 'off' | 'connecting' | 'streaming' | 'ready' | 'offline' | 'error';
  message: string;
  visibleTiles: number;
  pendingDownloads: number;
  loadedModels: number;
  progress01: number;
  online: boolean;
  cachedBytesEstimateMB: number;
  provider: 'google' | 'ogc' | 'none';
  attributions: Array<{ type: string; value: string }>;
}
