/**
 * Stage A: the biome region map and its weights, terrain shape, textures,
 * vegetation and fog (see docs/PLAN.md, Stage A verification). Thresholds are fixed by the plan: if one fails, the
 * generator changes, not the check.
 */
import { hash3, toUnit } from '../src/core/rng.ts';
import { BIOME_TEX_SIZE, BIOME_TEX_SPACING, CELL_SIZE, CHUNK_SAMPLES, CHUNK_SIZE } from '../src/config.ts';
import {
  BIOME_ALPINE,
  BIOME_COUNT,
  BIOME_DECIDUOUS,
  BIOME_DESERT,
  BIOME_GRASSLAND,
  BIOME_MARSH,
  BIOME_MATERIALS,
  BIOME_MESA,
  BIOME_RAINFOREST,
  BIOME_TAIGA,
  BIOME_TUNDRA,
  BIOME_OCEAN,
  BIOMES,
  COLD_BIOMES,
  HOT_BIOMES,
  REGION_BIOME_COUNT,
  composeBiomeWeights,
  dominantBiome,
} from '../src/biomes/biomes.ts';
import {
  BiomeRegions,
  CLASS_COLD,
  CLASS_HOT,
  MAX_BLEND_PAIR_DISTANCE,
  MAX_NEIGHBOUR_DISTANCE,
  REGIONS,
  TABLE,
  TEMPERATURE,
  TEMPERATURE_CLASSES,
  temperatureClass,
  type RegionCell,
} from '../src/biomes/regions.ts';
import { ChunkGenerator, fillBiomeTextures } from '../src/terrain/chunkGen.ts';
import { TerrainShape } from '../src/terrain/heightfield.ts';
import { findSpawn, type SpawnPoint } from '../src/terrain/spawn.ts';
import { chunkByteAt, chunkHeightAt } from '../src/terrain/sampling.ts';
import {
  SP_BROADLEAF,
  SP_CONIFER,
  SP_DEAD,
  SP_JUNGLE,
  SP_REEDS,
  SPECIES,
  SPECIES_COUNT,
  SPECIES_ODDS,
  VEG_STRIDE,
  speciesOdds,
} from '../src/vegetation/species.ts';
import { BiomeAtmosphere, FOG_EASE_SECONDS } from '../src/sky/biomeAtmosphere.ts';
import { assert, test } from './harness.ts';

const SEEDS = [12345, 777, 31337];
const SPAWN_SEEDS = [...SEEDS, 1, 2];
/** Half the side of the 40 km x 40 km test area around spawn. */
const HALF = 20000;

interface World {
  seed: number;
  shape: TerrainShape;
  regions: BiomeRegions;
  spawn: SpawnPoint;
}

const worlds = new Map<number, World>();
function world(seed: number): World {
  let w = worlds.get(seed);
  if (!w) {
    const shape = new TerrainShape(seed);
    const regions = shape.regions;
    w = { seed, shape, regions, spawn: findSpawn(shape, regions) };
    worlds.set(seed, w);
  }
  return w;
}

/** Every cell whose index block overlaps the test area, keyed by "i,j". */
function cellsAround(w: World): Map<string, RegionCell> {
  const C = REGIONS.cellSize;
  const out = new Map<string, RegionCell>();
  const i0 = Math.floor((w.spawn.x - HALF) / C) - 1;
  const i1 = Math.floor((w.spawn.x + HALF) / C) + 1;
  const j0 = Math.floor((w.spawn.z - HALF) / C) - 1;
  const j1 = Math.floor((w.spawn.z + HALF) / C) + 1;
  for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) out.set(`${i},${j}`, w.regions.cell(i, j));
  return out;
}

function quantile(sorted: number[], p: number): number {
  return sorted[Math.floor(p * (sorted.length - 1))];
}

test('biome weights are >= 0 and sum to 1 (250k points per seed); no sample mixes hot and cold', () => {
  const region = new Float64Array(REGION_BIOME_COUNT);
  const full = new Float64Array(BIOME_COUNT);
  const N = 500;
  for (const seed of SEEDS) {
    const w = world(seed);
    let worst = 0;
    for (let b = 0; b < N; b++) {
      for (let a = 0; a < N; a++) {
        const x = w.spawn.x - HALF + ((a + 0.5) * 2 * HALF) / N;
        const z = w.spawn.z - HALF + ((b + 0.5) * 2 * HALF) / N;
        w.regions.regionWeightsAt(x, z, region);
        let sum = 0;
        let hot = 0;
        let cold = 0;
        for (let k = 0; k < REGION_BIOME_COUNT; k++) {
          assert(region[k] >= 0, `seed ${seed} (${x}, ${z}): region weight ${BIOMES[k]} = ${region[k]}`);
          sum += region[k];
        }
        for (const k of HOT_BIOMES) hot += region[k];
        for (const k of COLD_BIOMES) cold += region[k];
        assert(!(hot > 0 && cold > 0), `seed ${seed} (${x}, ${z}): hot ${hot} and cold ${cold} weight in one sample`);
        worst = Math.max(worst, Math.abs(sum - 1));
        // The overlays, over every height, slope and temperature they can meet.
        const k = b * N + a;
        const h = -40 + 1700 * toUnit(hash3(seed, k, 0, 7));
        const slope = toUnit(hash3(seed, k, 1, 7));
        composeBiomeWeights(region, w.regions.temperature.at(x, z), h, slope, full);
        sum = 0;
        for (let q = 0; q < BIOME_COUNT; q++) {
          assert(full[q] >= 0, `seed ${seed} (${x}, ${z}) h ${h}: weight ${BIOMES[q]} = ${full[q]}`);
          sum += full[q];
        }
        worst = Math.max(worst, Math.abs(sum - 1));
      }
    }
    assert(worst <= 1e-9, `seed ${seed}: weights sum to 1 ± ${worst}`);
  }
});

