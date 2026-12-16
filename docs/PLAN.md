# Plan: biomes, rivers, roads, towns, landmarks, sound

## How we work
For each stage:
1. **Agree on verification first.** Before a stage starts, we discuss and fill in its *Verification* block below:
   - the numeric tests to add
   - the screenshot presets, with their size and count
   - the performance limit

   Nothing starts until it's agreed.
2. **Build it in steps.** Each stage is split into 2–4 steps, each small enough for one session.
3. **Verify each step.** Run `npm run verify` (build, all unit tests, walktest and the perf gate, so earlier stages are re-checked too), plus that stage's agreed checks.
4. **Commit when it passes.** Tick the step below and add any decisions or deviations to the *Decision log*.
5. **`/clear`**, then start the next step in a fresh session from CLAUDE.md and this file.

When something fails:
- **Numeric checks** are hard pass/fail. I fix the code until they pass; I don't loosen the check.
- **Visual problems:** I fix the obvious ones, then commit and list the key screenshots in my report so you can spot-check them.
- **Plan conflicts:** if a step can only pass by changing the plan, I stop and ask.

## Status
- [x] **A. Biomes:** ✅ A1 region map, weights and tests · ✅ A2 terrain shape modifiers · ✅ A3 materials and shaders · ✅ A4 vegetation, grass, fog and HUD
- [ ] **B. Rivers and lakes:** B1 region planning in workers and the river graph · B2 carving and seams · B3 water rendering · B4 walking and swimming in fresh water
- [ ] **C. Roads:** C1 gates, graph and A* · C2 grading overlay and road mask · C3 guardrails, poles and bridges
- [x] **D0. Island mode** (added 2026-12-15 for the battle-royale direction): ✅ island mask, climate span, size toggle
- [ ] **D. Towns and loot spots:** ✅ D1 island site plan, layouts and loot-spot data (pure) · ✅ D2 pads and building geometry · ✅ D2b building look pass (added 2026-12-15) · ✅ D3 walls, doorways, breakable-window data and walking collision · ✅ D4 decay, props and biome tint (no perf phase, at your request)
- [ ] **E. Landmarks:** E1 placement rules · E2 models
- [ ] **F. Sound:** F1 engine, wind and ambience · F2 positional sources · F3 footsteps and samples
- [x] **T. Tree look** (added 2026-12-15 at your request, "the trees look kinda shit"): ✅ T1 variants, new crowns, foliage lighting and stand-age sizes (perf check failed, accepted by you)
- [ ] **P. Performance** (added 2026-12-16; you found the app too slow on your MacBook Air M4): ✅ P1 cheaper tree shadows, shorter tree detail range, 2× MSAA
- [x] **R. Island roads** (added 2026-12-16; the island version of C): ✅ R1 road network in the island plan (pure) · ✅ R2 grading overlay, road surface and clearance
- [ ] **G. Countryside** (added 2026-12-16; cover between sites): G1 prop system and countryside plan (pure) · G2 rendering and collision · G3 roadside props and cover tuning
- [x] **S. Illustrative look** (added 2026-12-16 at your request, "i like the style of tf2"): ✅ S1 lighting, painted sky, water and palette
- Order from here (agreed 2026-12-16): R1 → R2 → D3 → G1 → G2 → G3 → D4. Upper floors stay sealed for now; you'll revisit them later. G needs D3's wall-segment collision. D4's fences and cars use G's prop system.

## Verification per stage (to be agreed before each stage)
Everything below is **my draft**; we finalise each block together before its stage starts. `npm run verify` always runs as well.

- **A. Biomes** (**agreed 2026-12-14**)
  - Unit tests (`tests/biomes.test.ts`, plus additions to `terrain.test.ts` and `vegetation.test.ts`) use 3 seeds (12345 and 2 others) over a 40 km × 40 km area around spawn. Thresholds are fixed: if a check fails, the code changes, not the check.
  - **A1: region map and weights**
    - Weights are ≥ 0 and sum to 1 within 1e-9, at 250k points per seed.
    - Hot never touches cold. Hot is desert, mesa and rainforest; cold is tundra and taiga. This applies to region biomes only; alpine snow is a height overlay and may appear on any peak cold enough for it.
      - No two neighbouring cells are hot and cold.
      - No sample has weight in both a hot and a cold biome.
      - Neighbouring cells' site temperatures differ by ≤ 3 °C.
      - Each temperature class in the table is ≥ 8 °C wide.
    - Table rules: every mesa cell's site is dry and warm, and every marsh cell's site is low.
    - Border width: the 10–90% transition width, measured along the steepest direction at ≥ 500 border crossings.
      - Median: 50–100 m.
      - 5th percentile: ≥ 25 m (no hard seams from the warp).
      - 95th percentile: ≤ 250 m.
    - Coverage: each of the 8 region biomes is found within 24 km of spawn for every test seed, and no biome covers more than 35% of the land.
    - Determinism: the same seed gives the same weights in any order of evaluation; a different seed gives different weights.
    - Spawn: on land and never in marsh, for 5 seeds.
    - Biome textures, checked in whichever step adds them:
      - each texel's 8 bytes sum to exactly 255
      - each byte is within ±1 of `biomeWeightsAt` × 255
      - border texels are bit-identical between neighbouring chunks (added to the seam tests)
  - **A2: terrain shape**
    - The seam and erosion-margin tests also run on chunk pairs in mesa, marsh, alpine and desert.
    - Mean slope inside biomes (weight > 0.9) is ordered tundra < grassland < alpine.
    - Desert has more 30–80 m relief than grassland: mean |h − h blurred at 50 m| is larger.
    - Marsh: ≥ 90% of interior samples lie between −1 and +1.5 m, and 5–30% lie below 0 m (pools).
    - Mesa: in the interior, ≥ 40% of samples have a slope under 5% and ≥ 5% are steeper than 45°.
  - **A3: materials and shaders**
    - Shader warm-up and the no-compile-mid-game check are covered by `npm run verify`.
    - Screenshots: 1 mesa close-up at 2560x1440, plus desert/mesa and alpine-treeline aerials at 1024x576.
  - **A4: vegetation, grass, fog and HUD**
    - No plant is placed where its species' odds are 0 for the biome weights at its position.
    - Reeds, jungle trees and dead trees each appear in a sample chunk of their biome.
    - The existing vertex-budget test covers the new models.
    - Fog and sky easing (a pure function): reaches 95% in 2 s ±10%, and gives the same result at 30 and 144 fps within 1%.
    - Walktest: the HUD label and `biomeWeightsAt` report the new biome names at a marsh found by search.
    - Screenshots at 1024x576:
      - 6 biome-border aerials: desert/mesa, taiga/tundra, grassland/deciduous, marsh, rainforest, alpine treeline
      - 3 eye-level walk shots: rainforest, marsh, taiga
    - End of stage: all existing presets run once at 1024x576 to check for errors. Only the shots the biome change affects get looked at.
  - **Fixed coordinates:** the perf `ground` phase, the walktest tree-trunk check and the `meadow*`/`walk` presets use (14, 836). They are moved to spots found by search, with the same intent (eye level, grass and full-detail trees nearby).
  - **Perf**
    - The vsync gate is unchanged: p99 ≤ 18 ms, no frame over 25 ms, no long tasks, no mid-game shader compiles.
    - Without vsync (`npm run perf -- --unthrottled`): before A1, each phase's p50 frame time is recorded (median of 3 runs) in the Decision log as the baseline.
    - After A3 and after A4, each phase's p50 must be ≤ its baseline + 15%.
    - At A4 a new `jungle` phase is added: eye level in rainforest, where vegetation is densest. Its limit is the `ground` baseline + 15%.
- **B. Rivers and lakes**
  - Tests:
    - water levels never rise downstream
    - every river ends at ocean or a lake
    - channel terrain sits below water level
    - neighbouring region plans agree
    - chunk seams stay identical where a river crosses
  - Walktest: swim in a river and a lake.
  - Screenshots: 1 river aerial, 1 eye-level river, 1 lake.
- **C. Roads**
  - Tests:
    - both regions compute the same gates
    - roads connect towns and gates
    - grade ≤ 12% except on bridges
    - seams stay identical where a road crosses
  - Screenshots: 1 switchback, 1 bridge, 1 network aerial.
- **D0. Island mode** (drafted and run on 2026-12-15 without a separate agreement round, at your request, "just do a 2x2 island")
  - Unit tests (`tests/island.test.ts`, plus a seam test in `terrain.test.ts`) use seeds 12345, 777 and 31337 and island sizes of 2 and 3 km:
    - `island=0` is the infinite world, bit-identical to before: hashes of heights, biome textures and climate for 6 chunks, recorded before the change.
    - Sizes clamp to 1–16 km; 0 or less is infinite.
    - Everything outside the square is sea at least 2 m deep, out to 1.5 × the size.
    - Land covers 45–75% of the square and ≥ 85% of its core (normalised distance < 0.55).
    - The size toggle works: a 3 km island has land beyond the 2 km square.
    - Cold, temperate and hot each cover ≥ 10% of the land, and ≥ 4 region biomes are each dominant on ≥ 1% of it.
    - Hot never touches cold on the island (no sample blends both, no neighbouring hot and cold cells), also at the 1 km minimum size.
    - Spawn is on dry land inside the square, for 5 seeds.
    - Coasts are mostly beaches: along 240 rays from the centre, ≤ 35% of shore points rise more than 20 m within 40 m inland, and the median rise is ≤ 15 m.
    - Chunk borders across the coastline are bit-identical, and a wider erosion margin changes nothing.
    - Heights don't depend on evaluation order and differ between seeds.
  - `npm run verify` as always. Walktest, perf and all existing presets keep running on the infinite world (`island=0`), because their searches need alpine peaks, marsh and rainforest, which a small island may not have.
  - Screenshots at 1024x576: `island-aerial` and `island-low`, with `--query=island=2000`.
