#!/usr/bin/env node
/**
 * Fetches the bundled third-party 3D asset pack (KayKit City Builder Bits, CC0) and writes a
 * checksum-pinned manifest (public/models/manifest.json). Only legally redistributable CC0 models
 * are bundled. NO Google Maps / restricted assets are downloaded or scraped.
 *
 * Source mirror: github.com/Malcolmnixon/KayKitCityBuilderBits (repackaged GLBs of KayKit CC0 pack)
 * Upstream + license: github.com/KayKit-Game-Assets/KayKit-City-Builder-Bits-1.0 (CC0 1.0)
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'public/models');
const GLB_DIR = path.join(OUT, 'kaykit');
const REPO = 'Malcolmnixon/KayKitCityBuilderBits';
const PREFIX = 'addons/kaykit_city_builder_bits/Assets/gltf/';

// id, remote glb name, category, display name, footprint (m), scalable
const CURATED = [
  ['kk-house-a', 'building_A_lit.glb', 'houses', 'Corner House (CC0)', [10, 10], false],
  ['kk-house-b', 'building_B_lit.glb', 'houses', 'Townhouse (CC0)', [10, 10], false],
  ['kk-apartment-c', 'building_C_lit.glb', 'apartments', 'Apartment Block C (CC0)', [12, 12], false],
  ['kk-apartment-d', 'building_D_lit.glb', 'apartments', 'Apartment Block D (CC0)', [12, 12], false],
  ['kk-office-e', 'building_E_lit.glb', 'offices', 'Office Midrise E (CC0)', [14, 14], true],
  ['kk-office-f', 'building_F_lit.glb', 'offices', 'Office Midrise F (CC0)', [14, 14], true],
  ['kk-tower-g', 'building_G_lit.glb', 'skyscrapers', 'Highrise G (CC0)', [16, 16], true],
  ['kk-tower-h', 'building_H_lit.glb', 'skyscrapers', 'Highrise H (CC0)', [16, 16], true],
  ['kk-streetlight', 'streetlight_lit.glb', 'streetlights', 'Streetlight (CC0)', [2, 2], false],
  ['kk-traffic-signal', 'trafficlight_B_lit.glb', 'traffic-signals', 'Traffic Signal (CC0)', [2, 2], false],
];

import { execFileSync } from 'node:child_process';

async function fetchBuffer(apiPath) {
  // Sandbox egress allows github.com/api.github.com via the authenticated `gh` CLI (or curl).
  if (process.env.CBP_FETCH_WITH_CURL === '1') {
    return execFileSync('curl', ['-fsSL', '--max-time', '60', `https://api.github.com${apiPath}`, '-H', 'Accept: application/vnd.github.raw'], { maxBuffer: 32 * 1024 * 1024 });
  }
  return execFileSync('gh', ['api', apiPath, '-H', 'Accept: application/vnd.github.raw'], { maxBuffer: 32 * 1024 * 1024 });
}

async function main() {
  fs.mkdirSync(GLB_DIR, { recursive: true });
  const models = [];
  for (const [id, file, category, name, footprint, scalable] of CURATED) {
    const dest = path.join(GLB_DIR, file);
    let buf;
    if (process.argv.includes('--cached') && fs.existsSync(dest)) {
      buf = fs.readFileSync(dest);
    } else {
      buf = await fetchBuffer(`/repos/${REPO}/contents/${PREFIX}${file}`);
      if (buf.subarray(0, 4).toString('latin1') !== 'glTF') throw new Error(`${file} is not a GLB binary`);
      fs.writeFileSync(dest, buf);
    }
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    models.push({
      id, name, category, format: 'glb', url: `models/kaykit/${file}`, sha256, bytes: buf.length,
      source: 'glb', scalable, footprint,
      license: 'CC0-1.0',
      attribution: 'Kay Lousberg — KayKit City Builder Bits (kaylousberg.com), CC0',
    });
    process.stdout.write(`[models] ${file} ${buf.length}B sha256=${sha256.slice(0, 12)}…\n`);
  }
  const manifest = {
    generatedBy: 'scripts/fetch-models.mjs',
    packs: [{
      id: 'kaykit-city-builder-bits',
      title: 'KayKit — City Builder Bits 1.0',
      author: 'Kay Lousberg (www.kaylousberg.com)',
      license: 'CC0-1.0',
      licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
      sourceUrl: 'https://github.com/KayKit-Game-Assets/KayKit-City-Builder-Bits-1.0',
      mirrorUrl: `https://github.com/${REPO}`,
      note: 'Stylized CC0 GLBs. Photorealistic editable PBR buildings are generated in-engine; Google Photorealistic 3D Tiles (optional, BYOK) are a separate non-editable backdrop.',
    }],
    models,
  };
  fs.writeFileSync(path.join(OUT, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`[models] wrote manifest.json (${models.length} models)\n`);
}

main().catch((e) => { process.stderr.write(`[models] ERROR ${e.message}\n`); process.exitCode = 1; });
