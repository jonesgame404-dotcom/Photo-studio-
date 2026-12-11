import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ZONE } from '../../src/sim/core/types';
import { buildTown, assertWorldInvariants } from '../helpers/town';

function percentile(sorted: number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
}

describe('simulation & tool latency benchmarks (headless Node)', () => {
  it('measures populated-city tick cost, road/zone preview latency & pool bounds', () => {
    const { world: w, stats } = buildTown('plains', 2026, 'sandbox');
    w.step(600); // grow homes, citizens & traffic before timing

    const samples: number[] = [];
    const N = 600;
    const t0 = performance.now();
    for (let i = 0; i < N; i++) {
      const s = performance.now();
      w.step(1);
      samples.push(performance.now() - s);
    }
    const totalMs = performance.now() - t0;
    const sorted = samples.slice().sort((a, b) => a - b);
    const ticksPerSec = (N / totalMs) * 1000;

    // Tool preview latency (no commit): straight + curve road previews and zone marquees.
    const r0 = performance.now();
    let roadPreviews = 0;
    for (let i = 0; i < 120; i++) {
      const z = -140 + (i % 20) * 14;
      w.previewRoad({ mode: i % 2 ? 'curved' : 'straight', roadClass: 'four_lane', elevation: 0, start: { x: -110, z }, control: { x: 0, z: z + 18 }, end: { x: 110, z } });
      roadPreviews++;
    }
    const roadMs = performance.now() - r0;

    const z0 = performance.now();
    let zonePreviews = 0;
    for (let i = 0; i < 100; i++) {
      const x = -100 + (i % 10) * 18;
      w.previewZones({ tool: 'marquee', zone: i % 2 ? ZONE.RES_LOW : ZONE.COMMERCIAL, x, z: 96, endX: x + 16, endZ: 120 });
      zonePreviews++;
    }
    const zoneMs = performance.now() - z0;

    assertWorldInvariants(w);
    const report = {
      node: process.version,
      town: stats,
      pop: w.population.totals.citizens,
      buildings: w.buildings.buildings.size,
      activeVehicles: w.traffic.stats.activeVehicles,
      pooledVehicles: w.traffic.vehicles.size,
      tick: {
        count: N,
        meanMs: Number((totalMs / N).toFixed(3)),
        p50Ms: Number(percentile(sorted, 0.5).toFixed(3)),
        p95Ms: Number(percentile(sorted, 0.95).toFixed(3)),
        p99Ms: Number(percentile(sorted, 0.99).toFixed(3)),
        ticksPerSec: Math.round(ticksPerSec),
      },
      roadPreviewPerSec: Math.round((roadPreviews / roadMs) * 1000),
      zonePreviewPerSec: Math.round((zonePreviews / zoneMs) * 1000),
    };
    // eslint-disable-next-line no-console
    console.log(`[bench] ${JSON.stringify(report, null, 2)}`);
    const outDir = path.resolve('test-results');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'perf-bench.json'), `${JSON.stringify(report, null, 2)}\n`);

    expect(w.population.totals.citizens).toBeGreaterThan(0);
    if (process.env.CBP_BENCH_REPORT_ONLY !== '1') {
      // Generous local floors (catch order-of-magnitude regressions without hardware flakiness).
      // Shared CI runners set CBP_BENCH_REPORT_ONLY=1 and archive test-results/perf-bench.json instead.
      expect(report.tick.ticksPerSec).toBeGreaterThan(120);
      expect(report.roadPreviewPerSec).toBeGreaterThan(25);
      expect(report.zonePreviewPerSec).toBeGreaterThan(40);
    }
  }, 120_000);
});
