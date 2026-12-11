import { fnv1aString } from '../sim/core/hash';
import type { GraphicsPreset } from '../sim/core/types';
import { GameWorld } from '../sim/world/world';
import type { RealismSettings } from '../realism/settings';

export const SAVE_MAGIC = 'CBPSAVE';
export const SAVE_SCHEMA_VERSION = 1;
export const MAX_SAVE_BYTES = 64 * 1024 * 1024;

export type SaveSlotId = 'slot-1' | 'slot-2' | 'slot-3' | 'quick' | 'auto-1' | 'auto-2';
export const MANUAL_SLOTS: SaveSlotId[] = ['slot-1', 'slot-2', 'slot-3'];
export const AUTO_SLOTS: SaveSlotId[] = ['auto-1', 'auto-2'];

export interface SaveMetadata {
  cityName: string;
  mapId: string;
  mode: string;
  challenge: string;
  population: number;
  balanceCents: number;
  tick: number;
  day: number;
  month: number;
  year: number;
  buildings: number;
  roads: number;
  playSeconds: number;
}

export interface SaveEnvelope {
  magic: typeof SAVE_MAGIC;
  schemaVersion: number;
  slotId: SaveSlotId | 'import';
  savedAt: string;
  savedAtMs: number;
  appVersion: string;
  checksum: string;
  checksumAlgo: 'fnv1aString' | 'sha256';
  meta: SaveMetadata;
  payload: string; // JSON world snapshot
}

export interface SaveSlotSummary {
  slotId: SaveSlotId;
  occupied: boolean;
  corrupted?: boolean;
  recoveredFrom?: 'tmp' | 'bak';
  savedAt?: string;
  savedAtMs?: number;
  meta?: SaveMetadata;
  error?: string;
}

export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
  keys(prefix?: string): Promise<string[]>;
}

export class MemoryStore implements KeyValueStore {
  readonly map = new Map<string, string>();
  failNextSet = false;
  async get(key: string): Promise<string | null> {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  async set(key: string, value: string): Promise<void> {
    if (this.failNextSet) { this.failNextSet = false; throw new Error('Simulated storage write failure'); }
    this.map.set(key, value);
  }
  async remove(key: string): Promise<void> {
    this.map.delete(key);
  }
  async keys(prefix = ''): Promise<string[]> {
    return Array.from(this.map.keys()).filter((k) => k.startsWith(prefix)).sort();
  }
}

/** Two-layer browser store: IndexedDB primary + localStorage backup/recovery when IDB is blocked. */
export class BrowserStore implements KeyValueStore {
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private readonly lsPrefix = 'cbp.v1.';
  private readonly lsFallback = new MemoryStore();

  constructor(private readonly dbName = 'city-builder-pro', private readonly objectStore = 'kv') {}

  private canLocalStorage(): Storage | null {
    try {
      if (typeof localStorage === 'undefined') return null;
      const probe = this.lsPrefix + '__probe__';
      localStorage.setItem(probe, '1');
      localStorage.removeItem(probe);
      return localStorage;
    } catch {
      return null;
    }
  }

  private db(): Promise<IDBDatabase | null> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') return resolve(null);
      try {
        const req = indexedDB.open(this.dbName, 1);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains(this.objectStore)) d.createObjectStore(this.objectStore);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
        setTimeout(() => resolve(null), 2500);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  async get(key: string): Promise<string | null> {
    const d = await this.db();
    if (d) {
      try {
        const v = await new Promise<string | null>((resolve, reject) => {
          const tx = d.transaction(this.objectStore, 'readonly');
          const rq = tx.objectStore(this.objectStore).get(key);
          rq.onsuccess = () => resolve((rq.result as string | undefined) ?? null);
          rq.onerror = () => reject(rq.error);
        });
        if (v !== null) return v;
      } catch { /* fall through to localStorage */ }
    }
    const ls = this.canLocalStorage();
    if (ls) {
      try { return ls.getItem(this.lsPrefix + key); } catch { /* ignore */ }
    }
    return this.lsFallback.get(key);
  }

