import { ASSET_GROUPS, assetGroup, type AssetCategory, type AssetGroup, type ModelFormat } from './catalog';

export type ProviderId = 'polyhaven' | 'kaykit' | 'kenney' | 'quaternius' | 'cgtrader' | 'sketchfab' | 'mint3d' | 'vinish';
export type SourceMode = 'direct' | 'archive-import' | 'browse-only' | 'unavailable';

export interface SourceInfo {
  id: ProviderId;
  name: string;
  url: string;
  mode: SourceMode;
  license: string;
  formats: string;
  verified: string;
  limitation?: string;
}

/** Truthful registry: only Poly Haven + KayKit are advertised as no-login direct downloads. */
export const ASSET_SOURCES: SourceInfo[] = [
  { id: 'polyhaven', name: 'Poly Haven', url: 'https://polyhaven.com/models', mode: 'direct', license: 'CC0-1.0', formats: 'glTF · FBX · textures', verified: 'Official live API; per-file URL, byte size and MD5 supplied by Poly Haven. No account.' },
  { id: 'kaykit', name: 'KayKit', url: 'https://github.com/KayKit-Game-Assets', mode: 'direct', license: 'CC0-1.0', formats: 'glTF · FBX · OBJ', verified: 'Official GitHub repositories; 238 models pinned to commits with declared dependencies checked. No account.' },
  { id: 'kenney', name: 'Kenney', url: 'https://kenney.nl/assets', mode: 'archive-import', license: 'CC0-1.0', formats: 'ZIP packs · glTF/GLB/FBX/OBJ vary', verified: 'Official asset pages and CC0 licensing verified.', limitation: 'The public page uses a donation/continue download modal rather than a stable direct archive API. Download the free ZIP on Kenney, then use Import ZIP here.' },
  { id: 'quaternius', name: 'Quaternius', url: 'https://quaternius.com/', mode: 'archive-import', license: 'CC0-1.0 (free Standard packs)', formats: 'glTF · FBX · Blend', verified: 'Official pack page verified: Downtown City MegaKit free Standard edition is CC0.', limitation: 'Only the free Standard edition is linked. Paid Source/Patron content is never requested. Download the free ZIP, then Import ZIP.' },
  { id: 'sketchfab', name: 'Sketchfab', url: 'https://sketchfab.com/3d-models?features=downloadable', mode: 'browse-only', license: 'Per model (Creative Commons)', formats: 'glTF · GLB · source varies', verified: 'Official public search API provides live downloadable-model metadata and 3D viewer links.', limitation: 'Sketchfab archive downloads require a Sketchfab account/OAuth. Browse freely here; download on the model page and import the file if its license permits.' },
  { id: 'cgtrader', name: 'CGTrader Free', url: 'https://www.cgtrader.com/free-3d-models', mode: 'browse-only', license: 'Per model / CGTrader terms', formats: 'FBX · OBJ · GLB and others vary', verified: 'Official free-model catalog is publicly browsable.', limitation: 'Downloads are account-controlled and there is no public anonymous download API. No scraping or login bypass is used.' },
  { id: 'mint3d', name: 'Mint3D (URL check failed)', url: 'https://mint3d.com/', mode: 'unavailable', license: 'Not a model library', formats: '—', verified: 'The supplied domain resolves to “eWallet: Mint3D”, a loyalty-points/eWallet service.', limitation: 'No 3D assets are shown or fabricated for this domain. Check whether a different URL was intended.' },
  { id: 'vinish', name: 'Vinish (URL check failed)', url: 'https://www.vinish.com/', mode: 'unavailable', license: 'Not a model library', formats: '—', verified: 'The supplied domain is Vinish International Ventures, a venture-capital/private-equity firm.', limitation: 'No 3D assets are shown or fabricated for this domain. Check whether a different URL was intended.' },
];

export interface RemoteResource { uri: string; url: string; size: number; md5?: string }
export interface RemoteAsset {
  id: string;
  provider: ProviderId;
  kind: 'model' | 'pack' | 'external';
  name: string;
  description: string;
  category: AssetCategory;
  group: AssetGroup;
  topics: string[];
  tags: string[];
  formats: ModelFormat[];
  license: string;
  attribution: string;
  sourceUrl: string;
  pageUrl: string;
  thumbnail?: string;
  size?: number;
  polycount?: number;
  dimensions?: [number, number, number];
  textureResolution?: number;
  animations?: number;
  url?: string;
  resources?: RemoteResource[];
  filesHash?: string;
  externalViewerUrl?: string;
}

