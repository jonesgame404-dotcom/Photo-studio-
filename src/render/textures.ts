import * as THREE from 'three';

function canvas(size: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  return c;
}

function seededNoise(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export interface ProceduralTextures {
  groundDetail: THREE.CanvasTexture;
  asphaltDetail: THREE.CanvasTexture;
  facade: THREE.CanvasTexture;
  facadeEmissive: THREE.CanvasTexture;
  waterNormal: THREE.CanvasTexture;
  softDot: THREE.CanvasTexture;
  smokePuff: THREE.CanvasTexture;
  zoneHatch: THREE.CanvasTexture;
  all: THREE.Texture[];
}

export function createProceduralTextures(): ProceduralTextures {
  const all: THREE.Texture[] = [];
  const finish = (c: HTMLCanvasElement, repeat = true, srgb = true): THREE.CanvasTexture => {
    const t = new THREE.CanvasTexture(c);
    if (repeat) { t.wrapS = THREE.RepeatWrapping; t.wrapT = THREE.RepeatWrapping; }
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    all.push(t);
    return t;
  };

  // Neutral-luminance ground grain multiplied by vertex colors.
  {
    const c = canvas(256);
    const ctx = c.getContext('2d')!;
    const rnd = seededNoise(17);
    ctx.fillStyle = '#f2f2ee';
    ctx.fillRect(0, 0, 256, 256);
    const img = ctx.getImageData(0, 0, 256, 256);
    for (let i = 0; i < img.data.length; i += 4) {
      const n = (rnd() - 0.5) * 22;
      img.data[i] = 242 + n;
      img.data[i + 1] = 242 + n;
      img.data[i + 2] = 238 + n * 0.8;
      img.data[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    for (let k = 0; k < 420; k++) {
      ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,255,255,0.10)' : 'rgba(60,70,50,0.07)';
      ctx.fillRect(rnd() * 256, rnd() * 256, 1 + rnd() * 3, 1 + rnd() * 3);
    }
    var groundDetail = finish(c, true, true);
  }

  // Asphalt aggregate + faint tire wear.
  {
    const c = canvas(128);
    const ctx = c.getContext('2d')!;
    const rnd = seededNoise(91);
    const img = ctx.createImageData(128, 128);
    for (let i = 0; i < img.data.length; i += 4) {
      const v = 228 + (rnd() - 0.5) * 26;
      img.data[i] = v; img.data[i + 1] = v; img.data[i + 2] = v + 2; img.data[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    var asphaltDetail = finish(c, true, true);
  }

  // Facade grid (near-white so instance colors show through) + night emissive windows.
  let facade: THREE.CanvasTexture;
  let facadeEmissive: THREE.CanvasTexture;
  {
    const c = canvas(256);
    const ce = canvas(256);
    const ctx = c.getContext('2d')!;
    const ec = ce.getContext('2d')!;
    const rnd = seededNoise(303);
    ctx.fillStyle = '#f4f4f2';
    ctx.fillRect(0, 0, 256, 256);
    ec.fillStyle = '#000000';
    ec.fillRect(0, 0, 256, 256);
    const cols = 8;
    const rows = 8;
    const cw = 256 / cols;
    const rh = 256 / rows;
    for (let r = 0; r < rows; r++) {
      // Floor slab band.
      ctx.fillStyle = 'rgba(120,125,130,0.16)';
      ctx.fillRect(0, r * rh, 256, 2);
      for (let col = 0; col < cols; col++) {
        const x = col * cw + 6;
        const y = r * rh + 7;
        const w = cw - 12;
        const h = rh - 13;
        const g = ctx.createLinearGradient(x, y, x + w, y + h);
        g.addColorStop(0, 'rgba(120,150,175,0.55)');
        g.addColorStop(1, 'rgba(65,90,115,0.65)');
        ctx.fillStyle = g;
        ctx.fillRect(x, y, w, h);
        if (rnd() < 0.42) {
          ec.fillStyle = rnd() < 0.75 ? 'rgba(255,214,145,0.95)' : 'rgba(185,225,255,0.85)';
          ec.fillRect(x + 1, y + 1, w - 2, h - 2);
        }
      }
    }
    facade = finish(c, true, true);
    facadeEmissive = finish(ce, true, true);
  }

  // Tileable water normal map from summed sinusoids.
  {
    const n = 128;
    const c = canvas(n);
    const ctx = c.getContext('2d')!;
    const img = ctx.createImageData(n, n);
    const hAt = (x: number, y: number) =>
      Math.sin((x / n) * Math.PI * 6 + Math.sin((y / n) * Math.PI * 4)) * 0.5 +
      Math.sin((y / n) * Math.PI * 8 + (x / n) * Math.PI * 2) * 0.3 +
      Math.cos(((x + y) / n) * Math.PI * 10) * 0.2;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const dx = hAt(x + 1, y) - hAt(x - 1, y);
        const dy = hAt(x, y + 1) - hAt(x, y - 1);
        const len = Math.hypot(dx * 1.4, dy * 1.4, 1);
        const i = (y * n + x) * 4;
        img.data[i] = ((-dx * 1.4) / len * 0.5 + 0.5) * 255;
        img.data[i + 1] = ((-dy * 1.4) / len * 0.5 + 0.5) * 255;
        img.data[i + 2] = (1 / len * 0.5 + 0.5) * 255;
        img.data[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    var waterNormal = finish(c, true, false);
  }

  // Soft radial particle & smoke puff.
  const makeRadial = (inner: string, mid: string): THREE.CanvasTexture => {
    const c = canvas(64);
    const ctx = c.getContext('2d')!;
    const g = ctx.createRadialGradient(32, 32, 1, 32, 32, 31);
    g.addColorStop(0, inner);
    g.addColorStop(0.45, mid);
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 64, 64);
    return finish(c, false, true);
  };
  const softDot = makeRadial('rgba(255,255,255,1)', 'rgba(255,255,255,0.45)');
  const smokePuff = makeRadial('rgba(255,255,255,0.85)', 'rgba(255,255,255,0.25)');

  // Zone cell border/hatch (transparent center, crisp edge + diagonal hairlines).
  {
    const c = canvas(64);
    const ctx = c.getContext('2d')!;
    ctx.clearRect(0, 0, 64, 64);
    ctx.fillStyle = 'rgba(255,255,255,0.16)';
    ctx.fillRect(0, 0, 64, 64);
    ctx.strokeStyle = 'rgba(255,255,255,0.65)';
    ctx.lineWidth = 3;
    ctx.strokeRect(1.5, 1.5, 61, 61);
    ctx.strokeStyle = 'rgba(255,255,255,0.14)';
    ctx.lineWidth = 2;
    for (let k = -64; k < 128; k += 16) {
      ctx.beginPath(); ctx.moveTo(k, 64); ctx.lineTo(k + 64, 0); ctx.stroke();
    }
    var zoneHatch = finish(c, false, true);
  }

  return { groundDetail, asphaltDetail, facade, facadeEmissive, waterNormal, softDot, smokePuff, zoneHatch, all };
}

export function disposeTextures(t: ProceduralTextures): void {
  for (const tex of t.all) tex.dispose();
}
