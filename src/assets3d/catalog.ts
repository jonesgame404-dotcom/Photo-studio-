/**
 * Searchable 3D asset library catalog.
 * Sources:
 *  - 'glb-cc0'          bundled, legally redistributable CC0 GLBs (public/models/manifest.json)
 *  - 'procedural-pbr'   original in-engine photorealistic PBR models (editable, LOD0/1/2)
 *  - 'user-import'      player-imported GLB / glTF / FBX / OBJ files (stored locally in IndexedDB)
 * Google Photorealistic 3D Tiles are intentionally NOT editable assets (see src/tiles/).
 */
export type AssetCategory =
  | 'houses' | 'apartments' | 'skyscrapers' | 'malls' | 'offices' | 'factories'
  | 'schools' | 'hospitals' | 'police' | 'fire' | 'vehicles' | 'buses'
  | 'trees' | 'plants' | 'streetlights' | 'traffic-signals' | 'bridges'
  | 'parks' | 'monuments' | 'airports' | 'railway-stations';

export type AssetSource = 'glb-cc0' | 'procedural-pbr' | 'user-import';
export type ModelFormat = 'glb' | 'gltf' | 'fbx' | 'obj' | 'procedural';

export interface AssetDef {
  id: string;
  name: string;
  category: AssetCategory;
  tags: string[];
  source: AssetSource;
  format: ModelFormat;
  license: string;
  attribution: string;
  /** Footprint width × depth in meters at scale 1. */
  footprint: [number, number];
  /** Approximate height in meters (for LOD/culling/thumbnail framing). */
  height: number;
  scalable: boolean;
  roadOriented: boolean;
  /** Procedural builder key when source === 'procedural-pbr'. */
  builder?: string;
  /** Relative URL for bundled GLBs. */
  url?: string;
  sha256?: string;
}

export const ASSET_CATEGORIES: Array<{ id: AssetCategory | 'all' | 'imported'; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'houses', label: 'Houses' },
  { id: 'apartments', label: 'Apartments' },
  { id: 'skyscrapers', label: 'Skyscrapers' },
  { id: 'malls', label: 'Malls' },
  { id: 'offices', label: 'Offices' },
  { id: 'factories', label: 'Factories' },
  { id: 'schools', label: 'Schools' },
  { id: 'hospitals', label: 'Hospitals' },
  { id: 'police', label: 'Police' },
  { id: 'fire', label: 'Fire' },
  { id: 'vehicles', label: 'Vehicles' },
  { id: 'buses', label: 'Buses' },
  { id: 'trees', label: 'Trees' },
  { id: 'plants', label: 'Plants' },
  { id: 'streetlights', label: 'Streetlights' },
  { id: 'traffic-signals', label: 'Signals' },
  { id: 'bridges', label: 'Bridges' },
  { id: 'parks', label: 'Parks' },
  { id: 'monuments', label: 'Monuments' },
  { id: 'airports', label: 'Airports' },
  { id: 'railway-stations', label: 'Rail Stations' },
  { id: 'imported', label: 'My Imports' },
];

const ORIGINAL = 'City Builder Pro — original procedural PBR model (CC0)';
function proc(
  id: string, name: string, category: AssetCategory, footprint: [number, number], height: number,
  tags: string, opts: { scalable?: boolean; road?: boolean } = {},
): AssetDef {
  return {
    id, name, category, tags: tags.split(' '), source: 'procedural-pbr', format: 'procedural',
    license: 'CC0-1.0', attribution: ORIGINAL, footprint, height,
    scalable: opts.scalable ?? true, roadOriented: opts.road ?? true, builder: id,
  };
}

