import { MAP_CELLS, MAP_CHUNKS, CELL_SIZE, ZONE } from '../sim/core/types';
import { ZONE_DEFS } from '../sim/config/catalog';
import { cellIndex, effectiveWaterSurfaceAt } from '../sim/world/terrain';
import type { GameWorld } from '../sim/world/world';
import type { CityRenderer } from '../render/cityRenderer';

const SIZE = 288; // 1 px per 4m terrain cell

export class Minimap {
  readonly canvas = document.createElement('canvas');
  private base = document.createElement('canvas');
  private baseCtx: CanvasRenderingContext2D;
  private ctx: CanvasRenderingContext2D;
  private lastBaseVersion = -1;
  private lastZoneVersion = -1;
  private lastOverlay = '';
  private lastDraw = 0;
  private dragging = false;

  constructor(
    private getWorld: () => GameWorld,
    private renderer: CityRenderer,
    onNavigate?: () => void,
  ) {
    this.canvas.width = SIZE;
    this.canvas.height = SIZE;
    this.canvas.className = 'minimap-canvas';
    this.canvas.setAttribute('aria-label', 'City minimap — drag to move camera');
    this.base.width = SIZE;
    this.base.height = SIZE;
    this.baseCtx = this.base.getContext('2d')!;
    this.ctx = this.canvas.getContext('2d')!;

    const move = (e: PointerEvent) => {
      if (!this.dragging && e.type !== 'pointerdown') return;
      const r = this.canvas.getBoundingClientRect();
      const u = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
      const v = Math.max(0, Math.min(1, (e.clientY - r.top) / Math.max(1, r.height)));
      const x = (u - 0.5) * MAP_CELLS * CELL_SIZE;
      const z = (v - 0.5) * MAP_CELLS * CELL_SIZE;
      this.renderer.focusOn(x, z);
      onNavigate?.();
      e.preventDefault();
      e.stopPropagation();
    };
    this.canvas.addEventListener('pointerdown', (e) => {
      this.dragging = true;
      try { this.canvas.setPointerCapture(e.pointerId); } catch { /* noop */ }
      move(e);
    });
    this.canvas.addEventListener('pointermove', move);
    const end = (e: PointerEvent) => {
      this.dragging = false;
      try { this.canvas.releasePointerCapture(e.pointerId); } catch { /* noop */ }
    };
    this.canvas.addEventListener('pointerup', end);
    this.canvas.addEventListener('pointercancel', end);
  }

  invalidate(): void {
    this.lastBaseVersion = -1;
    this.lastZoneVersion = -1;
  }

  draw(nowMs: number, force = false): void {
    if (!force && nowMs - this.lastDraw < 400) return;
    this.lastDraw = nowMs;
    const w = this.getWorld();
    const t = w.terrain;

    if (t.version !== this.lastBaseVersion || w.zones.version !== this.lastZoneVersion || w.activeOverlay !== this.lastOverlay) {
      this.rebuildBase(w);
      this.lastBaseVersion = t.version;
      this.lastZoneVersion = w.zones.version;
      this.lastOverlay = w.activeOverlay;
    }

    const ctx = this.ctx;
    ctx.clearRect(0, 0, SIZE, SIZE);
    ctx.drawImage(this.base, 0, 0);

    // Buildings as category dots.
    for (const b of w.buildings.buildings.values()) {
      const px = this.toPx(b.x), pz = this.toPx(b.z);
      if (b.fire > 5) ctx.fillStyle = '#ff5533';
      else if (b.status === 'constructing') ctx.fillStyle = '#d9c79a';
      else if (b.growable) ctx.fillStyle = 'rgba(235,240,245,0.78)';
      else ctx.fillStyle = '#ffd166';
      const s = b.growable ? 1.6 : 2.6;
      ctx.fillRect(px - s / 2, pz - s / 2, s, s);
    }

    // Roads on top.
    for (const e of w.roads.edges.values()) {
      ctx.strokeStyle = e.roadClass === 'highway' || e.roadClass === 'ramp' ? '#f0b35a' : e.roadClass === 'ped_path' ? '#d8d0bc' : '#e6ebf0';
      ctx.lineWidth = e.roadClass === 'six_lane' || e.roadClass === 'highway' || e.roadClass === 'tram_avenue' ? 1.8 : 1.1;
      ctx.beginPath();
      for (let i = 0; i < e.points.length; i++) {
        const p = e.points[i];
        const px = this.toPx(p.x), pz = this.toPx(p.z);
        if (i === 0) ctx.moveTo(px, pz); else ctx.lineTo(px, pz);
      }
      ctx.stroke();
    }

    // Active disasters.
    for (const d of w.disasters.active) {
      ctx.strokeStyle = d.kind === 'flood' ? '#38bdf8' : '#ff4d4f';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(this.toPx(d.x), this.toPx(d.z), Math.max(3, (d.radius / CELL_SIZE)), 0, Math.PI * 2);
      ctx.stroke();
    }

    // Camera ground frustum quad.
    const cam = this.renderer.camera;
    const tgt = this.renderer.target;
    const corners: Array<[number, number]> = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    corners.forEach(([nx, ny], i) => {
      const v = { x: ((nx + 1) / 2) * this.renderer.canvas.clientWidth, y: ((1 - ny) / 2) * this.renderer.canvas.clientHeight };
      const hit = this.renderer.screenToGroundLocal(v.x, v.y, w);
      const px = this.toPx(hit ? Math.max(-576, Math.min(576, hit.x)) : tgt.x);
      const pz = this.toPx(hit ? Math.max(-576, Math.min(576, hit.z)) : tgt.z);
      if (i === 0) ctx.moveTo(px, pz); else ctx.lineTo(px, pz);
    });
    ctx.closePath();
    ctx.stroke();
    void cam;

    // North indicator.
    ctx.fillStyle = 'rgba(10,16,24,0.7)';
    ctx.fillRect(SIZE - 22, 4, 18, 18);
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 10px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('N', SIZE - 13, 16);
  }

