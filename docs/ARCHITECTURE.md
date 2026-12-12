# CITY BUILDER PRO — Architecture

## 1. Design principles

1. **Engine-independent deterministic core.** `src/sim/**` never imports Three.js, the DOM, or wall-clock time. Given the same config, seed, and ordered command stream, two worlds produce identical state digests.
2. **Preview = commit.** Every editor action (road, zone brush, building, infra, demolition, chunk unlock) runs a pure preview that returns costs, errors, warnings and a **patch bundle**. Committing applies that exact bundle; undo/redo reapplies its inverse.
3. **Integer money, explicit ticks.** Treasury is integer cents; time advances only in fixed ticks (`START_TICK = 80` = Day 1, 08:00).
4. **Offline & private by construction.** No network calls at runtime; the APK has no `INTERNET` permission.
5. **Degrade, don't crash.** WebGL context loss pauses the simulation and recovers in place; adaptive render scale trades resolution for frame rate; storage failures surface errors without losing the in-memory city.

## 2. Layer map

```
┌───────────────────────────── UI (src/ui) ─────────────────────────────┐
│ HUD · palettes · inspector · dialogs · minimap (DOM, event delegation) │
└───────────────────────────────┬───────────────────────────────────────┘
                                │ actions (data-act / data-pact / data-dlg)
┌───────────────────────────────▼───────────────────────────────────────┐
│ App controller (src/app/controller.ts) + Tool state machine (tools.ts) │
│ lifecycle · undo/redo · saves · Android bridge · back stack · overlays │
└───────────────┬───────────────────────────────────────┬───────────────┘
                │ pointer/keyboard/touch                │ render(world, alpha)
┌───────────────▼───────────────┐           ┌───────────▼───────────────┐
│ InputRouter (src/input)       │           │ CityRenderer (src/render) │
│ gestures · pinch/twist · keys │           │ Three.js r180 · WebGL2    │
└───────────────┬───────────────┘           └───────────┬───────────────┘
                │ tool commands (preview → commit)      │ read-only views
┌───────────────▼───────────────────────────────────────▼───────────────┐
│ GameWorld (src/sim/world/world.ts) — fixed-tick deterministic core     │
│ terrain · roads/graph · lanes · pathfinding · traffic · routing        │
│ zones · buildings · utilities/infra · population · services · transit  │
│ economy/ledger · weather · disasters · milestones · PatchBundles       │
└───────────────────────────────┬───────────────────────────────────────┘
                                │ createSnapshot / restoreSnapshot
┌───────────────────────────────▼───────────────────────────────────────┐
│ Persistence (src/persistence/saves.ts)                                 │
│ IndexedDB slots + two-phase commit + autosave + .cbpsave gzip envelope │
└───────────────────────────────────────────────────────────────────────┘
```

## 3. Simulation core (`src/sim`)

### Time & stepping

- Constants in `core/types.ts`: `TICKS_PER_HOUR = 10`, `TICKS_PER_SECOND = [0, 4, 12, 32]`, `START_TICK = 80`, day = 240 ticks, month = 7,200 ticks (30 days), year = 86,400 ticks.
- `GameWorld.step(count)` advances whole ticks. The app loop accumulates real time and steps the world at the selected rate, passing an interpolation `alpha` to the renderer. **Render frame rate never affects simulation results.**
- Monthly close runs at `tick % TICKS_PER_MONTH === 0`, using `economy.currentMonthStartTick = floor(tick / 7200) * 7200` so sub-hour ledger entries and resumed saves close identically.
- All randomness flows from seeded `Rng` forks (`core/math` / `core/rng`). IDs come from a monotonic `nextEntityId` allocator; patch previews use a non-committal `previewAlloc()` so cancelled previews never burn IDs.

### Roads, lanes & routing