test('hot never touches cold: neighbouring cells, site temperatures, class widths', () => {
  const T = TEMPERATURE_CLASSES;
  const widths = [T.coldBelow - T.min, T.hotFrom - T.coldBelow, T.max - T.hotFrom];
  for (const width of widths) assert(width >= 8, `a temperature class is only ${width} °C wide`);
  // The bound behind the 3 °C rule: max gradient x farthest neighbouring sites.
  assert(TEMPERATURE.gradient * MAX_NEIGHBOUR_DISTANCE <= 3, `gradient bound ${TEMPERATURE.gradient * MAX_NEIGHBOUR_DISTANCE} °C`);
  // Cells blended at one sample can't span the temperate class.
  const pairBound = TEMPERATURE.gradient * MAX_BLEND_PAIR_DISTANCE;
  assert(pairBound < T.hotFrom - T.coldBelow, `blended cells may differ by ${pairBound} °C`);
  for (const seed of SEEDS) {
    const cells = cellsAround(world(seed));
    let maxDiff = 0;
    let pairs = 0;
    for (const c of cells.values()) {
      assert(c.temp >= T.min && c.temp <= T.max, `seed ${seed} cell ${c.i},${c.j}: ${c.temp} °C outside the table`);
      for (const [di, dj] of [[1, 0], [0, 1], [1, 1], [1, -1]] as const) {
        const n = cells.get(`${c.i + di},${c.j + dj}`);
        if (!n) continue;
        pairs++;
        maxDiff = Math.max(maxDiff, Math.abs(c.temp - n.temp));
        const hc = new Set([temperatureClass(c.temp), temperatureClass(n.temp)]);
        assert(!(hc.has(CLASS_HOT) && hc.has(CLASS_COLD)), `seed ${seed}: cells ${c.i},${c.j} and ${n.i},${n.j} are hot and cold`);
        const bc = [c.biome, n.biome];
        assert(!(bc.some((b) => HOT_BIOMES.includes(b)) && bc.some((b) => COLD_BIOMES.includes(b))), `seed ${seed}: cells ${c.i},${c.j} and ${n.i},${n.j} have hot and cold biomes`);
      }
    }
    assert(maxDiff <= 3, `seed ${seed}: neighbouring sites differ by ${maxDiff.toFixed(2)} °C`);
    console.log(`        seed ${seed}: ${cells.size} cells, ${pairs} neighbour pairs, max site difference ${maxDiff.toFixed(2)} °C`);
  }
});

test('table rules: every mesa site is dry and warm, every marsh site is low', () => {
  for (const seed of SEEDS) {
    let mesa = 0;
    let marsh = 0;
    for (const c of cellsAround(world(seed)).values()) {
      if (c.biome === BIOME_MESA) {
        mesa++;
        assert(c.moisture < TABLE.rainforestM && c.temp >= TEMPERATURE_CLASSES.hotFrom, `seed ${seed} mesa cell ${c.i},${c.j}: m ${c.moisture}, ${c.temp} °C`);
      }
      if (c.biome === BIOME_MARSH) {
        marsh++;
        assert(c.height >= TABLE.marshH[0] && c.height <= TABLE.marshH[1], `seed ${seed} marsh cell ${c.i},${c.j}: site height ${c.height} m`);
      }
    }
    assert(mesa > 0 && marsh > 0, `seed ${seed}: no mesa (${mesa}) or marsh (${marsh}) cells to check`);
  }
});

/**
 * 10–90% width of one biome border crossing, measured along the steepest
 * direction of the biome's weight at the crossing; null for junctions of
 * three biomes or when a level is not reached within 800 m.
 */
