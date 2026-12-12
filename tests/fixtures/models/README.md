# Import test fixtures

- `kaykit-building_A.fbx` — KayKit City Builder Bits 1.0 by Kay Lousberg, **CC0 1.0**.
  Upstream path: `addons/kaykit_city_builder_bits/Assets/fbx(unity)/building_A.fbx` in
  <https://github.com/KayKit-Game-Assets/KayKit-City-Builder-Bits-1.0>.
  Used by `tests/e2e/assets3d-smoke.mjs` to exercise the real binary FBX import path.
- `../remote-kaykit/` — official `building_A.gltf`, its declared `.bin`/texture, and CC0 license from
  `KayKit-City-Builder-Bits-1.0` at commit `63976910ca04d16f0fc531b9c614244be8128713`.
  Used by `tests/e2e/asset-library-online.mjs`; Git blob SHA-1 and file SHA-256 identities are recorded in `source.json`.
