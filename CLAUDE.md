# Procedural World

An infinite, seeded 3D world in the browser: TypeScript, Three.js used only for rendering, Vite. All generation code (noise, terrain, erosion, biomes, vegetation, physics) is our own. See README.md for how the pipeline works.

## Commands
- `npm run dev`: dev server at http://localhost:5173 (`?seed=N&debug=1` exposes `window.__world`; `?island=N` sets the island size in m, default 2000, `0` is the infinite world)
- `npm run build`: both tsconfigs type-checked, then `vite build` into `dist/`
- `npm test`: Node unit tests in `tests/`. These cover chunk seams, determinism, erosion and vegetation.
- `npm run walktest`: checks in the running app (headless Chrome): walking physics, collision, swimming
- `npm run perf [-- --unthrottled | --gate]`: frame-time benchmark at 2560×1440
- `npm run shots -- <name> [--only=a,b] [--size=WxH] [--preview]`: screenshot presets into `screenshots/<name>/`
- **`npm run verify`**: the gate every step must pass before a commit. It runs the build, tests, walktest and the perf gate (about 70 s). `--quick` runs only the build and tests.

## How we work (see docs/PLAN.md)
- One step at a time. Before a stage, agree on its verification with the user and write it into docs/PLAN.md.
- After each step:
  1. Run `npm run verify` plus the stage's agreed checks.
  2. Commit.
  3. Tick the step in docs/PLAN.md and log decisions or deviations there.
  4. The user runs `/clear`.
- Never put progress in your head only: a fresh session knows only CLAUDE.md, docs/PLAN.md and the code.
- If a step can only pass by changing the plan, stop and ask.
- Screenshots: use only the presets the stage needs, at the agreed size (default 1024x576; full size only for fine detail). Don't re-shoot the same view repeatedly. `screenshots/` is git-ignored.
- Prefer numeric checks (tests, walktest, perf gate) over screenshots wherever a property can be measured.

## Rules that must hold
- **Strict TypeScript, no `any`.** Uses TS 7 with `erasableSyntaxOnly`, so no enums or parameter properties. Imports use `.ts` extensions.
- **Determinism:** generation is a pure function of (seed, world position).
  - Use only integer hashing from `src/core/rng.ts` and noise from `src/noise/`.
  - Never use `Math.random`, and never let results depend on order.
- **Chunk borders must be bit-identical.**
  - Anything that changes terrain after erosion (planned rivers, roads, town pads) must be a deterministic per-sample function of world position.
  - It must also be applied to the padded margin.
  - The seam tests in `tests/terrain.test.ts` enforce this.
- **Pure modules stay three-free:** `config.ts`, `noise/`, `terrain/heightfield.ts`, `terrain/island.ts`, `erosion.ts`, `chunkGen.ts`, `sampling.ts`, `biomes/`, `sky/biomeAtmosphere.ts`, `vegetation/{placement,species,models}.ts`, `world/` and `towns/buildingMesh.ts`. They run in workers and in Node tests.
- **Floating origin:** render space is world minus an origin that is a multiple of 1024 m; y is never shifted. Textures tile at sizes that divide 1024 m.
- **Performance:** 60 FPS at 1440p on an M-series Mac. No per-frame allocations in hot paths. Every shader program is compiled at start-up (`App.warmUpShaders`); the perf gate fails if a program compiles mid-game.

## Code map
- `src/app.ts`: wires the systems together, frame loop, debug API (`installDebugApi`)
- `src/terrain/`:
  - heightfield (`TerrainShape`), `island` (island mask, coastal relief and size toggle), erosion, `chunkGen` (worker-side generation: erosion, then pads)
  - `workerPool` / `chunk.worker` (also computes the island plan once and broadcasts it), `chunkManager` (loading, LOD, upload budget; island chunks wait for the plan)
  - `lodGrids` + `shaders/displace.glsl`, `terrainMaterial` + `shaders/terrain.frag.glsl`
- `src/biomes/`:
  - `regions.ts`: the region map (temperature poles, Voronoi cells, Whittaker table, blending)
  - `biomes.ts`: the biome set, its per-sample overlays (`composeBiomeWeights`), material, grass and fog tables, and their GLSL (`biomeGlsl`)
  - `search.ts`: `findBiome`, `findBiomeBorder`, `findMeadow` (debug API and scripts)
- `src/vegetation/`:
  - placement (runs in workers), species (with odds per biome), models
  - `vegetation.ts`: instanced drawing; the simplified and distant models are read from a texture by vertex index
  - `grass.ts`
- `src/world/` (island plan, pure):
  - `islandPlan.ts`: `planIsland(shape)` scores sites on a 16 m grid and places towns, villages, hamlets and lone buildings in turn
  - `towns.ts`: layouts (streets with height profiles, the square, lots, pads), `SiteGround` (2 m Layer 0 heights plus validity)
  - `buildings.ts`: building kinds, doors, furniture, loot spots, floor flood fill
  - `loot.ts`: spawn chance and tier odds per site kind
  - `geometry.ts`: oriented rectangles
  - `pads.ts`: the post-erosion pad overlay (flat footprints, street surfaces, mitred road and track pads, skirts) and the per-chunk surface mask (distances to streets, roads and footprints; paved and wear; offset across roads) that the terrain and grass shaders read
  - `roads.ts`: the road network (R1), `roadSpots.ts`: road spots for the debug API
- `src/towns/`: `buildingMesh.ts` (pure; workers merge each chunk's buildings and structures into one mesh), `townRenderer.ts` (one mesh and draw call per chunk) and `shaders/building.*.glsl`
- `src/water/`: sea-level plane, depth atlas, planar reflection
- `src/sky/`: atmosphere lookup table, sun and moon, shadows, fog uniforms (`shaders/world.glsl`), biome fog easing (`biomeAtmosphere.ts`)
- `src/render/hdrPipeline.ts`: half-float MSAA target and tone mapping
- `src/player/`: fly and walk controllers; `WalkWorld` is the collision interface
- `scripts/`: Playwright shots, perf, walktest, verify. `tests/`: Node tests (no framework).

## Gotchas
- Scripts (walktest, perf, shots) run on the infinite world (`island=0`) unless `--query=island=N` is given; their searches need biomes a small island may lack.
- After teleporting the camera in a script, call `waitFrames(page, 3)` before `waitSettled`, or the old position still looks settled.
- `smoothstep(a, b, x)` with `a >= b` is undefined in GLSL. Guard ranges.
- Timer queries are unreliable on ANGLE Metal; measure with `npm run perf -- --unthrottled` instead.
- Headless Chrome uses the real GPU (ANGLE Metal) through `scripts/browser.ts`.
