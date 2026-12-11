import { esc, icon } from './icons';
import { GEO_PRESETS, type BackdropStatus, type EnvironmentConfig, type GeoSelection } from '../tiles/environmentConfig';

export interface EnvironmentBridge {
  getConfig(): EnvironmentConfig;
  getStatus(): BackdropStatus;
  hasStoredKey(): boolean;
  enableGoogle(geo: GeoSelection, apiKey: string, rememberTab: boolean): Promise<void>;
  enableOgc(url: string, geo: GeoSelection): Promise<void>;
  disable(): void;
  recenter(): void;
  retry(): void;
  clearKey(): void;
}

export function environmentStatusHtml(st: BackdropStatus, cfg: EnvironmentConfig): string {
  const badge = st.state === 'ready' ? 'ok' : st.state === 'error' ? 'err' : st.state === 'offline' ? 'warn' : 'info';
  return `
    <div class="env-status-row"><span class="env-badge ${badge}">${!st.online ? 'Offline' : st.state === 'off' ? '3D Earth Backdrop' : cfg.provider === 'google' ? 'Google Map Tiles API' : 'OGC 3D Tiles'}</span>
      <span class="env-state">${esc(st.state.toUpperCase())}</span></div>
    <p class="env-msg">${esc(st.message)}</p>
    <div class="env-progress"><i style="width:${Math.round(st.progress01 * 100)}%"></i></div>
    <div class="env-metrics"><span>Visible tiles <strong>${st.visibleTiles}</strong></span><span>Loaded meshes <strong>${st.loadedModels}</strong></span><span>Queued <strong>${st.pendingDownloads}</strong></span><span>Session RAM <strong>${st.cachedBytesEstimateMB} MB</strong></span></div>
    ${st.attributions.length ? `<p class="env-credits">Live credits: ${st.attributions.filter((a) => a.type === 'string').map((a) => esc(a.value)).join(' · ') || 'Google'}</p>` : ''}`;
}

export function environmentBody(cfg: EnvironmentConfig, st: BackdropStatus, hasKey: boolean, tab: 'google' | 'ogc'): string {
  const g = cfg.geo;
  return `
    <div class="env-banner">${icon('map', 18)}<div><strong>Photorealistic 3D Earth — read-only backdrop</strong>
      <p>Streams real cities, skyscrapers, terrain, mountains, coastlines, bridges and neighborhoods around a geographic area you choose. It is <strong>never editable</strong>: place original/CC0 buildings with <em>Asset Studio</em> on top. Procedural terrain stays as the offline &amp; beyond-region fallback.</p></div></div>
    <div class="seg-tabs">
      <button class="seg ${tab === 'google' ? 'active' : ''}" data-dlg="env-tab:google">Google Photorealistic 3D Tiles</button>
      <button class="seg ${tab === 'ogc' ? 'active' : ''}" data-dlg="env-tab:ogc">Custom OGC 3D Tiles</button>
    </div>
    ${tab === 'google' ? `
      <div class="field"><span class="field-label">Google Maps Platform API key (BYOK)</span>
        <input id="env-key" type="password" autocomplete="off" spellcheck="false" placeholder="${hasKey ? '••••••••  (tab session key stored)' : 'AIza… your own key with Map Tiles API enabled'}" />
        <label class="check-row"><input id="env-remember" type="checkbox" /> Remember for this browser tab only (sessionStorage)</label>
        <div class="hint-text">Requires a Google Cloud project with billing + <strong>Map Tiles API</strong> enabled. Keys are held in memory (or tab sessionStorage if opted in), never written to city saves, localStorage, or logs. Streaming uses the official session-based Map Tiles API; tiles are memory-only and discarded on disable — no persistent tile cache.</div>
      </div>` : `
      <div class="field"><span class="field-label">OGC 3D Tiles 1.0 / 1.1 tileset.json URL</span>
        <input id="env-url" type="url" spellcheck="false" placeholder="https://example.com/tileset.json or /dev-fixtures/ogc-tiles/tileset.json" value="${esc(cfg.customUrl ?? '')}" />
        <div class="hint-text">For self-hosted/licensed 3D Tiles or the bundled local verification fixture. Do not put secret tokens in URLs.</div>
      </div>`}
    <div class="env-grid">
      <label class="field">Area preset
        <select id="env-preset"><option value="">Custom coordinates…</option>${GEO_PRESETS.map((p) => `<option value="${p.lat},${p.lon}" ${Math.abs(p.lat - g.latDeg) < 1e-4 && Math.abs(p.lon - g.lonDeg) < 1e-4 ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select>
      </label>
      <label class="field">Latitude<input id="env-lat" type="number" min="-85" max="85" step="0.0001" value="${g.latDeg}" /></label>
      <label class="field">Longitude<input id="env-lon" type="number" min="-180" max="180" step="0.0001" value="${g.lonDeg}" /></label>
      <label class="field">Area radius
        <select id="env-radius">${[0.5, 1, 2, 5, 10, 25].map((r) => `<option value="${r}" ${g.radiusKm === r ? 'selected' : ''}>${r} km${r <= 1 ? ' (city scale)' : r >= 10 ? ' (regional — heavy)' : ''}</option>`).join('')}</select>
      </label>
      <label class="field">Streaming LOD quality
        <select id="env-quality"><option value="performance" ${g.quality === 'performance' ? 'selected' : ''}>Performance (SSE 24)</option><option value="balanced" ${g.quality === 'balanced' ? 'selected' : ''}>Balanced (SSE 12)</option><option value="high" ${g.quality === 'high' ? 'selected' : ''}>High detail (SSE 6)</option></select>
      </label>
    </div>
    <div id="env-status" class="env-status">${environmentStatusHtml(st, cfg)}</div>
    <div class="env-legal"><strong>Attribution &amp; terms:</strong> Google and data-provider credits appear on-screen whenever tiles are visible — do not hide them. Photorealistic 3D Tiles availability varies by region and is subject to the Google Maps Platform Terms of Service. Geometry may not be extracted, edited, or persisted.</div>`;
}
