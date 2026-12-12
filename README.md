# CITY BUILDER PRO

An offline, single-player **3D city-building & management simulation** for **WebGL2 browsers** and **Android (landscape)**.

The simulation core is deterministic, engine-independent TypeScript. Rendering uses **Three.js (r180)** with original procedural PBR models plus an optional local/online **Asset Studio**. There is no game backend, account requirement, advertising, app telemetry, or in-app purchase. Core gameplay and saves work offline. Only user-initiated online catalog/provider/viewer actions use the network; Android declares `INTERNET` for those actions and never requests broad storage access.

> **Scope & honesty note.** CITY BUILDER PRO is an original, stylized city builder inspired by the genre — it is **not** a *Cities: Skylines II* port, asset match, or feature-parity claim. See [Verification status](#verification-status) for exactly what has and has not been tested.

---

## Download the Android APK

**Direct APK download (v0.2.0-debug, Android 7.0+ / minSdk 24):**
`https://raw.githubusercontent.com/jonesgame404-dotcom/Photo-studio-/v0.2.0-debug/releases/v0.2.0-debug/city-builder-pro-0.2.0-debug.apk`

SHA-256: `54c7c9e308c89a1ce88ae342c14a070ca040fdb4274e2bbf63e5bf1d947ff9d4` (same debug signer as v0.1.x, so it installs as an in-place update). Includes the A→B Connection Studio, building Move/Duplicate/Replace, touch long-press, terrain/district tools, and goods/transit fixes. **This published v0.2.0 APK predates the four-workspace Asset Studio; build the current branch with `npm run android:apk` for that unreleased update.**

Signature-verified debug builds live under **`releases/<tag>/`** alongside their `.sha256`, `.verify.json` and build report, and are indexed on the **[GitHub Releases page](../../releases)**. Debug builds are **pre-releases**: allow *Install unknown apps* for your browser/Files app when Android prompts you. Verify the SHA-256 shown in the release notes / `.sha256` asset after downloading.

To build and sign it yourself, see [Android APK](#android-apk-no-gradle--android-sdk-required). To serve a locally built APK over Wi-Fi to your phone, run `npm run apk:serve` and open `http://<your-computer-ip>:4180/` on the phone.

## Run it (Web)

Requires **Node.js ≥ 20** (developed and verified on Node 22) and a **WebGL2** browser.

```bash
npm ci
npm run dev          # http://localhost:5173 (binds 0.0.0.0 for LAN/device testing)
```

Production build & local preview:

```bash
npm run build        # tsc --noEmit + vite build -> dist/
npm run preview      # serves dist/ on port 4173
```

The simulation, saves, imported models, and downloaded assets live locally in IndexedDB. Nothing is uploaded by the app. Opening **Online Library**, downloading a model, or launching a Sketchfab viewer contacts only that provider; `.cbpsave` export remains entirely user-controlled.

## Gameplay overview

- **Maps & terrain** — seeded procedural maps (`plains`, `river`, `coast`, …) on a **1,152 m × 1,152 m** grid (288 × 288 cells @ 4 m), split into **9 × 9 unlockable chunks**. Terrain sculpting (raise/lower/smooth/**Gaussian soften**/level/**flatten plateau**/hill/mountain/water/**lake basin**/river/beach with **smooth / linear / constant falloff** and optional explicit target elevation), elevation-aware roads (`-1 | 0 | 1 | 2` → `-8 / 0 / +6 / +12 m`), water & shoreline rules.
- **Roads** — straight, curved, freeform, grid, parallel, **connect (obstacle-aware A→B)**, upgrade, **replace** and elevation tools; 13 road classes; one-way & lane masks; configurable grade ceiling; sidewalks, bike/bus lanes, trees & lighting add-ons; junction splitting/merging; exact-cost previews with undo/redo.
- **A→B Connection Studio** — tap A then B, or drag A→B, for roads, highways (automatic street ramps), pedestrian/cycle paths, elevated bridges, tunnels, water/sewage pipes, power lines, passenger/cargo rail, metro tunnels and ship channels. A shared planner snaps endpoints, routes A\* around exact 3D building OBBs with continuous diagonal clearance sampling, fillets corners, and hands geometry back to the authoritative road/infra validators. The ghost shows length, cost, max slope, elevation range, bridge/tunnel split, junction count and estimated travel time, and **nothing commits until Confirm** (`Enter` / double-tap confirms, `Esc` cancels).
- **Building editing & history** — inspector **Move**, **Duplicate**, **Copy/Paste** (`Ctrl/⌘+C` / `Ctrl/⌘+V`) and compatible **Replace** run through undoable `BuildingPatch` commands that preserve building IDs; touch **long-press** selects objects; marquee bulldoze demolishes buildings + roads + infrastructure as **one atomic undoable bundle**; a **Construction History** drawer lists applied/undone commands.
- **Zoning & growth** — residential (low/med/high), commercial, industrial, office, mixed & specialty zoning; district painting, **undoable district rename/specialization/local-tax/delete commands**, deterministic natural resource fields (fertility/ore/oil/forest/water) driving specialized industry; demand-driven growables (Level 1–3) gated by road frontage, power, water, land value and milestones.
- **Utilities & services** — power generation & distribution (local road grid + substations + power lines), water pumps/towers/pipes, sewage outfalls & treatment, waste, clinics, schools, police, fire, parks, telecom. Service coverage radii, budgets, and dispatched service vehicles.
- **Traffic & transit** — deterministic **lane-level A\*** with per-tick expansion budgets, congestion-aware rerouting, traffic signals, emergency preemption, stuck-vehicle watchdog, curb access remapping on road edits, stop-based transit lines with terminus turnarounds, safe regional-gateway pass-through, rider recovery on line deletion and guided-rider requeue after save/load; resource-scaled goods production with physical freight-truck deliveries and leak-free origin/destination reservations.
- **Economy & progression** — treasury in integer cents, per-class tax rates, per-department service budgets, monthly ledger & reports, milestones, and resilience loans.
- **Weather, time & disasters** — day/night cycle, seasons & snow, cloud/fog/precipitation; fires, accidents, floods, storms, tornadoes & earthquakes (`off / low / normal / high` frequency, plus manual triggers), building damage → repair / rubble → demolition.
- **24 data overlays** (power, water, traffic, transit, population, education, health, crime, fire, air/soil, noise, land value, jobs, happiness, density, zones, …) with neutral daylight analytical lighting, plus underground utilities, zone-cell and chunk-grid views.
- **Persistence** — 3 manual slots, quicksave, 2 rotating autosaves, and portable **`.cbpsave`** export/import (gzip + base64 envelope with SHA-256 integrity & schema versioning).
- **Resilience** — automatic pause + banner on WebGL context loss and clean GPU-resource recovery on restore; adaptive render scale to hold frame rate; hidden-tab/background autosave; unread-alert preservation across background UI refreshes.

## Asset Studio (local, online & Manager)

Open **3D Assets** for four workspaces:

- **My Assets** — search/filter all **49 city categories**, orbit a real textured/clay 3D preview, inspect triangles/LODs/dimensions/materials/license, then click **Place** or drag a card onto the map. Scale, rotation, elevation, road/grid/angle snap, multi-place, Move/Duplicate/Replace, and **Save custom** presets apply to gameplay.
- **Online Library** — city-first discovery across buildings, infrastructure, vehicles, environment, and props. **Poly Haven** resolves its live official file manifest; **KayKit** ships 238 URI-verified models from three official CC0 packs pinned to Git commits. Multi-file glTF + `.bin` + textures are MD5-checked where supplied and packed into one self-contained GLB before storage. Streams support pause/resume with exact HTTP `Range` requests during the app session.
- **Manager** — downloaded/imported/custom/favorite/recent/duplicate views, IndexedDB and quota usage, favorites, rename, re-preview/place, in-use deletion protection, unused cleanup, and missing-placed-asset warnings. Legacy imports remain honestly marked **Unverified — user supplied**; their content hashes are backfilled locally.
- **Sources** — an explicit capability matrix, not fake “download” buttons:

| Source | Supported flow |
| --- | --- |
| Poly Haven | Anonymous official API + direct CC0 glTF downloads |
| KayKit (Kay Lousberg) | Anonymous direct CC0 glTF from commit-pinned official GitHub repositories |
| Kenney / Quaternius | Official free-pack link, then user-downloaded **ZIP batch import** (no guessed modal/private endpoint) |
| Sketchfab | Anonymous metadata search + official embedded viewer; archive download requires Sketchfab sign-in/OAuth |
| CGTrader | Browse/model-page link-out; downloads are account/license controlled |
| Mint3D / Vinish | Marked unavailable: official sites resolve to an eWallet and a venture firm, not model libraries |

**Local & batch import:** `.glb`, multi-file `.gltf`/`.bin`/textures, binary/ASCII `.fbx`, `.obj` + `.mtl` + textures, and safe `.zip` packs. ZIP slip paths are rejected, `../` companion references inside an archive resolve safely, and missing/truncated dependencies fail with a readable error. glTF animation clips play both in the inspector and on placed city instances. Three meshopt-simplified LODs, 1024px active texture budget, LRU template eviction, instancing for repeated static assets, and rotated OBB/road-clearance placement keep imports playable.

**Budgets:** 48 MB packed GLB / 2M triangles; 96 MB ZIP / 256 MB expanded archive; 64 MB per remote dependency; 28 cached templates; 3 prepared remote previews. KayKit cards intentionally say **Interactive 3D preview on demand** because repository pack art is not a truthful per-model thumbnail. A taxonomy category with no installed/provider matches shows an honest empty state and Import/Online actions rather than unrelated models. Interrupted-download resume is session-local (not durable across an app restart).

See **[docs/ASSET_STUDIO.md](docs/ASSET_STUDIO.md)** for storage schema, provider trust boundaries, Android embed isolation, attribution handling, and verification commands.

## Controls

| Input | Action |
| --- | --- |
| Left drag (empty ground / Inspect) | Pan camera |
| Mouse wheel / right drag | Zoom / orbit |
| Two-finger pinch & twist | Zoom & rotate (cancels any active road chain without committing) |
| Left click / drag with a tool | Preview & paint / place; `Enter` finishes a road chain or confirms an A→B / Move preview |
| Touch long-press | Select the object under your finger and open its inspector |
| `Ctrl/⌘+C` / `Ctrl/⌘+V` | Copy selected building / place a validated duplicate |
| `Esc` / Android **Back** | Cancel chain → disaster aim → tool → drawer → selection → palette → cinematic → Pause |
| `Space` | Pause / resume |
| `1` `2` `3` `4` | Pause, 1×, 3×, 8× speed |
| `Ctrl/⌘+Z`, `Ctrl/⌘+Shift+Z` / `Ctrl/⌘+Y` | Undo / redo |
| `Ctrl/⌘+S` / `Ctrl/⌘+O` | Quicksave / quickload |
| `Delete` / `Backspace` | Demolish selection |
| `F` / `Shift+F` | Focus selection / focus city |
| `R` / `T` | Rotate building ±15° |
| `PageUp` / `]` and `PageDown` / `[` | Raise / lower road elevation |
| `G` / `V` / `M` / `C` | Toggle chunk grid / zone cells / minimap / cinematic mode |
| `+` / `-` | Zoom |
| `H` / `?` | Help |

Keyboard shortcuts are ignored while typing in text fields.

### Simulation clock

- **1 tick = 6 game minutes** (`10` ticks/hour, `240` ticks/day, `7,200` ticks per 30-day month, `86,400` ticks per 360-day year).
- Speeds are **`0 / 4 / 12 / 32` ticks per real second** (pause / 1× / 3× / 8×).
- New career cities start at **tick 80 = Day 1, 08:00** with **$90,000** (9,000,000¢). Month close happens at `tick % 7200 === 0`.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` / `npm run build` / `npm run preview` | Vite dev server / production build / preview |
| `npm run typecheck` | Strict TypeScript check (`src/` + `tests/`) |
| `npm test` | Fast unit + regression suites (14 files, 136 tests) |
| `npm run test:soak` | Multi-map deterministic soak (`CBP_SOAK_TICKS=1500` default; plains, river, coast) |
| `npm run bench` | Simulation tick & tool-preview latency benchmark → `test-results/perf-bench.json` (`CBP_BENCH_REPORT_ONLY=1` disables timing floors on shared CI) |
| `npm run chromium:check` | Verifies headless Chromium + WebGL2 (ANGLE/SwiftShader) availability |
| `npm run test:e2e` | Builds `dist/` and runs the 15-step Playwright browser E2E (screenshots + `e2e-report.json`) |
| `npm run test:master-tools` | Runs the 7-step A→B Connect / terrain / Move / long-press / History smoke against a temporary production preview (or `--url` / `CBP_E2E_URL`) |
| `npm run test:assets-online` | 23-check production online/Manager/ZIP/animation/offline/landscape Asset Studio workflow |
| `npm run verify` | `typecheck` → unit tests → `build` → `test:e2e` → Asset Studio/OGC → online Asset Studio → realism → master tools |
| `npm run android:toolchain` | Fetches & SHA-256-verifies the pinned CLI Android toolchain into `.cache/android-toolchain` |
| `npm run android:assets` | Builds the web app and stages offline assets into `android/app/build/assets` |
| `npm run android:apk` | Full debug APK build (web build + Java + DEX + pack + sign + verify) → `dist-apk/` |
| `npm run verify:apk` | Deep APK rebuild verification (incl. embedded ES2017 parse + full DEX disassembly) + tamper-rejection self-test |
| `npm run check:compat` | Proves every `dist/` JS chunk parses as ES2017 (Android WebView 61+) and legacy shims/boot guard are present |
| `npm run verify:all` | `verify` + `verify:apk` |

## Android APK (no Gradle / Android SDK required)

The Android shell is a small dependency-free `MainActivity` (`com.citybuilderpro.app`, **minSdk 24 / targetSdk 34**, `sensorLandscape`, `VIBRATE` + `INTERNET`) that loads the bundled web app offline from `https://appassets.androidplatform.net/index.html`. Internet is used only for user-initiated Asset Studio provider/viewer traffic. It wires hardware **Back**, `onPause` background saves, external HTTPS source links to the system browser, and multi-file **Storage Access Framework** import/export through a per-launch token-gated JavaScript bridge (request codes `4102` / `4101`). Third-party Sketchfab frames cannot read the app-frame token; third-party cookies are disabled, Safe Browsing is enabled, and broad storage/camera/mic/geolocation permissions are not granted.

Because this project targets reproducible builds in restricted environments, `scripts/` implements the full APK pipeline directly:

1. **Pinned, hash-verified toolchain** (`scripts/toolchain-lock.json`): Eclipse ECJ (`-1.6` → 8 `.class` files), `dx_ta.jar` (or `d8` when supplied), `aapt2` (from `aaptjs3@2.0.2`), exact **API-34 `android.jar`** (Sable/android-platforms), and **OpenJDK 17 + `keytool`** (from the `jdk4py` manylinux wheel).
2. **Web asset staging** (`sync-android-assets.mjs`) — minified `dist/` only (source maps excluded), plus `asset-manifest.json`.
3. **Packing** (`apk-pack.py`) — binary `AndroidManifest.xml` + resources from `aapt2 link`, `classes.dex`, and `assets/www/*`, with 4-byte entry alignment and aligned STORED entries required by v1 signing.
4. **Signing** (`sign-apk.mjs` + `apk_sign_ts`) — JAR **v1**, and APK Signature Scheme **v2 + v3** with AOSP-compatible chunk digests and algorithm-ID matching.

```bash
# Debug APK (auto-generates a local debug key in .cache/android-toolchain/keys)
npm run android:apk
node scripts/build-apk.mjs --deep        # adds independent androguard verification when installed

# Release APK (debug keys are refused for --release; RSA >= 2048, key must match cert, expiry > 24h)
export CBP_PRIVATE_KEY_PEM="$(cat release.pk8.pem)"
export CBP_CERT_PEM="$(cat release.x509.pem)"
node scripts/build-apk.mjs --release --deep
# ...or: CBP_PKCS12=/path/release.p12 CBP_STORE_PASSWORD=... node scripts/build-apk.mjs --release

# Verify any APK (v1/v2/v3 + AOSP digests + OpenSSL CMS + badging + asset parity + tamper self-test)
node scripts/verify-apk.mjs dist-apk/city-builder-pro-0.1.0-debug.apk --deep --self-test
```

Optional external verifiers are detected automatically: `aapt2`, OpenSSL CMS, `apksigner`, `zipalign`, and **androguard** (`pip install --target .cache/android-toolchain/py-verify androguard` enables the independent Python v1/v2/v3 parser for `--deep`).

**Never commit private keys.** `.gitignore` excludes `*.keystore`, `*.jks`, `*.p12`, `*.pk8`, `*.x509.pem`, `dist/`, `dist-apk/`, `android/app/build/`, and `.cache/`.

## Android compatibility & boot diagnostics (v0.1.1+)

`v0.1.0` shipped ES2020 syntax (`??`, `?.`) and used `Object.fromEntries` / `Array.prototype.at` at module-load time. Devices with an older **Android System WebView** could not parse the bundle and stayed on the splash screen. Since `v0.1.1`:

- The web bundle is transpiled to **Chrome 61 / ES2017** and every emitted chunk (including the copies **inside the APK**) is machine-verified with `acorn` to parse as ES2017.
- ES5 shims for `globalThis` and `Object.fromEntries` run before the module bundle; no post-ES2017 builtins are required to boot (covered by an E2E step that deletes them).
- An **ES5 boot guard** in `index.html` catches script/resource errors, promise rejections, missing ES-module support, missing WebGL2 and 45-second timeouts, and shows a readable on-screen report (WebView/UA, WebGL2 support, Android bridge info) instead of hanging.
- `MainActivity` catches missing/broken **WebView provider** errors and main-thread crashes and shows a native report screen with a **Copy error report** button and an **Update Android System WebView** shortcut.
- The APK verifier additionally **fully disassembles every DEX method** with androguard.

### Startup auto-close hardening (v0.1.2)

A report from a **Vivo V23 on Android 15** showed the APK installing cleanly but **closing ~1 second after launch**, before `MainActivity`'s v0.1.1 crash UI could appear. `v0.1.2` addresses every stage around that window and guarantees a visible diagnostic instead of a silent close:

- **`CityApp` (`Application`)** installs a process-wide uncaught-exception handler **before any Activity or theme is inflated**, so crashes during `onCreate`, theme/splash inflation, or on any thread open a standalone **`FaultActivity`** with a readable report, **Copy error report**, **Retry**, and **Update Android System WebView** buttons.
- **On-disk boot breadcrumbs** (`app-onCreate` → `webview-created` → `loadUrl` → `page-started` → asset requests → `js:module-eval` → `js:webgl2-ok` → `js:boot-ok`) are cleared on the first rendered frame. If the process dies **natively** (GPU/WebView SIGSEGV, uncatchable in Java), the **next launch** detects the leftover trace and shows the **exact step it died on**.
- **`onRenderProcessGone`** is handled (WebView renderer OOM/crash shows the report instead of killing the app), and the API-26 `RenderProcessGoneDetail` override is isolated in a subclass ART only loads on API 26+.
- `loadUrl` is **posted until after attach/layout**, and optional calls (`setSafeBrowsingEnabled`, `setWebContentsDebuggingEnabled`) are individually guarded.
- **Signing switched to Google's official `apksigner` (Build-Tools 34.0.0)** — SHA-256 pinned and cross-checked against the SDK git-LFS digest — producing v1+v2+v3 signatures; `verify-apk.mjs` now runs `apksigner verify` as part of every build.

### Confirmed Vivo Android 15 startup crash & fix (v0.1.3)

The `v0.1.2` diagnostics captured the exact on-device crash on a **Vivo V2311 (Android 15 / SDK 35)**:

```
NullPointerException: DecorView.getWindowInsetsController() on a null object reference
  at com.android.internal.policy.PhoneWindow.getInsetsController(PhoneWindow.java:4284)
  at com.citybuilderpro.app.MainActivity.applyImmersive(MainActivity.java:276)
  at com.citybuilderpro.app.MainActivity.onCreate(MainActivity.java:126)
```

**Root cause:** `applyImmersive()` called `Window#getInsetsController()` **before `setContentView()`**, while the `DecorView` was still `null`. Vivo's Funtouch OS 15 `PhoneWindow` dereferences `mDecor` without a null check (stock AOSP tolerates it).

**Fix in `v0.1.3` (0.1.3 / versionCode 4):**
- `applyImmersive()` now runs **after `setContentView()`**, and is re-applied via `root.post(...)` once the view is attached.
- `applyImmersive()` uses null-safe `window.peekDecorView()` + `decor.getWindowInsetsController()` instead of `Window#getInsetsController()`, and the whole cosmetic call is wrapped in `try/catch (Throwable)` so no OEM insets quirk can ever abort startup.
- `tests/android-shell.test.ts` adds regression guards for immersive-after-decor ordering, the process-wide crash guard, and API-26 `RenderProcessGoneDetail` isolation.

## Verification status

Measured in the development sandbox (Linux x86-64, Node 22, headless Chromium **141** with **ANGLE / SwiftShader** software WebGL2):

| Layer | Result |
| --- | --- |
| TypeScript | `tsc --noEmit` clean across `src/` and `tests/` |
| Unit + regression | **136 / 136 passing** (14 Vitest files), including save/load parity, A→B obstacle detours & highway ramps, plateau/lake terrain, district undo, goods freight, building edit identity, atomic marquee undo, touch long-press, transit gateway/line-delete/load rider integrity and water T-junction topology |
| Deterministic soak | **3 maps × 1,500 ticks** (plains, river, coast): twin-run digest parity, disasters + mid-run edits/undo/redo, export→import→continue twin parity, integrity & vehicle-pool bounds — all passing |
| Performance bench | ~**350 ticks/sec** on a populated town (p50 ≈ 2.7 ms, p99 ≈ 4.7 ms per tick), ~3,250 road previews/sec — recorded in `test-results/perf-bench.json` (hardware-dependent, not a guarantee) |
| Browser E2E | **15 / 15 steps passing** against the production `dist/` build: menu/button audit, new-city dialog, speed keys, mouse road chain + exact-cent undo/redo, touch pinch/twist, city growth, inspector repair & upgrade, all 24 overlays, unread alerts, save/rename/export/reload/import/tamper-reject, WebGL context loss & restore, phone landscape & portrait — **0 console errors, 0 page errors, 0 WebGL warnings** |
| Online Asset Studio browser E2E | **23 / 23 checks passing** (`tests/e2e/asset-library-online.mjs`): real WebGL previews/stats, HTML5 drag-to-map, byte-exact official KayKit glTF→GLB→gameplay, animated live-renderer playback, attribution-safe dedup, custom presets, Manager layout/protection, ZIP companions, zero-network IndexedDB restore, missing-asset warnings, eight truthful sources, official Sketchfab embed, Android landscape, clean button/error audits |
| Master-tool browser smoke | **7 / 7 steps passing** (`tests/e2e/master-tools-smoke.mjs`): drag & tap A→B review-before-commit, real obstacle detour + `Esc` no-spend cancel, terrain falloff/target controls, inspector Move with ID preservation, touch long-press selection, Construction History audit — 0 console/page errors |
| Working-tree Android debug APK (`0.2.0`, versionCode 5; unreleased) | **56 checks PASS (`--deep`)** — ECJ compile, DEX, `aapt2` badging, v1+v2+v3 signatures, AOSP v2/v3 digests, OpenSSL CMS, **official Google `apksigner verify`**, androguard deep DEX disassembly, `apktool` resource/manifest decode, `dist/` asset parity, recorded SHA-256; verifier self-test rejects flipped JS bytes and corrupted signing blocks |

**Not yet verified / known limits:**

- The published **`v0.2.0-debug`** APK predates Asset Studio. The working-tree APK passes static/signature/DEX verification, but **neither version has been installed on a physical Android device in this session**; touch feel, real provider networking, SAF multi-file import, and WebView performance still need on-device validation.
- **Remaining simulation depth:** transit is still single-line per trip (no timed multi-line transfer ticketing), and cargo-rail export / regional tourism economies are basic rather than full reservation marketplaces.
- **No physical Android device run yet** (`physicalDeviceTested: false` in `dist-apk/build-report-debug.json`). WebView runtime, SAF flows, and touch feel should be validated on real hardware before a store release.
- Signing and verification use **Google's official `apksigner.jar` (Build-Tools 34.0.0)** fetched via the pinned npm `@postar/apktool-node@0.3.4` tarball (`npm run android:toolchain`). The standalone `zipalign` binary is not installed; STORED-entry 4-byte alignment is instead enforced by `scripts/apk-pack.py` and asserted by the verifier.
- The online Asset Studio E2E uses routed Poly Haven/Sketchfab API responses and **byte-exact official KayKit fixtures** so results are deterministic. Unrestricted live Poly Haven downloads were not exercised in this host-restricted sandbox; verify them once in a normal browser/device network.
- Headless E2E uses **software rendering (SwiftShader)**, so its frame rates (≈17–33 fps under adaptive scale) are a CPU-rendering floor, not representative of real GPUs.
- The GitHub Actions workflow in `.github/workflows/ci.yml` is provided for hosted runners; it was not executed from this sandbox.

## Project layout

```
src/sim/          Deterministic, engine-independent simulation (roads, traffic, zoning, utilities,
                  buildings, population, services, transit, economy, disasters, weather, world)
src/render/       Three.js renderer (chunked terrain, instanced buildings/roads/infra, overlays, camera)
src/input/        Unified mouse / touch / keyboard input router
src/app/          Tool state machine, controller, Android bridge, lifecycle & context-loss handling
src/assets3d/     49-category catalog, PBR builders, verified providers, GLB/ZIP packaging, IndexedDB
src/ui/           HUD, Asset Studio + 3D inspector, palettes, dialogs, minimap, icons
src/persistence/  Checksummed two-phase SaveManager + autosave + .cbpsave export/import
android/          Dependency-free Android WebView shell (Java + resources + manifest)
scripts/          Pinned Android CLI toolchain, APK pack/sign/verify, headless Chromium setup
tests/            Vitest unit/regression suites, multi-map soak, perf bench, Playwright E2E
docs/             Architecture & design invariants
```

See **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** for module boundaries, determinism rules, the rendering/context-restore contract, save format, and the APK signing pipeline.
