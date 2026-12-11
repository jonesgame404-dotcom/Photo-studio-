import { describe, expect, it } from 'vitest';
import { GameWorld } from '../src/sim/world/world';
import {
  AutosaveController,
  MemoryStore,
  SaveManager,
  buildEnvelope,
  migrateEnvelope,
  parseAndVerifyEnvelope,
} from '../src/persistence/saves';

function makeWorld() {
  const w = new GameWorld({ mapId: 'plains', seed: 77, mode: 'career', disasters: 'off', cityName: 'Saveville' });
  w.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: -90, z: 0 }, end: { x: 90, z: 0 } });
  w.step(40);
  return w;
}

describe('checksummed atomic persistence', () => {
  it('round-trips multi-slot saves with verified checksums and exact world state', async () => {
    const store = new MemoryStore();
    const saves = new SaveManager(store);
    const w = makeWorld();
    const s = await saves.save('slot-1', w, 125);
    expect(s.occupied).toBe(true);
    expect(s.meta?.cityName).toBe('Saveville');
    expect(s.meta?.playSeconds).toBe(125);

    const loaded = await saves.load('slot-1');
    expect(loaded.world.config.cityName).toBe('Saveville');
    expect(loaded.world.tick).toBe(w.tick);
    expect(loaded.world.economy.balanceCents).toBe(w.economy.balanceCents);
    expect(loaded.world.roads.edges.size).toBe(w.roads.edges.size);
    expect(loaded.world.digest()).toBe(w.digest());
    const list = await saves.listSlots();
    expect(list.find((x) => x.slotId === 'slot-1')?.occupied).toBe(true);
    expect(list.find((x) => x.slotId === 'slot-2')?.occupied).toBe(false);
  });

  it('rejects tampered payloads and recovers from .bak when primary is damaged', async () => {
    const store = new MemoryStore();
    const saves = new SaveManager(store);
    const w1 = makeWorld();
    await saves.save('slot-1', w1, 10);
    w1.commitRoad({ mode: 'straight', roadClass: 'two_lane', elevation: 0, start: { x: 0, z: -80 }, end: { x: 0, z: 80 } });
    await saves.save('slot-1', w1, 20);
    // Now primary has 2+ roads, .bak holds the first save.
    const env = JSON.parse((await store.get('save:slot-1'))!);
    const snap = JSON.parse(env.payload);
    snap.tick = 99999;
    env.payload = JSON.stringify(snap); // do NOT update checksum
    await store.set('save:slot-1', JSON.stringify(env));
    await expect(parseAndVerifyEnvelope(JSON.stringify(env))).rejects.toThrow(/checksum/i);

    const rec = await saves.load('slot-1');
    expect(rec.summary.recoveredFrom).toBe('bak');
    expect(rec.world.tick).toBeLessThan(99999);
  });

  it('promotes a fully written :tmp save after an interrupted commit', async () => {
    const store = new MemoryStore();
    const saves = new SaveManager(store);
    const w = makeWorld();
    const env = await buildEnvelope('slot-2', w, 5);
    await store.set('save:slot-2:tmp', JSON.stringify(env)); // crash before promotion
    const rec = await saves.load('slot-2');
    expect(rec.summary.recoveredFrom).toBe('tmp');
    expect(await store.get('save:slot-2:tmp')).toBeNull();
    expect(await store.get('save:slot-2')).not.toBeNull();
    expect(rec.world.tick).toBe(w.tick);
  });

  it('migrates legacy unwrapped v0 snapshots and round-trips export/import', async () => {
    const w = makeWorld();
    const snap = w.createSnapshot();
    const migrated = migrateEnvelope({ world: snap, meta: { cityName: 'Legacy' } });
    expect(migrated.schemaVersion).toBe(1);
    const env = await parseAndVerifyEnvelope(JSON.stringify(migrated));
    expect(env.meta.cityName).toBe('Legacy');

    const saves = new SaveManager(new MemoryStore());
    const exported = await saves.exportText(w, 42);
    expect(exported.startsWith('CBPG1:') || exported.startsWith('CBPS1:')).toBe(true);
    const imported = await saves.importText(exported);
    expect(imported.world.tick).toBe(w.tick);
    expect(imported.world.economy.balanceCents).toBe(w.economy.balanceCents);
    await expect(saves.importText(exported.slice(0, -8) + 'AAAA====')).rejects.toThrow();
  });

  it('rejects truncated gzip and malformed base64 imports with actionable messages', async () => {
    const saves = new SaveManager(new MemoryStore());
    const w = makeWorld();
    w.step(12);
    const exported = await saves.exportText(w, 5);
    expect(exported.startsWith('CBPG1:') || exported.startsWith('CBPS1:')).toBe(true);
    // Valid round trip still works.
    const ok = await saves.importText(exported);
    expect(ok.world.persistentDigest()).toBe(w.persistentDigest());

    if (exported.startsWith('CBPG1:')) {
      // Flip bytes inside the gzip payload -> corrupt deflate stream (not a checksum failure).
      const raw = Buffer.from(exported.slice(6), 'base64');
      raw[Math.floor(raw.length * 0.4)] ^= 0xff;
      raw[Math.floor(raw.length * 0.4) + 1] ^= 0xff;
      const corrupted = 'CBPG1:' + raw.toString('base64');
      await expect(saves.importText(corrupted)).rejects.toThrow(/corrupted|checksum|tampered|modified|integrity/i);
      const truncated = 'CBPG1:' + raw.subarray(0, Math.floor(raw.length * 0.5)).toString('base64');
      await expect(saves.importText(truncated)).rejects.toThrow(/truncated|corrupted|base64/i);
    }
    await expect(saves.importText('CBPG1:not*valid*base64!!')).rejects.toThrow(/base64/i);
    await expect(saves.importText('   ')).rejects.toThrow(/empty/i);
  });

  it('pauses simulation during autosave, rotates slots, and restores prior speed', async () => {
    const store = new MemoryStore();
    const saves = new SaveManager(store);
    const auto = new AutosaveController(saves, 60);
    const w = makeWorld();
    w.setSpeed(2);
    expect(await auto.saveNow(w)).toBe(true);
    expect(w.speedIndex).toBe(2);
    w.step(10);
    expect(await auto.saveNow(w)).toBe(true);
    const a1 = await saves.inspect('auto-1');
    const a2 = await saves.inspect('auto-2');
    expect(a1.occupied && a2.occupied).toBe(true);

    // Simulated storage failure surfaces error and still restores speed.
    store.failNextSet = true;
    expect(await auto.saveNow(w)).toBe(false);
    expect(auto.lastError).toMatch(/storage/i);
    expect(w.speedIndex).toBe(2);
  });
});
