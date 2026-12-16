# Procedural World

An infinite, seeded 3D landscape that runs in the browser. It has continents, eroded mountain ranges and eleven biomes, from rainforest and marsh to mesas and snowy peaks, plus animated water, a day/night sky, vegetation and grass. You can fly over it or walk on it.

It is written in TypeScript. Three.js only draws. All noise, terrain, erosion, biome, vegetation and physics code is written from scratch in this repository, and there are no other runtime dependencies.

![Overview](screenshots/stage7/overview.png)

## Running it

```sh
npm install
npm run dev          # http://localhost:5173
```

```sh
npm run build        # type-checks, then writes a static site to dist/
npm run preview      # serves dist/ locally
```

`dist/` uses relative URLs, workers included, so you can copy it to any static host or folder.

Requirements:
- Node 20 or newer (developed on Node 22).
- A browser with WebGL 2. It was developed and measured in Chrome on an M-series MacBook.

## Controls

Click the page to capture the mouse. Press Esc to release it.

| Key | Fly mode | Walk mode |
|---|---|---|
| Mouse | look | look |
| W A S D | move along the view direction | walk |
| Space | up | jump; swim up in deep water |
| Shift | down | walk slowly; dive in deep water |
| Ctrl (hold) | sprint, 6× speed | run |
| Mouse wheel | change flying speed | |
| **G** | switch to walking (from high up you land straight on the ground) | switch to flying |
| **R** | new random seed (the URL is updated) | |
| **T** (hold) | fast-forward time | |
| **F** | wireframe; terrain is coloured by level of detail | |
| **H** | hide/show the HUD | |

The HUD shows:
- FPS and frame time
- seed
- position
- the biome under you
- time of day
- mode (fly, walk or swim) and speed
- chunk loading and draw statistics

Keyboard caveats:
- On Windows and Linux, Ctrl+W closes the tab. Press W first, then hold Ctrl.
- On macOS, Ctrl+Space switches input source if more than one keyboard input source is enabled.

### URL parameters

| Parameter | Meaning |
|---|---|
| `?seed=12345` | world seed. Text works too (`?seed=hello`). If missing, a random seed is chosen and written to the URL. |
| `island=2000` | island size: the edge of its square in meters (1000–16000, default 2000). `island=0` is the infinite world. |
| `time=18.5` | start time of day in hours |
| `pos=x,z` or `pos=x,y,z` | start position in meters |
| `shadows=0`, `reflections=0`, `vegetation=0`, `hdr=0`, `msaa=N`, `erosion=0` | turn individual features off, for comparisons |
| `dpr=1` | override the device pixel ratio |
| `debug=1` | exposes `window.__world` (used by the test scripts) and skips the start screen |

## How the world is made

Generation is a pure function of the seed and world coordinates. Any chunk can be built on its own, in any order, and comes out bit-identical whichever worker builds it, so neighbouring chunks always agree.

### 1. Noise (`src/noise`)

- **Simplex noise:** seeded 2D simplex noise with analytic derivatives. It uses only `+ − × floor` and constant gradients, so results are identical across JavaScript engines.
- **Layered noise:** on top of that are:
  - fBm
  - ridged multifractal noise, used for mountain crests
  - derivative-damped fBm, where steep slopes suppress finer octaves so flanks stay smooth and detail gathers on flats and ridges
- **Domain warping:** done by the terrain itself (step 2).
- **Tileable noise:** periodic Perlin and cellular noise, used for the seamless detail textures.

### 2. Terrain shape (`src/terrain/heightfield.ts`)

The height at a world point is built in layers:
- **Continents:** very low-frequency fBm decides land and sea, giving an ocean floor down to about −175 m and a continental shelf.
- **Two-level domain warp:** a 360 m warp bends whole ranges and coastlines, and a finer 32 m warp bends valleys.
- **Mountain belts:** a mask chooses where ranges run. Inside it, ridged noise builds foothills and crests up to about 1.5 km, with a separate field for peaks and saddles.
- **Hills and detail:** derivative-damped hills, plus small-scale detail.
- **Coast flattening:** heights near sea level are compressed so gentle coasts form beaches, while steep coasts stay cliffs.
- **Island mode** (`island.ts`, on by default): a warped, rounded mask on the continents makes one island inside a square of the chosen size. Relief fades towards most shores into beaches, and a seeded noise keeps cliffs along some stretches. The climate becomes a straight gradient across the island, so it always has a cold end and a hot end.

