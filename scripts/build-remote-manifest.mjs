#!/usr/bin/env node
/**
 * Generates public/models/kaykit-remote.json from KayKit's OFFICIAL GitHub repositories.
 * Clones only glTF blobs, reads every declared buffer/image URI, checks it against the
 * pinned commit tree, and records exact HTTPS raw URLs + byte sizes. No guessed URLs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { REPO_ROOT } from './toolchain.mjs';

const REPOS = [
  { repo: 'KayKit-City-Builder-Bits-1.0', pack: 'City Builder Bits 1.0' },
  { repo: 'KayKit-Restaurant-Bits-1.0', pack: 'Restaurant Bits 1.0' },
  { repo: 'KayKit-Furniture-Bits-1.0', pack: 'Furniture Bits 1.0' },
];
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();

function classify(name, pack) {
  const n = name.toLowerCase();
  const topics = [];
  let category = 'street-decorations';
  const has = (...ws) => ws.some((w) => n.includes(w));
  if (has('skyscraper', 'tower')) { category = 'skyscrapers'; topics.push('skyscrapers', 'offices'); }
  else if (has('apartment', 'flat')) { category = 'apartments'; topics.push('apartments'); }
  else if (has('building', 'house', 'home', 'shop', 'store', 'restaurant', 'cafe')) {
    category = has('shop', 'store', 'mall', 'restaurant', 'cafe') ? 'commercial' : 'houses';
    topics.push(has('shop', 'store', 'restaurant', 'cafe') ? 'commercial buildings' : 'modern houses', 'buildings');
  }
  if (has('warehouse', 'factory', 'industrial')) { category = has('warehouse') ? 'warehouses' : 'factories'; topics.push('factories', 'warehouses'); }
  if (has('school')) { category = 'schools'; topics.push('schools'); }
  if (has('hospital')) { category = 'hospitals'; topics.push('hospitals'); }
  if (has('hotel')) { category = 'hotels'; topics.push('hotels'); }
  if (has('airport', 'airplane', 'plane')) { category = has('airplane', 'plane') ? 'airplanes' : 'airports'; topics.push('airports', 'airplanes'); }
  if (has('station', 'train', 'rail', 'metro', 'subway')) { category = has('train') ? 'trains' : has('metro', 'subway') ? 'metro-stations' : 'railway-stations'; topics.push('railway stations', 'trains'); }
  if (has('road', 'highway', 'pavement', 'sidewalk', 'roundabout', 'bridge', 'tunnel', 'crossing', 'intersection')) {
    category = has('bridge') ? 'bridges' : has('highway') ? 'highways' : has('tunnel') ? 'tunnels' : has('roundabout') ? 'roundabouts' : 'roads';
    topics.push('roads', 'roads and infrastructure');
  }
  if (has('traffic', 'signal')) { category = 'traffic-signals'; topics.push('traffic signals'); }
  else if (has('streetlight', 'streetlamp', 'lamp_post', 'lamp-post')) { category = 'streetlights'; topics.push('streetlights'); }
  if (has('sign')) { category = 'signs'; topics.push('road signs', 'street decorations'); }
  if (has('busstop', 'bus_stop', 'bus-stop', 'shelter')) { category = 'bus-stops'; topics.push('bus stops'); }
  if (has('parking', 'garage')) { category = 'parking'; topics.push('parking structures'); }
  if (has('police', 'firetruck', 'fire_truck', 'ambulance', 'truck', 'bus', 'motorcycle', 'car', 'sedan', 'hatchback', 'taxi', 'van', 'ship', 'boat')) {
    category = has('police') ? 'police-vehicles' : has('fire') ? 'fire-vehicles' : has('ambulance') ? 'ambulances'
      : has('truck', 'van') ? 'trucks' : has('motorcycle') ? 'motorcycles' : has('bus') ? 'buses' : has('ship', 'boat') ? 'ships' : 'vehicles';
    topics.push(category === 'vehicles' ? 'cars' : category.replace('-', ' '), 'vehicles');
  }
  if (has('tree', 'pine', 'oak', 'forest')) { category = has('forest') ? 'forests' : 'trees'; topics.push('trees', 'forests', 'environment'); }
  else if (has('grass')) { category = 'grass'; topics.push('grass', 'environment'); }
  else if (has('bush', 'shrub', 'plant', 'flower', 'hedge')) { category = 'plants'; topics.push('parks', 'environment'); }
  else if (has('rock', 'stone', 'cliff', 'mountain')) { category = has('mountain', 'cliff') ? 'mountains' : 'rocks'; topics.push('rocks', 'mountains', 'environment'); }
  if (has('bench', 'fountain', 'park', 'planter', 'playground')) { category = 'parks'; topics.push('parks', 'street decorations'); }
  if (has('table', 'chair', 'sofa', 'couch', 'bed', 'desk', 'shelf', 'cabinet', 'counter', 'stool')) { category = 'street-decorations'; topics.push('furniture', 'street decorations'); }
  if (pack.includes('Restaurant')) topics.push('commercial buildings');
  if (!topics.length) topics.push('props', 'street decorations');
  return { category, topics: Array.from(new Set(topics)) };
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cbp-kaykit-'));
const out = { generatedAt: new Date().toISOString(), provider: 'kaykit', license: 'CC0-1.0', models: [] };
try {
  for (const { repo, pack } of REPOS) {
    const full = `KayKit-Game-Assets/${repo}`;
    const dir = path.join(tmp, repo);
    fs.mkdirSync(dir);
    const commit = run('gh', ['api', `repos/${full}/commits/HEAD`, '--jq', '.sha']);
    const archive = path.join(tmp, `${repo}.tgz`);
    run('curl', ['-fsSL', '--retry', '2', '--max-time', '90', `https://codeload.github.com/${full}/tar.gz/${commit}`, '-o', archive]);
    run('tar', ['-xzf', archive, '--strip-components=1', '-C', dir]);
    fs.rmSync(archive, { force: true });
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
    const files = walk(dir);
    const licenseFile = files.find((f) => /(^|\/)LICENSE(\.txt|\.md)?$/i.test(path.relative(dir, f)) && /CC0|Creative Commons Zero/i.test(fs.readFileSync(f, 'utf8')));
    if (!licenseFile) throw new Error(`${full}: CC0 license not confirmed`);
    const sizes = new Map(files.map((f) => [path.relative(dir, f).split(path.sep).join('/'), fs.statSync(f).size]));
    const raw = (p) => `https://raw.githubusercontent.com/${full}/${commit}/${p.split('/').map(encodeURIComponent).join('/')}`;
    const gltfs = Array.from(sizes.keys()).filter((p) => /\/gltf\/[^/]+\.gltf$/i.test(p));
    for (const p of gltfs) {
      const doc = JSON.parse(fs.readFileSync(path.join(dir, p), 'utf8'));
      const resources = [];
      for (const entry of [...(doc.buffers ?? []), ...(doc.images ?? [])]) {
        const uri = entry.uri;
        if (!uri || uri.startsWith('data:')) continue;
        if (/^[a-z]+:/i.test(uri) || uri.startsWith('//')) throw new Error(`${p}: unexpected remote URI ${uri}`);
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(p), decodeURIComponent(uri)));
        if (!sizes.has(resolved)) throw new Error(`${p}: missing declared resource ${resolved}`);
        resources.push({ uri, url: raw(resolved), size: sizes.get(resolved) });
      }
      const name = path.basename(p, '.gltf');
      const { category, topics } = classify(name, pack);
      out.models.push({
        id: `kaykit:${repo}:${name}`, provider: 'kaykit', name: name.replace(/_/g, ' '), pack, repo: full, commit,
        category, topics, format: 'gltf', license: 'CC0-1.0',
        attribution: `${pack} by Kay Lousberg (kaylousberg.com) — CC0`,
        sourceUrl: `https://github.com/${full}`, url: raw(p),
        size: sizes.get(p) + resources.reduce((s, r) => s + r.size, 0), resources,
      });
    }
    console.log(`${pack}: ${gltfs.length} models @ ${commit.slice(0, 10)}`);
  }
  const dest = path.join(REPO_ROOT, 'public', 'models', 'kaykit-remote.json');
  fs.writeFileSync(dest, JSON.stringify(out));
  console.log(`Wrote ${out.models.length} URI-verified models -> ${path.relative(REPO_ROOT, dest)}`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