function borderWidth(r: BiomeRegions, x0: number, z0: number, dx: number, dz: number): number | null {
  const w = new Float64Array(REGION_BIOME_COUNT);
  const A = dominantBiome(r.regionWeightsAt(x0, z0, w), REGION_BIOME_COUNT);
  let t0 = 0;
  let t1 = -1;
  let B = -1;
  for (let t = 25; t <= 3000; t += 25) {
    const b = dominantBiome(r.regionWeightsAt(x0 + dx * t, z0 + dz * t, w), REGION_BIOME_COUNT);
    if (b !== A) {
      t1 = t;
      B = b;
      break;
    }
    t0 = t;
  }
  if (t1 < 0) return null;
  for (let it = 0; it < 30; it++) {
    const tm = (t0 + t1) / 2;
    r.regionWeightsAt(x0 + dx * tm, z0 + dz * tm, w);
    if (w[A] > w[B]) t0 = tm;
    else t1 = tm;
  }
  const bx = x0 + dx * t0;
  const bz = z0 + dz * t0;
  r.regionWeightsAt(bx, bz, w);
  if (1 - w[A] - w[B] > 0.01) return null;
  const wa = (x: number, z: number): number => r.regionWeightsAt(x, z, w)[A];
  const e = 0.5;
  const gx = (wa(bx + e, bz) - wa(bx - e, bz)) / (2 * e);
  const gz = (wa(bx, bz + e) - wa(bx, bz - e)) / (2 * e);
  const g = Math.hypot(gx, gz);
  if (g === 0) return null;
  const ux = gx / g;
  const uz = gz / g;
  // Distance from the crossing to where A's weight first reaches `level`, going `sign` along the gradient.
  const reach = (level: number, sign: number): number | null => {
    const past = (s: number): boolean => {
      const v = wa(bx + ux * s * sign, bz + uz * s * sign);
      return sign > 0 ? v >= level : v <= level;
    };
    let a = 0;
    let b = -1;
    for (let s = 2; s <= 800; s += 2) {
      if (past(s)) {
        b = s;
        break;
      }
      a = s;
    }
    if (b < 0) return null;
    for (let it = 0; it < 30; it++) {
      const m = (a + b) / 2;
      if (past(m)) b = m;
      else a = m;
    }
    return b;
  };
  const hi = reach(0.9, 1);
  const lo = reach(0.1, -1);
  return hi === null || lo === null ? null : hi + lo;
}

test('border width (10–90%): median 50–100 m, p5 >= 25 m, p95 <= 250 m at >= 500 crossings', () => {
  for (const seed of SEEDS) {
    const w = world(seed);
    const widths: number[] = [];
    for (let k = 0; widths.length < 600 && k < 20000; k++) {
      const x = w.spawn.x + (toUnit(hash3(seed, k, 0, 3)) - 0.5) * 2 * HALF;
      const z = w.spawn.z + (toUnit(hash3(seed, k, 1, 3)) - 0.5) * 2 * HALF;
      const th = toUnit(hash3(seed, k, 2, 3)) * 2 * Math.PI;
      const width = borderWidth(w.regions, x, z, Math.cos(th), Math.sin(th));
      if (width !== null) widths.push(width);
    }
    widths.sort((a, b) => a - b);
    const p5 = quantile(widths, 0.05);
    const med = quantile(widths, 0.5);
    const p95 = quantile(widths, 0.95);
    console.log(`        seed ${seed}: ${widths.length} crossings, p5 ${p5.toFixed(0)} m, median ${med.toFixed(0)} m, p95 ${p95.toFixed(0)} m`);
    assert(widths.length >= 500, `seed ${seed}: only ${widths.length} crossings measured`);
    assert(med >= 50 && med <= 100, `seed ${seed}: median width ${med.toFixed(1)} m`);
    assert(p5 >= 25, `seed ${seed}: 5th percentile ${p5.toFixed(1)} m`);
    assert(p95 <= 250, `seed ${seed}: 95th percentile ${p95.toFixed(1)} m`);
  }
});

test('coverage: all 8 region biomes on land within 24 km of spawn; none over 35% of the land', () => {
  const region = new Float64Array(REGION_BIOME_COUNT);
  for (const seed of SEEDS) {
    const w = world(seed);
    const { x: sx, z: sz } = w.spawn;
    // Land is base height above sea level. A biome is found where it is dominant with weight > 0.9.
    const found = new Array<number>(REGION_BIOME_COUNT).fill(0);
    for (let z = sz - 24000; z <= sz + 24000; z += 400) {
      for (let x = sx - 24000; x <= sx + 24000; x += 400) {
        if (Math.hypot(x - sx, z - sz) > 24000 || w.shape.baseHeightAt(x, z) <= 0) continue;
        const b = dominantBiome(w.regions.regionWeightsAt(x, z, region), REGION_BIOME_COUNT);
        if (region[b] > 0.9) found[b]++;
      }
    }
    const missing = BIOMES.slice(0, REGION_BIOME_COUNT).filter((_, k) => found[k] === 0);
    assert(missing.length === 0, `seed ${seed}: not found within 24 km of spawn: ${missing.join(', ')}`);
    const share = new Array<number>(REGION_BIOME_COUNT).fill(0);
    let land = 0;
    for (let z = sz - HALF; z <= sz + HALF; z += 250) {
      for (let x = sx - HALF; x <= sx + HALF; x += 250) {
        if (w.shape.baseHeightAt(x, z) <= 0) continue;
        land++;
        share[dominantBiome(w.regions.regionWeightsAt(x, z, region), REGION_BIOME_COUNT)]++;
      }
    }
    const pct = share.map((n) => (100 * n) / land);
    console.log(`        seed ${seed}: ` + pct.map((p, k) => `${BIOMES[k]} ${p.toFixed(0)}%`).join(', '));
    pct.forEach((p, k) => assert(p <= 35, `seed ${seed}: ${BIOMES[k]} covers ${p.toFixed(1)}% of the land`));
  }
});