- `roads/graph.ts` — nodes/edges with polyline geometry, cumulative lengths, lane masks, elevation, add-ons, junction radii, spatial index, `origin` links for split segments, and `topologyVersion`.
- `roads/planner.ts` — `planRoadTool` produces a `RoadGraphPatch` (`createdEdges`, `deletedEdges`, `upsertEdgesBefore/After`, node equivalents). `applyRoadPatch` applies forward/inverse.
- `traffic/lanes.ts` — `buildLaneNetwork(graph)` expands edges into directed lanes + connectors (`edgeLaneIds`, `laneByKey`).
- `traffic/pathfinding.ts` — `Pathfinder`: A* with epoch-stamped typed-array scratch (no per-query zero-fill), admissible heuristic, turn/closure/congestion penalties, per-tick expansion budget, priority queue, and a topology/epoch-keyed LRU cache. `ensureNetwork()` invalidates queued searches against stale lane indices.
- `world/connectionPlanner.ts` — shared A→B solver: endpoint snapping, exact-OBB raster A* (14,000-state cap) with continuous diagonal-edge clearance sampling, corner filleting and visibility simplification. It only *proposes* geometry; `roads/planner.planRoadTool()` and `utilities/infra.InfraManager.previewBuild()` remain the sole validation/pricing authorities. `GameWorld.previewConnection()` uses non-consuming preview IDs; `commitConnection()` revalidates with real IDs and commits a normal undoable `PatchBundle`. `ToolController` holds the solved ghost until explicit Confirm/Cancel.
- `world/resources.ts` — cached deterministic fertility/ore/oil/forest/water resource fields and specialization suitability used by zoning growth and goods production.
- `GameWorld.stepGoodsLogistics()` — resource-scaled industrial production, commercial stock consumption and physical freight-truck dispatch. Reservations are keyed by **building ID**: origin holds release in `onSpawned`, destination holds on arrival/cancel, and both release in `onFailed` so unreachable routes never deadlock stock.
- Building edits (`BuildingManager.previewEdit` / `GameWorld.commitBuildingEdit`) implement Move / Duplicate / Replace as ordinary `BuildingPatch` history entries while preserving the source building ID and spatial/cell indexes; marquee demolition (`demolishSelection`) validates all building+road+infra previews before committing one atomic bundle.
- `world/routing.ts` — `MobilityRouter`: selects curb lanes (`side < 0 → dir 0`, `side > 0 → dir 1`; travel coordinate `dir === 0 ? s : len - s`), dispatches spawn/reroute requests.
- `traffic/simulation.ts` — IDM-like car following, signals (24-tick cycle), emergency preemption (≤ 70 m), reroute (36/80-tick cadence), stuck watchdog & cancellation (> 150 ticks), vehicle object pooling, and `handleGraphPatch` curb/lane remapping.

> **Invariant (regression-tested):** whenever the road graph is patched, `GameWorld.applyRoadChange` updates `router.setNetwork(net)` and `pathfinder.ensureNetwork(net)` **before** calling `traffic.handleGraphPatch(net)`, because `handleGraphPatch` synchronously invokes `requestReroute → MobilityRouter.findRoute(net, graph)`. Updating the router afterwards leaves A* walking stale lanes against the new graph.

### Zoning, buildings, utilities & population

- `zones/` — marquee/square/circle/line/fill brushes (≤ 6,000 cells per stroke), district paint, demand model, per-cell dirty ranges for the renderer.
- `buildings/manager.ts` — ploppables (120-tick construction) & growables (240-tick), Level 1–3 upgrades (Lv2 = 45 %, Lv3 = 70 % of base cost; Lv3 growables/tall buildings need Milestone 5), condition decay, damage (≥ 65 damaged, 100 rubble), abandonment (> 720 ticks), road-overlap & corridor checks. `lastStepTick` is serialized so reloads don't double-step construction.
- `utilities/network.ts` — power topology (generators/substations with local radius + road-grid distribution + `power_line` union-find components, supply/demand & brownouts), water/sewage flow over `water_pipe` graphs with shore/quality rules, waste & telecom totals.
- `population/` & `services/` — citizens with home/work/education assignments, real `waitingStop` IDs at transit stops, service coverage fields (health, education, police, fire, parks), and dispatched service vehicles. On snapshot restore, `population.refreshTotals(buildings)` runs **before** the first utility solve.

### Economy, weather & disasters

