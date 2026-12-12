# Asset Studio architecture & trust boundaries

Asset Studio adds editable city models without turning remote catalogs into trusted game code. The simulation and city saves remain local and deterministic; a remote model becomes gameplay content only after validation, dependency packaging, local storage, and normal placement checks.

## Workspaces

- **My Assets** — original procedural PBR models, bundled CC0 models, downloaded models, user imports, and saved custom presets. Supports search across 49 city categories, interactive 3D inspection, click-to-place, HTML5 drag-to-map, transform/snap controls, and multi-place.
- **Online Library** — Poly Haven live CC0 catalog, a generated commit-pinned KayKit CC0 manifest, official Kenney/Quaternius free-pack links with ZIP import, and anonymous Sketchfab metadata search with official embeds.
- **Manager** — downloaded/imported/custom/favorite/recent/duplicate filters, device/quota usage, rename/favorite/preview/place, in-use protection, unused cleanup, and missing-model recovery guidance.
- **Sources** — verified source capabilities and limitations. Mint3D and Vinish are explicitly listed as unavailable because their official sites are not model libraries.

A category is a taxonomy/filter contract, not a claim that every provider has content in all 49 categories. Empty results explain the next valid action (broaden the filter, choose another source, or import a file/ZIP).

## Provider policy

| Provider | Catalog/preview | Direct anonymous archive/model download |
| --- | --- | --- |
| Poly Haven | `api.polyhaven.com`; thumbnails only from `cdn.polyhaven.com` | Yes: resolve `api.polyhaven.com/files/<id>` immediately before download; only HTTPS `dl.polyhaven.org` file URLs; verify declared MD5 and byte size |
| KayKit | Bundled generated manifest, commit-pinned to official `KayKit-Game-Assets` repositories | Yes: only HTTPS `raw.githubusercontent.com/KayKit-Game-Assets/<repo>/<40-char-commit>/...`; all declared glTF dependencies packaged into GLB |
| Kenney | Official free-pack page | No guessed endpoint: user downloads the free ZIP, then imports it locally |
| Quaternius | Official free Standard pack page | Same explicit ZIP flow; paid Source/Patron edition is excluded |
| Sketchfab | Anonymous `api.sketchfab.com/v3/search?type=models&downloadable=true`; official `sketchfab.com/models/.../embed` only | No: archive endpoints require the user's Sketchfab account/OAuth; UI says sign-in is required |
| CGTrader | Public model-page link-out | No anonymous downloader or authentication bypass |

Runtime URL guards reject HTTP, credentials in URLs, unapproved hosts, and unpinned/forked KayKit URLs. Remote API text is treated as data and escaped before rendering.

KayKit repository `icon.png`/sample images are pack-level marketing art, not guaranteed individual-model renders. They are intentionally **not** presented as per-model thumbnails; cards offer an on-demand interactive 3D preview instead.

## Import and packaging pipeline

1. Detect GLB, glTF, FBX, OBJ, or ZIP. For multi-file selection/ZIP, normalize case-insensitive relative paths and resolve companions relative to the declaring model.
2. Reject archive traversal (`../` escaping the archive), absolute/external companion URLs, unsupported required decoders (for example Draco), truncated buffer ranges, missing dependencies, and budget overruns.
3. Package remote/multi-file glTF into one **self-contained binary GLB**. Never persist a bare `.gltf` whose sibling files could be lost.
4. Inspect triangles, materials, textures, physical dimensions, PBR presence, and animation clips. Load through Three.js, cap active texture size, and build three LODs (meshopt simplification for imported meshes).
5. Compute a length-framed SHA-256 content identity over root + MTL + ordered companion bytes. Web Crypto is used on secure origins; a reference-tested pure SHA-256 implementation covers plain-HTTP LAN previews.
6. Store bytes and attribution in IndexedDB. A placed model references its local asset ID; restoring gameplay does not re-download the model.

### Duplicate and attribution rules

- Same provider `sourceId` + revision reuses the saved asset.
- Same content hash reuses bytes **only when license and attribution also match**. Identical geometry exported under different author/license labels must not inherit the wrong credit.
- Same bytes retained under distinct attribution records appear in **Manager → Duplicates** for review.
- v1 imports migrate to schema 2 as `Unverified — user supplied`; migration never invents CC0 or another license. Missing legacy content hashes are computed and persisted on load.

## Local storage