test('region weights are deterministic in any evaluation order, and differ between seeds', () => {
  const N = 20000;
  const pts = new Float64Array(N * 2);
  for (let k = 0; k < N; k++) {
    pts[k * 2] = (toUnit(hash3(5, k, 0, 9)) - 0.5) * 2 * HALF;
    pts[k * 2 + 1] = (toUnit(hash3(5, k, 1, 9)) - 0.5) * 2 * HALF;
  }
  const evaluate = (seed: number, order: (k: number) => number, warm: boolean): Float64Array => {
    const r = new TerrainShape(seed).regions;
    // Warm the cell cache somewhere else first, so cached and fresh lookups mix.
    if (warm) for (let k = 0; k < 2000; k++) r.regionWeightsAt(-HALF + k * 20, HALF - k * 13, new Float64Array(REGION_BIOME_COUNT));
    const out = new Float64Array(N * (REGION_BIOME_COUNT + 1));
    const w = new Float64Array(REGION_BIOME_COUNT);
    for (let n = 0; n < N; n++) {
      const k = order(n);
      r.regionWeightsAt(pts[k * 2], pts[k * 2 + 1], w);
      out.set(w, k * (REGION_BIOME_COUNT + 1));
      out[k * (REGION_BIOME_COUNT + 1) + REGION_BIOME_COUNT] = r.temperature.at(pts[k * 2], pts[k * 2 + 1]);
    }
    return out;
  };
  const forward = evaluate(SEEDS[0], (n) => n, false);
  const backward = evaluate(SEEDS[0], (n) => N - 1 - n, true);
  const strided = evaluate(SEEDS[0], (n) => (n * 7919) % N, true);
  for (let i = 0; i < forward.length; i++) {
    assert(forward[i] === backward[i] && forward[i] === strided[i], `value ${i} depends on evaluation order`);
  }
  const other = evaluate(SEEDS[0] + 1, (n) => n, false);
  let differs = 0;
  for (let i = 0; i < forward.length; i++) if (forward[i] !== other[i]) differs++;
  assert(differs > forward.length / 10, `a different seed changed only ${differs} of ${forward.length} values`);
});

test('spawn is on land and never in marsh (5 seeds)', () => {
  const region = new Float64Array(REGION_BIOME_COUNT);
  for (const seed of SPAWN_SEEDS) {
    const w = world(seed);
    const h = w.shape.heightAt(w.spawn.x, w.spawn.z);
    w.regions.regionWeightsAt(w.spawn.x, w.spawn.z, region);
    assert(h > 0, `seed ${seed}: spawn (${w.spawn.x}, ${w.spawn.z}) at height ${h}`);
    assert(region[BIOME_MARSH] === 0, `seed ${seed}: spawn has marsh weight ${region[BIOME_MARSH]}`);
  }
});

test('overlays: deep water is ocean, marsh pools are not, cold high ground is alpine', () => {
  const region = new Float64Array(REGION_BIOME_COUNT);
  const full = new Float64Array(BIOME_COUNT);
  // Weight of biome k for one region mix, sea-level temperature, height and slope.
  const weight = (k: number, t0: number, h: number, slope: number): number => composeBiomeWeights(region, t0, h, slope, full)[k];
  region[BIOME_MESA] = 1;
  const deep = weight(BIOME_OCEAN, 20, -30, 0);
  assert(deep === 1, `deep water: ocean ${deep}`);
  region.fill(0);
  region[BIOME_MARSH] = 1;
  const poolOcean = weight(BIOME_OCEAN, 11, -0.8, 0);
  const poolMarsh = weight(BIOME_MARSH, 11, -0.8, 0);
  assert(poolOcean === 0 && poolMarsh === 1, `marsh pool: ocean ${poolOcean}, marsh ${poolMarsh}`);
  const coolPeak = weight(BIOME_ALPINE, 11, 1400, 0.3);
  assert(coolPeak === 1, `1400 m at 11 °C: alpine ${coolPeak}`);
  const hotPeak = weight(BIOME_ALPINE, 25, 1400, 0.3);
  assert(hotPeak === 0, `1400 m at 25 °C: alpine ${hotPeak}`);
});

// ---------------------------------------------------------------------------
// A2: terrain shape modifiers
// ---------------------------------------------------------------------------

/** Full biome weights at a world position, for a given final height and gradient magnitude. */
function fullWeights(w: World, x: number, z: number, h: number, grad: number, out: Float64Array): Float64Array {
  const region = new Float64Array(REGION_BIOME_COUNT);
  w.regions.regionWeightsAt(x, z, region);
  return composeBiomeWeights(region, w.regions.temperature.at(x, z), h, 1 - 1 / Math.sqrt(1 + grad * grad), out);
}