export interface DownloadPlan {
  name: string;
  format: 'gltf';
  root: RemoteResource;
  resources: RemoteResource[];
  totalBytes: number;
  targetFootprint?: [number, number];
}

const ALLOWED_DOWNLOAD_HOSTS: Record<string, string[]> = {
  polyhaven: ['dl.polyhaven.org'],
  kaykit: ['raw.githubusercontent.com'],
};

/** Runtime guard against compromised API responses, credential URLs, HTTP and unapproved hosts. */
export function assertVerifiedDownloadUrl(raw: string, provider: 'polyhaven' | 'kaykit'): URL {
  const u = new URL(raw);
  if (u.protocol !== 'https:' || u.username || u.password || !ALLOWED_DOWNLOAD_HOSTS[provider].includes(u.hostname)) {
    throw new Error('Download URL failed the provider security check.');
  }
  if (provider === 'kaykit' && !/^\/KayKit-Game-Assets\/[^/]+\/[0-9a-f]{40}\//.test(u.pathname)) {
    throw new Error('KayKit downloads must use an official repository pinned to a commit.');
  }
  return u;
}

/** Only an official Sketchfab model page for the exact API UID may become a clickable link. */
export function verifiedSketchfabPageUrl(raw: unknown, uidRaw: unknown): string | undefined {
  const uid = String(uidRaw ?? '');
  if (!/^[0-9a-f]{32}$/i.test(uid)) return undefined;
  try {
    const u = new URL(String(raw ?? ''));
    const escaped = uid.toLowerCase();
    const path = u.pathname.toLowerCase().replace(/\/$/, '');
    if (u.protocol !== 'https:' || u.hostname !== 'sketchfab.com' || u.username || u.password) return undefined;
    if (path !== `/models/${escaped}` && !(path.startsWith('/3d-models/') && path.endsWith(`-${escaped}`))) return undefined;
    return u.toString();
  } catch { return undefined; }
}

export function assertVerifiedImageUrl(raw: string, provider: ProviderId): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return false;
    if (provider === 'polyhaven') return u.hostname === 'cdn.polyhaven.com';
    if (provider === 'kaykit') return u.hostname === 'raw.githubusercontent.com' && u.pathname.startsWith('/KayKit-Game-Assets/');
    if (provider === 'sketchfab') return u.hostname === 'media.sketchfab.com';
    return false;
  } catch { return false; }
}