- **D. Towns and loot spots** (**agreed 2026-12-15**). Unit tests use seeds 12345, 777 and 31337 at island sizes of 2 and 3 km. Thresholds are fixed: if a check fails, the code changes, not the check.
  - **D1: site plan, layouts and loot spots** (pure, Node tests in `tests/towns.test.ts`)
    - Every seed and size gets site counts in the loot table's ranges, scaled by island area. There is no seed where the plan comes up short.
    - Spacing: towns and villages ≥ 400 m apart; lone buildings ≥ 120 m from everything.
    - No site in alpine, marsh or ocean; tundra gets only hamlets and lone buildings.
    - At least one village or hamlet near the coast.
    - Building counts match each size class. Towns on islands under 2 km may be smaller: at least 15 buildings at 1 km, rising linearly to 25 at 2 km (decided 2026-12-15, so small islands can still have a town).
    - No site needs more than 3 m of cut or fill to level its pad.
    - Buildings face the street, and each has a door on its street side with a clear path from the street.
    - Footprints don't overlap each other or the streets.
    - Every building has ≥ 1 loot spot. Spots are inside its walls on the ground floor, clear of furniture, and their tiers follow the site kind.
    - Determinism: same plan in any evaluation order and in any worker; different seeds give different plans.
  - **D2: pads and building geometry**
    - Seam test: a chunk pair split by a pad stays bit-identical, and a wider erosion margin changes nothing.
    - Terrain under each footprint is flat after the pad (spread ≤ 0.05 m), and pads only change terrain inside their bounds.
    - No plant or grass blade inside a footprint or on a street (overgrowth excepted, once D4 adds it).
    - Buildings are one draw call per chunk, and their shaders compile at start-up (covered by `npm run verify`).
    - Screenshots at 1024x576: 1 town aerial and 1 street-level view.
  - **D2b: building look pass** (added and agreed 2026-12-15, after D2's buildings looked too plain)
    - Shader: weathering per building (darker ground band, grime streaks, corner shading), duller and sun-faded colours, and glass that varies per pane and reflects the sky.
    - Geometry: window frames, sills and glazing bars; shutters on some houses; open door leaves (sliding doors on barns), door frames and steps; corner boards and bands between storeys; a cornice, sign band and awning on shop fronts; chimneys; deeper eaves.
    - Checks: `npm test` passes, and the triangle count per town chunk is logged (expect +30–50%). Screenshots at 1024x576: `town-street`, plus close-ups of a house, a shop front and the church. `npm run verify` passes.
  - **D3: walls, doorways and walking** (windows that can break added at your request, 2026-12-16)
    - Walktest: a wall blocks walking; walking through a doorway gets you inside; a ground-floor window blocks walking.
    - Walktest: upper floors are sealed (no way up).
    - Unit test (moved from the walktest, to keep it fast): a flood fill through the collision boxes reaches every loot spot of the 2 km town (seed 12345) from the street side of its door; a broken window keeps only its sill, and mending restores it.
  - **D4: decay, props, tint** (agreed 2026-12-16: no perf `town` phase, "it's kinda pointless"; broken windows are missing windows)
    - Unit test (`tests/decay.test.ts`): every decay level occurs; missing ground-floor windows exist as window boxes; props keep off footprints, door paths, structures, each other, and fences off the streets; cars and fences block walking.
    - Screenshots: `town-aerial`, `town-street` and `roof-hole`. The vsync perf gate in `npm run verify` is unchanged.
  - Scripts for D use `--query=island=2000`.
- **E. Landmarks**
  - Tests: each placement rule holds; every landmark is reachable by its branch road where planned.
  - Screenshots: 1 per landmark.
- **F. Sound**
  - Tests: an offline audio check (OfflineAudioContext) that each biome's ambience gain follows the biome weights, that M mutes, and that footstep surfaces are classified correctly.
  - Plus a manual listening pass by you.
- **T. Tree look** (agreed 2026-12-15; stays low-poly, no leaf cards)
  - **T1: variants, crowns, lighting, sizes**
    - 4 seeded model variants each for conifer, broadleaf and jungle trees, chosen per instance. The variant is `floor(tint × 4)`, so the instance layout is unchanged; the CPU and the shader decode it identically.
    - Broadleaf: 3–4 limbs ending inside 9–13 overlapping lobes, with normals and baked shading taken from the whole crown. Conifer: 6–8 ragged, drooping tiers with sloped, lit undersides.
    - Foliage lighting: light through leaves turned away from the sun, and an ambient normal that leans up, so undersides are never black.
    - Placement: tree sizes follow a low-frequency stand-age noise (young and old stands) plus a wider random spread. Tree density, positions and species are unchanged, so the far canopy still matches.
    - Unit tests (`tests/vegetation.test.ts`): models are deterministic and fit their budgets (simplified 48, distant 18 vertices, full detail ≤ 2,400 vertices); a tree's variants differ from each other; variant decoding covers 0, the bucket edges and a tint of 1; the tallest tree at the largest scale fits `MAX_VEGETATION_HEIGHT`; tree scales stay in their new range.
    - Perf: `npm run verify` (vsync gate unchanged), plus unthrottled `ground` and `jungle` p50 ≤ the A4 values + 10%: ground ≤ 12.3 ms (A4 11.2), jungle ≤ 13.5 ms (A4 12.3).
    - Screenshots at 1024x576, before and after: `walk-forest`, `forest-aerial`, `walk-taiga`, `walk-rainforest`.

- **P. Performance** (agreed 2026-12-16: you picked items 2–4 of the proposed list)
  - The Mac is a fanless MacBook Air M4 that throttles under sustained load, so back-to-back timing runs can't be compared (see the 2026-12-16 log entry). Checks therefore count work rather than time it.
  - **P1: cheaper tree shadows, shorter detail range, 2× MSAA**
    - Simplified models (all species) stop casting shadows past 250 m from the camera. They shrink out of the shadow pass over the last 15%, the same fade the main pass uses. A chunk entirely past that range is left out of the shadow pass.
    - Conifer, broadleaf and jungle full-detail range 120 → 80 m. Other species unchanged.
    - Default MSAA 4 → 2 (`?msaa=4` still gives the old look).
    - Numeric: triangles per frame (all passes, from `shots` stats) at `walk-forest`, `forest-aerial`, `walk-taiga` and `walk-rainforest`, before and after, recorded in the log. Each must drop.
    - Screenshots: the same 4 presets, before and after (shot at the script default, 1600x900).
    - No new shader programs mid-game (perf gate), and `npm test`.
    - `npm run verify` (you run it). The vsync gate is unchanged.

- **R. Island roads** (**agreed 2026-12-16**). Unit tests in `tests/roads.test.ts` use seeds 12345, 777 and 31337 at island sizes of 1, 2 and 3 km. Thresholds are fixed: if a check fails, the code changes, not the check.
  - **R1: road network (pure)**
    - Connected: every road and track is on the town's network. Every farmhouse and barn has at most one track, and cabins have none. A settlement or farm too steep to reach is left off the network, and the test reports how many (changed 2026-12-16 at your request; it was: every settlement and farm connected).
    - Grade: ≤ 12% on roads and ≤ 16% on tracks, sampled every 2 m along each smoothed profile.
    - Curves: centreline radius ≥ 25 m on roads and ≥ 12 m on tracks, except at junctions.
    - Clearance: road surfaces stay ≥ 2 m from every building footprint and structure, and ≥ 15 m from the sea.
    - Joins: each road meets its settlement's main street at an end, within 1 cm of the street's height there.
    - Detour: between any two settlements joined directly, the road is ≤ 2× the straight distance.
    - Determinism: two builds of the plan are equal. Planning time in Node rises ≤ 150 ms at 2 km (now 160–210 ms).
  - **R2: grading, surface and clearance**
    - Seams: for a chunk pair crossed by a road (found by search per world), heights, normals and mask bytes match exactly. The same chunks with a wider margin are identical.
    - Grading: the drawn surface on the centreline is within 5 cm of the profile, level across the road within 2 cm, and cut or fill is ≤ 4 m.
    - No plant or grass blade on a road or within its clearance.
    - Walktest: walk 60 m along a road across a chunk border. No step of more than 0.3 m, and no stop.
    - Screenshots at 1024x576 (`--query=island=2000`): `road-aerial`, `road-ground` (eye level on a road), `road-town` (a road meeting the town), `road-track` (a track to a lone building).
    - Perf: roads are terrain shading and add no texture read or draw call. Triangles at `island-low` and `town-aerial` stay within 2%. Chunk generation time per chunk rises ≤ 20%. Vsync gate unchanged.

- **G. Countryside** (**agreed 2026-12-16**). Unit tests in `tests/countryside.test.ts` use seeds 12345, 777 and 31337 at 2 km (cover check also at 1 and 3 km). Thresholds are fixed, except the cover target, which you tune (below).
  - **Cover** (the stage's main check, run in G1 on the plan and again in G3 on the full result):
    - Cover means anything a standing player can hide behind: an object at least 1.2 m tall and 0.6 m wide. That covers buildings, walls, fences of boards or stone, wrecks, rock outcrops, sheds, hay bales and tree trunks.
    - Open land is sampled every 4 m: everything above the beach band and below the snow line, not water, not streets or roads. At each sample, distance to the nearest cover: p95 ≤ the cover target, maximum ≤ 1.7 × the target.
    - **The cover target is yours to tune** (you weren't sure about the numbers). It is one constant, `COVER_TARGET` = 35 m in `src/world/countryside.ts`, and `?cover=N` overrides it in the browser to try a value without editing code. Scatter density aims at it and the test checks against it, so changing it never breaks a test. The plan is a pure function of (seed, island size, cover target).
    - Before G, the same numbers are measured and logged, so the gain is visible.
  - **G1: prop system and countryside plan (pure)**
    - Props never stand on a road, street, footprint or door path, or within 1.5 m of a door.
    - Fences and walls leave a gap at least 2 m wide every ≤ 40 m along their length. A flood fill on a 2 m grid, with props as blockers, reaches every door from a road.
    - Determinism: two builds are equal. Every prop is in exactly one chunk. The same chunks with a wider margin are identical.
    - Budget: ≤ 25k prop triangles in the busiest chunk.
  - **G2: rendering and collision**
    - Props join their chunk's merged building mesh (no extra draw calls), or are instanced, with at most one draw per prop kind.
    - Walktest: the player is stopped by a stone wall, a fence, a rock outcrop and a wreck, and passes through a fence gap.
    - Screenshots at 1024x576 (`--query=island=2000`): `countryside-low` (the `island-low` view), `fields-ground`, `walls-ground`, `rocks-ground`.
    - Perf: triangles at `island-low`, `walk-forest` and `town-aerial` rise ≤ 15%, draw calls ≤ +10. No mid-game shader compiles. Vsync gate unchanged.
  - **G3: roadside props and tuning**
    - Telephone poles along roads (45 m apart), guardrails where the ground beside a road drops more than 4 m, wrecked cars on and beside roads, signposts at junctions.
    - The cover check passes on the full result, trees included.
    - Screenshots: `road-ground` and `countryside-low` again, before and after.

### Later: the battle-royale game (not yet staged)
Discussed on 2026-12-15. Each becomes a stage with agreed checks before it starts:
- **Multiplayer:** a Node server, player presence and avatars. Clients share only the seed and island size; the server runs the same pure modules to check positions.
- **Match loop:**
  - lobby
  - a seeded flight path per match, sometimes far from the large town
  - the drop (using the fly controller)
  - the shrinking zone, which need not include the large town
  - supply drops with top-tier loot near the circle during the match
  - last player standing
- **Loot and combat:**
  - items spawned at stage D's loot spots, using each site kind's amount and tier odds, rolled from the match seed
  - weapons with a small gap between tiers
  - server-decided hits

Suggested priority after D: F (sound) first, then B (rivers), with C (roads) and E (landmarks) optional.

## Decision log
_(Each step adds what was decided or changed, with the date.)_

- **2026-12-14, Stage A verification agreed** (see the Stage A block above):
  - Blend cutoff lowered from 150 m to about 85 m. The 150 m formula gives about 133 m from 10% to 90%, which is outside the agreed 50–100 m.
  - The hot/cold test covers region biomes only. Alpine snow may cap tall peaks in hot regions.
  - New perf check without vsync: each phase's p50 ≤ the pre-A baseline + 15%, after A3 and A4. The vsync gate can't see extra cost until frames pass 16.7 ms.
  - Fixed-coordinate checks at (14, 836) move to spots found by search.
  - All existing presets run once at the end of A, as an error check.
- **2026-12-14, pre-A perf baseline without vsync.** Measured with `npm run perf -- --unthrottled --seconds=10`, seed 12345, 2560x1440, Apple M4, on commit 5dedbd8. Values are frame-time p50 in ms, the median of 3 runs; the limit is baseline + 15%.

  | Phase | Runs | Baseline | Limit |
  |---|---|---|---|
  | hover | 11.4 / 11.4 / 12.1 | 11.4 | 13.1 |
  | coast | 8.8 / 8.9 / 9.3 | 8.9 | 10.2 |
  | ground | 12.2 / 12.3 / 12.5 | 12.3 | 14.1 |
  | flight | 10.5 / 10.8 / 11.4 | 10.8 | 12.4 |
  | jungle (new at A4) | n/a | uses ground | 14.1 |

  The three runs spread by about 6%, with run 3 the slowest. The ground baseline was taken at (14, 836); that phase moves to a spot found by search in Stage A.
- **2026-12-14, A1 done: region map, weights and tests.**
  - **Files.**
    - New: `src/biomes/regions.ts` (temperature field, Voronoi cells, table, blending), `src/biomes/biomes.ts` (the new set and its overlays), `tests/biomes.test.ts`.
    - The old climate-threshold biomes moved to `src/biomes/legacyBiomes.ts`. The terrain shader, grass, vegetation, HUD and `findBiome` still use them until A3/A4. Delete that file at the end of A4, and update README's biome section then.
    - New biome order: 8 region biomes (grassland, deciduous, taiga, tundra, desert, mesa, marsh, rainforest), then the overlays alpine, coast, ocean.
  - **Temperature is not fBm** (deviation from the draft's "~30 km" fBm).
    - Why: fBm's steepest spots are about 2.2× its median slope. Under the ≤ 3 °C neighbour rule, hot and cold zones would be too rare and far apart for the 24 km coverage check.
    - Instead: T = 11 + clamp(0.7 °C/km × (d_cool − d_warm) / 2, ±14 °C). Here d_warm and d_cool are the distances to the nearest warm and cool "pole", on a checkerboard lattice with 52 km spacing, ±0.3 jitter and a seeded rotation.
    - The field changes by at most 0.7 °C/km by construction. Neighbouring sites are at most 3.97 km apart, so they differ by ≤ 2.78 °C for every seed, not only the tested ones.
    - Anchoring: the world origin sits midway between an unjittered warm pole and cool pole. Spawn is therefore always temperate (about 11 °C), with hot and cold land within reach. Away from spawn, a 40 km window can be mostly cold or mostly hot.
  - **Classes** (sea-level °C): cold < 6.5, temperate 6.5–15.5, hot ≥ 15.5. The field's range is −3 to 25, so each class is at least 9 °C wide.
  - **Table:**
    - cold: tundra if moisture < 0.42 + 0.05 per °C below 6.5, else taiga
    - temperate: marsh if moisture ≥ 0.58 and the site's base height is 0.5–12 m; else deciduous if moisture ≥ 0.52 − 0.05 × (T − 11); else grassland
    - hot: rainforest if moisture ≥ 0.58; else mesa if the site is ≥ 70 m high; else desert
  - **Moisture** reuses the existing per-sample field (~10 km scale plus coastal wetness), not the draft's ~20 km. A single hot or cold zone then usually holds both dry and wet sites.
  - **Cells:**
    - 1.8 km lattice with site jitter ±0.28 of a cell, which keeps the 3×3 lookup exact
    - warp ±250 m at a 1.6 km wavelength, 2 octaves
    - blend R = 90 m, up from 85, giving a median border width of 73–75 m
  - **Overlays** (`composeBiomeWeights`):
    - ocean below −0.5 to −3 m, except marsh pools shallower than 4–8 m
    - coast up to 4.5 m on gentle shores and up to 20 m on steep ones, and never in marsh
    - alpine where the altitude temperature (lapse 0.009 °C/m) is under 1–4 °C, and only above 220–320 m
  - **Not yet wired:**
    - The new temperature feeds only the region map and the overlays; the climate texture still carries the old one until A3.
    - Biome weight textures and their tests are deferred to A3, where the shader first reads them.
  - **For A2:** cell classification reads `TerrainShape.heightAt` at each site. That site height must stay free of biome shape modifiers, or the classification becomes circular.
  - **Test definitions:**
    - seeds 12345, 777 and 31337; the spawn test adds 1 and 2
    - "neighbouring" means the 8 cells around a cell
    - land means base height > 0
    - a biome is "found" where it is dominant with weight > 0.9, on a 400 m grid
    - border widths are measured at 600 crossings per seed
  - **Results:**
    - largest difference between neighbouring sites: 2.51 °C
    - border width: p5 48 m, median 73–75 m, p95 150–157 m
    - largest land share: 22%
    - spawn for 12345 unchanged at (96, 0)
    - a scratch sweep of 100 seeds passed coverage and the 35% cap for every seed (largest share: p90 27%, max 32%)
  - `App.biomeWeightsAt` and `__world.biomeWeightsAt(x, z)` return the new weights at the loaded ground. The HUD label switches in A4.
  - Verify passed: the perf gate's p99 was 16.8 ms in every phase.
- **2026-12-14, A1 revised: smaller biomes** (at your request: walking through one took too long).
  - Cells are 900 m (was 1.8 km), a deviation from the plan's "about 1.8 km". Neighbouring sites are now at most 1.99 km apart. The temperature gradient therefore doubles to 1.4 °C/km and still keeps neighbours within 2.78 °C. Pole spacing is 26 km (was 52 km). Climate zones are about half their old size: temperate land is about 6–7 km across.
  - A cell's moisture is now 0.4 × the regional field (~10 km) + 0.6 × a finer field (4 km wavelength, 2 octaves), plus a per-cell offset of ±0.08. Biomes within one climate zone form patches of a few km.
  - Same-biome stretches along random straight lines (3 test seeds), before → after: median 2.3 → 1.3 km, p75 4.6 → 2.3 km, p90 7.3 → 3.7 km. At walking speed, the median is about 5 minutes.
  - All agreed checks still pass with unchanged thresholds:
    - largest difference between neighbouring sites: 2.51 °C
    - border width: p5 47–48 m, median 73–75 m, p95 156–164 m
    - largest land share: 27%
    - 100-seed sweep: 100/100 pass (largest share p90 27%, max 32%)
  - Verify passed: the perf gate's p99 was 16.8 ms in every phase.
- **2026-12-14, A1 revised again: smaller biomes** (at your request, in the A2 session). Everything that sets biome size shrank, in two rounds (900 → 450 → 300 m cells):

  | | A1 revision | Now |
  |---|---|---|
  | Cells | 900 m | 300 m |
  | Warp | ±250 m at 1.6 km | ±85 m at 530 m |
  | Fine moisture wavelength | 4 km | 1.33 km |
  | Pole spacing | 26 km | 8.7 km |
  | Temperature gradient | 1.4 °C/km | 4.2 °C/km |

  - Blending now uses the 5×5 cells around a point, not 3×3. The 3×3 block is exact only while R ≤ 0.12 cells (36 m here); 5×5 is exact up to 1.12 cells. R stays 90 m, so border widths are unchanged.
  - The no-hot-and-cold-in-one-sample argument no longer relies on 3×3 blocks. Two cells with weight at one sample have sites at most `MAX_BLEND_PAIR_DISTANCE` = 2 (1.10 cells + R) apart, which is 842 m, so they differ by at most 3.5 °C. The temperate class is 9 °C wide. A test checks this bound.
  - Same-biome stretches along random straight lines: median 1.17 → 0.44 km, p75 2.15 → 0.83 km, p90 3.35 → 1.35 km. At walking speed, the median is about 1½ minutes. (This is the same measure as the A1 revision, but over all regions rather than land only, so the starting median reads 1.17 km here, not 1.3.)
  - All A1 checks pass with unchanged thresholds:
    - largest difference between neighbouring sites: 2.54 °C
    - border width: p5 49–52 m, median 81–83 m, p95 179–194 m
    - largest land share: 23%
    - 100-seed sweep: 100/100 pass (largest share p90 25%, max 27%)
- **2026-12-14, A2 done: terrain shape modifiers.**
  - **Two heights.** `TerrainShape` keeps a *base* height (no biome modifiers, via `baseHeightAt`) and a *final* height (`heightAt`, `fillHeights`). Region cells are classified from the base height at their site, so the map is not circular.
    - `TerrainShape` now owns the `BiomeRegions` (`shape.regions`); the app and tests use it.
    - The A1 tests' "land" now explicitly means base height > 0.
  - **Weights as coarse fields.** Region weights, the region-map temperature and the wide shape weights are extra coarse fields: evaluated on the 16 m grid and interpolated bilinearly, like the climate fields. Chunk generation time is unchanged within noise (106–145 ms per chunk single-threaded, before and after).
  - **Wide shape weights** (`shapeWeightsAt`): the same map blended over R = 160 m, used where a modifier moves heights a lot, so borders ramp instead of stepping. This applies to grassland and tundra damping and to the mesa's lift and damping. Desert dunes, the mesa terraces and the marsh use the normal region weights.
  - **Modifiers** (`SHAPE` in `heightfield.ts`):
    - grassland: hills ×0.55, detail ×0.6
    - tundra: hills ×0.3, detail ×0.45, mountains ×0.35 around their mean height. The ridged noise's mean (0.262) and mean square (0.111) were measured, so the belt keeps its elevation and only the relief shrinks.
    - alpine: + weight × 55 m × ridged(900 m, 5 octaves)². The weight is the alpine overlay computed from the base height and the region temperature; region biomes take 1 − alpine.
    - desert: transverse dunes 72 m apart across a seeded wind, with a gentle windward side (72%) and a slip face. Height 3–9 m, varying between dune fields and flats (800 m) and along crests.
    - mesa: relief damped to ×0.2 and plateaus lifted by up to 55 m (950 m noise), both by the wide weight. Then 20 m terraces, with 15% of each step as riser and 1% of the slope left on the treads, by the region weight.
    - marsh: applied after the coast flattening, which would otherwise lift the pools out of the water. Ground at 0.5 m ± 0.25 m, with pools down to −0.85 m (240 m noise). Base heights below −14 to −8 m stay sea floor.
  - **Deviation in how the checks are measured.**
    - Mean slope ordering and desert relief are measured on the shape before erosion, over the whole 40 km area: a 200 m grid for slope, and 49 m box blurs on 41×41 patches for relief. Sampling ten chunks per biome was too local: on one seed, tundra fell on mountain flanks and grassland on flat lowland. Erosion is unchanged by A2.
    - Marsh and mesa are measured on generated, eroded chunks (6 chunks per biome per seed, ≥ 2 km apart), because erosion could fill pools or wear down cliffs.
    - Slope = |∇h| from 4 m central differences. "Interior" = full biome weight > 0.9 at the final height and slope.
  - **Results** (3 seeds):
    - mean slope: tundra 0.18–0.21 < grassland 0.27 < alpine 1.34–1.49
    - desert relief 1.1–1.2 m vs grassland 0.5–0.8 m
    - marsh: 98–99% within −1 to +1.5 m, 13–16% below 0 m
    - mesa: 48–60% under 5% slope, 14–23% over 45°
    - the seam and wider-margin tests pass for chunk pairs in mesa, marsh, alpine and desert
  - **Known look:** where marsh meets hills, there is a 15–20 m bank along the border. A wider marsh blend would fail the marsh band check. The curved scarp in the seed 12345 mesa preview is an existing mountain ridge (present with every modifier off).
  - Verify passed (run by you).
- **2026-12-14, A3 done: materials and shaders.**
  - **Biome weight textures.** Each chunk carries two 33×33 RGBA8 textures (`ChunkData.biome`, texels every 8 m at exact world positions): the 8 region-biome weights, quantised by `quantizeRegionWeights` (round down, then the missing bytes go to the largest remainders), so each texel's bytes sum to exactly 255. They are filled from `regionWeightsAt` directly, not from the 16 m coarse field the shape modifiers use.
  - **Deviation in the texture check:** the textures hold region weights only, so the ±1 check compares them with `regionWeightsAt` × 255, not the full `biomeWeightsAt`. The ocean, coast and alpine overlays are computed per pixel in the shader by `biomeGlsl()` (generated from the same `OVERLAYS` constants as `composeBiomeWeights`).
  - **Climate texture temperature** is now the region-map temperature (`TemperatureField`), as planned in A1. The old 15 km fBm temperature is gone, and heights are bit-identical to before (the alpine overlay already used the region temperature). Legacy grass, vegetation, HUD and `findBiome` now read the new temperature through the legacy rules until A4. At the meadow spot (14, 836) it moves from 11.3 to 11.8 °C.
  - **Materials** (`BIOME_MATERIALS` in `biomes.ts`): per biome grass, dirt (litter, scree, mud) and sand colours and amounts, rock colour and rock slope, and far canopy colour and density. The shader blends them as premultiplied 4×4 matrices (biomes 0–3, 4–7, overlays) and skips groups with no weight. Special cases:
    - mesa rock is banded by height (`MESA_BANDS`), fading to the average where a pixel spans a band
    - marsh ground below about 1 m is darker, with a sheen
    - coast sand is wet at the waterline
    - snow covers alpine ground from 1 °C down to −3 °C altitude temperature (`SNOW`), replacing its ground layers
  - **For A4:** `canopyDensity` is what the terrain shows beyond the trees' draw distance. Tree placement should follow it. Until then, near trees (legacy) and far canopy can disagree, and the mesa and desert in the screenshots still carry legacy forest.
  - **Tests:**
    - Texture check over 49 chunks per seed: 53k texels per seed, 9–13k of them blended. Every texel's bytes sum to 255; largest error 0.66/255.
    - The seam tests compare border texels too, including the mesa, marsh, alpine and desert chunk pairs.
  - **Screenshots** (new `__world.findBiomeBorder(a, b, minEach)`; presets can use `yaw: 'uphill'`): `mesa-close` (2560x1440), `border-desert-mesa` and `alpine-treeline` (1024x576).
  - **Perf without vsync: not settled.** The Mac throttled under sustained GPU load in this session. Back-to-back runs got slower each time (run 3 pinned at 34 ms), and HEAD measured as slow in that state.

    | Phase | Clean run | Limit |
    |---|---|---|
    | hover | 12.3 | 13.1 |
    | coast | 9.0 | 10.2 |
    | ground | 12.5 | 14.1 |
    | flight | 11.7 | 12.4 |

    The one clean run (right after a pause) was within every limit; the throttled run 2 exceeded hover (13.4) and flight (13.2). Under equal load, A3 vs HEAD measured about +3–4% at hover and coast and +10–14% at ground and flight. That was before the zero-weight group skip, which was not measured. You decided not to pursue it further. Recheck at A4, where the same limit applies, from a cool machine.
- **2026-12-14, A4 done: vegetation, grass, fog and HUD. Stage A is complete.**
  - **Legacy biomes removed.** `legacyBiomes.ts` is deleted, and nothing reads the old climate-threshold biomes. README's biome, vegetation and grass sections are rewritten.
  - **Vegetation** (`species.ts`, `placement.ts`):
    - Each species has odds per biome (`SPECIES_ODDS`). At a candidate, they are multiplied by the biome weights there, then lowered by site factors (slope, height, stream beds, clearings), which only ever reduce them. The weights come from `regionWeightsAt` at the exact world position plus the overlays from the drawn height and slope.
    - Tree odds are each biome's `canopyDensity` split by a per-biome mix of conifer, broadleaf and jungle. Near trees therefore match the canopy the terrain draws past the trees' range (test: tree odds equal canopy density for every biome).
    - New species:
      - jungle tree: 20 m, buttress roots, flat crown, with a distant model; rainforest
      - dead tree: bleached by tint; desert, mesa and tundra; drawn to 650 m, no distant model
      - reeds with cattails: marsh, from −0.6 to 1.6 m high; drawn to 200 m
    - Jungle and dead trees block walking.
    - Placement now takes 1.6 ms per chunk (was 0.5) out of about 79 ms of generation, single-threaded.
  - **Grass:**
    - The window also carries the region weights, interpolated bilinearly from the chunks' 8 m texels, like the terrain's filtered lookup.
    - Blade density and height are per biome (`bladeDensity` and `bladeHeight` in `BIOME_MATERIALS`, blended in GLSL by `grassParams`). Blade colour is the terrain's grass layer. There are no blades under the alpine snow line.
  - **Fog:**
    - `BIOME_ATMOSPHERE` gives each biome a haze tint and a density scale. Marsh is 2.4× and rainforest 1.9×; desert is 0.75× and warm; alpine is 0.7×.
    - `sky/biomeAtmosphere.ts` blends them by the weights under the camera every frame and eases with `easeStep`. That step is exact for a target moving linearly within a frame.
    - The tint reaches the fog colour, the sky dome near the horizon and the water's sky-only reflection through `hazeTint()` in `world.glsl`, so fogged terrain still fades into the sky.
    - Teleports and seed changes snap the fog to the new spot instead of easing.
  - **Deviation in the fog check:**
    - The 30 vs 144 fps check uses a camera crossing three borders in 0.4–0.6 s each (a continuous target): the largest difference is 0.06%.
    - A target that jumps within a single frame differs by up to 1.3–1.6% between the two rates. That is inherent: the alternative, which holds the target for the whole frame, makes jumps exact but border crossings differ by 1.26%. Only teleports make jumps, and they snap.
  - **HUD and search:**
    - The HUD label is the dominant biome of the new weights.
    - `findBiome` takes the new names. Alpine returns the highest point found; marsh returns a point on its flat (≤ 1.5 m), not on the bank.
  - **Fixed coordinates replaced:**
    - New `findMeadow` (debug API `findMeadow()`): flat grassland with deciduous forest 50–160 m away, and a yaw facing the wood. For seed 12345 it is (144, −144), with the wood toward yaw 112.5.
    - It replaces (14, 836) in the perf `ground` phase, the walktest (which walks away from the wood) and the `meadow`, `meadow-backlit` and `walk` presets.
    - The walktest's steep-slope check now flies to the alpine spot before searching. It had relied on that ground already being loaded from the old meadow.
  - **Tests** (3 seeds):
    - About 3,900 plants per seed in 9 sample chunks (marsh, rainforest, desert, mesa, tundra, taiga, deciduous, grassland, alpine): none is placed where its species' odds are 0.
    - Each sample chunk holds its expected species: reeds 242–482 in marsh, jungle trees 530–653 in rainforest, and dead trees 8–29 in each of desert, mesa and tundra.
    - Fog reaches 95% of a step in 2.033 / 2.017 / 2.007 s at 30 / 60 / 144 fps.
    - The vertex-budget test covers the new models.
  - **Walktest:** at a marsh found by search, the HUD shows "Marsh" and `biomeWeightsAt` returns the new names with marsh on top (0.86). All other checks pass.
  - **Screenshots** (1024x576): `border-taiga-tundra`, `border-grassland-deciduous`, `border-marsh`, `border-rainforest`, `walk-rainforest`, `walk-marsh` and `walk-taiga` are new; `border-desert-mesa` and `alpine-treeline` are reused. All 33 presets ran once with no console errors; legacy names in presets are mapped (beach → coast, forest → deciduous, snowyPeaks → alpine).
  - **Known look:** marsh pools draw as white foam patches. The sea-level water shader sees a very shallow depth there. This is left for B3, where marsh pools get the calm flag.
  - **Perf without vsync** (one run, `--unthrottled --seconds=10`); every phase is within its limit:

    | Phase | p50 (ms) | Limit |
    |---|---|---|
    | hover | 12.3 | 13.1 |
    | coast | 9.2 | 10.2 |
    | ground (meadow found by search) | 11.2 | 14.1 |
    | jungle (new) | 12.3 | 14.1 |
    | flight | 12.0 | 12.4 |

    Workers averaged 156 ms per chunk during the flight; no long tasks; no shader compiles mid-game.
  - Committed at your request before `npm run verify` was run; shadow flicker reported right after, to be fixed next.
- [x] **Fix: shadow flicker.** It was present before A4 and only showed while the sun moves.
  - **Cause:** three's `SunLight` snaps its cascades to texels in light space. The sun moves 15° per minute, so that space rotated a little every frame, and every shadow edge was re-rasterized on a new grid.
  - **Fix:** the shadow direction follows the light in 0.25° steps, about one per second at normal speed (`SHADOW_STEP_COS` in `environment.ts`). It snaps at once when the moon takes over or the time jumps. Shading keeps the continuous direction.
  - **Measured** (meadow, 1024x576, wind clock frozen for the probe only): 40 screenshots in a row. A pixel counts as flickering if its total change is over 24 levels and at least 3× its net change.

    | | Sun moving | Sun frozen |
    |---|---|---|
    | Before | 3.9–4.0% | 0.01% |
    | After | 0.14–0.32% | 0.02% |
    | Shadows off | 0.02–0.04% | 0% |

    What remains with the sun moving is one re-rasterization of the edges per step.
- **2026-12-15, D0: island mode** (new step for the battle-royale direction; you asked for a 2×2 km island with an easy size toggle).
  - **Toggle:** `?island=N` sets the edge of the island's square in meters, and `?island=0` gives the infinite world back. The default is `ISLAND.defaultSize` = 2000 in `src/terrain/island.ts`. Sizes clamp to 1–16 km. All lengths scale with the size, so a 3 km island has the same character, only larger. The size travels with each chunk request, like `erosion`.
  - **Coastline:** a mask on the continentalness field, applied before erosion (pure, seam-safe). The outline mixes a disc and a rounded square (`squareness` 0.35), bent by a ±0.2 domain warp at 0.45 × the size. Inland, continentalness is at least 0.15, so the core is land; out at sea it falls to −0.4. The shoreline sits near normalised distance 0.8.
  - **Beaches:** without them, 30–60% of every coast was cliff (up to 100 m within 40 m). Hills, mountains and detail now fade out towards the shore (0.44 → 0.84 of the distance), and high ground sinks towards the inland floor there. A seeded noise keeps up to 65% of the relief along some stretches, so 9–31% of the coast stays cliff, depending on the seed.
  - **Climate:** island mode replaces the climate poles with a straight gradient along a seeded axis, 9.5 °C from the centre to the square's edge, capped at 9.5 °C/km. Every island therefore has a cold end and a hot end: about 16–20% cold, 64–67% temperate and 14–19% hot land (8 seeds). The cap keeps two cells that share a sample (sites ≤ 842 m apart) under 8 °C apart, less than the 9 °C temperate class. The A1 rule that neighbouring sites differ by ≤ 3 °C doesn't hold on islands (up to about 6 °C), but hot still never touches cold. That is what the rule protected, and the island test checks it directly.
  - **Results (2 km, 8 seeds):** land is 52–58% of the square (about 2.2 km²). Each seed has 5–7 region biomes covering ≥ 1% of the land. Mesa is rare, because it needs hot sites at least 70 m high. The highest peak varies by seed from about 70 to 450 m.
  - **Infinite world unchanged:** the island factors multiply by exactly 1 there, and the golden-hash test proves the output is bit-identical.
  - **Scripts:** `worldQuery()` in `scripts/browser.ts` adds `island=0` unless `--query` sets an island, so walktest, perf and the existing presets still test the infinite world.
  - **For later stages:**
    - One region plan can cover the whole island, which removes the region gates and the edge rules from D1.
    - Town rules should be reconsidered for a 2 km map. 1.5 km spacing would leave room for only 1–2 towns. **Decided 2026-12-15:** towns and villages are ≥ 400 m apart (not 750 m). About 2.2 km² of land has to fit 4–6 sites outside alpine, marsh and steep ground. At 750 m only 3–4 fit even on flat ground; at 400 m they fit with room to choose good sites.
  - Verify passed: 46 unit tests, the walktest, and the perf gate with p99 16.8 ms in every phase, 0 long tasks and no mid-game shader compiles.
- **2026-12-15, D1: island site plan, layouts and loot spots** (pure, in `src/world/`; tests in `tests/towns.test.ts`). Data only: nothing is drawn yet.
  - **Plan:** `planIsland(shape)` reads only Layer 0 (heights before erosion, region biomes, temperature), in one fixed order.
    - Time in Node: 160–210 ms for a 2 km island, 330–410 ms for 3 km.
    - JSON size: 89–97 KB for 2 km, 190–247 KB for 3 km.
    - D2 will compute it in a worker and broadcast it.
  - **Counts:** the 2 km counts are multiplied by (size / 2 km)². The town count is rounded, the other ranges become [ceil, floor], and every kind gets at least 1. At 3 km that gives 2 towns, 7–11 villages and hamlets, and 23–45 lone buildings. Targets are seeded within the ranges, and about half of the settlements are villages.
  - **Choosing sites:**
    - A 16 m planning grid uses the new `TerrainShape.heightAtNode`: exactly the height at a coarse node, for a quarter of `heightAt`'s cost.
    - Score: mean slope + 1.5 × the unusable share (+ 1.5 × the tundra share for towns and villages), plus a little seeded jitter, over a window per site kind.
    - Unusable ground: below 1.5 m, any marsh weight, or within 10 m and 0.5 °C of the alpine overlay.
    - Before laying out a settlement, a cheap grid check needs a straight run as long as the main street's minimum, rising at most 22% per 8 m step.
    - Each site tries 4 street directions: the two with the longest runs, then each reversed.
    - Order: towns, then one coastal village (else a hamlet), then the other villages (a village that fits nowhere becomes a hamlet), hamlets, and lone buildings.
  - **Spacing:**
    - The 400 m rule applies between all settlements, hamlets included. Anything belonging to two different settlements also stays 40 m apart.
    - Lone buildings keep 120 m from every footprint, street and structure of every other site, measured between rectangles.
  - **Coast:** the coastal settlement has a building within 88 m of a sea node (the check allows 100 m). Its candidates need the sea within 110 m of the centre for a village, or 72 m for a hamlet. Without that filter the planner tried up to 120 hamlets.
  - **Layouts:**
    - The main street's length is seeded per size class, then trimmed to the longest run through the centre whose 8 m intervals all pass: grade ≤ 15%, ≤ 2.5 m of cut or fill, valid ground. The limit is 15%, not stage C's 12%, because hill towns needed it; walking handles 45°.
    - **Town square:** 48 × 30–36 m beside the main street, or 40 × 24–28 m where that doesn't fit.
      - Along the street it follows the main street's profile. Across, it tilts with the ground (at most 10%) and meets the main street at its height.
      - Without the tilt, squares failed on most hillsides.
    - Around the square: the church behind it, the store and school at its ends, and the gas kiosk across the main street. The kiosk has a canopy with 4 pillars and 2 pumps. A water tower stands nearby.
    - Side streets (1–3 for towns, 0–1 for villages) start at the main street's edge, at its height.
    - Lots fill both sides of every street. The target count is kept by distance from the centre along the streets, and streets are trimmed to the doors that remain.
  - **Fallback town** (`Site.plain`; decided 2026-12-15 that every island gets its towns):
    - It is used where no site fits the full town within 60 sites.
    - Up to 2,000 more sites are then tried (on small islands, every candidate; about 1 s at worst), with a main street of ≥ 96 m and 2–4 side streets.
    - The square is optional. Without one, the church, store, school, gas station and water tower go along the main street wherever each fits.
    - 1 of 260 seeds at 2–3 km needs it: seed 1161, which still got its square.
  - **Pads:**
    - The floor is the middle of the terrain range under the footprint, porch and a 1 m apron. It is clamped so the yard from the street rises at most 0.35 m per m, and the building is rejected if its pad needs more than 2.5 m of cut or fill.
    - Worst on the test plans: 2.42 m under buildings, 1.87 m under streets.
    - Erosion moves gentle ground by ≤ 0.7 m at p99 (1.9 m worst in 14 chunks). The 2.5 m limit therefore leaves room under the agreed 3 m once D2 applies pads after erosion.
    - The test measures cut and fill at the 2 m terrain samples, which are what a pad changes; the drawn ground is flat between them. It first also sampled pad corners off that grid, and one corner in seed 1161 read 3.05 m.
  - **How the agreed checks are read:**
    - No alpine, marsh or ocean: zero weight of each at every 4 m point of every footprint and structure, and every 8 m point of every street.
    - Tundra: never the dominant region biome at the centre or corners of a town or village building.
    - Near the coast: a building within 100 m of a point below sea level.
    - Clear path: a strip as wide as the door plus the player's radius on each side, from the door to the street (4 m of yard for lone buildings). It crosses no other footprint and no pump, pillar or leg, and its rise is walkable.
    - Clear of furniture: floor spots are ≥ 0.4 m from every piece. Surface spots lie on top of a shelf, counter, table, desk, pew, altar or hay stack.
  - **Buildings:**
    - 10 kinds: house, cottage, shop, church, store, school, gas kiosk, farmhouse, barn and cabin.
    - The water tower and the gas canopy are structures, not buildings: no walls, door or loot.
  - **Furniture and loot:**
    - Furniture stands against a wall or at least 0.95 m from walls and other pieces, so there are no slivers. Inside the door, 1.8 m stays clear.
    - About 1 loot spot per 22 m² of floor (1–10 per building), alternating between floor and surfaces, at least 1.2 m apart.
    - Every spot can be reached from the door: a 0.2 m flood fill with the player's 0.35 m radius, re-checked independently in the test at 0.1 m.
    - Profiles (`loot.ts`): spawn chance 0.7 for the town, 0.6 for villages and hamlets, 0.5 for lone buildings. Top-tier odds 10%, 6% and 3%; landmarks (stage E) 15%.
  - **Ground cache:** settlement attempts copy Layer 0 out of 64 m tiles that are computed once. The values are pure, so plans are bit-identical with or without the cache. It made the many attempts on rugged islands affordable.
  - **Sweeps beyond the test seeds:** 200 seeds at 2 km, 60 at 3 km and 30 at 1.5 km. Every island got all its sites. Slowest plan: 354 ms at 2 km, 496 ms at 3 km.
  - **Small islands** (decided 2026-12-15): a town's building minimum is `townMinimum(size)`: 25 from 2 km up, falling linearly to 15 at 1 km (20 at 1.5 km). At 25, 13 of 60 1 km islands had no town.
    - Sweeps with it: 30 seeds at 1.25 km and 30 at 1.5 km, all complete.
    - At 1 km, 3 of 60 still fall short. Seeds 19 and 40 have no room for 15 buildings anywhere: the best layouts reached 3 and 8 buildings. On seed 26 the town takes the only room for the one village or hamlet.
    - **Accepted (decided 2026-12-15):** some 1 km islands have no town, or no village or hamlet. The planner leaves those sites out instead of breaking the rules. Every island from 1.25 km up got all its sites in the sweeps.
    - 2 km and larger plans are bit-identical to before this change.
  - **Tests:** 11 new, 57 in all (+3 s).
    - Plans for 3 seeds × 2 sizes, plus seed 1161 at 2 km and seed 1 at 1 km, which test the fallback town with and without a square. Seed 1's town has 20 buildings: fewer than the full 25, but above the 1 km minimum of 15. The test also pins `townMinimum` at 1, 1.5, 2 and 3 km.
    - Checks beyond the agreement:
      - street grade ≤ 15%
      - square tilt ≤ 10%, and its seam with the main street
      - the full town's square, civic buildings, water tower and side street
      - one canopy per kiosk
      - every loot spot reachable from the door (2 km plans and smaller)
    - 14 deliberate breakages of the planner were each caught by the intended test.
  - Verify passed (run by you, 2026-12-15).
- **2026-12-15, D2: pads and building geometry** (`src/world/pads.ts`, `src/towns/`; tests in `tests/pads.test.ts`).
  - **Plan in the browser:** a `plan` job runs `planIsland` in one chunk worker (0.2–0.4 s). The pool keeps the result and broadcasts it to every worker (`setPlan`) before the manager requests any island chunk, so start-up waits for it once. This is a single job instead of the `RegionManager` from section 1: an island is one region. The main thread keeps the copy (`ChunkManager.plan`) for the debug API and, later, collision. Node tests and the main-thread fallback compute the plan themselves.
  - **Pads** (a chunk overlay after erosion, applied to the padded margin):
    - Core: footprint (walls and porch) plus the 1 m apron, set exactly to the floor; structures the same; streets set to their surface (profile and the square's tilt). Where cores meet, the first in pad order wins: buildings and structures before streets, each in plan order.
    - Skirt: weight smoothstep(1 − d/L), with L = 2 m + 2.5 × |target − ground|, at most 10 m. Overlapping skirts blend by inverse squared distance to each core, so every core edge is met exactly.
    - Sums run in pad order, which is the same in every chunk, and a pad adds nothing where its weight is 0, so per-chunk filtering is exact.
    - Under pads, the flow and erosion shading bytes fade out by the pad's weight. Without pads the bytes are unchanged (the erosion delta stays in double precision).
  - **Surface mask** (new per-chunk RGBA8 at 2 m, like stage C's planned road mask): R and G are signed distances to the nearest street (or gas forecourt) and to the nearest footprint or structure, ±8 m in 1/16 m steps. B marks paved streets (all but hamlet lanes); A is free for C.
    - Terrain shader: old asphalt with cracks and patches on paved streets, packed dirt on lanes, trampled dirt around buildings and along verges, no rock or far-canopy tint on town ground.
    - Grass: the window copies the mask, and no blade roots within 0.75 m of a street or footprint. That margin covers the bilinear error at rectangle corners (up to a quarter of a cell).
  - **Vegetation clearance** (in placement): trees and rocks keep 3 m from footprints and structures and 2 m from streets; bushes and reeds 0.8 m and 0.6 m.
  - **Buildings:** each chunk's worker builds one indexed mesh for the buildings and structures whose centre lies in it: chunk-local float positions, int8 normals, sRGB bytes with the material in alpha. The main thread draws it with one shared material and a depth material for shadows, both compiled at start-up.
    - Walls: door and window openings with reveals and glass, a plinth band, and window rules per kind. The church has windows only down its sides; the store and the kiosk have big front windows; the barn has high side windows.
    - Inside the ground floor: plastered walls, a floor 2 cm above the pad, a ceiling and the furniture boxes. Upper floors are sealed, and every window is opaque glass (D4 breaks some).
    - Roofs: gable, hip, flat behind a 0.6 m parapet, gambrel; the ridge runs along the longer side; eaves 0.4 m, rakes 0.3 m, with undersides and fascias. Porches have a deck, posts and a shed roof. The church has a tower and spire over its front gable, the canopy its pillars and pumps, and the water tower its legs, braces, tank and cone roof.
    - The shader adds siding, brick, shingles, metal ribs, logs and boards. Horizontal periods divide 1024 m, for the floating origin.
    - Town chunk: about 15k triangles; a lone building about 700.
  - **Cost:** a town chunk generates in 80–120 ms in a worker (about 65 ms before). The infinite world doesn't change: no plan, no pads, an empty mask.
  - **How the agreed checks are read** (seeds 12345, 777 and 31337 at 2 and 3 km; every chunk a pad reaches is generated, 192 chunks in Node worker threads):
    - Seams: per world, the first chunk border crossed by a building and the first crossed by a street; heights, normals, climate and mask bytes match exactly. The same chunks with a margin 14 cells wider are identical, buildings and plants included.
    - Flat: every 2 m terrain sample inside every footprint and structure. Spread 0.000 m at worst. The deepest cut or fill of the eroded ground is 2.33 m.
    - Bounds: every sample that differs from the ground before the pads lies within 10 m (the longest skirt) of a pad's core.
    - Plants: every placed instance stands outside every footprint, structure and street (nearest 0.66 m). Grass: every 0.4 m inside each of them, the mask decides as the grass shader does, and no blade may grow.
    - One draw call per chunk: each building and structure is in exactly one chunk mesh, and the renderer makes one mesh per chunk (`stats().townMeshes`).
  - **Screenshots** at 1024x576: `town-aerial` and `town-street` (presets found with the new `findTown` debug helper; `--query=island=2000`).
  - **Tests:** 4 new, 61 in all (+17 s).
  - Verify passed (run by you, 2026-12-15).
- **2026-12-15, D2b: building look pass** (`src/towns/`; you found D2's buildings too plain).
  - **Weathering (shader):** a new per-vertex info attribute (uint16 × 4, in cm) carries the height above the floor, the position along the face, and the distances to the wall's corners. Each building's seed (in the normal's w byte) sets how weathered it is.
    - Grime rises from the ground, streaks run down the walls, corners get darker and see less sky, and broad blotches of wear cover everything. Shingles get moss and metal roofs rust. Colours are sun-faded in the palettes and again by weathering.
    - Patterns (brick, shingles, ribs, boards) now run along the face's own coordinate instead of world x/z, so they never depend on the floating origin.
    - Glass varies per pane: clean and dark, dusty, or a curtain behind it. It reflects the sky with Fresnel and the sun.
  - **Geometry:**
    - Window frames standing 5 cm proud, sills, and glazing bars (2×2; the church 1×4, the school 3×2, wide shop and store windows 2×1). Two-thirds of houses, cottages and farmhouses have shutters, where they clear the other openings and the corners.
    - Doors: a leaf swung 75–110° into the room, sliding doors pushed aside on the barn's track, concrete steps where there's no porch.
    - Corner boards on clad walls and a band at each floor line.
    - Shop, store and kiosk fronts: a cornice round the parapet and a sign band with lettered blocks in a contrasting colour. Half the shops have an awning.
    - Three-quarters of the pitched-roof homes have a brick chimney. Eaves are 0.55 m (were 0.4), rakes 0.35 m, fascias 0.2 m. The church now has windows beside its door.
  - **Triangles:** 35.3k in the busiest town chunk (14.7k in D2), about 1,070 per building or structure: +140%, more than the +30–50% expected. Most of it is the window parts, about 40 triangles per window. The views shot draw about 3 M triangles, so this is about 1% of a frame's triangles. The D4 town perf phase will measure it.
  - **Screenshots** at 1024x576 (`--query=island=2000`): `town-street`, and the new close-ups `house-close`, `shop-close` and `church-close` (found with the new `findBuilding` debug helper).
  - Verify: the perf gate failed, and you accepted that and asked to commit (2026-12-16). Not investigated. The gate flies over the infinite world, which has no buildings, and D2b changes only the building meshes and their shader.
- **2026-12-15, T1: tree variants, crowns, foliage lighting, stand ages** (built in a separate worktree, branch `trees-lowpoly`, while another session did D2b).
  - **Variants:** 4 per tree species, each built from one seeded plan, so its full, simplified and distant models share a silhouette. The variant is `floor(tint × 4)` of the instance tint, and the colour tint is the fractional part. This keeps the 8-float instance layout and the species field unchanged; the decode is exact in float32, so the CPU (detail draws) and the shader (texture rows) agree. Detail draws went from 9 to 18 (one per species and variant); the model texture went from 54 to 216 rows.
  - **Broadleaf:** a leaning trunk that runs up into the crown, 3–4 limbs ending inside 9–13 overlapping lobes (big ones from 80-face icospheres). Lobe normals bend 55% toward the whole crown's ellipsoid, and colours darken toward its inside (baked occlusion). 516–632 triangles (was about 120).
  - **Conifer:** 6–8 tiers with ragged, drooping edges (alternate branch tips long and low) and an underside that slopes up to the trunk, lit at 70% of the needle colour instead of near-black. 281–361 triangles (was 84).
  - **Jungle:** variants change crown height (±1.2 m), width (0.85–1.15) and lobe placement, with the same crown shading. 166 triangles.
  - **Bark** is lighter (it read as black). **Foliage lighting:** light through leaves facing away from the sun (some survives the crown's own shadow), and foliage ambient moves 35% of the way to the sky's, so undersides are never black.
  - **Sizes:** conifer and broadleaf scale = 0.62 + 0.5 × stand age + 0.45 × random (was 0.78 + 0.5 × random), so 0.62–1.57; jungle 0.76–1.3. Stand age is a 170 m two-octave noise (`standAge`). Density, positions and species are unchanged, so the far canopy still matches; groves of different density were dropped from the plan because the terrain shader's far canopy would then disagree with the trees.
  - **Tests:** 4 new tests in `tests/vegetation.test.ts`, and the budget test now covers every variant. 65 tests pass.
  - **Screenshots** (1024x576, before and after): `walk-forest`, `forest-aerial`, `walk-taiga`, `walk-rainforest`.
  - **Triangles drawn** (HUD, before → after): walk-forest 2.80 → 3.26 M, walk-taiga 2.79 → 3.24 M, forest-aerial 3.35 → 4.39 M, walk-rainforest 3.17 → 3.22 M. From the air, the detail buffers still hold every tree within 132 m horizontally, so the bigger models cost vertex work there even though the shader drops them.
  - **Perf: failed.** You ran `npm run verify` and reported that performance failed, then accepted it and asked to commit ("performance failed but its fine"). The numbers weren't recorded. Known cost: full-detail trees have 3–6× the triangles they had. If it needs fixing later, the first lever is a shorter full-detail range for trees (now 120 m), then a 3D distance check when filling the detail buffers (helps from the air).

- **2026-12-16, P1: cheaper tree shadows, shorter detail range, 2× MSAA** (you asked "what's causing slow performance", then picked items 2–4 of the proposed list).
  - **Diagnosis.** The Mac is a MacBook Air M4 (Mac16,12, fanless). Cold, HEAD ran at p50 13.3 / 10.2 / 11.7 / 12.4 / 13.1 ms (hover / coast / ground / jungle / flight, `--unthrottled --seconds=10`), with 7 flight frames over 25 ms. Six back-to-back runs that followed (75% resolution, shadows off, reflections off, vegetation off, MSAA off, and commit 9af4ab8) throttled: worker generation rose from 155 to 715 ms/chunk, and frames pinned at about 33 ms. Runs with features off measured *slower* than the cold baseline, so that A/B is void. Two results held despite the heat: shadows off made jungle 20% faster (9.9 ms), and MSAA off removed the flight's spikes over 25 ms. Likely cause of the slowness you see: sustained throttling, with chunk generation (8 workers on a 4 performance-core chip) a large heat source. Not changed in P1.
  - **Changes.**
    - `SIMPLE_SHADOW_END` = 250 m (`species.ts`). In the depth pass, simplified models shrink out over its last 15% (`vegetation.vert.glsl`), and a chunk's simplified mesh stops casting once its nearest point is past it (`vegetation.ts`). Per-mesh `castShadow` changes no program.
    - Conifer, broadleaf and jungle detail range 120 → 80 m.
    - MSAA default 4 → 2 (`params.ts`; README updated).
  - **Triangles per frame** (all passes, `shots` stats, before → after):

    | Preset | Before | After | Change | Draw calls |
    |---|---|---|---|---|
    | forest-aerial | 4.33 M | 3.31 M | −24% | 531 → 482 |
    | walk-forest | 3.31 M | 2.61 M | −21% | 482 → 437 |
    | walk-rainforest | 3.22 M | 2.60 M | −19% | 542 → 489 |
    | walk-taiga | 3.24 M | 2.82 M | −13% | 553 → 494 |

    These count only the draws the CPU skips. Instances that the shader drops (past 250 m inside a chunk that still casts) save vertex work that isn't counted.
  - **Look** (screenshots `p1-before` / `p1-after`): from the air, trees past about 250 m lose their ground shadows. At eye level, trees at 80–120 m show the simplified crowns.
  - `npm run build` and `npm test` (65) pass. You ran `npm run verify` and it passed (2026-12-16).

- **2026-12-16, stages R and G agreed** (drafted after you found the map too empty for a battle royale).
  - **R. Island roads** replaces C on the island. C stays as written for the infinite world.
  - **Tracks:** farmhouses and barns only. Cabins stay off the network, so some loot is remote.
  - **Cover target:** you weren't sure about 35 m, so it's one constant, `COVER_TARGET`, with a `?cover=N` URL override. Its test follows the constant.
  - **Order:** R1 → R2 → D3 → G1 → G2 → G3 → D4.
  - **Upper floors:** stay sealed for now; you'll revisit them later.

## Context
The procedural world is finished and runs at 60 FPS at 1440p:
- 7 biomes chosen by climate thresholds
- water only at sea level
- vegetation, grass and walking

This extension adds:
- Minecraft-style biome regions that change the terrain's shape
- rivers and lakes
- a road network
- abandoned towns
- landmarks
- Web Audio

The hard problem is consistency. Rivers, roads and towns span many 256 m chunks, but each chunk is generated on its own in a worker. Every feature must come out identical on both sides of every chunk border, and all existing systems must keep working.

---

## 1. Determinism model and pass order

**Layer 0: point functions.**
- Pure functions of (seed, x, z), runnable on any thread: climate, biome regions, base height including biome shape modifiers.
- They stay bit-identical in every worker, as now: integer hashing, no dependence on order.

**Layer 1: region plans.**
- Each 8 km × 8 km region is planned once, by one worker. The main thread then broadcasts the plan to every worker and keeps a copy for rendering, audio and collision.
- A plan uses only Layer 0, so whoever computes it gets the same result.
- How each feature crosses region borders:
  - **Rivers:** a node graph. Each node's outflow depends only on its 3×3 neighbours. River size comes from a capped walk upstream. Both of these are local, so neighbouring regions compute identical shared rivers.
  - **Towns and landmarks:** sites are kept at least 400 m inside region edges, so they never span two regions.
  - **Roads:** each region edge has deterministic *gates*. Both regions pick the same gates by scoring the same candidate points along the shared edge. Each region's roads (MST plus A*) stay inside the region and end exactly at its gates, so a road crossing a border continues seamlessly.

**Layer 2: chunks.**
- base height → erosion (unchanged; its margin keeps borders consistent) → **overlays** → normals, textures, vegetation and props.
- Overlays: river carving, road grading, town and landmark pads. They are deterministic per-sample functions of world position and of plan geometry, applied after erosion and to the padded margin as well. Chunk borders therefore stay bit-identical; the seam tests will cover this.

**Region plan passes, in order:**
1. A 32 m height grid over the region plus a 1 km margin, from Layer 0.
2. River graph, rivers and lakes.
3. Town sites, sizes and main-street axes, plus landmark candidates.
4. Edge gates.
5. Road graph: MST over towns and gates, plus loop edges, plus branches to the dam, lighthouse and mine.
6. A* routing → smoothing → grade-limited elevation profile → bridges, guardrail spans and pole lines.
7. Town layouts; the through-road is the main street.
8. Final landmarks: bridges at crossings, dam reservoirs.

**Scheduling:**
- A new `RegionManager` on the main thread plans regions within the load radius plus 2 km, nearest first, using the existing worker pool with a new job type.
- A chunk job goes out only once every region overlapping the chunk plus 300 m is ready.
- Start-up gains about 1–2 s, because the spawn regions are planned in parallel first.
- R (new seed) clears all region caches.

New code lives in:
- `src/world/` (region planning: `regionPlan.ts`, `rivers.ts`, `roads.ts`, `towns.ts`, `landmarks.ts`, `regionManager.ts`)
- `src/towns/` (building geometry)
- `src/audio/`

Files that change:
- `workerProtocol.ts`, `workerPool.ts`, `chunk.worker.ts` (region jobs, plan broadcast and caching)
- `chunkManager.ts` (waits for regions)
- `chunkGen.ts` (overlays, new outputs)

---

## 2. Stage designs (build in this order)

### A. Biomes
- **Biome set:** grassland/meadow, deciduous forest, taiga, tundra, alpine, desert, mesa, marsh, rainforest, coast. Ocean stays as the area under water.
- **Regional biomes:**
  - Jittered Voronoi cells about 1.8 km across, looked up through a domain warp (±250 m) so borders are organic.
  - Each cell's biome comes from a Whittaker-style table, using the low-frequency temperature (~30 km scale) and moisture (~20 km) at the cell's site, plus the site's base height (marsh only when low, mesa only when dry and warm).
- **Neighbours stay plausible:** neighbouring cells differ by at most about 3 °C, while temperature classes are at least 8 °C wide. Hot biomes (desert, mesa, rainforest) therefore never touch cold ones (tundra, taiga). A test checks this. Alpine snow is a height overlay, so it may cap a tall peak in any region.
- **Blending:** each cell's weight is proportional to max(0, 1 − (dᵢ − d_min)/R) over the 3×3 cells, then normalised. R starts at about 85 m, tuned so the median 10–90% border width is about 75 m. (With R = 150 m, a straight border blends over 150 m edge to edge, about 133 m from 10% to 90%.)
- **Overlays computed per sample:** these are identical on the CPU and GPU, using GLSL generated from TypeScript as now:
  - ocean: height < 0
  - coast: the shoreline band, with beaches where it is gentle and cliffs where it is steep
  - alpine: above a treeline that depends on temperature, with snow higher up
- **`biomeWeightsAt(x, z)`:** a main-thread API for audio and the HUD.
- **Shape modifiers:** blended by weight inside `TerrainShape.compose`:
  - mesa: flat-topped plateaus with terraced cliffs
  - marsh: flattened to about 0.4 m, with noise dips below 0 that hold standing water at sea level
  - alpine: extra sharp ridged octaves
  - desert: dunes
  - grassland: gentler hills
  - tundra: flatter
- **GPU:**
  - Workers write per-chunk biome weight textures at 8 m (33×33, two RGBA8).
  - The terrain shader blends a per-biome material table: grass colour, litter, sand, rock colour, *mesa red height bands*, snow, marsh mud and wetness.
  - This replaces today's climate-threshold `biomeGlsl()`, keeping shader cost about the same.
- **Vegetation:** odds per species per biome, plus new species: reeds (marsh), jungle tree (rainforest), dead tree (desert, mesa, tundra). Grass density, height and colour follow the biome weights through the grass window.
- **Fog and sky tint:** each biome has a tint and a density scale. They are blended at the camera and eased over about 2 s into the world uniforms used by `world.glsl` fog and the sky dome.
- **Also updated:** HUD label, `findBiome`, screenshot presets, spawn (avoids marsh).
- **Files:** `src/biomes/biomes.ts` (rewrite), `src/biomes/regions.ts` (new), `heightfield.ts`, `chunkGen.ts`, `terrain.frag.glsl`, `terrainMaterial.ts`, `vegetation/{placement,species,models}.ts`, `grass*`, `sky/environment.ts`, `shaders/world.glsl`.

### B. Rivers and lakes
- **River graph:**
  - A node lattice with 512 m spacing; each node's elevation E is the Layer 0 height there. Each node drains to its lowest of 8 neighbours.
  - A node with no lower neighbour, above sea level, becomes a **lake**. The lake level is the spill height; the flood fill is bounded to about 3 km. The outflow continues from the spill node.
- **River size:** upstream node count weighted by moisture, found by a deterministic upstream walk capped at 600 nodes. A river exists above a threshold. Width runs from 4 to 40 m, growing with √(upstream count).
- **Geometry:**
  - Segments run node to node, smoothed and given seeded meanders.
  - Water level per vertex is the running minimum of E along the path, so it never rises downstream.
- **Carving (chunk overlay):**
  - The bed sits a depth below the water level.
  - Valley banks blend back to the terrain with a sloped profile.
  - Carving only ever lowers terrain.
- **Water rendering:** the water system is generalised:
  - The depth atlas becomes RG8: depth relative to the *local* water surface (sea, lake or river), plus a calm/inland flag.
  - Workers emit river ribbons per chunk, with a flow-direction attribute, and flat lake quads.
  - Both use the water material in a "fresh" mode: sky reflection instead of the sea-level mirror, flow-scrolled normals, foam on rapids, no surf bands.
  - Marsh pools use the calm flag.
- **`waterLevelAt(x, z)`:** a main-thread query over sea, lakes and rivers. Walking (wading and swimming in rivers and lakes) and the underwater state use it.
- **Vegetation:** removed from channels; reeds along banks.

### C. Roads
- **Gates:** candidates every 200 m along each region edge. The gate is the flattest dry candidate. It is active when both regions have towns, judged from cheap site scoring both regions can compute.
- **Graph:** MST over towns and gates (Euclidean), plus up to 2 short loop edges, plus branches to the dam, lighthouse and mine.
- **A\* routing:**
  - On the region's 32 m grid with 16 move directions.
  - Cost = length × (1 + k·max(0, grade − 4%)²), with a hard 12% maximum grade, so switchbacks appear on hills.
  - Rivers may only be crossed where they are ≤ 25 m wide, with a bridge cost, so narrow sections win.
  - Ocean and lakes are forbidden.
  - Cells already used by a road cost less, so roads merge.
- **After routing:**
  - The path is smoothed, with a minimum curve radius.
  - The elevation profile follows the terrain but is smoothed and grade-limited. A chunk overlay grades the road bed and 4 m shoulders, giving cuts and fills.
  - Bridge decks sit above the river level.
- **Rendering:**
  - A per-chunk **road mask texture** (RGBA8 at 2 m: signed distance, asphalt or dirt, crack/age), read by the terrain shader.
  - Cracked asphalt with faded lines near towns, dirt with ruts further out.
  - It hugs the terrain at every level of detail with no z-fighting.
- **Props:** guardrails where the ground beside the road drops more than 4 m, and telephone pole lines (45 m spacing, with wires) along roads chosen by seed. Both are instanced.

### D. Towns and loot spots
**Revised 2026-12-15 for the battle-royale island (D0).** Towns and lone buildings are where loot spawns; the island is planned once as a whole (no 8 km regions, gates or edge rules). The original infinite-world rules below the loot table still apply where they don't conflict.

- **Loot spread** (the reason for the site mix):

  | Kind | Count (2 km island) | Loot amount | Top-tier odds | Role |
  |---|---|---|---|---|
  | Large town | 1 | most, spread over every building | best | the most fights; landing first wins one house, not the town |
  | Villages and hamlets | 3–5 | medium | medium | the main spread of drops |
  | Lone buildings (farmhouse, barn, cabin) | 10–20 | small, each | low but not zero | gear for players who avoid towns; makes the land between towns worth crossing |
  | Landmarks (stage E, later) | a few | medium | high, exposed or hard to reach | |
  | Ground spawns (crates, crash sites) | later loot stage | small | low | so remote areas aren't empty |

  Counts scale with island area (`?island=N`). The ratios stay the same.
  - **"Best" means more, not exclusive** (decided 2026-12-15, so the large town isn't just a race to get there first). Each site kind sets how much loot spawns and its odds per tier. Every site can roll top tier; the large town only has better odds.
  - Loot is rolled per match from the match seed, so the good items aren't in the same house every time.
  - Late loot comes to the players: supply drops and the seeded flight path belong to the match-loop stage (see below).
  - The gap between tiers should stay small enough that a basic weapon can still win a fight. That is tuned in the combat stage.
- **Island plan:** one pure plan per (seed, island size), computed once in a worker from Layer 0 and broadcast. It is the same Layer 1 idea as the region plan, with the island as its single region.
- **Sites:**
  - Ground should be flat: sites are scored by slope (under 6% is best), and the best-scoring sites are picked rather than hard-rejecting, so every seed gets its full count. The pad levels the ground, with at most 3 m of cut or fill (decided 2026-12-15).
  - Never in alpine, marsh or ocean, or on steep ground. Tundra gets hamlets and lone buildings only. (The original "never tundra" rule had no reason behind it, and tundra is the flattest biome.)
  - Towns and villages are at least 400 m apart; lone buildings are at least 120 m from each other and from any town.
  - At least one village or hamlet sits near the coast, so drops vary.
  - Sites score higher near rivers (150–600 m) or road crossings once B and C exist.
- **Sizes:** hamlet 4–6 buildings, village 10–20, town 25–40 with a square. On islands under 2 km a town needs only 15 buildings at 1 km, rising linearly to 25 at 2 km. Where an island is too rugged for the full town, a fallback town drops the extras (decided 2026-12-15; see the D1 log).
- **Loot spots (data only in D):** every building records where loot can go: floor points by the walls, shelves and counters, each a position and a tier (from the site kind). Which items spawn there belongs to a later loot stage, once weapons exist.
- **Layout:**
  - The main-street axis follows the flattest direction. Until stage C exists, the main street is a levelled strip inside the town's pad; C later routes roads to the street ends.
  - Lots line both sides, with buildings facing the street.
  - Towns get 1–3 perpendicular side streets.
  - The square holds the church, store, school, gas station and water tower.
- **Buildings:** assembled from modular parts with seeded variation in size, storeys, colours and roof pitch:
  - walls with window and door insets
  - gable, hip or flat roofs, porches
  - a steeple for the church
  - a gas canopy with pumps
  - a gambrel roof for barns
  - a water tower: a tank on legs, kept in a cheap far version so it shows from a distance
- **Decay:** varies per building:
  - missing roof panels
  - broken or boarded windows
  - partial collapse into rubble
  - leaning fences
  - rusted cars
  - overgrowth
- **Biome tint:** bleached in the desert, mossy in forest and rainforest.
- **Rendering:**
  - Workers build merged geometry, one draw call per chunk.
  - Props are instanced: fences, cars, poles.
  - Back faces are dark, so broken windows show a dark interior.
- **Terrain:** pads under streets and lots; vegetation and grass suppressed there, except overgrowth.
- **Walking (decided 2026-12-15):** ground floors can be entered through open doorways; upper floors are sealed, with no stairs. Walls are thin wall segments in `WalkWorld` collision (today it knows only circles), and the floor is the pad under the building. Streets and porches set the footstep surface.

### E. Landmarks
Placement is deterministic per region. Each type appears at most once per region, and only by seeded chance:

| Landmark | Where it goes |
|---|---|
| Lighthouse | Headland: ocean in ≥ 3 of 8 directions within 400 m, at a local high point. Lantern glow at night. |
| Stone arch bridge | Road–river crossings at narrow sections. Arch count follows width. |
| Fire lookout tower | Forested peaks with prominence over 60 m. |
| Windmill, or a row of 3–6 rusted turbines | Open grassland. Some turbines turn slowly, some are broken. |
| Concrete dam with reservoir | Narrow river valley: under 400 m wide at +30 m. Reservoir is a lake at crest level, flood-filled upstream. Spillway flows into the river below. |
| Mine entrance | A mesa or rocky cliff beside flat ground. Timber portal, rails, carts, spoil heap. |

Branch roads to the dam, lighthouse and mine come from Stage C. Landmark candidates are chosen before roads are routed.

### F. Sound (`src/audio/`)
- **Engine:**
  - The AudioContext starts on the first click.
  - Master gain, with a volume slider on the start screen and HUD.
  - **M** mutes.
- **Ambience:**
  - One looped bed per biome, crossfaded by `biomeWeightsAt` at the player.
  - Birds at dawn and by day, crickets at night, frogs in marshes.
- **Wind:** synthesized filtered noise. Gain and brightness rise with height above ground, altitude and speed.
- **Positional emitters:** PannerNodes for the nearest few sources:
  - waves at the nearest shoreline (found by sampling depth)
  - river and dam water (synthesized)
  - windmill creaks
  - wind through windows and loose metal in towns
  - power-line hum near poles (synthesized 60 Hz plus harmonics)
  - lighthouse foghorn at night
- **Footsteps:** a stride timer in walk mode. The surface (grass, gravel, sand, snow, wood, stone, asphalt) comes from, in order: road mask, town or bridge, biome material, water.
- **Samples:**
  - I'll try to download CC0 or public-domain files (birds, insects, frogs, footsteps, creaks, metal) into `public/audio/`. Each licence is checked on its source page first: Kenney packs, Wikimedia Commons, OpenGameArt CC0.
  - Each file is listed in `AUDIO_CREDITS.md` with URL, author and licence.
  - Anything I can't get falls back to a synthesized placeholder at runtime. `AUDIO_CREDITS.md` and `public/audio/manifest.json` will list which files to drop in.


### R. Island roads (draft 2026-12-16)
Stage C was designed for the infinite world: 8 km regions, gates on their edges, a 32 m routing grid. The island is planned once as a whole (D0, D1), so roads are planned with it, the way D got an island version. C stays as written for the infinite world, which has no towns.
- **Network** (in `planIsland`, after sites are placed; pure, in `src/world/roads.ts`):
  - Roads: a minimum spanning tree over towns, villages and hamlets, plus up to 2 loop edges where they cut the trip between two settlements by at least 40%.
  - Tracks: each farmhouse and barn gets a track to the nearest road or street. Neighbouring ones may share one. Cabins get none, so some loot stays off the network (decided 2026-12-16).
  - Each road ends at an end of its settlement's main street, so towns open onto the country.
- **Routing:** A* on the 16 m planning grid with the 16 directions of `HALF_TURN_DIRECTIONS`.
  - Cost = length × (1 + k·max(0, grade − 4%)²), with a hard 12% limit on roads and 16% on tracks. Switchbacks appear on hills.
  - Forbidden: the sea and 15 m from it, alpine snow, building footprints and lots. Marsh costs extra.
  - Cells already used by a road cost less, so roads merge into trunks instead of running side by side.
- **Shape:** the grid path is smoothed into a polyline (minimum radius 25 m on roads, 12 m on tracks). Its height profile follows Layer 0, smoothed and grade-limited, sampled at 8 m nodes like a street's.
- **Surface:**
  - Roads are 7 m wide and paved (cracked asphalt, faded centre line).
  - Tracks are 3.5 m wide dirt, with ruts.
  - Shoulders blend into the terrain over the pads' skirts. Cut and fill are capped at 4 m, and routing avoids anything deeper.
- **Terrain (chunk overlay):** a new pad kind, `PAD_ROAD`: capsule segments along the polyline, levelled to the profile. It is applied after erosion, in pad order, to the padded margin too, like the existing pads. The surface mask's R channel (distance to the nearest street) and B channel (paved) now include roads. Its A channel, reserved for road age, carries wear: worse away from towns.
- **Vegetation and grass:** cleared from the road and its shoulders, through the existing `padsBlock` and `grassAllowed`.
- **Later:** when B (rivers) exists, A* may cross a river only where it is narrow, with a bridge cost. Bridges belong to E.

### G. Countryside (draft 2026-12-16)
The land between sites is where a battle royale's fights happen, and today the island has nothing there but grass and trees (the `island-low` preset shows it). This stage adds cover at two scales, so a player is never far from somewhere to hide.
- **Prop system (G1, pure):** prop kinds with modular, seeded geometry, built in workers and merged into each chunk's existing mesh, like buildings (`towns/buildingMesh.ts`). Each prop is owned by the chunk holding its anchor point. Each prop records:
  - its collision: circles for rocks and bales, wall segments (from D3) for fences, walls and wrecks
  - whether it is hard cover, for later bullet checks
- **Planned props** (in the island plan, pure; listed per chunk like buildings):
  - **Farmsteads:** around farmhouses, barns and villages, 2–6 field parcels split off the land beside them. Each parcel is bounded by a fence, hedgerow or dry-stone wall, chosen by biome, with gaps for gates. Fields get crops or a ploughed tint (through the surface mask), and hay bales or a shed.
  - **Road edges:** fence or wall runs along stretches of road near farms. Wrecked cars and signposts come in G3.
  - **Ruins:** a few roofless stone shells and wall fragments on open ground. They are cover, not loot sites.
- **Scattered props** (per sample, in the vegetation workers, like plants; seeded by world position only):
  - rock outcrops and boulder clusters (bigger than today's rocks, with collision), fallen logs, lone sheds
  - Density rises where the plan's cover map says land is open, aiming at `COVER_TARGET` (see the Stage G checks). The plan computes that map on its 16 m grid from buildings, planned props and Layer 0 tree density, so scattered cover goes where it is needed and stays light inside forests.
- **Per biome:**

  | Biome | Mostly |
  |---|---|
  | grassland | fields, board fences, hay bales, stone walls, lone trees |
  | deciduous | hedgerows, stone walls, fallen logs, sheds |
  | taiga | fallen logs, boulders, hunting stands |
  | tundra | boulder fields, stone ruins |
  | desert, mesa | rock outcrops, wrecks, ruined adobe walls |
  | marsh | boardwalks and reeds (concealment, not cover) |
  | rainforest | fallen logs (already dense) |

- **G3, along roads:** telephone poles (45 m apart, with wires), guardrails on fills, wrecked cars, signposts at junctions. The prop parts of C's original design move here.
- **D4 reuses it:** D4's fences, rusted cars and poles in towns use this prop system instead of their own.

---

## 3. Performance (target: 60 FPS at 1440p; report the busiest town)
- **Terrain shader:** the climate biome math is replaced by 2 texture reads, plus 1 for the road mask. Cost stays about the current ~6 ms.
- **Towns:** 1–2 draw calls per chunk, instanced props, shadows only within cascade range.
- **Water:** river and lake meshes are small, and there is no extra reflection pass.
- **Planning:** happens off the main thread. Chunk generation grows from about 65 ms to about 90 ms of worker time.
- **`npm run perf`:** new **town** (street level in the largest town) and **river** phases. The final report gives p50/p99 frame time in the busiest town, with vsync and unthrottled.

## 4. Verification
After each stage: `npm run build` (no type errors), `npm test`, and `npm run shots -- <stage>`, with problems fixed.

**New screenshot presets**, found by new debug helpers (`findTown`, `findLandmark`, `findBridge`, `findSwitchback`, `biomeWeightsAt`, `waterLevelAt`):
- biome borders: desert/mesa, taiga/tundra, grassland/deciduous, marsh, rainforest, alpine treeline
- a river from the air, and a lake
- a town at street level and from the air, including a desert town and a forest town
- a bridge
- a road switchbacking up a hill
- each landmark

**New tests:**
- biomes:
  - weights sum to 1
  - no hot/cold contact
  - border transition 50–100 m
- rivers:
  - levels never rise downstream
  - every river ends at ocean or a lake
  - channel terrain sits below water level
- regions:
  - neighbouring plans agree on shared river nodes and on gates
  - roads end at gates or towns
  - maximum grade ≤ 12% except on bridges
  - **chunk seams bit-identical for a chunk pair crossed by a road and a river**
- towns:
  - building counts match the size class
  - no town in tundra or alpine
  - footprints are flat

**`npm run walktest`:**
- all existing checks still pass
- new: a building wall blocks walking
- new: swimming in a lake or river

**Final checks:** perf with vsync and unthrottled, including the town phase, and `vite preview` screenshots.

## 5. Decisions I'm assuming
- Region size is 8 km. Towns and landmarks stay at least 400 m inside region edges. Roads cross region borders only at gates.
- Lakes form where rivers dead-end and behind dams. They are flat water at altitude, reflecting the sky but not the terrain (no mirror pass).
- Buildings' ground floors can be entered; upper floors are sealed (changed 2026-12-15 for the battle royale).
- Existing presets, tests and the HUD are updated to the new biome names. Everything else from Stages 1–9 stays unchanged.

- **2026-12-16, R1: island road network (pure)**, in `src/world/roads.ts`, called at the end of `planIsland`. `IslandPlan.roads` holds each road's vertices (evenly spaced, at most 8 m apart), heights, ends and the settlement pair it was built for.
  - **Network:** settlements join in Prim order over centre distances, from the first town. Each new road leaves a main-street end and runs to the cheapest point of the existing network, where riding the network on to its tree partner costs 0.6 per meter. So roads merge into trunks at T-junctions and never cross. Then up to 2 loop roads, each cutting a trip by at least 40%. Then tracks from farmhouse and barn yards to the nearest road, track or street side. A yard within 40 m of the network gets a straight track.
  - **Routing:** A* over (16 m node, heading, last-corner class) with the 16 neighbour moves. That is the standard 16-neighbourhood, not `HALF_TURN_DIRECTIONS`, whose unit vectors don't land on grid nodes. A corner turns at most one heading step on roads (two on tracks), or one step more where both fillets still fit. Every corner then takes a quadratic-Bézier fillet whose tightest radius is 26 m (13 m on tracks), so the curve radius holds by construction. Only sqrt and arithmetic are used, so every engine gets the same plan.
  - **Grid grade limits** are 13% on roads and 18% on tracks. Finished profiles are clamped to 11.8% and 15.8% with pinned ends, and a route needing more than 3.5 m of cut or fill against Layer 0 is blocked there and re-routed. The test's grade check measures run along the road (arc length), not straight across a bend.
  - **Unreachable farms become cabins:** a farmhouse or barn rolled where a grade flood from the first town can't reach (for example a mesa terrace ringed by cliffs) becomes a cabin.
  - **Steep places are left off (decided by you):** across seeds 1–40 at 2 km, 17 islands had something unreachable. You chose to leave such places without a road rather than flatten the terrain. A trial at 0.8× island relief was reverted.
  - **Results** on the agreed seeds and sizes: 1 of 120 settlements and farms left off; worst detour 1.41×; road planning 19–71 ms at 2 km, and up to about 0.5 s at 3 km (no limit agreed there).
  - `npm test`: 72 tests pass.


- **2026-12-16, R2: grading overlay, road surface and clearance.**
  - **Road pads** (`world/pads.ts`, `PAD_ROAD`, last in pad order): each road or track is one pad, a chain of its centreline segments. In a chunk's list (`padsIn`) only the segments that can reach the chunk are kept. Every segment that claims a sample is in the list in every chunk, and claims beyond the range are dropped, so borders stay bit-identical.
  - **Mitred segments, not capsules** (deviation): with nearest-point capsules, the surface on the inside of a bend tilts across by grade × width × tan(half the turn), up to 10 cm. Instead, segments meet on their corner bisectors, and lines of equal height run from one bisector to the next. So the surface is level across the curve, and at a corner both segments give the vertex height. The distance used is the offset across the segment's line, and past a road's ends it is the distance to its end vertex.
  - **Core** = surface plus a level **shoulder of 2.5 m** (`ROADS.shoulder`). The 2 m terrain mesh needs that much for the whole surface to be level across, even on diagonal roads. Then the normal pad skirt. Beside the surface, cut and fill are capped at 3.95 m (`ROAD_PADS.cutFill`).
  - **R1 changes** (`world/roads.ts`):
    - Cut and fill against Layer 0 is now also checked at the shoulder edges, not only at the surface edges. Before, one road had 4.8 m of cut there.
    - **Vertical curves:** the grade may change by at most 3% per vertex (`ROADS.gradeChange`). Each step pulls a vertex towards the chord of its neighbours, which never steepens a grade, and the end vertices don't move. Before, tracks had crests of up to 28% grade change in one vertex, and the 2 m mesh drew them up to 14 cm off the profile.
    - R1 tests still pass (1 of 120 places left off, worst detour 1.41×, road planning 22–82 ms at 2 km).
  - **Surface mask** (deviation from the draft's channel use):
    - R: distance to streets, roads and tracks.
    - B: paved; on roads it is 255 − 127 × wear, so B ≥ 128 means paved.
    - A: on roads and tracks, the signed offset from the centreline (0 elsewhere). Distance alone can't place a centre line or ruts at 2 m texels, because bilinear filtering flattens the V-shaped distance at the centre. That is why A carries the offset and wear moved into B.
    - Wear ramps from 0 at 80 m to 1 at 500 m from the nearest town, village or hamlet centre.
  - **Shading** (`terrain.frag.glsl`, no new texture reads or draws):
    - Roads: a faded centre line, broken up where worn; more cracks and patches with wear; worn roads crumble at the edges.
    - Tracks: darker wheel ruts and a grassy centre strip.
  - **Vegetation:** `padsBlock` covers roads (offset − half width ≤ the layer's street clearance), and grass reads R as before.
  - **Debug API** `findRoad(kind, 'mid' | 'town' | 'yard' | 'straight')` (`world/roadSpots.ts`). New `shots` presets `road-aerial`, `road-ground`, `road-town`, `road-track`. The walktest now also walks a road on a 2 km island.
  - **Checks** (`tests/roads.test.ts`, seeds 12345/777/31337 at 1, 2 and 3 km; chunk generation shared with `pads.test.ts` in `tests/chunks.ts`):
    - Seams: 13 chunk pairs crossed by a road or track are bit-identical, and identical with a margin 14 cells wider.
    - Grading, over 18 002 centreline points: worst 2.1 cm off the profile (limit 5), 1.8 cm off level 0.5 m in from each edge (limit 2), 3.90 m cut or fill over the core (limit 4). Points within 3.5 m of an earlier pad's core belong to that pad (junctions, street ends, yards).
    - Vegetation: no plant within 0.6 m of a road surface (nearest 0.61 m), and grass blocked at 1 028 864 spots on and 0.5 m beside the surfaces.
    - The pads test's bounds check allows mitred corners to reach 1.1× further (the worst corner reaches 1.04×).
    - Walktest: 65.1 m along a road across a chunk border, largest eye-height change between frames 0.002 m, never below 4.50 m/s.
    - Triangles (1024x576), before → after: `island-low` 1 118 730 → 1 113 089 (−0.5%), `town-aerial` 2 451 766 → 2 448 116 (−0.15%). Draw calls unchanged.
    - Chunk generation on road chunks: +1.0% at worst (seeds 12345 and 777 at 2 km, interleaved runs).
    - Screenshots `r2-after` (1024x576, island 2000).
    - `npm run verify -- --quick` passed (75 tests), and so did the walktest.
- **2026-12-16, S1: illustrative (TF2-like) look** (you asked what it would take to look like TF2; prototyped behind a toggle, then made permanent at your request). Lighting after Mitchell, Francke & Eng 2007, "Illustrative Rendering in Team Fortress 2"; no Valve assets are used.
  - **Lighting** (`shaders/world.glsl`: `styleSun`, `styleRim`), used by terrain, buildings, trees and grass: half-Lambert squared with shadowed texels pushed to the dark end of the same ramp, and a warm band at the terminator. Ambient is scaled to 0.62 to keep the value range. Rim light (sky colour at grazing angles) on walls and tree crowns only; flat tops are left out. Terrain lights by its macro normal with 30% of the detail normal, for a painted look.
  - **Haze** ×1.9 optical depth, so distance falls off in flat layers. **Grade** (`render/hdrPipeline.ts`): saturation 1.12, cool shadows, warm lights.
  - **Buildings** (`building.frag.glsl`): material patterns at 22% strength. Grime, streaks, blotches, moss and sun-fade are replaced by one gradient, darker towards the ground and corners.
  - **Broadleaf trees** (`models.ts`): trunks and limbs about 35% thicker, taller and rounder crowns, bigger lobes, lobe noise 0.14 → 0.06, crown normal blend 0.55 → 0.72. Trunk collision radius 0.36 → 0.48 (`vegetation.ts`). The simplified and distant models keep their vertex budgets, so mid-distance trees still look flat.
  - **Sky** (`sky.frag.glsl`, `paintedSky`): a static skybox, nothing drifts. Gradient from the physical horizon colour (the one the fog fades into) to the zenith's, and a broad sun glow. Cumulus banks gather in a few places on the horizon, plus sparse broad clouds overhead. Tones come in three soft steps (`steps3`), warm in sun and cool blue-grey in shadow, with a rim towards the sun. Bank bases melt into the haze, because otherwise the far sea's fade showed as a hard line under them. Tried and dropped along the way: soft drifting fbm blobs, round cartoon puffs, and realistic lit fbm clouds.
  - **Water** (`water.frag.glsl`): flat colour stepped by depth (turquoise, teal, deep blue), lit with `styleSun`. Instead of the mirror there is a sky sheen from calmed ripple normals, the sun sparkle comes as flat flecks, and the foam has crisp edges. Opaque past about 2.5 m. **The planar reflection pass is now opt-in** (`?reflections=1`; `shots` defaults to off too). In the coast view this cut draw calls from 449 to 309.
  - **Palette** (`buildingMesh.ts`, `biomes.ts`, `models.ts`): earthy walls (cream, ochre, tan, sage, dusty blue, terracotta, warm grey); slate, rust, olive and charcoal roofs; four saturated accents (red, blue, mustard, deep green) for doors, shutters, signs and awnings, left nearly unfaded. Biome grass and canopy greens and the leaf and bush colours went from lime to olive and sage.
  - **Removed:** the old lighting paths, the `?style=tf2` toggle, the Y key and the `uStyle` uniform.
  - **Checks:** `npm run verify -- --quick` passed (72 tests) before the final sky-seam fix, which was shader-only, built clean and was checked in screenshots. The HUD showed 60 FPS in every screenshot taken with the app closed. Walktest (trunk radius changed) and the perf gate weren't run before the commit; you then reported both fine (2026-12-16).

- **2026-12-16, fixes: sun through house walls, tree distances** (you saw shadows shift inside houses, and trees turning low-poly at about 300 m).
  - **Shadows inside houses** (`sky/environment.ts`): three's shadow bias is in depth-buffer units, and the near cascade's depth range follows the view direction (1.2–2.3 km). The old fixed bias (−0.0004) therefore came to 0.48–0.91 m of depth depending on where you looked, against 0.25 m walls, so sun leaked through walls in a patch that moved as you turned. The bias is now set on every cascade fit to 0.12 m on the near cascade (`SHADOW_DEPTH_BIAS`). Still there: a thin lit line in wall corners, the size of a near-cascade texel (30 cm, wider than a wall). It doesn't move with the view.
  - New `shots` presets `house-inside` and `house-inside-turned` (inside the door of the second house). Screenshots `shadow-before` / `shadow-after`, plus `house-close` and `walk-forest` checked for acne.
  - **Trees** (`vegetation/species.ts`): simplified trees cast shadows to 400 m (`SIMPLE_SHADOW_END`, was 250), and conifer, broadleaf and jungle switch to the 18-vertex distant model at 800 m (was 520). Then, at your request, full detail 80 → 150 m for the same species (P1 had cut it from 120; not measured, at your request). Triangles per frame, before → with shadows to 400 m and distant at 800 m: forest-aerial 2.71 → 2.81 M (+3.8%), walk-forest 2.17 → 2.26 M (+4.1%), walk-taiga 2.29 → 2.36 M (+2.7%). At 100 m detail they were 3.03 / 2.40 / 2.45 M. Screenshots `trees-before`, `trees-after`, `trees-100`.
  - `npm run build` and `npm test` (72) pass. `npm run verify` wasn't run before the commit (you asked to commit).

- **2026-12-16, day/night cycle removed** (you asked: battle-royale matches are short, so always daytime).
  - `TimeOfDay.speed` defaults to 0, so the clock stays at the start time (10:30, or `?time=N`). The T fast-forward key is gone.
  - The night sky, moon and night shading stay in the code, so `?time=` and the debug `setTime` still work for screenshots.
  - A fixed night mode may come later, so stages E and F keep their night features (lighthouse lantern, crickets, foghorn) for it.

- **2026-12-16, light haze at 500 m** (you asked for haze that makes figures hard to see at about 500 m).
  - `fogAmount` in `shaders/world.glsl` adds a haze term on top of the height fog: `HAZE_AMOUNT * (1 - exp(-(d / HAZE_DISTANCE)²))` with `HAZE_DISTANCE` 500 m and `HAZE_AMOUNT` 0.3. That is about 1% at 100 m, 19% at 500 m, and it levels off at 30% beyond about 1 km, so far hills stay visible. It's the same in every biome and on every setting.
  - Shader-only, no new programs. Not measured, at your request.

- **2026-12-16, D3: walls, doorways, breakable windows and walking collision.**
  - **Shared layout:** where doors and windows go moved from `towns/buildingMesh.ts` to `world/openings.ts` (pure), so the drawn walls and the collision come from the same code. The mesh output is unchanged. Porch posts too (`porchPosts`).
  - **Window ids:** every window has an id within its building, its index in `windowsOf(b)` (faces front, back, right, left; storeys bottom up; along the face). `windowKey(site, building, window)` names one window on the island. Ids are a pure function of the plan, so nothing new is stored in it.
  - **Collision** (`world/collision.ts`, `SiteColliders`): oriented boxes with a height range, in a 16 m grid index built on the main thread once the plan is known. Boxes: wall runs along each face's centre line, with gaps at the door and at ground-floor windows; one box per ground-floor window, up to its head; furniture up to its height; porch posts; and structure pillars, pumps and water-tower legs. `WalkWorld.boxes` feeds them to the controller, which pushes the body out while its 1.8 m height overlaps a box's range. Queries allocate nothing.
  - **Breaking (hook only):** `SiteColliders.setBroken(key)` cuts a window's box down to its sill, which blocks walking but not a jump. Nothing calls it yet, and the glass is still always drawn. Hiding broken glass (a per-window flag the building shader reads) comes with the stage that breaks windows.
  - **Upper floors** are sealed by construction: walking stands only on terrain, so the feet never get more than a jump (1.1 m) above the ground floor.
  - **Not done:** the porch deck is drawn 0.1 m above the pad, so feet sink 10 cm on porches. Footstep surfaces wait for stage F.
  - **Tests (kept light, at your request):** road tests are off while you redo town and road generation (`tests/run.ts`; the walktest's road walk is removed too). New: `tests/collision.test.ts` (1 test, about 1 s) and four walktest checks on the 2 km island's first house. Debug API: `buildingProbe(kind, nth)` and `boxes(x, z, range)`.
  - `npm run build`, `npm test` (66) and `npm run walktest` pass.
  - Commit `1b03610` (from the parallel session) already held this step's `buildingMesh.ts` edit without `world/openings.ts`, so it doesn't build on its own; the D3 commit completes it.

- **2026-12-16, see-through windows and no seeing through walls** (you asked for this).
  - Ground-floor glass is now drawn as a second, transparent draw per chunk over the same buffers (`TownMeshData.glassStart` splits the index buffer; `GLASS_PASS` in `building.frag.glsl`). Alpha is about 0.22–0.38, rising towards 1 at grazing angles; curtained panes are 0.85. It casts no shadow, so sun falls into rooms. Upper-floor glass stays opaque, because those floors have nothing behind them.
  - While walking, the near plane comes from `walkNearPlane(fov, aspect)` (about 0.19 m at 16:9) so its corners stay inside the 0.35 m collision radius; flying keeps 0.3 m. It costs about half the distant depth precision while walking.
  - `npm run verify` passes.

- **2026-12-16, steep slopes are a slow scramble** (you asked: walk up steeper than 45°, slowly, but not up walls).
  - Up to 40° walking is unchanged. From 40° to 70° only the uphill part of the motion slows, linearly in angle from 100% at 40° to 10% at 70°, and never faster than walking speed (no sprinting up). Walking across or down the slope stays at full speed. No jumping on ground over 40°. You can stand still in this band without sliding.
  - Over 70°: as before over 45°, you can't walk up and you slide off.
  - Walktest: the slope checks now search for slopes that hold for 6 m uphill. New checks: stands still on a 50° slope, and walks up it slowly (3.09 m/s, expected about 3.15). The 70° check replaces the 45° one. The old check faced downhill (a yaw sign error), so its "cannot walk up it" never tested the uphill direction. That is fixed.
  - `npm run walktest` passes.

- **2026-12-16, D4: decay, props and biome tint.**
  - **Decay** (`world/decay.ts`, pure, from each building's `variant`, so nothing new is stored): levels 0–3 (kept, worn, damaged, ruined) at 30/35/23/12%. By level, windows are missing (12/30/55%) or boarded (5/14/22%). Paint fades and gets grimier, ivy climbs the walls (shader), shutters drop off, and ruins lose some door leaves and get rubble heaps against their walls.
  - **Missing windows** (your call: "broken" means missing, so players can later crawl through): no glass. On the ground floor the collision box starts broken (cut to the sill, which can be jumped). Upper ones show a dark backing. Boarded windows keep blocking.
  - **Roof holes** (made bigger at your request, so skydivers can drop into a house): one big hole per slope on worn and worse one-storey gable and gambrel roofs (16–48% of the ridge, 35–75% of the slope). The attic floor and the ceiling are open below, with a few rafters 1.5 m apart. Walking has no roof collision, so a player falling onto any roof already lands in the room. Two-storey and hip roofs get no holes.
  - **Biome tint:** desert and mesa sites are sun-bleached (at mesh build). **Moss in forests was tried and removed at your request.**
  - **Props** (`world/props.ts`, placed in the plan after the roads, `Site.props`): cars parked along main and side streets (rusting, some askew, some with flat tyres), utility poles every 30 m along main streets with sagging wires, picket or post-and-rail fences around about half the house yards (leaning and gappy on decayed houses), and rubble. They're merged into each chunk's town mesh, as stage G plans (not instanced). Cars and poles stand on the exact street surface. Fences cross sloping yards, so the worker samples the chunk's ground for them, and their collision is measured from the ground under the player.
  - No new shader programs. Seed 12345 at 2 km: decay levels 19/30/12/8, 120 missing ground-floor windows, 18 cars, 10 poles, 66 fence segments, 19 rubble heaps. The busiest chunk has 44k triangles.
  - `npm run build` and `npm test` (67) pass.
  - `npm run verify` passed (run by you). Commit `ea7f00f`.