/**
 * Mean slope (|∇h|, 4 m central differences on the shape before erosion) of
 * each biome's interior (weight > 0.9) over the 40 km area, on a 200 m grid.
 * A wide sample, so the ordering reflects the modifiers, not where a few
 * chunks happen to fall.
 */
test('A2 shape: mean slope inside biomes is ordered tundra < grassland < alpine', () => {
  const full = new Float64Array(BIOME_COUNT);
  const order = [BIOME_TUNDRA, BIOME_GRASSLAND, BIOME_ALPINE];
  for (const seed of SEEDS) {
    const w = world(seed);
    const sum = [0, 0, 0];
    const count = [0, 0, 0];
    for (let z = w.spawn.z - HALF; z <= w.spawn.z + HALF; z += 200) {
      for (let x = w.spawn.x - HALF; x <= w.spawn.x + HALF; x += 200) {
        const h = w.shape.heightAt(x, z);
        const gx = (w.shape.heightAt(x + 2, z) - w.shape.heightAt(x - 2, z)) / 4;
        const gz = (w.shape.heightAt(x, z + 2) - w.shape.heightAt(x, z - 2)) / 4;
        const g = Math.hypot(gx, gz);
        fullWeights(w, x, z, h, g, full);
        order.forEach((b, k) => {
          if (full[b] > 0.9) {
            sum[k] += g;
            count[k]++;
          }
        });
      }
    }
    const mean = sum.map((s, k) => s / count[k]);
    console.log(`        seed ${seed}: ` + order.map((b, k) => `${BIOMES[b]} ${mean[k].toFixed(3)} (${count[k]})`).join(', '));
    count.forEach((n, k) => assert(n >= 100, `seed ${seed}: only ${n} ${BIOMES[order[k]]} samples`));
    assert(mean[0] < mean[1] && mean[1] < mean[2], `seed ${seed}: slopes ${mean.map((m) => m.toFixed(3)).join(' / ')} not ordered`);
  }
});

/**
 * Relief at the 30–80 m scale: mean |h − h blurred at 50 m| (a 49 m box),
 * on 41 x 41-sample patches (2 m, before erosion) centred on a 400 m grid,
 * over the interior samples of each patch's central 17 x 17.
 */
test('A2 shape: desert has more 30–80 m relief than grassland', () => {
  const full = new Float64Array(BIOME_COUNT);
  const P = 41;
  const R = 12;
  const patch = new Float32Array(P * P);
  for (const seed of SEEDS) {
    const w = world(seed);
    const relief = (biome: number): { mean: number; n: number } => {
      let sum = 0;
      let n = 0;
      let patches = 0;
      for (let z = w.spawn.z - HALF; z <= w.spawn.z + HALF && patches < 150; z += 400) {
        for (let x = w.spawn.x - HALF; x <= w.spawn.x + HALF && patches < 150; x += 400) {
          if (fullWeights(w, x, z, w.shape.heightAt(x, z), 0, full)[biome] <= 0.9) continue;
          patches++;
          const c0x = Math.round(x / 2) - 20;
          const c0z = Math.round(z / 2) - 20;
          w.shape.fillHeights(c0x, c0z, P, P, patch);
          for (let j = R; j < P - R; j++) {
            for (let i = R; i < P - R; i++) {
              const k = j * P + i;
              const g = Math.hypot(patch[k + 1] - patch[k - 1], patch[k + P] - patch[k - P]) / 4;
              if (fullWeights(w, (c0x + i) * 2, (c0z + j) * 2, patch[k], g, full)[biome] <= 0.9) continue;
              let box = 0;
              for (let b = -R; b <= R; b++) for (let a = -R; a <= R; a++) box += patch[k + b * P + a];
              sum += Math.abs(patch[k] - box / ((2 * R + 1) * (2 * R + 1)));
              n++;
            }
          }
        }
      }
      return { mean: sum / n, n };
    };
    const desert = relief(BIOME_DESERT);
    const grass = relief(BIOME_GRASSLAND);
    console.log(`        seed ${seed}: desert ${desert.mean.toFixed(2)} m (${desert.n}), grassland ${grass.mean.toFixed(2)} m (${grass.n})`);
    assert(desert.n >= 1000 && grass.n >= 1000, `seed ${seed}: too few samples (${desert.n}, ${grass.n})`);
    assert(desert.mean > grass.mean, `seed ${seed}: desert relief ${desert.mean} <= grassland ${grass.mean}`);
  }
});

/** Up to `count` chunks whose centre is inside `biome` (weight > 0.95), at least 2 km apart, rings out from spawn. */
function biomeChunks(w: World, biome: number, count: number): [number, number][] {
  const full = new Float64Array(BIOME_COUNT);
  const out: [number, number][] = [];
  const scx = Math.round(w.spawn.x / CHUNK_SIZE);
  const scz = Math.round(w.spawn.z / CHUNK_SIZE);
  const rings = Math.floor(HALF / CHUNK_SIZE);
  for (let ring = 0; ring <= rings && out.length < count; ring++) {
    for (let dz = -ring; dz <= ring && out.length < count; dz++) {
      for (let dx = -ring; dx <= ring && out.length < count; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
        const cx = scx + dx;
        const cz = scz + dz;
        if (out.some(([a, b]) => Math.hypot(a - cx, b - cz) * CHUNK_SIZE < 2000)) continue;
        const x = (cx + 0.5) * CHUNK_SIZE;
        const z = (cz + 0.5) * CHUNK_SIZE;
        if (fullWeights(w, x, z, w.shape.heightAt(x, z), 0.05, full)[biome] > 0.95) out.push([cx, cz]);
      }
    }
  }
  return out;
}

