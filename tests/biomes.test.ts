/**
 * Stage A1: the biome region map and its weights (see docs/PLAN.md, Stage A
 * verification). Thresholds are fixed by the plan: if one fails, the
 * generator changes, not the check.
 */
import { hash3, toUnit } from '../src/core/rng.ts';
import {
  BIOME_ALPINE,
  BIOME_COUNT,
  BIOME_MARSH,
  BIOME_MESA,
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
  MAX_NEIGHBOUR_DISTANCE,
  REGIONS,
  TABLE,
  TEMPERATURE,
  TEMPERATURE_CLASSES,
  temperatureClass,
  type RegionCell,
} from '../src/biomes/regions.ts';
import { TerrainShape } from '../src/terrain/heightfield.ts';
import { findSpawn, type SpawnPoint } from '../src/terrain/spawn.ts';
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
    const regions = new BiomeRegions(seed, shape);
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
        if (Math.hypot(x - sx, z - sz) > 24000 || w.shape.heightAt(x, z) <= 0) continue;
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
        if (w.shape.heightAt(x, z) <= 0) continue;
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
    const shape = new TerrainShape(seed);
    const r = new BiomeRegions(seed, shape);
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