  async set(key: string, value: string): Promise<void> {
    let wrote = false;
    let lastErr: unknown = null;
    const d = await this.db();
    if (d) {
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = d.transaction(this.objectStore, 'readwrite');
          tx.objectStore(this.objectStore).put(value, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
        });
        wrote = true;
      } catch (e) { lastErr = e; }
    }
    const ls = this.canLocalStorage();
    if (ls) {
      try {
        ls.setItem(this.lsPrefix + key, value);
        wrote = true;
      } catch (e) { lastErr = e; }
    }
    if (!wrote) {
      if (lastErr && !(typeof indexedDB === 'undefined' && !ls)) throw lastErr;
      this.lsFallback.set(key, value);
    }
  }

  async remove(key: string): Promise<void> {
    const d = await this.db();
    if (d) {
      try {
        await new Promise<void>((resolve) => {
          const tx = d.transaction(this.objectStore, 'readwrite');
          tx.objectStore(this.objectStore).delete(key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        });
      } catch { /* ignore */ }
    }
    const ls = this.canLocalStorage();
    if (ls) { try { ls.removeItem(this.lsPrefix + key); } catch { /* ignore */ } }
    this.lsFallback.remove(key);
  }

  async keys(prefix = ''): Promise<string[]> {
    const out = new Set<string>();
    const d = await this.db();
    if (d) {
      try {
        const all = await new Promise<string[]>((resolve) => {
          const tx = d.transaction(this.objectStore, 'readonly');
          const rq = tx.objectStore(this.objectStore).getAllKeys();
          rq.onsuccess = () => resolve((rq.result as IDBValidKey[]).map(String));
          rq.onerror = () => resolve([]);
        });
        for (const k of all) if (k.startsWith(prefix)) out.add(k);
      } catch { /* ignore */ }
    }
    const ls = this.canLocalStorage();
    if (ls) {
      try {
        for (let i = 0; i < ls.length; i++) {
          const k = ls.key(i);
          if (k && k.startsWith(this.lsPrefix + prefix)) out.add(k.slice(this.lsPrefix.length));
        }
      } catch { /* ignore */ }
    }
    for (const k of await this.lsFallback.keys(prefix)) out.add(k);
    return Array.from(out).sort();
  }
}

function bytesToHex(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

export async function computeChecksum(text: string): Promise<{ algo: 'sha256' | 'fnv1aString'; hex: string }> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle && typeof TextEncoder !== 'undefined') {
    try {
      const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
      return { algo: 'sha256', hex: bytesToHex(digest) };
    } catch { /* non-secure WebView context: fall back to FNV */ }
  }
  return { algo: 'fnv1aString', hex: fnv1aString(text) };
}

export function verifyEnvelopeShape(raw: any): raw is SaveEnvelope {
  return !!raw && typeof raw === 'object' && raw.magic === SAVE_MAGIC && typeof raw.payload === 'string' && typeof raw.checksum === 'string' && !!raw.meta;
}

export async function buildEnvelope(
  slotId: SaveSlotId | 'import',
  world: GameWorld,
  playSeconds: number,
  nowMs = Date.now(),
): Promise<SaveEnvelope> {
  const snapshot = world.createSnapshot();
  const payload = JSON.stringify(snapshot);
  if (payload.length > MAX_SAVE_BYTES) throw new Error('Save exceeds 64 MB safety limit.');
  const { algo, hex } = await computeChecksum(payload);
  return {
    magic: SAVE_MAGIC,
    schemaVersion: SAVE_SCHEMA_VERSION,
    slotId,
    savedAt: new Date(nowMs).toISOString(),
    savedAtMs: nowMs,
    appVersion: '0.1.0',
    checksum: hex,
    checksumAlgo: algo,
    meta: {
      cityName: world.config.cityName,
      mapId: world.config.mapId,
      mode: world.config.mode,
      challenge: world.config.challenge,
      population: world.population.totals.citizens,
      balanceCents: world.economy.balanceCents,
      tick: world.tick,
      day: world.weather.day,
      month: world.weather.month,
      year: world.weather.year,
      buildings: world.buildings.buildings.size,
      roads: world.roads.edges.size,
      playSeconds: Math.round(playSeconds),
    },
    payload,
  };
}

export async function parseAndVerifyEnvelope(text: string): Promise<SaveEnvelope> {
  if (text.length > MAX_SAVE_BYTES * 1.4) throw new Error('Save file is too large.');
  let raw: any;
  try { raw = JSON.parse(text); } catch { throw new Error('Save data is not valid JSON.'); }
  raw = migrateEnvelope(raw);
  if (!verifyEnvelopeShape(raw)) throw new Error('Unrecognized save format.');
  if (raw.schemaVersion > SAVE_SCHEMA_VERSION) throw new Error(`Save requires newer schema v${raw.schemaVersion}.`);
  const { hex } = await computeChecksum(raw.payload);
  if (hex !== raw.checksum && fnv1aString(raw.payload) !== raw.checksum) {
    throw new Error('Save checksum mismatch (data damaged or truncated).');
  }
  const snap = JSON.parse(raw.payload);
  if (!snap || snap.format !== 'cbp-world' || !snap.config || !Number.isFinite(snap.tick)) {
    throw new Error('Save world payload failed structural validation.');
  }
  return raw;
}