/** Interior samples (weight > 0.9) of generated, eroded chunks inside a biome: heights and gradient magnitudes. */
function erodedInterior(w: World, gen: ChunkGenerator, biome: number, chunks: number): { h: number[]; g: number[] } {
  const S = CHUNK_SAMPLES;
  const full = new Float64Array(BIOME_COUNT);
  const out = { h: [] as number[], g: [] as number[] };
  const found = biomeChunks(w, biome, chunks);
  assert(found.length === chunks, `seed ${w.seed}: found ${found.length} of ${chunks} ${BIOMES[biome]} chunks`);
  for (const [cx, cz] of found) {
    const H = gen.generate(cx, cz).heights;
    for (let j = 1; j < S - 1; j += 2) {
      for (let i = 1; i < S - 1; i += 2) {
        const k = j * S + i;
        const g = Math.hypot(H[k + 1] - H[k - 1], H[k + S] - H[k - S]) / (2 * CELL_SIZE);
        if (fullWeights(w, cx * CHUNK_SIZE + i * CELL_SIZE, cz * CHUNK_SIZE + j * CELL_SIZE, H[k], g, full)[biome] <= 0.9) continue;
        out.h.push(H[k]);
        out.g.push(g);
      }
    }
  }
  return out;
}

const CHUNKS_PER_BIOME = 6;

test('A2 shape: marsh interior lies within −1..+1.5 m (>= 90%), with 5–30% below 0 m (eroded chunks)', () => {
  for (const seed of SEEDS) {
    const w = world(seed);
    const { h } = erodedInterior(w, new ChunkGenerator(seed), BIOME_MARSH, CHUNKS_PER_BIOME);
    const inBand = h.filter((v) => v >= -1 && v <= 1.5).length / h.length;
    const below = h.filter((v) => v < 0).length / h.length;
    console.log(`        seed ${seed}: ${h.length} samples, ${(100 * inBand).toFixed(1)}% in band, ${(100 * below).toFixed(1)}% below 0 m`);
    assert(h.length >= 5000, `seed ${seed}: only ${h.length} marsh samples`);
    assert(inBand >= 0.9, `seed ${seed}: ${(100 * inBand).toFixed(1)}% of marsh within −1..+1.5 m`);
    assert(below >= 0.05 && below <= 0.3, `seed ${seed}: ${(100 * below).toFixed(1)}% of marsh below 0 m`);
  }
});

test('A2 shape: mesa interior has >= 40% slopes under 5% and >= 5% steeper than 45° (eroded chunks)', () => {
  for (const seed of SEEDS) {
    const w = world(seed);
    const { g } = erodedInterior(w, new ChunkGenerator(seed), BIOME_MESA, CHUNKS_PER_BIOME);
    const flat = g.filter((v) => v < 0.05).length / g.length;
    const steep = g.filter((v) => v > 1).length / g.length;
    console.log(`        seed ${seed}: ${g.length} samples, ${(100 * flat).toFixed(1)}% under 5%, ${(100 * steep).toFixed(1)}% over 45°`);
    assert(g.length >= 5000, `seed ${seed}: only ${g.length} mesa samples`);
    assert(flat >= 0.4, `seed ${seed}: only ${(100 * flat).toFixed(1)}% of mesa under 5%`);
    assert(steep >= 0.05, `seed ${seed}: only ${(100 * steep).toFixed(1)}% of mesa over 45°`);
  }
});

test('A2 shape: region cells are classified from the base height, which has no biome modifiers', () => {
  for (const seed of SEEDS) {
    const w = world(seed);
    let differs = 0;
    for (let k = 0; k < 200; k++) {
      const c = w.regions.cell(k - 100, (k * 37) % 61 - 30);
      assert(c.height === w.shape.baseHeightAt(c.x, c.z), `seed ${seed} cell ${c.i},${c.j}: site height is not the base height`);
      if (w.shape.heightAt(c.x, c.z) !== c.height) differs++;
    }
    assert(differs > 0, `seed ${seed}: modifiers changed no site's height`);
  }
});

// ---------------------------------------------------------------------------
// A3: biome weight textures
// ---------------------------------------------------------------------------