The low-frequency fields (continents, warp, mountain mask, climate) are evaluated on a 16 m grid and interpolated, which saves most of the noise cost. All fields are pure functions of world position.

### 3. Erosion (`src/terrain/erosion.ts`)

Every chunk gets a hydraulic pass (simulated water droplets) and a thermal pass (material slumping off steep slopes). Both are seamless by construction:

- **Hydraulic erosion:**
  - Droplets are spawned from a hash of *world* cell coordinates, so overlapping chunks spawn the same droplets.
  - They run in batches. Within a batch every droplet reads the same frozen heightfield and writes to a separate change buffer, so order doesn't matter.
  - Each droplet carries sediment, erodes on descents and deposits in flats and pools.
- **Thermal erosion:** a double-buffered Jacobi update, where each iteration reads only immediate neighbours.
- **Margin:** each output cell therefore depends only on terrain within a fixed radius. A chunk erodes its 128×128 cells plus a 65-cell margin, and its interior comes out bit-identical to what its neighbours compute.
- **Flow mask:** droplet traffic is kept as a mask. The terrain shader uses it for gullies and stream beds.

### 4. Chunks and workers (`chunkGen.ts`, `workerPool.ts`, `chunkManager.ts`)

- **Chunk size:** chunks are 256 m squares, 128 cells at 2 m, giving 129×129 height samples. Border samples are shared with neighbours.
- **Workers:** a pool of module workers builds them, using the core count minus two, at most eight. Each chunk takes about 65 ms on one core.
- **What a worker returns:**
  - heights
  - normals with flow and erosion
  - climate (temperature, moisture, forest clumping, colour variation)
  - a town surface mask (distances to streets and footprints)
  - placed vegetation
  - on an island, the merged mesh of the buildings the chunk owns

  All of it is sent as typed arrays in the transfer list, so nothing is copied.