function textCategory(text: string): { category: AssetCategory; topics: string[] } {
  const t = text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[_/]+/g, ' ');
  const topics = new Set<string>();
  const has = (...words: string[]) => words.some((word) => {
    const w = word.trim();
    if (!w) return false;
    if (/\s|-/.test(w) || word.endsWith(' ')) return t.includes(word);
    const stem = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const plural = w.endsWith('y') ? `${stem.slice(0, -1)}ies` : `${stem}(?:e)?s`;
    return new RegExp(`(^|[^a-z])(?:${stem}|${plural})(?![a-z])`, 'i').test(t);
  });
  let category: AssetCategory = 'street-decorations';
  if (has('skyscraper', 'highrise', 'high-rise')) { category = 'skyscrapers'; topics.add('skyscrapers'); }
  else if (has('apartment', 'tenement')) { category = 'apartments'; topics.add('apartments'); }
  else if (has('warehouse')) { category = 'warehouses'; topics.add('warehouses'); }
  else if (has('factory', 'industrial building')) { category = 'factories'; topics.add('factories'); }
  else if (has('school')) { category = 'schools'; topics.add('schools'); }
  else if (has('hospital', 'clinic')) { category = 'hospitals'; topics.add('hospitals'); }
  else if (has('hotel')) { category = 'hotels'; topics.add('hotels'); }
  else if (has('shop', 'store', 'commercial', 'restaurant', 'cafe', 'bar ', 'retail')) { category = 'commercial'; topics.add('commercial buildings'); }
  else if (has('house', 'cottage', 'cabin', 'villa', 'residential', 'building')) { category = 'houses'; topics.add('modern houses'); topics.add('buildings'); }
  if (has('bridge')) { category = 'bridges'; topics.add('bridges'); }
  else if (has('highway', 'motorway', 'freeway')) { category = 'highways'; topics.add('highways'); }
  else if (has('tunnel')) { category = 'tunnels'; topics.add('tunnels'); }
  else if (has('roundabout')) { category = 'roundabouts'; topics.add('roundabouts'); }
  else if (has('road', 'street', 'pavement', 'sidewalk', 'curb', 'kerb', 'highway')) { category = 'roads'; topics.add('roads'); }
  if (has('traffic light', 'traffic signal', 'signal')) { category = 'traffic-signals'; topics.add('traffic signals'); }
  else if (has('street light', 'streetlight', 'street lamp', 'lamp post', 'lamppost')) { category = 'streetlights'; topics.add('streetlights'); }
  else if (has('road sign', 'traffic sign', 'signage', ' sign')) { category = 'signs'; topics.add('road signs'); }
  if (has('parking', 'garage')) { category = 'parking'; topics.add('parking structures'); }
  if (has('bus stop', 'bus shelter')) { category = 'bus-stops'; topics.add('bus stops'); }
  if (has('metro', 'subway')) { category = 'metro-stations'; topics.add('metro stations'); }
  if (has('railway station', 'train station')) { category = 'railway-stations'; topics.add('railway stations'); }
  if (has('airport', 'terminal')) { category = 'airports'; topics.add('airports'); }
  if (has('ambulance')) { category = 'ambulances'; topics.add('ambulances'); }
  else if (has('police car', 'police vehicle')) { category = 'police-vehicles'; topics.add('police vehicles'); }
  else if (has('fire truck', 'fire engine')) { category = 'fire-vehicles'; topics.add('fire engines'); }
  else if (has('motorcycle', 'motorbike', 'scooter')) { category = 'motorcycles'; topics.add('motorcycles'); }
  else if (has('truck', 'lorry', 'van', 'pickup')) { category = 'trucks'; topics.add('trucks'); }
  else if (has('bus')) { category = 'buses'; topics.add('buses'); }
  else if (has('train', 'locomotive', 'tram', 'wagon')) { category = 'trains'; topics.add('trains'); }
  else if (has('airplane', 'aircraft', 'plane', 'helicopter')) { category = 'airplanes'; topics.add('airplanes'); }
  else if (has('ship', 'boat', 'vessel', 'canoe', 'sailboat')) { category = 'ships'; topics.add('ships'); }
  else if (has('car', 'sedan', 'vehicle', 'automobile', 'taxi')) { category = 'vehicles'; topics.add('cars'); }
  if (has('waterfall')) { category = 'waterfalls'; topics.add('waterfalls'); }
  else if (has('river', 'stream', 'canal')) { category = 'rivers'; topics.add('rivers'); }
  else if (has('lake', 'pond')) { category = 'lakes'; topics.add('lakes'); }
  else if (has('beach', 'sand dune', 'coast')) { category = 'beaches'; topics.add('beaches'); }
  else if (has('mountain', 'cliff', 'hill')) { category = 'mountains'; topics.add('mountains'); }
  else if (has('rock', 'boulder', 'stone', 'pebble')) { category = 'rocks'; topics.add('rocks'); }
  else if (has('forest', 'grove', 'woods')) { category = 'forests'; topics.add('forests'); }
  else if (has('tree', 'pine', 'oak', 'birch', 'palm', 'spruce', 'fir')) { category = 'trees'; topics.add('trees'); }
  else if (has('grass', 'lawn', 'meadow')) { category = 'grass'; topics.add('grass'); }
  else if (has('bush', 'shrub', 'plant', 'flower', 'fern', 'ivy', 'hedge', 'weed')) { category = 'plants'; topics.add('parks'); }
  if (has('bench', 'fountain', 'playground', 'park', 'planter', 'garden')) { if (category === 'street-decorations') category = 'parks'; topics.add('parks'); }
  if (has('furniture', 'chair', 'table', 'sofa', 'bench', 'bin', 'bollard', 'hydrant', 'mailbox')) topics.add('street decorations');
  if (topics.size === 0) topics.add(category.replace(/-/g, ' '));
  return { category, topics: Array.from(topics) };
}