test('A3 biome textures: each texel\'s 8 bytes sum to 255, each within ±1 of the region weight × 255', () => {
  const N = BIOME_TEX_SIZE;
  const half = N * N * 4;
  const tex = new Uint8Array(2 * half);
  const region = new Float64Array(REGION_BIOME_COUNT);
  for (const seed of SEEDS) {
    const w = world(seed);
    const scx = Math.floor(w.spawn.x / CHUNK_SIZE);
    const scz = Math.floor(w.spawn.z / CHUNK_SIZE);
    let texels = 0;
    let mixed = 0;
    let worst = 0;
    // 7 x 7 chunks, 5 chunks apart: about 9 km x 9 km around spawn.
    for (let b = -3; b <= 3; b++) {
      for (let a = -3; a <= 3; a++) {
        const cx = scx + 5 * a;
        const cz = scz + 5 * b;
        fillBiomeTextures(w.regions, cx, cz, tex);
        for (let j = 0; j < N; j++) {
          for (let i = 0; i < N; i++) {
            w.regions.regionWeightsAt(cx * CHUNK_SIZE + i * BIOME_TEX_SPACING, cz * CHUNK_SIZE + j * BIOME_TEX_SPACING, region);
            const o = (j * N + i) * 4;
            let sum = 0;
            let nonzero = 0;
            for (let k = 0; k < REGION_BIOME_COUNT; k++) {
              const byte = tex[(k < 4 ? 0 : half) + o + (k & 3)];
              sum += byte;
              if (byte > 0) nonzero++;
              const err = Math.abs(byte - region[k] * 255);
              worst = Math.max(worst, err);
              assert(err <= 1, `seed ${seed} chunk ${cx},${cz} texel ${i},${j}: ${BIOMES[k]} byte ${byte} vs ${region[k] * 255}`);
            }
            assert(sum === 255, `seed ${seed} chunk ${cx},${cz} texel ${i},${j}: bytes sum to ${sum}`);
            texels++;
            if (nonzero > 1) mixed++;
          }
        }
      }
    }
    console.log(`        seed ${seed}: ${texels} texels, ${mixed} blended, largest error ${worst.toFixed(3)} / 255`);
    assert(mixed >= 1000, `seed ${seed}: only ${mixed} blended texels; the check needs borders`);
  }
  // The generator writes the same bytes.
  const w = world(SEEDS[0]);
  const cx = Math.floor(w.spawn.x / CHUNK_SIZE);
  const cz = Math.floor(w.spawn.z / CHUNK_SIZE);
  fillBiomeTextures(w.regions, cx, cz, tex);
  const d = new ChunkGenerator(w.seed).generate(cx, cz);
  assert(d.biome.length === tex.length && d.biome.every((v, k) => v === tex[k]), 'ChunkData.biome differs from fillBiomeTextures');
});

// ---------------------------------------------------------------------------
// A4: vegetation and fog
// ---------------------------------------------------------------------------

test('A4 vegetation: each biome\'s tree odds equal its canopy density (near trees match the far canopy)', () => {
  for (let b = 0; b < BIOME_COUNT; b++) {
    const trees = SPECIES_ODDS[SP_CONIFER][b] + SPECIES_ODDS[SP_BROADLEAF][b] + SPECIES_ODDS[SP_JUNGLE][b];
    const canopy = BIOME_MATERIALS[BIOMES[b]].canopyDensity;
    assert(Math.abs(trees - canopy) < 1e-12, `${BIOMES[b]}: tree odds ${trees} vs canopy density ${canopy}`);
  }
});

test('A4 vegetation: no plant where its species\' odds are 0; reeds, jungle trees and dead trees grow in their biomes', () => {
  const sampled = [BIOME_MARSH, BIOME_RAINFOREST, BIOME_DESERT, BIOME_MESA, BIOME_TUNDRA, BIOME_TAIGA, BIOME_DECIDUOUS, BIOME_GRASSLAND, BIOME_ALPINE];
  /** Species that must appear in a sample chunk of the biome. */
  const expected: [number, number][] = [
    [BIOME_MARSH, SP_REEDS],
    [BIOME_RAINFOREST, SP_JUNGLE],
    [BIOME_DESERT, SP_DEAD],
    [BIOME_MESA, SP_DEAD],
    [BIOME_TUNDRA, SP_DEAD],
  ];
  const full = new Float64Array(BIOME_COUNT);
  for (const seed of SEEDS) {
    const w = world(seed);
    const gen = new ChunkGenerator(seed);
    let checked = 0;
    const report: string[] = [];
    for (const biome of sampled) {
      const [chunk] = biomeChunks(w, biome, 1);
      assert(chunk !== undefined, `seed ${seed}: no ${BIOMES[biome]} chunk`);
      const [cx, cz] = chunk;
      const d = gen.generate(cx, cz);
      const v = d.vegetation;
      const counts = new Array<number>(SPECIES_COUNT).fill(0);
      for (let k = 0; k < v.count; k++) {
        const o = k * VEG_STRIDE;
        const x = v.instances[o];
        const z = v.instances[o + 2];
        const species = v.instances[o + 5];
        counts[species]++;
        // Weights recomputed here from the chunk's drawn height and normal.
        const h = chunkHeightAt(d.heights, x, z);
        const nx = chunkByteAt(d.normals, x, z, 0) * 2 - 1;
        const nz = chunkByteAt(d.normals, x, z, 1) * 2 - 1;
        const slope = 1 - Math.sqrt(Math.max(0, 1 - nx * nx - nz * nz));
        w.regions.biomeWeightsAt(cx * CHUNK_SIZE + x, cz * CHUNK_SIZE + z, h, slope, full);
        const odds = speciesOdds(species, full);
        assert(odds > 0, `seed ${seed} chunk ${cx},${cz}: ${SPECIES[species]} at (${x.toFixed(2)}, ${z.toFixed(2)}) where its odds are 0`);
        checked++;
      }
      for (const [b, sp] of expected) {
        if (b === biome) assert(counts[sp] > 0, `seed ${seed}: no ${SPECIES[sp]} in the ${BIOMES[b]} chunk ${cx},${cz}`);
      }
      report.push(`${BIOMES[biome]} ${SPECIES.map((n, k) => (counts[k] ? `${n} ${counts[k]}` : '')).filter(Boolean).join(', ')}`);
    }
    console.log(`        seed ${seed}: ${checked} plants checked\n          ${report.join('\n          ')}`);
  }
});