  private rebuildBase(w: GameWorld): void {
    const t = w.terrain;
    const img = this.baseCtx.createImageData(SIZE, SIZE);
    const data = img.data;
    const showZones = w.activeOverlay === 'zoning';
    for (let z = 0; z < SIZE; z++) {
      for (let x = 0; x < SIZE; x++) {
        const ci = cellIndex(x, z);
        const h = t.height[ci];
        const ws = effectiveWaterSurfaceAt(t, ci);
        let r: number, g: number, b: number;
        if (ws > h) {
          const d = Math.min(1, (ws - h) / 10);
          r = 55 - d * 25; g = 135 - d * 50; b = 175 - d * 40;
        } else {
          const surf = t.surface[ci];
          if (surf === 1) { r = 135; g = 110; b = 82; }
          else if (surf === 2) { r = 132; g = 134; b = 132; }
          else if (surf === 3) { r = 205; g = 190; b = 145; }
          else {
            const k = Math.max(-12, Math.min(20, h * 0.5));
            r = 96 + k; g = 136 + k; b = 78 + k * 0.6;
          }
        }
        if (w.weather.snowCover01 > 0.2) {
          const s = w.weather.snowCover01 * 0.7;
          r += (225 - r) * s; g += (234 - g) * s; b += (240 - b) * s;
        }
        if (showZones) {
          const zt = w.zones.zone[ci];
          if (zt !== ZONE.NONE) {
            const hex = ZONE_DEFS[zt]?.color ?? '#ffffff';
            const c = parseInt(hex.slice(1), 16);
            r = r * 0.35 + ((c >> 16) & 255) * 0.65;
            g = g * 0.35 + ((c >> 8) & 255) * 0.65;
            b = b * 0.35 + (c & 255) * 0.65;
          }
        }
        const ch = Math.floor(z / 32) * MAP_CHUNKS + Math.floor(x / 32);
        if (!t.unlocked[ch]) { r *= 0.55; g *= 0.58; b *= 0.65; }
        const i = (z * SIZE + x) * 4;
        data[i] = r; data[i + 1] = g; data[i + 2] = b; data[i + 3] = 255;
      }
    }
    this.baseCtx.putImageData(img, 0, 0);
    // Chunk grid lines.
    this.baseCtx.strokeStyle = 'rgba(255,255,255,0.12)';
    this.baseCtx.lineWidth = 1;
    for (let k = 1; k < MAP_CHUNKS; k++) {
      const p = k * 32;
      this.baseCtx.beginPath();
      this.baseCtx.moveTo(p, 0); this.baseCtx.lineTo(p, SIZE);
      this.baseCtx.moveTo(0, p); this.baseCtx.lineTo(SIZE, p);
      this.baseCtx.stroke();
    }
  }

  private toPx(v: number): number {
    return ((v + (MAP_CELLS * CELL_SIZE) / 2) / (MAP_CELLS * CELL_SIZE)) * SIZE;
  }
}
