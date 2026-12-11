import { describe, expect, it } from 'vitest';
import { START_TICK, type MapId } from '../../src/sim/core/types';
import { SaveManager, MemoryStore } from '../../src/persistence/saves';
import { buildTown, assertWorldInvariants } from '../helpers/town';

const SOAK_TICKS = Math.max(240, Number(process.env.CBP_SOAK_TICKS || 1500));

function scriptedEdits(w: ReturnType<typeof buildTown>['world'], phase: number): void {
  if (phase === 0) {
    w.setTaxRate('res', 11);
    w.setServiceBudget('fire', 110);
    w.triggerDisaster('fire');
  } else if (phase === 1) {
    // Undo/redo a road segment mid-soak exercises patch bundles while traffic & services run.
    const r = w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -28, z: -76 }, end: { x: 28, z: -76 } });
    if (r.committed) { w.undo(); w.redo(); w.undo(); }
    w.setServiceBudget('health', 95);
    w.triggerDisaster('accident');
  } else if (phase === 2) {
    w.setTaxRate('com', 9);
    w.setServiceBudget('waste', 105);
  }
}

describe(`deterministic multi-map soak (${SOAK_TICKS} ticks; set CBP_SOAK_TICKS to extend)`, () => {
  for (const [mapId, seed] of [['plains', 2026], ['river', 4099], ['coast', 9173]] as Array<[MapId, number]>) {
    it(`${mapId}: twin runs + scripted edits + save/load/continue stay deterministic & valid`, async () => {
      const a = buildTown(mapId, seed, 'sandbox');
      const b = buildTown(mapId, seed, 'sandbox');
      expect(b.stats).toEqual(a.stats);
      expect(a.stats.roads).toBeGreaterThan(0);

      const saves = new SaveManager(new MemoryStore());
      const third =  Math.max(60, Math.floor(SOAK_TICKS / 3));
      for (let phase = 0; phase < 3; phase++) {
        scriptedEdits(a.world, phase);
        scriptedEdits(b.world, phase);
        for (let t = 0; t < third; t += 30) {
          const n = Math.min(30, third - t);
          a.world.step(n);
          b.world.step(n);
        }
        expect(b.world.persistentDigest()).toBe(a.world.persistentDigest());
        expect(b.world.economy.balanceCents).toBe(a.world.economy.balanceCents);
        assertWorldInvariants(a.world);
        assertWorldInvariants(b.world);

        if (phase === 1) {
          // Export -> import into a fresh world, then run TWO independent imports forward in lockstep.
          await saves.save('slot-1', a.world, 123);
          const text = await saves.exportText(a.world, 123);
          const imp1 = await saves.importText(text);
          const imp2 = await saves.importText(text);
          expect(imp1.world.persistentDigest()).toBe(a.world.persistentDigest());
          expect(imp2.world.persistentDigest()).toBe(imp1.world.persistentDigest());
          imp1.world.step(90);
          imp2.world.step(90);
          expect(imp2.world.persistentDigest()).toBe(imp1.world.persistentDigest());
          expect(imp2.world.economy.balanceCents).toBe(imp1.world.economy.balanceCents);
          assertWorldInvariants(imp1.world);
          assertWorldInvariants(imp2.world);
        }
      }

      const summary = {
        map: mapId,
        startTick: START_TICK,
        endTick: a.world.tick,
        digest: a.world.persistentDigest().slice(0, 16),
        pop: a.world.population.totals.citizens,
        buildings: a.world.buildings.buildings.size,
        roads: a.world.roads.edges.size,
        spawnedVehicles: a.world.traffic.stats.spawnedTotal,
        arrivedVehicles: a.world.traffic.stats.arrivedTotal,
        cancelledVehicles: a.world.traffic.stats.cancelledTotal,
        watchdogRecoveries: a.world.traffic.stats.watchdogRecoveries,
        balanceCents: a.world.economy.balanceCents,
      };
      // eslint-disable-next-line no-console
      console.log(`[soak] ${JSON.stringify(summary)}`);
    }, 180_000);
  }
});