/** Biome weights with all of the weight on one biome. */
function only(biome: number): Float64Array {
  const w = new Float64Array(BIOME_COUNT);
  w[biome] = 1;
  return w;
}

/** Eased fog density after each frame, simulated at `fps` for `seconds` with targets `at(t)`. */
function simulateFog(fps: number, seconds: number, at: (t: number, out: Float64Array) => Float64Array): { t: number[]; density: number[]; tint: number[][] } {
  const fog = new BiomeAtmosphere();
  const w = new Float64Array(BIOME_COUNT);
  fog.update(at(0, w), 0);
  const out = { t: [0], density: [fog.density], tint: [[...fog.tint]] };
  const frames = Math.round(seconds * fps);
  for (let f = 1; f <= frames; f++) {
    const t = f / fps;
    fog.update(at(t, w), 1 / fps);
    out.t.push(t);
    out.density.push(fog.density);
    out.tint.push([...fog.tint]);
  }
  return out;
}

test('A4 fog easing: reaches 95% of a step in 2 s ±10% at 30, 60 and 144 fps', () => {
  const grass = only(BIOME_GRASSLAND);
  const marsh = only(BIOME_MARSH);
  for (const fps of [30, 60, 144]) {
    const run = simulateFog(fps, 4, (t, out) => {
      out.set(t > 0 ? marsh : grass);
      return out;
    });
    const d0 = run.density[0];
    const d1 = run.density[run.density.length - 1];
    const k = run.density.findIndex((d) => (d - d0) / (2.4 - d0) >= 0.95);
    const t95 = run.t[k];
    console.log(`        ${fps} fps: 95% at ${t95.toFixed(3)} s (density ${d0} -> ${d1.toFixed(4)})`);
    assert(k > 0 && Math.abs(t95 - FOG_EASE_SECONDS) <= 0.1 * FOG_EASE_SECONDS, `${fps} fps: 95% reached at ${t95} s`);
  }
});

test('A4 fog easing: the same at 30 and 144 fps within 1% while flying across biome borders', () => {
  // Grassland -> marsh -> desert -> taiga, each border crossed in 0.4-0.6 s
  // (an 80 m border at fast flying speed), then holding still.
  const path: [number, number, number, number][] = [
    // start, end of the crossing (s), from, to
    [0.3, 0.8, BIOME_GRASSLAND, BIOME_MARSH],
    [1.6, 2.0, BIOME_MARSH, BIOME_DESERT],
    [2.5, 3.1, BIOME_DESERT, BIOME_TAIGA],
  ];
  const at = (t: number, out: Float64Array): Float64Array => {
    out.fill(0);
    out[BIOME_GRASSLAND] = 1;
    for (const [t0, t1, a, b] of path) {
      const u = t <= t0 ? 0 : t >= t1 ? 1 : (t - t0) / (t1 - t0);
      const s = u * u * (3 - 2 * u);
      const moved = out[a] * s;
      out[a] -= moved;
      out[b] += moved;
    }
    return out;
  };
  const slow = simulateFog(30, 6, at);
  const fast = simulateFog(144, 6, at);
  // Compare at common frame times (every 1/6 s); differences as a fraction of each channel's range.
  const channels = (r: typeof slow, k: number): number[] => [r.density[k], ...r.tint[k]];
  const lo = [Infinity, Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity, -Infinity];
  for (const r of [slow, fast]) {
    for (let k = 0; k < r.t.length; k++) {
      channels(r, k).forEach((v, c) => {
        lo[c] = Math.min(lo[c], v);
        hi[c] = Math.max(hi[c], v);
      });
    }
  }
  let worst = 0;
  for (let k = 0; k < slow.t.length; k += 5) {
    const kf = Math.round(slow.t[k] * 144);
    const a = channels(slow, k);
    const b = channels(fast, kf);
    for (let c = 0; c < 4; c++) worst = Math.max(worst, Math.abs(a[c] - b[c]) / (hi[c] - lo[c]));
  }
  console.log(`        largest difference: ${(100 * worst).toFixed(3)}% of the range`);
  assert(worst <= 0.01, `30 vs 144 fps differ by ${(100 * worst).toFixed(2)}%`);
});