export function classifyAssetText(name: string, tags: string[] = []): { category: AssetCategory; topics: string[] } {
  return textCategory(`${name} ${tags.join(' ')}`);
}

export function filterRemoteAssets(assets: RemoteAsset[], query: string, category: AssetCategory | 'all', group: AssetGroup | 'all' = 'all'): RemoteAsset[] {
  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return assets.filter((a) => {
    if (group !== 'all' && a.group !== group && !ASSET_GROUPS.find((g) => g.id === group)?.categories.includes(a.category) && !a.topics.includes(group)) return false;
    if (category !== 'all' && a.category !== category && !a.topics.includes(category.replace(/-/g, ' '))) return false;
    if (!tokens.length) return true;
    const hay = `${a.name} ${a.description} ${a.category} ${a.group} ${a.topics.join(' ')} ${a.tags.join(' ')} ${a.license}`.toLowerCase();
    return tokens.every((t) => hay.includes(t));
  }).sort((a, b) => {
    if (!tokens.length) {
      const rank = { buildings: 0, infrastructure: 1, vehicles: 2, environment: 3, props: 4 };
      const packRank = (x: RemoteAsset) => (x as RemoteAsset & { pack?: string }).pack?.includes('City Builder') ? -1 : 0;
      return rank[a.group] - rank[b.group] || packRank(a) - packRank(b) || a.name.localeCompare(b.name);
    }
    const an = tokens.some((t) => a.name.toLowerCase().includes(t)) ? 0 : 1;
    const bn = tokens.some((t) => b.name.toLowerCase().includes(t)) ? 0 : 1;
    return an - bn || a.name.localeCompare(b.name);
  });
}

interface PolyRecord {
  name: string; categories?: string[]; tags?: string[]; authors?: Record<string, string>;
  description?: string; category?: string; max_resolution?: [number, number]; polycount?: number;
  dimensions?: [number, number, number]; files_hash?: string; thumbnail_url?: string;
}
interface KayManifest { models: Array<Omit<RemoteAsset, 'kind' | 'group' | 'formats' | 'description' | 'tags' | 'pageUrl'> & { resources: RemoteResource[]; pack: string }> }

export class RemoteCatalog {
  private poly: RemoteAsset[] | null = null;
  private kay: RemoteAsset[] | null = null;
  private polyPending: Promise<RemoteAsset[]> | null = null;
  private kayPending: Promise<RemoteAsset[]> | null = null;

  async kaykit(): Promise<RemoteAsset[]> {
    if (this.kay) return this.kay;
    if (!this.kayPending) this.kayPending = fetch('models/kaykit-remote.json').then(async (res) => {
      if (!res.ok) throw new Error(`KayKit manifest unavailable (${res.status}).`);
      const data = await res.json() as KayManifest;
      return data.models.map((m) => ({
        ...m, provider: 'kaykit' as const, kind: 'model' as const, group: assetGroup(m.category), formats: ['gltf', 'fbx', 'obj'] as ModelFormat[],
        description: `${m.pack} — modular CC0 city asset by Kay Lousberg.`, tags: m.topics,
        pageUrl: m.sourceUrl,
      }));
    }).catch((e) => { this.kayPending = null; throw e; });
    this.kay = await this.kayPending;
    return this.kay;
  }