export const PROCEDURAL_ASSETS: AssetDef[] = [
  proc('pbr-house-modern', 'Modern Villa', 'houses', [14, 12], 8, 'house villa modern residential glass flat roof home'),
  proc('pbr-house-suburban', 'Suburban Gable House', 'houses', [12, 11], 9, 'house suburban gable brick roof residential home'),
  proc('pbr-apartment-brick', 'Brick Apartment Block', 'apartments', [22, 16], 24, 'apartment brick flats mid rise residential balconies', { scalable: false }),
  proc('pbr-apartment-terrace', 'Terraced Apartments', 'apartments', [26, 18], 30, 'apartment terrace residential modern balconies concrete', { scalable: false }),
  proc('pbr-sky-glass', 'Aurora Glass Tower', 'skyscrapers', [30, 30], 180, 'skyscraper glass curtain wall tower cbd office highrise'),
  proc('pbr-sky-twist', 'Helix Twisted Tower', 'skyscrapers', [32, 32], 210, 'skyscraper twisted landmark glass tower cbd iconic'),
  proc('pbr-sky-setback', 'Meridian Setback Spire', 'skyscrapers', [34, 34], 240, 'skyscraper setback art deco spire stone tower highrise'),
  proc('pbr-mall', 'Galleria Shopping Mall', 'malls', [70, 48], 16, 'mall shopping retail galleria skylight atrium commercial', { scalable: false }),
  proc('pbr-office-campus', 'Glass Office Pavilion', 'offices', [34, 24], 28, 'office pavilion glass commercial business campus', { scalable: false }),
  proc('pbr-factory', 'Industrial Factory & Stacks', 'factories', [46, 32], 22, 'factory industrial warehouse stacks chimney manufacturing', { scalable: false }),
  proc('pbr-school', 'Riverside School', 'schools', [44, 30], 14, 'school education campus civic brick', { scalable: false }),
  proc('pbr-hospital', 'General Hospital & Helipad', 'hospitals', [48, 36], 34, 'hospital healthcare emergency helipad civic glass', { scalable: false }),
  proc('pbr-police', 'Police Headquarters', 'police', [30, 24], 18, 'police station emergency civic blue headquarters', { scalable: false }),
  proc('pbr-fire', 'Fire Station', 'fire', [30, 24], 12, 'fire station emergency red garage civic', { scalable: false }),
  proc('pbr-car-sedan', 'Sedan (PBR)', 'vehicles', [2.2, 4.8], 1.5, 'car sedan vehicle traffic paint metallic', { scalable: false, road: false }),
  proc('pbr-bus-city', 'City Bus', 'buses', [2.8, 12], 3.2, 'bus transit public transport vehicle electric', { scalable: false, road: false }),
  proc('pbr-tree-oak', 'English Oak', 'trees', [8, 8], 12, 'tree oak broadleaf vegetation park forest', { road: false }),
  proc('pbr-tree-pine', 'Norway Pine', 'trees', [6, 6], 16, 'tree pine conifer evergreen forest vegetation', { road: false }),
  proc('pbr-plant-bed', 'Flower & Shrub Bed', 'plants', [6, 4], 1.2, 'plants flowers shrubs landscaping garden bed', { road: false }),
  proc('pbr-streetlight-led', 'LED Streetlight', 'streetlights', [1.2, 1.2], 9, 'streetlight lamp led night lighting pole', { scalable: false }),
  proc('pbr-traffic-signal', 'Smart Traffic Signal', 'traffic-signals', [1.4, 1.4], 6, 'traffic signal light intersection pedestrian', { scalable: false }),
  proc('pbr-bridge-arch', 'Concrete Arch Bridge', 'bridges', [60, 14], 18, 'bridge arch river crossing infrastructure concrete', { scalable: true, road: false }),
  proc('pbr-park-fountain', 'Fountain Park', 'parks', [30, 30], 6, 'park fountain plaza water leisure green', { scalable: false, road: false }),
  proc('pbr-monument-obelisk', 'Granite Obelisk Monument', 'monuments', [16, 16], 28, 'monument obelisk landmark memorial granite tourism', { road: false }),
  proc('pbr-airport-terminal', 'Regional Airport Terminal', 'airports', [90, 56], 24, 'airport terminal aviation tower glass transport', { scalable: false, road: false }),
  proc('pbr-rail-station', 'Central Railway Station', 'railway-stations', [64, 30], 18, 'railway station rail train clock arch transport', { scalable: false }),
];

export interface CC0ManifestModel {
  id: string; name: string; category: AssetCategory; url: string; sha256: string;
  license: string; attribution: string; scalable: boolean; footprint: [number, number];
}

export function cc0ToAsset(m: CC0ManifestModel): AssetDef {
  return {
    id: m.id, name: m.name, category: m.category, tags: [m.category, 'kaykit', 'cc0', 'glb', 'stylized'],
    source: 'glb-cc0', format: 'glb', license: m.license, attribution: m.attribution,
    footprint: m.footprint, height: 20, scalable: m.scalable, roadOriented: true,
    url: m.url, sha256: m.sha256,
  };
}

/** Case-insensitive multi-token search across name, tags, category and source/format badges. */
export function searchAssets(assets: AssetDef[], query: string, category: AssetCategory | 'all' | 'imported' = 'all'): AssetDef[] {
  const tokens = query.toLowerCase().split(/\s+/).map((t) => t.trim()).filter(Boolean);
  return assets.filter((a) => {
    if (category === 'imported' && a.source !== 'user-import') return false;
    if (category !== 'all' && category !== 'imported' && a.category !== category) return false;
    if (tokens.length === 0) return true;
    const hay = `${a.name} ${a.category} ${a.source} ${a.format} ${a.license} ${a.tags.join(' ')}`.toLowerCase();
    return tokens.every((t) => hay.includes(t));
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/** Ensures every category requested in spec section B is represented. */
export function missingCategories(assets: AssetDef[]): AssetCategory[] {
  const have = new Set(assets.map((a) => a.category));
  return ASSET_CATEGORIES.filter((c) => c.id !== 'all' && c.id !== 'imported' && !have.has(c.id as AssetCategory))
    .map((c) => c.id as AssetCategory);
}