- **No terrain vertex buffers are sent.** On the GPU a chunk is a few small textures plus vegetation instances (and its buildings' mesh).
- **Loading:**
  - The manager keeps every chunk within 2.5 km loaded.
  - It asks for missing chunks nearest-first, favouring what is in front of the camera.
  - It uploads finished chunks under a 2 ms per-frame budget.
  - It drops chunks that fall out of range, with hysteresis.
  - Every shader is compiled at start-up, so crossing into a new chunk never stalls on a compile.
- **Floating origin:** render space is re-centred once the camera drifts 4 km, so float32 precision holds anywhere in the infinite world.
- **Tests:** `npm test` checks that shared borders and corners are bit-identical, that generation is deterministic, and that the erosion margin is sufficient.

### 5. Biomes (`src/biomes/regions.ts`, `biomes.ts`)

- **Region map:** the land is divided into jittered Voronoi cells about 300 m across, looked up through a domain warp so borders are organic. Each cell gets one of 8 *region biomes* from a Whittaker-style table, using the temperature and moisture at its site and the site's height:

  | Temperature | Biomes |
  |---|---|
  | cold | tundra (dry), taiga (wet) |
  | temperate | grassland, deciduous forest, marsh (wet and low) |
  | hot | desert, mesa (dry and high), rainforest (wet) |

- **Temperature** comes from a lattice of warm and cold poles and changes by at most 4.2 °C per km. Neighbouring cells therefore never jump from hot to cold. The spawn is always temperate.
- **Overlays:** three biomes are computed per sample from height, slope and the temperature at altitude:
  - ocean below sea level (marsh pools excepted)
  - coast along the shore: beaches where it is gentle, taller where it is steep
  - alpine above a treeline that depends on temperature
- **Weights:** they are smooth, ≥ 0 and sum to 1. Borders blend over about 75 m.
- **Shape:** biomes change the terrain itself:
  - grassland: gentler hills
  - tundra: flatter
  - alpine: sharper ridges
  - desert: dunes
  - mesa: terraced plateaus
  - marsh: flats with pools
- **One table, every use:** each chunk carries the region weights as two 8 m textures, and the overlays are emitted as GLSL from the same constants. The terrain shader, the grass, vegetation placement, the HUD and the fog all agree.
- **Fog:** each biome has a haze tint and a fog density. Both are blended under the camera and eased over about 2 s.

### 6. Level of detail (`lodGrids.ts`, `displace.glsl`)

- **Shared grids:** every chunk draws one of four shared grid meshes, at 2, 4, 8 or 16 m spacing, each with skirts. The vertex shader displaces it from the chunk's height texture.
- **Switching:**
  - The level follows distance, with hysteresis.
  - Changes morph over 0.3 s instead of popping.
  - Edge vertices snap to the coarser neighbour's grid, so there are no cracks.
- **Lighting:** it uses full-resolution per-pixel normals, so shading never changes with LOD; only silhouettes do.

### 7. Terrain shading (`terrain.frag.glsl`)

- **Materials:**
  - grass, dirt, sand and snow come from a per-biome material table (colours and amounts), blended by the biome weights, slope, height and the flow mask
  - special cases: mesa rock is banded by height, marsh ground is dark and wet near the water, and alpine ground is capped by snow
  - transitions are height-blended, so grass tufts poke through sand and snow settles in rock cracks
  - steep ground and cliffs get triplanar rock at two scales
- **Detail textures:** generated procedurally in a worker at start-up into a mipmapped texture array.
- **Surface touches:**
  - wet sand at the waterline
  - a snow line broken up by noise
  - darker ground under forest canopy
  - past the trees' draw distance, woodland takes on the colour and self-shadowing of a canopy
- **Underwater ground:** the sea floor seen through the water is attenuated and tinted by depth along the refracted view ray.

### 8. Sky, light and fog (`src/sky`)

- **Atmosphere:** single-scattering Rayleigh and Mie scattering is rendered every frame into a sky-view lookup table, after Hillaire.
- **Sky dome:** reads that table and adds the sun disc, the moon and stars that fade in at night.
- **Light colour:** a CPU copy of the atmosphere model provides the sun's colour after transmittance and the ambient light from the sky.
- **Shadows:**
  - the sun casts shadows through two cascades fitted to the view, about 900 m
  - after sunset the moon takes over as the light, with a hand-over in the dark gap
- **Fog:** height fog takes its colour from the same sky table in the view direction, so distant terrain fades into the sky at the horizon. The biome under the camera sets its density and a tint on the haze near the horizon (sky and fog alike), eased over about 2 s.
- **Rendering:** the scene is drawn into a half-float 2× MSAA target (`msaa=N` overrides) and tone-mapped (ACES). Exposure rises at night.

### 9. Water (`src/water`)

- **Surface:** one camera-following plane at sea level.
- **Water depth:** a depth atlas built from the chunks gives the depth at every point. Depth drives shallow-water colour, calmer shallows and shoreline foam (an edge line plus surge bands).
- **Reflection:** a half-resolution planar reflection from a mirrored camera, with an oblique clip plane. It is skipped when no water is in view, and its fog follows the real light path.
- **Look:** Fresnel blending, and sun glints from a GGX highlight.
- **Underwater:** absorption and in-scattered murk, and Snell's window when you look up at the surface.

### 10. Vegetation (`src/vegetation`)

**Placement** runs in the workers (`placement.ts`):
- Candidates sit on world-aligned jittered grids: trees at 6.4 m, undergrowth at 8 m, rocks at 16 m.
- Each candidate is decided by the one chunk that contains its cell, from a hash of seed, layer and cell. Placement is deterministic and chunks never disagree.
- Each species has odds per biome (`species.ts`). At a candidate they are multiplied by the biome weights there, then lowered by slope, height, stream beds and clearings. A species therefore never grows where none of its biomes has weight.
- Tree odds follow each biome's canopy density, which is also what the terrain shows past the trees' draw distance:

  | Species | Where |
  |---|---|
  | conifers | taiga, tundra, the tree line, a few in deciduous woods and on mesas |
  | broadleaf trees | deciduous forest, grassland, marsh hummocks |
  | jungle trees | rainforest: tall trunks on buttress roots, broad flat crowns |
  | palms | hot coasts, rainforest edges |
  | cacti | desert, mesa |
  | dead trees | desert, mesa, tundra, bleached by the sun |
  | reeds and cattails | marsh, from the shallows to low wet ground |
  | bushes | most land, densest in rainforest; tinted from lush to dry scrub |
  | rocks | everywhere, more on slopes, tundra, alpine, desert and mesa |

**Models** (`models.ts`):
- Each species is a procedural low-poly model with vertex colours, in three levels of detail: full, simplified, and distant (trees only).
- Trees come in 4 seeded variants per species, picked per instance from its tint. Each variant's three levels come from one plan, so they share a silhouette.
- Broadleaf crowns are clusters of lobes around the limbs' ends. Their lighting and baked shading come from the whole crown, so it reads as one soft volume. Conifers have ragged, drooping tiers.
- Tree sizes follow a slow stand-age noise (young and old stands) plus a random spread. Density doesn't change with age, so the far canopy still matches.
- Leaves get wrapped lighting, light shining through (also on the side away from the sun), skylight under the crown, and wind sway.

**Drawing** (`vegetation.ts`):
- Each instance is drawn by exactly one level, chosen per instance on the GPU from its distance to the camera.
- The simplified and distant models are pulled from a small float texture by `gl_VertexID`, so all of a chunk's plants are one draw call whatever the species.
- Full-detail models are drawn per species and variant from camera-centred instance buffers, refilled as you move.
- Trees fade out at 1.5 km. Beyond that the terrain's canopy tint carries the woodland.

**Grass** (`grass.ts`):
- Two rings of blades follow the camera out to about 60 m.
- They are drawn with no per-blade data: each blade's place, height, lean and facing come from a hash of its world cell.
- Height, slope, climate and biome weights are read from a small window of terrain data around you. Density, blade height and colour come from the same biome material table as the ground: tall in grassland and marsh, short in tundra and alpine, sparse in desert, none under snow.
- Grass is drawn only in the main view, not in the water reflection.

### 11. Walking (`src/player/walkController.ts`)

- **Physics:** fixed 120 Hz steps against the exact triangles the terrain draws. Gravity is 22 m/s² and a jump rises about 1.1 m.
- **Speeds:** 4.5 m/s walking, 9.5 m/s running.
- **Slopes:** ground steeper than 45° can't be climbed, and you slide off it.
- **Water:** you wade more slowly in shallow water and float at the surface in deep water, where Shift dives.
- **Obstacles:** tree trunks (including dead and jungle trees), cacti and large boulders block you.

### 12. Towns and loot spots (`src/world`)

Walls block walking, and decay and props come in later steps (docs/PLAN.md, stage D).

- **Island plan** (`islandPlan.ts`): one pure plan per seed and island size, computed from the terrain before erosion. On a 2 km island it holds 1 large town, 3–5 villages and hamlets, and 10–20 lone farmhouses, barns and cabins. The counts scale with the island's area.
- **Choosing sites:** a 16 m grid scores sites by slope and by how much ground around them is unusable (sea, beach, marsh, alpine). The best sites are laid out in turn, and the next candidate takes over when a layout falls short. Settlements are at least 400 m apart, lone buildings at least 120 m from everything else, and one village or hamlet sits by the coast. Towns and villages never stand in tundra. Where an island is too rugged for the full town, a plainer fallback town is laid out instead: a shorter main street is enough, and the square is optional. On islands under 2 km a town needs fewer buildings: 15 at 1 km, rising to 25 at 2 km.
- **Layouts** (`towns.ts`):
  - The main street follows the flattest direction. Lots line both sides, and towns add 1–3 side streets.
  - The town square holds the church, store and school. The gas station stands across the street from it, and there is a water tower.
  - Streets are level across and follow a smoothed height profile along their length, climbing at most 15%. The square may tilt up to 10% across, meeting the main street at its height. Every building sits on a flat pad, and no pad cuts or fills the ground by more than 2.5 m.
- **Buildings** (`buildings.ts`): each records its size, storeys, roof, porch and door, plus its ground-floor furniture. Its loot spots lie on the floor by the walls or on shelves, counters and tables, and all can be reached from the door. Upper floors are sealed.
- **Loot** (`loot.ts`): each site kind sets the chance that a spot holds an item and the odds of each of 4 tiers. Every site can roll the top tier; the large town just has better odds.
- **Plan in the browser:** one worker computes the plan at start-up (0.2–0.4 s). The main thread keeps a copy and sends it to every worker before it asks for the island's chunks.
- **Pads** (`pads.ts`): a chunk overlay after erosion, like every terrain change after it.
  - Under each footprint (plus a 1 m apron) the ground is set exactly to the floor, and under each street to the street's surface.
  - Around them a skirt blends back to the terrain, longer where more height is made up (2 m plus 2.5 m per meter of height, at most 10 m). Neighbouring pads blend by inverse squared distance.
  - It is a pure function of the plan and each sample's position and height, so chunk borders stay bit-identical.
  - The same module writes each chunk's surface mask. The terrain shader draws old asphalt (dirt for hamlet lanes) and trampled ground around buildings from it, and grass leaves streets and footprints bare. Plants keep clear of town ground in placement.
- **Buildings** (`src/towns/buildingMesh.ts`, drawn by `townRenderer.ts`): the workers assemble each chunk's buildings into one mesh, one draw call per chunk.
  - Walls have door and window openings with reveals, and glass set into the wall. The ground floor has a floor, a ceiling, plastered walls and its furniture.
  - Roofs are gable, hip, flat behind a parapet, or gambrel, with overhangs. There are porches with posts and a shed roof, the church's tower and spire, the gas station's canopy and pumps, and the water tower.
  - Windows have frames, sills and glazing bars, and some houses have shutters. Doors stand open, and there are steps, corner boards, bands between floors, chimneys, and shop fronts with a cornice, a lettered sign and sometimes an awning.
  - Colours come from each building's seeded variant, sun-faded. The shader adds siding, brick, shingles, metal ribs, logs and boards, and weathers each building: grime rising from the ground, streaks, dark corners, moss and rust on roofs, and glass that varies per pane.

## Project layout

```
src/
  config.ts      world constants (chunk size, radii, LOD distances)
  app.ts         wires everything together, frame loop, debug API
  core/          renderer, input, URL parameters, seeded hashing and random numbers
  noise/         simplex, fBm / ridged / damped fBm, tileable noise
  terrain/       heightfield, erosion, chunk generation, workers, chunk manager, LOD, terrain shaders
  biomes/        region map, biome weights and materials (TypeScript and GLSL), biome search
  vegetation/    placement, models, instanced drawing, grass
  water/         water surface, depth atlas, planar reflection
  sky/           atmosphere model, time of day, sun and moon, sky dome
  render/        HDR target and tone-mapping pass
  player/        fly and walk controllers
  world/         island plan: site choice, town layouts, buildings, loot spots, terrain pads
  towns/         building meshes (built in workers) and their renderer
  ui/            HUD, start screen
scripts/         Playwright screenshot, performance and walking scripts
tests/           Node tests (no test framework)
```

## Scripts and checks

| Command | What it does |
|---|---|
| `npm test` | Seam, determinism and erosion tests for chunks; vegetation placement and model checks; biome, island and town-plan rules; town pads, plant clearance and building meshes |
| `npm run shots -- <name>` | Saves screenshots from fixed camera presets to `screenshots/<name>/`, using headless Chrome. Fails on console or shader errors. `--only=a,b` picks presets; `--preview` tests the built `dist/`. |
| `npm run perf` | Benchmark at 2560×1440: hovering, coast, eye level in a meadow, and a fast 6 km flight. Reports frame-time percentiles, slow frames and long tasks. `--unthrottled` removes vsync to show real frame cost. |
| `npm run walktest` | Checks in the running app: ground contact, eye height, walk and run speed, a fitted jump arc, slope sliding, trunk collision, floating and diving, and the G toggle |

## Performance

Measured on an Apple M4 MacBook at 2560×1440, in headless Chrome using Metal:

- **With vsync:** a steady 60 FPS in all four benchmark phases (hover, coast, eye level in a meadow with grass and trees, and a 300 m/s flight across chunks). No frame exceeded 20 ms, and there were no long tasks.
- **Unthrottled frame times** (median): about 9–12 ms. Vegetation adds about 1–2 ms, and the grass and full-detail trees around you at eye level about 2 ms more.
- **Main-thread work:** about 1–5 ms per frame.