- `economy/` — integer-cent ledger, per-class taxes, department budgets, monthly statements, milestones, loans.
- `world/weather.ts` — deterministic day/night, seasons, snow, cloud/fog/precipitation; calendar day is `(dayIndex % 30) + 1` and day-of-year `(dayIndex % 360) + 1`.
- `disasters/` — Poisson-style yearly rates `{ off: 0, low: 0.35, normal: 1.1, high: 2.8 }` plus manual triggers (`fire`, `flood`, `tornado`, `earthquake`, `storm`, `accident`); plinth-aware flood depth; fire spread & emergency response.

### Determinism & digests

- `world.digest()` covers the **live** world, including in-flight traffic counters such as `activeVehicles`.
- `world.persistentDigest()` covers the **persisted** state. Snapshots intentionally clear in-flight vehicles (they are re-dispatched on resume; citizens are re-homed and service tasks reset), while `traffic.restoreCounters` preserves cumulative stats (`spawnedTotal`, `arrivedTotal`, `cancelledTotal`, `reroutesTotal`, `watchdogRecoveries`). Save→load round-trip parity is therefore asserted with `persistentDigest()`.
- `world.validateIntegrity()` checks cross-system references (building ↔ road access, lane ↔ edge, citizen ↔ building/stop, transit lines ↔ stops) and is asserted throughout the soak suite.

## 4. Persistence (`src/persistence/saves.ts`)

- **Stores:** `BrowserStore` (IndexedDB) and `MemoryStore` (tests), behind one interface.
- **Slots:** `slot-1..3`, `quick`, `auto-1..2` (rotating). Writes are **two-phase** (`tmp` record → verify → promote) so a crashed write never destroys the last good save.
- **Envelope:** JSON `{ schemaVersion, savedAt, savedAtMs, meta, snapshot, checksum }` with a SHA-256 checksum over the canonical payload. Legacy unwrapped v0 snapshots are migrated on load.
- **Portable export (`.cbpsave`):** UTF-8 text, either `CBPG1:<base64(gzip(json))>` (via `CompressionStream`) or uncompressed `CBPS1:<base64(json)>`. Payloads are ASCII-only, so the Android bridge can stream fixed 49,152-char chunks without splitting UTF-16 surrogate pairs.
- **Import hardening:** strict base64 validation (identical behavior in Node and browsers), fatal UTF-8 decoding for `CBPS1`, and human-readable errors for truncated/corrupted gzip streams (Chromium otherwise throws an opaque `TypeError: Failed to fetch`), distinct from checksum/tamper rejections.
- **Autosave:** `AutosaveController` pauses stepping during serialization, restores the prior speed, rotates `auto-1/auto-2`, and is triggered on `visibilitychange` / Android `onPause`.

## 5. Rendering (`src/render`, Three.js r180)

- **Chunked terrain** (`terrainChunks.ts`) — 9 × 9 chunks, vertex-colored `MeshStandardMaterial`, custom water `ShaderMaterial`, separate zone overlay pass.
  - Overlay changes or terrain dirtiness rebuild affected chunks only.
  - While a data overlay is active, a **round-robin refresh** rebuilds ≤ 9 chunks per update every 20 ticks, keeping live heatmaps (land value, traffic, services…) current without 81-chunk frame spikes.
- **Instanced city views** (`buildingsView.ts`, `roadsView.ts`, `infraView.ts`, vehicle/prop views) — shared geometries/materials, per-instance colors, polygon-offset road decals to avoid z-fighting, construction cranes, 3-blade wind turbine rotors, damage/rubble states.
- **Lighting & data mode** (`cityRenderer.ts`) — sun + hemisphere + night fill, fog, tone mapping, day/night & weather blending. When any data overlay is active, lighting switches to **neutral white daylight** (independent of clock/weather) and heatmap blend rises to 0.82 so analytical ramps stay readable at night.
- **Adaptive quality** — renderer tracks frame times and lowers render scale (with a throttled HUD notice, max once per 15 s) to hold interactivity on weak GPUs / software GL.

### WebGL context loss & restore contract

Browsers may drop the GPU context at any time (especially on Android).