IndexedDB database: **`cbp-3d-assets`**, version **2**

- `models` (`keyPath: id`) — schema-2 `ImportRecord`: self-contained bytes, optional OBJ companions, display/file names, category/tags, footprint/height, measured geometry/LOD/texture/animation metadata, provider/source/revision/page URL, license/attribution, SHA-256, byte size, and UI timestamps/favorite state.
- `presets` (`keyPath: id`) — base asset ID plus name/category and player scale/Y-rotation/elevation. Preset transforms are applied once; base dimensions are not pre-scaled a second time.
- `prefs` (`keyPath: id`) — UI preferences for procedural/bundled definitions.

If IndexedDB is unavailable, a clearly reported in-memory fallback keeps the current session usable. Storage failures never prevent the procedural catalog from loading. A missing local record referenced by a placed model triggers a Manager/toast warning rather than a silent empty scene.

## Runtime rendering and placement

- The preview inspector mounts its own bounded Three.js canvas with orbit, front/side/top/isometric angles, zoom, turntable, textured/clay modes, measured stats, animation clip/play controls, license, and attribution.
- Placed animated models use skeleton-safe clones and `AnimationMixer`; they bypass static instancing.
- Repeated static imported models use instancing at the shared threshold; distant instances switch through three LODs.
- Solid models use rotated separating-axis OBB collision and road clearance. Road-oriented buildings require valid frontage. Overpass/ground/non-solid category policies remain explicit.
- Move/Duplicate/Replace and custom presets use the same undoable gameplay commands as other buildings.

## Budgets

| Resource | Limit |
| --- | --- |
| Packed GLB | 48 MB and 2,000,000 triangles |
| Active texture dimension | 1,024 px |
| ZIP input / expanded contents | 96 MB / 256 MB |
| Single remote dependency | 64 MB |
| Prepared remote preview cache | 3 models (LRU) |
| Loaded local template cache | 28 models (LRU) |
| Generated local thumbnails | 192 × 144 |
| Static instancing threshold | 4 placements |

Pause/resume uses exact HTTP byte ranges while the page/session remains alive. Resuming an interrupted download after a full app restart is intentionally not claimed.

## Android network and embed isolation

Core gameplay remains bundled and offline. `INTERNET` is declared solely so user-initiated provider catalog/download/viewer actions can work; there is still no broad storage permission, game backend, account, or telemetry.

Legacy WebView JavaScript interfaces are visible to every iframe, and Java cannot reliably determine which frame called an interface method. Therefore:

- Every native `AndroidSaveBridge` method requires a cryptographically random per-launch token, compared in constant time.
- The token is carried only in the main app frame's URL fragment (`#cbp-native=...`). Fragments are not sent in HTTP `Referer`, and a cross-origin Sketchfab frame cannot read parent `location` or parent JavaScript globals.
- External HTTPS model/license links open in the system browser; non-HTTPS navigation is refused.
- Only official Sketchfab HTTPS embeds are permitted as external app iframes; Fetch Metadata iframe destinations for other hosts are blocked where supported.
- Third-party cookies are disabled, Safe Browsing is enabled, file access is disabled, and camera/mic/geolocation requests are denied.
- SAF file import preserves all selected `ClipData` items for glTF + `.bin` + textures and accepts ZIP/model/image MIME types without broad storage permission.

## Verification

```bash
npm run typecheck
npm test                              # 14 files / 136 tests
npm run build                         # includes ES2017 output parser check
npm run test:assets3d                 # original Asset Studio + OGC smoke
npm run test:assets-online            # 23 production-browser checks
npm run verify:apk                    # build + deep DEX/signature/tamper verification
```

`tests/e2e/asset-library-online.mjs` runs a real production Vite build in Chromium/WebGL2. It uses routed Poly Haven/Sketchfab responses for deterministic CI and **byte-exact official KayKit files** pinned in `tests/fixtures/remote-kaykit/` (upstream Git blob identities recorded in `source.json`). It verifies actual preview rendering, live gameplay placement/animation, IndexedDB offline restoration with zero provider model requests, ZIP import, Manager, responsive layout, and error/button audits.

The host-restricted development sandbox does not permit unrestricted live Poly Haven/Sketchfab traffic, so routed tests are not represented as live-provider uptime tests. Run one real Poly Haven search/download and the Sketchfab viewer on a normal network, and validate SAF/WebGL/touch behavior on a physical Android device before release.