  async polyhaven(): Promise<RemoteAsset[]> {
    if (this.poly) return this.poly;
    if (!this.polyPending) this.polyPending = fetch('https://api.polyhaven.com/assets?t=models').then(async (res) => {
      if (!res.ok) throw new Error(`Poly Haven catalog unavailable (${res.status}).`);
      const data = await res.json() as Record<string, PolyRecord>;
      return Object.entries(data).map(([id, r]) => {
        const tags = [...(r.categories ?? []), ...(r.tags ?? [])];
        const mapped = textCategory(`${r.name} ${r.category ?? ''} ${tags.join(' ')}`);
        const authors = Object.keys(r.authors ?? {});
        const dims = r.dimensions?.every((v) => Number.isFinite(v) && v > 0)
          ? r.dimensions.map((v) => v / 1000) as [number, number, number] : undefined;
        return {
          id: `polyhaven:${id}`, provider: 'polyhaven' as const, kind: 'model' as const,
          name: r.name || id, description: r.description || 'CC0 photorealistic asset from Poly Haven.',
          category: mapped.category, group: assetGroup(mapped.category), topics: mapped.topics, tags,
          formats: ['gltf', 'fbx'] as ModelFormat[], license: 'CC0-1.0',
          attribution: `${r.name || id} — ${authors.join(', ') || 'Poly Haven authors'} / Poly Haven (CC0)`,
          sourceUrl: 'https://polyhaven.com/models', pageUrl: `https://polyhaven.com/a/${encodeURIComponent(id)}`,
          thumbnail: r.thumbnail_url && assertVerifiedImageUrl(r.thumbnail_url, 'polyhaven') ? r.thumbnail_url : undefined,
          polycount: r.polycount, dimensions: dims,
          textureResolution: r.max_resolution ? Math.max(...r.max_resolution) : undefined,
          filesHash: r.files_hash,
        } satisfies RemoteAsset;
      });
    }).catch((e) => { this.polyPending = null; throw e; });
    this.poly = await this.polyPending;
    return this.poly;
  }

  async direct(): Promise<{ assets: RemoteAsset[]; errors: string[] }> {
    const results = await Promise.allSettled([this.kaykit(), this.polyhaven()]);
    const assets = results.flatMap((r) => r.status === 'fulfilled' ? r.value : []);
    const errors = results.flatMap((r, i) => r.status === 'rejected' ? [`${i === 0 ? 'KayKit' : 'Poly Haven'}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`] : []);
    return { assets, errors };
  }

  /** Official anonymous search only. Download archives intentionally require OAuth on Sketchfab. */
  async sketchfab(query: string): Promise<RemoteAsset[]> {
    const u = new URL('https://api.sketchfab.com/v3/search');
    u.searchParams.set('type', 'models'); u.searchParams.set('downloadable', 'true'); u.searchParams.set('count', '24');
    if (query.trim()) u.searchParams.set('q', query.trim().slice(0, 120));
    const res = await fetch(u);
    if (!res.ok) throw new Error(`Sketchfab search unavailable (${res.status}).`);
    const data = await res.json() as { results?: Array<Record<string, any>> };
    return (data.results ?? []).filter((m) => m.isDownloadable && !m.isAgeRestricted).flatMap((m) => {
      const pageUrl = verifiedSketchfabPageUrl(m.viewerUrl, m.uid);
      if (!pageUrl) return [];
      const tags = (m.tags ?? []).map((t: { name: string }) => t.name);
      const mapped = textCategory(`${m.name} ${(m.categories ?? []).map((c: { name: string }) => c.name).join(' ')} ${tags.join(' ')}`);
      const images = (m.thumbnails?.images ?? []) as Array<{ url: string; width: number }>;
      const thumb = images.filter((i) => i.width >= 256).sort((a, b) => a.width - b.width)[0]?.url;
      const archive = m.archives?.gltf ?? m.archives?.glb;
      return [{
        id: `sketchfab:${String(m.uid).toLowerCase()}`, provider: 'sketchfab', kind: 'external', name: String(m.name),
        description: String(m.description ?? '').slice(0, 500), category: mapped.category, group: assetGroup(mapped.category),
        topics: mapped.topics, tags, formats: m.archives?.gltf ? ['gltf'] : m.archives?.glb ? ['glb'] : ['fbx'],
        license: m.license?.label ? `${m.license.label} — verify on model page` : 'See model license',
        attribution: `${m.name} by ${m.user?.displayName ?? m.user?.username ?? 'Sketchfab creator'}`,
        sourceUrl: ASSET_SOURCES.find((s) => s.id === 'sketchfab')!.url, pageUrl,
        thumbnail: thumb && assertVerifiedImageUrl(thumb, 'sketchfab') ? thumb : undefined,
        size: archive?.size, polycount: m.faceCount, textureResolution: archive?.textureMaxResolution,
        animations: m.animationCount, externalViewerUrl: String(m.embedUrl || m.viewerUrl),
      } satisfies RemoteAsset];
    });
  }