1. `webglcontextlost` → `event.preventDefault()`, set `contextLost`, notify the controller → simulation **pauses** and a banner is shown.
2. `webglcontextrestored` → defer to the next `requestAnimationFrame` (Three.js's own listener runs `initGLContext()` first), then:
   - **Do not** call `bindWorld()` or dispose pre-loss geometries/textures. In Three r180, `initGLContext()` replaces `WebGLAttributes` / `WebGLBindingStates` / `WebGLGeometries`, while pre-loss `BufferGeometry`s still hold the **old** `onGeometryDispose` closure — disposing them deletes handles from the dead context (`INVALID_OPERATION: object does not belong to this context`).
   - Drop `sun.shadow.map` **without** `.dispose()`, set `renderer.shadowMap.needsUpdate = true`, `resize(true)`, clear `contextLost`, and notify the controller. Three lazily re-uploads surviving scene resources.
3. `dispose()` cancels any pending restore rAF.

This is verified in E2E via `WEBGL_lose_context`: simulation drift ≤ 1 tick while lost, zero `INVALID_*` warnings after restore, and full draw-call/triangle counts on subsequent frames.

## 5b. Photorealism, PBR asset studio & OGC 3D Tiles backdrop

- **Photorealism (`src/realism/`)** — physical sky + sun/moon, seasonal sun path, ACES + bloom, contact shadows (GTAO on High/Ultra), cloud/rain/snow cover, PBR glass & curtain-wall night emissives, displaced water with shoreline discard, quality tiers (`standard`/`balanced`/`high`/`ultra`). Layer 1 (visibility-only) is reserved for beauty-pass FX and never participates in picking/occlusion.
- **PBR asset library (`src/assets3d/`)** — 26 procedural PBR assets across 21 categories plus 10 bundled **KayKit CC0** GLBs (`public/models/manifest.json`, fetched & SHA-verified by `scripts/fetch-models.mjs`). Every asset builds LOD0/1/2 with shared repeat-keyed facade textures, pooled roof/underside materials, and mixed warm/cool emissive night maps. Repeat placements ≥ 4 use `InstancedMesh` batches; distant singles use `THREE.LOD`; WebGL2 occlusion queries cull hidden buildings.
- **Editable models** — `world.customModels` persists placement, rotation, uniform scale and elevation offset in saves. `app/modelTool.ts` (`placeAt`) and `ui/assetStudio.ts` provide tap/drag placement, grid (8 m) & road snapping, inspect/rotate/scale/elevate, copy/paste, replace, undo/redo, and OBJ / GLB / glTF / FBX import (≤ 48 MB, textures ≤ 1024 px, IndexedDB `cbp-3d-assets`).
- **Environment backdrop (`src/tiles/`)** — optional read-only `3d-tiles-renderer` backdrop: Google Photorealistic 3D Tiles (BYOK, RAM-only or opt-in per-tab `sessionStorage`, never written to saves) or any custom OGC 3D Tiles 1.0/1.1 `tileset.json`. Raw geo input is validated (lat ±85°, lon ±180°, radius 0.25–50 km) **before** clamping or network/session creation; SSE targets 24/12/6 and LRU tile budgets 192/320/512 MB. Custom tiles load with `up: '+z', recenter: false` so authored ground pivots sit on the terrain. Backdrop tiles are never editable, saved, or mixed with simulation state; attribution is rendered via `CBP_OGC_ATTRIBUTION` / Google credits. Android `onTrimMemory` → `__cbpAndroidTrimMemory` → `renderer.trimMemory()`.
- **Verification** — `npm run verify` runs typecheck, 102 Vitest unit tests, production build + ES2017 WebView compat, the 15-scenario E2E suite, `test:assets3d` (38 browser checks incl. real FBX/glTF import, LOD/instancing/occlusion, local CC0 OGC fixture in `public/dev-fixtures/ogc-tiles/`), and `test:realism`.

## 6. Input, tools & UI

- `input/inputRouter.ts` unifies mouse, Pointer Events and multi-touch (2-finger pinch/twist cancels road chains and orbits/zooms the camera), plus keyboard shortcuts. Keyboard handling ignores focused form fields.
- `app/tools.ts` is the tool state machine (inspect, roads, zoning, build, networks, transit, landscape, areas, bulldoze, overlays, disaster aiming).
- `app/controller.ts` owns the action bus, undo/redo stack, HUD/panel refresh cadence (HUD 180 ms, panels 450 ms), alert acknowledgement (only when the bell / Alerts filter is opened), back-stack semantics (`__cbpAndroidBack`), and the `AndroidSaveBridge` (SAF import `4101`, export `4102`).
- `window.__cbp` exposes `{ app, ready, diagnostics, auditButtons, isKnownAction, newGame }` for diagnostics and E2E. `auditButtons()` walks all rendered `data-act`/`data-pact`/`data-dlg` controls and asserts each maps to a real handler.

## 7. Android shell & reproducible APK pipeline

- `android/app/src/main/` — `MainActivity.java` (compiled to 8 classes), offline asset hosting at `https://appassets.androidplatform.net/`, DOM storage on, file access off, no AndroidX dependency, `minSdk 24` / `targetSdk 34`.
- `scripts/fetch-android-toolchain.mjs` + `toolchain-lock.json` — every binary/JAR/wheel is pinned by exact URL, byte size and **SHA-256**, resolved from `CBP_*` env → `JAVA_HOME`/`ANDROID_HOME`/PATH → verified `.cache/android-toolchain` cache.
- `scripts/build-apk.mjs` — web build → asset staging → ECJ (`-1.6 -bootclasspath android.jar`) → DEX (`DxRunner` over `dx_ta.jar`, or `d8` when provided) → `aapt2 link` → `apk-pack.py` (aligned ZIP, STORED `classes.dex` & `META-INF/*`) → `sign-apk.mjs`.
- **v2/v3 signing** — 1 MiB chunk digests `H(0xA5 || u32le(len) || chunk)` over `[0, signingBlockStart)`, Central Directory, and EOCD (with `cdOffset = signingBlockStart`); top digest `H(0x5A || u32le(count) || digests)`; matching ordered signature/digest algorithm IDs (`0x0103/0x0104` PKCS#1 or `0x0101/0x0102` PSS); signer `publicKeyBytes` equal to the certificate SPKI; v3 repeats min/max SDK in both `signedData` and `signer`. Matches AOSP `ApkSigningBlockUtils` / `ApkSignatureSchemeV2Verifier` (Android 34).
- **Release safety** — `--release` refuses debug keys, requires RSA ≥ 2048, verifies private key ↔ certificate match, and requires > 24 h remaining validity. Credentials come only from environment variables and are never written to the repo.
- `scripts/verify-apk.mjs` — independent structural, digest, v1/v2/v3, badging and `dist/` asset-parity checks (51 in deep mode), optional OpenSSL CMS / `aapt2` / `apksigner` / `zipalign` / androguard integration, and `--self-test` proving that flipped payload bytes and corrupted signing blocks are rejected. Reports are written to `dist-apk/*.verify.json` and `build-report-*.json` (including `physicalDeviceTested: false`).

## 8. Testing strategy

| Suite | Location | Purpose |
| --- | --- | --- |
| Unit | `tests/*.test.ts` | Core math/RNG, roads/planner, lane A*, buildings, zoning/utilities, terrain, world, persistence |
| Regression | `tests/regressions.test.ts` | Bug-specific contracts: start clock & month close, sub-hour ledger parity, construction step parity on load, world construction after reload, transit terminus flips & real stop IDs, Euclidean fallback for stale curb access, live-traffic undo/redo network swap |
| Soak | `tests/soak/soak.test.ts` + `tests/helpers/town.ts` | Real-terrain towns on `plains`, `river`, `coast`; twin-run determinism over `CBP_SOAK_TICKS` (default 1,500) with scripted tax/budget/disaster/road edits, undo/redo, and export→import→continue twin parity; integrity, finite-state and pool-bound invariants |
| Perf | `tests/perf/bench.test.ts` | Populated-town tick cost (mean/p50/p95/p99, ticks/sec) and road/zone preview throughput; JSON artifact + generous regression floors |
| Browser E2E | `tests/e2e/run-e2e.mjs` | 13-step real-browser flow against production `dist/` (Playwright-core + `@sparticuz/chromium`, ANGLE/SwiftShader), frame-synced screenshots, touch CDP gestures, context loss/restore, responsive layouts, zero console/page errors and zero WebGL `INVALID_*` warnings |

`window.__cbp.diagnostics()` and `auditButtons()` keep UI wiring honest: the E2E fails if any visible control is unbound.