/** Migration chain for older/unwrapped prototypes. */
export function migrateEnvelope(raw: any): any {
  if (raw && raw.magic === SAVE_MAGIC && raw.schemaVersion === SAVE_SCHEMA_VERSION) return raw;
  if (raw && raw.magic === SAVE_MAGIC && raw.schemaVersion === 0) {
    return { ...raw, schemaVersion: SAVE_SCHEMA_VERSION, checksumAlgo: raw.checksumAlgo ?? 'fnv1aString', appVersion: raw.appVersion ?? '0.0.x' };
  }
  // Legacy v0 prototype: { world: {...cbp-world}, meta: {...} } without checksum -> wrap with computed FNV.
  if (raw && raw.world && raw.world.format === 'cbp-world') {
    const payload = JSON.stringify(raw.world);
    return {
      magic: SAVE_MAGIC,
      schemaVersion: SAVE_SCHEMA_VERSION,
      slotId: 'import',
      savedAt: raw.meta?.savedAt ?? new Date(0).toISOString(),
      savedAtMs: raw.meta?.savedAtMs ?? 0,
      appVersion: 'legacy-v0',
      checksum: fnv1aString(payload),
      checksumAlgo: 'fnv1aString',
      meta: raw.meta ?? {},
      payload,
    };
  }
  return raw;
}

function worldFromEnvelope(env: SaveEnvelope): GameWorld {
  const snap = JSON.parse(env.payload);
  const w = new GameWorld({ ...snap.config, seed: snap.config.seed ?? 1 });
  w.restoreSnapshot(snap);
  return w;
}

export class SaveManager {
  constructor(readonly store: KeyValueStore = new BrowserStore()) {}

  private key(slot: SaveSlotId, suffix = ''): string {
    return `save:${slot}${suffix}`;
  }

  /** Two-phase commit: tmp + readback verification -> rotate current to .bak -> promote -> clear tmp. */
  async save(slot: SaveSlotId, world: GameWorld, playSeconds = 0): Promise<SaveSlotSummary> {
    const env = await buildEnvelope(slot, world, playSeconds);
    const text = JSON.stringify(env);
    const kTmp = this.key(slot, ':tmp');
    const kCur = this.key(slot);
    const kBak = this.key(slot, ':bak');

    await this.store.set(kTmp, text);
    const readback = await this.store.get(kTmp);
    if (readback !== text) throw new Error('Save verification failed after temporary write.');
    await parseAndVerifyEnvelope(readback);

    const prev = await this.store.get(kCur);
    if (prev) {
      // Keep last known-good previous save; if prev was corrupt, don't overwrite a good backup with it.
      try {
        await parseAndVerifyEnvelope(prev);
        await this.store.set(kBak, prev);
      } catch { /* previous primary was corrupt; retain existing backup */ }
    }
    await this.store.set(kCur, text);
    const verifyMain = await this.store.get(kCur);
    if (verifyMain !== text) throw new Error('Primary save verification failed.');
    await this.store.remove(kTmp);
    return {
      slotId: slot,
      occupied: true,
      savedAt: env.savedAt,
      savedAtMs: env.savedAtMs,
      meta: env.meta,
    };
  }