  /** Resolves exact file URLs from the provider immediately before every download. */
  async plan(asset: RemoteAsset, resolution: '1k' | '2k' = '1k'): Promise<DownloadPlan> {
    if (asset.kind !== 'model' || (asset.provider !== 'polyhaven' && asset.provider !== 'kaykit')) {
      throw new Error('This source does not permit anonymous direct import. Use its official page or Import ZIP.');
    }
    const targetFootprint = asset.dimensions ? [Math.max(0.05, asset.dimensions[0]), Math.max(0.05, asset.dimensions[1])] as [number, number] : undefined;
    if (asset.provider === 'kaykit') {
      if (!asset.url || !asset.resources) throw new Error('KayKit manifest entry is incomplete.');
      assertVerifiedDownloadUrl(asset.url, 'kaykit');
      for (const r of asset.resources) assertVerifiedDownloadUrl(r.url, 'kaykit');
      const name = decodeURIComponent(new URL(asset.url).pathname.split('/').pop()!);
      return { name, format: 'gltf', root: { uri: name, url: asset.url, size: Math.max(0, (asset.size ?? 0) - asset.resources.reduce((n, r) => n + r.size, 0)) }, resources: asset.resources, totalBytes: asset.size ?? 0, targetFootprint };
    }
    const id = asset.id.slice('polyhaven:'.length);
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid Poly Haven asset ID.');
    const res = await fetch(`https://api.polyhaven.com/files/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error(`Poly Haven file manifest unavailable (${res.status}).`);
    const files = await res.json() as Record<string, any>;
    const variants = files.gltf ?? {};
    const chosen = variants[resolution]?.gltf ?? variants['1k']?.gltf ?? Object.values(variants)[0] as any;
    if (!chosen?.url) throw new Error('Poly Haven does not publish a glTF variant for this model. No substitute file was downloaded.');
    assertVerifiedDownloadUrl(chosen.url, 'polyhaven');
    const resources: RemoteResource[] = Object.entries(chosen.include ?? {}).map(([uri, f]) => {
      const file = f as { url: string; size: number; md5?: string };
      assertVerifiedDownloadUrl(file.url, 'polyhaven');
      return { uri, url: file.url, size: file.size, ...(file.md5 ? { md5: file.md5 } : {}) };
    });
    const totalBytes = Number(chosen.size) + resources.reduce((n, r) => n + r.size, 0);
    return {
      name: `${id}.gltf`, format: 'gltf',
      root: { uri: `${id}.gltf`, url: chosen.url, size: Number(chosen.size), ...(chosen.md5 ? { md5: chosen.md5 } : {}) },
      resources, totalBytes, targetFootprint,
    };
  }
}

export const VERIFIED_PACKS: RemoteAsset[] = [
  {
    id: 'kenney:city-kit-roads', provider: 'kenney', kind: 'pack', name: 'City Kit — Roads',
    description: '90 modular CC0 road assets. Download the free archive from Kenney, then import its ZIP here.',
    category: 'roads', group: 'infrastructure', topics: ['roads', 'highways', 'bridges', 'road signs', 'parking structures'],
    tags: ['roads', 'city kit', 'modular'], formats: ['glb', 'gltf', 'fbx', 'obj'], license: 'CC0-1.0',
    attribution: 'City Kit Roads by Kenney (kenney.nl) — CC0', sourceUrl: 'https://kenney.nl/assets',
    pageUrl: 'https://kenney.nl/assets/city-kit-roads',
  },
  {
    id: 'quaternius:downtown-city-megakit', provider: 'quaternius', kind: 'pack', name: 'Downtown City MegaKit — Free Standard',
    description: '315 modular textured city models in the free CC0 Standard edition (glTF/FBX/Blend). Source/Patron edition is excluded.',
    category: 'skyscrapers', group: 'buildings', topics: ['modern houses', 'apartments', 'skyscrapers', 'commercial buildings', 'roads', 'vehicles'],
    tags: ['downtown', 'city', 'megakit', 'modular'], formats: ['gltf', 'fbx'], license: 'CC0-1.0',
    attribution: 'Downtown City MegaKit by Quaternius — free Standard CC0', sourceUrl: 'https://quaternius.com/',
    pageUrl: 'https://quaternius.com/packs/downtowncitymegakit.html',
  },
];

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return 'size checked at download';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