  private async readCandidate(key: string): Promise<{ env: SaveEnvelope } | { error: string } | null> {
    const raw = await this.store.get(key);
    if (!raw) return null;
    try {
      return { env: await parseAndVerifyEnvelope(raw) };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }

  async load(slot: SaveSlotId): Promise<{ world: GameWorld; summary: SaveSlotSummary }> {
    const main = await this.readCandidate(this.key(slot));
    if (main && 'env' in main) {
      return {
        world: worldFromEnvelope(main.env),
        summary: { slotId: slot, occupied: true, savedAt: main.env.savedAt, savedAtMs: main.env.savedAtMs, meta: main.env.meta },
      };
    }
    const tmp = await this.readCandidate(this.key(slot, ':tmp'));
    if (tmp && 'env' in tmp) {
      // Interrupted between tmp write & promotion: promote verified tmp now.
      await this.store.set(this.key(slot), JSON.stringify(tmp.env));
      await this.store.remove(this.key(slot, ':tmp'));
      return {
        world: worldFromEnvelope(tmp.env),
        summary: { slotId: slot, occupied: true, recoveredFrom: 'tmp', savedAt: tmp.env.savedAt, savedAtMs: tmp.env.savedAtMs, meta: tmp.env.meta },
      };
    }
    const bak = await this.readCandidate(this.key(slot, ':bak'));
    if (bak && 'env' in bak) {
      return {
        world: worldFromEnvelope(bak.env),
        summary: { slotId: slot, occupied: true, recoveredFrom: 'bak', savedAt: bak.env.savedAt, savedAtMs: bak.env.savedAtMs, meta: bak.env.meta },
      };
    }
    const reason = (main && 'error' in main && main.error) || (tmp && 'error' in tmp && tmp.error) || 'Slot is empty.';
    throw new Error(reason);
  }

  async inspect(slot: SaveSlotId): Promise<SaveSlotSummary> {
    const main = await this.readCandidate(this.key(slot));
    if (main && 'env' in main) return { slotId: slot, occupied: true, savedAt: main.env.savedAt, savedAtMs: main.env.savedAtMs, meta: main.env.meta };
    const tmp = await this.readCandidate(this.key(slot, ':tmp'));
    if (tmp && 'env' in tmp) return { slotId: slot, occupied: true, recoveredFrom: 'tmp', savedAt: tmp.env.savedAt, savedAtMs: tmp.env.savedAtMs, meta: tmp.env.meta };
    const bak = await this.readCandidate(this.key(slot, ':bak'));
    if (bak && 'env' in bak) return { slotId: slot, occupied: true, recoveredFrom: 'bak', savedAt: bak.env.savedAt, savedAtMs: bak.env.savedAtMs, meta: bak.env.meta };
    const corrupt = !!main || !!tmp || !!bak;
    const error = (main && 'error' in main && main.error) || undefined;
    return { slotId: slot, occupied: false, corrupted: corrupt, error };
  }

  async listSlots(): Promise<SaveSlotSummary[]> {
    const ids: SaveSlotId[] = [...MANUAL_SLOTS, 'quick', ...AUTO_SLOTS];
    const out: SaveSlotSummary[] = [];
    for (const id of ids) out.push(await this.inspect(id));
    return out;
  }

  async delete(slot: SaveSlotId): Promise<void> {
    await this.store.remove(this.key(slot));
    await this.store.remove(this.key(slot, ':tmp'));
    await this.store.remove(this.key(slot, ':bak'));
  }

  async exportText(world: GameWorld, playSeconds = 0): Promise<string> {
    const env = await buildEnvelope('import', world, playSeconds);
    const json = JSON.stringify(env);
    if (typeof CompressionStream !== 'undefined' && typeof TextEncoder !== 'undefined') {
      try {
        const cs = new CompressionStream('gzip');
        const stream = new Blob([json]).stream().pipeThrough(cs);
        const buf = await new Response(stream).arrayBuffer();
        return 'CBPG1:' + toBase64(new Uint8Array(buf));
      } catch { /* raw fallback */ }
    }
    return 'CBPS1:' + toBase64(new TextEncoder().encode(json));
  }

  async importText(data: string): Promise<{ world: GameWorld; summary: SaveSlotSummary }> {
    const trimmed = data.trim();
    if (!trimmed) throw new Error('The selected save file is empty. Choose an exported .cbpsave file.');
    let json: string;
    if (trimmed.startsWith('CBPG1:')) {
      if (typeof DecompressionStream === 'undefined') throw new Error('This browser cannot decompress gzip saves; use an uncompressed CBPS1 export.');
      const bytes = fromBase64(trimmed.slice(6));
      try {
        const ds = new DecompressionStream('gzip');
        const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(ds);
        json = await new Response(stream).text();
      } catch {
        // Chromium surfaces corrupt gzip streams as an opaque "TypeError: Failed to fetch".
        throw new Error('Import rejected: the file is truncated or corrupted (invalid gzip data). Re-export the original .cbpsave and try again.');
      }
    } else if (trimmed.startsWith('CBPS1:')) {
      try {
        json = new TextDecoder('utf-8', { fatal: true }).decode(fromBase64(trimmed.slice(6)));
      } catch {
        throw new Error('Import rejected: the file is truncated or corrupted (invalid save encoding).');
      }
    } else {
      json = trimmed;
    }
    const env = await parseAndVerifyEnvelope(json);
    return {
      world: worldFromEnvelope(env),
      summary: { slotId: 'quick', occupied: true, savedAt: env.savedAt, savedAtMs: env.savedAtMs, meta: env.meta },
    };
  }

  async getMostRecent(): Promise<SaveSlotSummary | null> {
    const all = (await this.listSlots()).filter((s) => s.occupied && s.savedAtMs);
    all.sort((a, b) => (b.savedAtMs ?? 0) - (a.savedAtMs ?? 0));
    return all[0] ?? null;
  }
}

export interface UiSettings {
  preset: GraphicsPreset | 'auto';
  autoQuality: boolean;
  autosaveSeconds: 0 | 60 | 120 | 300;
  edgeScroll: boolean;
  invertZoom: boolean;
  cameraPanSpeed: number;
  showHints: boolean;
  lastSlot: SaveSlotId;
  /** PBR / photorealistic rendering options; undefined auto-selects a tier for the GPU. */
  realism?: RealismSettings;
}

export const DEFAULT_SETTINGS: UiSettings = {
  preset: 'auto',
  autoQuality: true,
  autosaveSeconds: 120,
  edgeScroll: false,
  invertZoom: false,
  cameraPanSpeed: 1,
  showHints: true,
  lastSlot: 'slot-1',
};

export async function loadSettings(store: KeyValueStore): Promise<UiSettings> {
  try {
    const raw = await store.get('settings:ui');
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(store: KeyValueStore, s: UiSettings): Promise<void> {
  await store.set('settings:ui', JSON.stringify(s));
}

export class AutosaveController {
  private acc = 0;
  private nextAuto: 'auto-1' | 'auto-2' = 'auto-1';
  private busy = false;
  private lastSavedWorldVersion = -1;
  private lastSavedTick = -1;
  playSeconds = 0;
  lastError: string | null = null;
  lastSavedAtMs = 0;

  constructor(
    readonly saves: SaveManager,
    public intervalSeconds: 0 | 60 | 120 | 300 = 120,
    readonly onStatus?: (msg: string, kind: 'info' | 'success' | 'warning') => void,
  ) {}

  /** Call once per rendered frame with real dt (not sim speed scaled). */
  update(world: GameWorld | null, dtSeconds: number, modalOpen: boolean): void {
    if (!world) return;
    if (world.speedIndex > 0 && !modalOpen) this.playSeconds += dtSeconds;
    if (this.intervalSeconds <= 0 || this.busy || modalOpen || world.speedIndex === 0) return;
    this.acc += dtSeconds;
    if (this.acc < this.intervalSeconds) return;
    this.acc = 0;
    if (world.version === this.lastSavedWorldVersion && world.tick - this.lastSavedTick < 1200) return;
    void this.saveNow(world);
  }

  async saveNow(world: GameWorld, slot?: 'auto-1' | 'auto-2'): Promise<boolean> {
    if (this.busy) return false;
    this.busy = true;
    const prevSpeed = world.speedIndex;
    world.speedIndex = 0; // freeze simulation while snapshotting & writing
    try {
      const target = slot ?? this.nextAuto;
      const res = await this.saves.save(target, world, this.playSeconds);
      if (!slot) this.nextAuto = target === 'auto-1' ? 'auto-2' : 'auto-1';
      this.lastSavedWorldVersion = world.version;
      this.lastSavedTick = world.tick;
      this.lastSavedAtMs = res.savedAtMs ?? Date.now();
      this.lastError = null;
      this.onStatus?.(`${target.startsWith('auto') ? 'Autosaved' : 'Saved'} · ${new Date(this.lastSavedAtMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`, 'success');
      world.events.push({ tick: world.tick, type: 'save', severity: 'info', title: target.startsWith('auto') ? 'Autosave complete' : 'City saved', detail: `${target} verified and committed.` });
      return true;
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      this.onStatus?.(`Save failed: ${this.lastError}`, 'warning');
      return false;
    } finally {
      world.speedIndex = prevSpeed;
      this.busy = false;
    }
  }

  restorePlaySeconds(sec: number): void {
    this.playSeconds = Math.max(0, sec || 0);
  }
}

function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(b64: string): Uint8Array {
  // Node's Buffer silently skips invalid base64 bytes while browser atob() throws;
  // validate explicitly so corrupted imports fail identically on both platforms.
  const clean = b64.replace(/\s+/g, '');
  if (clean.length === 0 || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || /=/.test(clean.slice(0, -2))) {
    throw new Error('Import rejected: the file is not a valid CITY BUILDER PRO save (bad base64 payload).');
  }
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(clean, 'base64'));
  const s = atob(clean);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
