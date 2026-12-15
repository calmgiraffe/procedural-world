/**
 * D0: island mode. A bounded island inside a square of `size` meters, with
 * a cold end and a hot end; size 0 is the infinite world, unchanged.
 */
import { BIOMES, COLD_BIOMES, HOT_BIOMES, REGION_BIOME_COUNT } from '../src/biomes/biomes.ts';
import { CLASS_COLD, CLASS_HOT, CLASS_TEMPERATE, REGIONS, temperatureClass } from '../src/biomes/regions.ts';
import { ChunkGenerator } from '../src/terrain/chunkGen.ts';
import { TerrainShape } from '../src/terrain/heightfield.ts';
import { ISLAND, normalizeIslandSize } from '../src/terrain/island.ts';
import { findSpawn } from '../src/terrain/spawn.ts';
import { assert, test } from './harness.ts';

const SEEDS = [12345, 777, 31337];
const SIZES = [2000, 3000];

function hashBytes(view: ArrayBufferView): number {
  const b = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i++) {
    h ^= b[i] ?? 0;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

test('island 0 is the infinite world, bit-identical to before island mode', () => {
  // Hashes of heights, biome textures and climate, recorded before island mode existed.
  const golden: [number, number, number, number, number, number][] = [
    [12345, 0, 0, 860038637, 2009592412, 1699103833],
    [12345, 1, 13, 2742215234, 2279576736, 2916315852],
    [12345, -6, 4, 1540782010, 86153146, 1098489283],
    [777, 0, 0, 137867869, 2343293050, 2429207449],
    [777, 1, 13, 1953747147, 589132278, 3689019225],
    [777, -6, 4, 2209395253, 131027562, 3276904064],
  ];
  for (const opts of [{}, { island: 0 }]) {
    const gens = new Map<number, ChunkGenerator>();
    for (const [seed, cx, cz, hh, hb, hc] of golden) {
      let g = gens.get(seed);
      if (!g) gens.set(seed, (g = new ChunkGenerator(seed, opts)));
      const d = g.generate(cx, cz);
      const got = [hashBytes(d.heights), hashBytes(d.biome), hashBytes(d.climate)];
      assert(got[0] === hh && got[1] === hb && got[2] === hc, `seed ${seed} chunk (${cx}, ${cz}) ${JSON.stringify(opts)}: ${got.join(', ')}`);
    }
  }
});

test('island sizes are clamped to the allowed range, and 0 stays infinite', () => {
  assert(normalizeIslandSize(0) === 0 && normalizeIslandSize(-5) === 0 && normalizeIslandSize(Number.NaN) === 0, 'non-positive sizes are infinite');
  assert(normalizeIslandSize(10) === ISLAND.minSize, 'small sizes clamp up');
  assert(normalizeIslandSize(1e9) === ISLAND.maxSize, 'large sizes clamp down');
  assert(normalizeIslandSize(2500.4) === 2500, 'sizes round to meters');
});

interface IslandStats {
  landShare: number;
  coreLand: number;
  maxOutside: number;
  classShare: [number, number, number];
  /** Share of land where each region biome is dominant (weight > 0.9). */
  biomeShare: number[];
  bothHotAndCold: number;
  landBeyond: number;
}

const statsCache = new Map<string, IslandStats>();

/** Samples an island on a 20 m grid inside its square and a 32 m grid out to 1.5 × size (pre-erosion shape). */
function islandStats(seed: number, size: number): IslandStats {
  const key = `${seed}/${size}`;
  const hit = statsCache.get(key);
  if (hit) return hit;
  const shape = new TerrainShape(seed, { island: size });
  const mask = shape.island;
  assert(mask !== null, 'island mask exists');
  const half = size / 2;
  const w = new Float64Array(REGION_BIOME_COUNT);
  let tot = 0;
  let land = 0;
  let coreTot = 0;
  let coreLand = 0;
  let both = 0;
  let landBeyond = 0;
  const cls: [number, number, number] = [0, 0, 0];
  const dom = new Array<number>(REGION_BIOME_COUNT).fill(0);
  const step = 20;
  for (let z = -half; z <= half; z += step) {
    for (let x = -half; x <= half; x += step) {
      tot++;
      const h = shape.heightAt(x, z);
      const core = mask.distanceAt(x, z) < 0.55;
      if (core) coreTot++;
      if (h <= 0.5) continue;
      land++;
      if (core) coreLand++;
      if (Math.max(Math.abs(x), Math.abs(z)) > 1000 + 100) landBeyond++;
      const c = temperatureClass(shape.regions.temperature.at(x, z));
      cls[c]++;
      shape.regions.regionWeightsAt(x, z, w);
      for (let b = 0; b < REGION_BIOME_COUNT; b++) if ((w[b] ?? 0) > 0.9) dom[b] = (dom[b] ?? 0) + 1;
      const hot = HOT_BIOMES.some((b) => (w[b] ?? 0) > 0);
      const cold = COLD_BIOMES.some((b) => (w[b] ?? 0) > 0);
      if (hot && cold) both++;
    }
  }
  let maxOutside = -Infinity;
  const far = 1.5 * size;
  for (let z = -far; z <= far; z += 32) {
    for (let x = -far; x <= far; x += 32) {
      if (Math.abs(x) <= half && Math.abs(z) <= half) continue;
      maxOutside = Math.max(maxOutside, shape.heightAt(x, z));
    }
  }
  const s: IslandStats = {
    landShare: land / tot,
    coreLand: coreLand / coreTot,
    maxOutside,
    classShare: [cls[0] / land, cls[1] / land, cls[2] / land],
    biomeShare: dom.map((n) => n / land),
    bothHotAndCold: both,
    landBeyond,
  };
  statsCache.set(key, s);
  return s;
}

test('the island stays inside its square: everything outside is sea at least 2 m deep', () => {
  for (const size of SIZES) {
    for (const seed of SEEDS) {
      const s = islandStats(seed, size);
      assert(s.maxOutside < -2, `seed ${seed} size ${size}: highest point outside the square is ${s.maxOutside.toFixed(2)} m`);
    }
  }
});

test('the island is solid land: 45–75% of its square, and >= 85% of its core', () => {
  for (const size of SIZES) {
    for (const seed of SEEDS) {
      const s = islandStats(seed, size);
      assert(s.landShare >= 0.45 && s.landShare <= 0.75, `seed ${seed} size ${size}: land share ${(100 * s.landShare).toFixed(1)}%`);
      assert(s.coreLand >= 0.85, `seed ${seed} size ${size}: core land ${(100 * s.coreLand).toFixed(1)}%`);
    }
  }
});

test('island size is a real toggle: a 3 km island has land beyond the 2 km square', () => {
  for (const seed of SEEDS) {
    assert(islandStats(seed, 3000).landBeyond > 0, `seed ${seed}: 3 km island has no land past 1.1 km`);
  }
});

test('every island spans cold, temperate and hot land (each >= 10%) and >= 4 region biomes (each >= 1%)', () => {
  for (const size of SIZES) {
    for (const seed of SEEDS) {
      const s = islandStats(seed, size);
      const [c, t, h] = s.classShare;
      assert(c >= 0.1 && t >= 0.1 && h >= 0.1, `seed ${seed} size ${size}: cold/temperate/hot ${[c, t, h].map((v) => (100 * v).toFixed(0)).join('/')}%`);
      const found = s.biomeShare.map((v, b) => [BIOMES[b], v] as const).filter(([, v]) => v >= 0.01);
      assert(found.length >= 4, `seed ${seed} size ${size}: biomes ${found.map(([n, v]) => `${n} ${(100 * v).toFixed(1)}%`).join(', ')}`);
    }
  }
  assert(CLASS_COLD === 0 && CLASS_TEMPERATE === 1 && CLASS_HOT === 2, 'class indices');
});

test('on the island, hot never touches cold: no sample blends both, and no neighbouring cells are hot and cold', () => {
  for (const size of [...SIZES, ISLAND.minSize]) {
    for (const seed of SEEDS) {
      if (size !== ISLAND.minSize) {
        const s = islandStats(seed, size);
        assert(s.bothHotAndCold === 0, `seed ${seed} size ${size}: ${s.bothHotAndCold} samples blend hot and cold`);
      }
      const shape = new TerrainShape(seed, { island: size });
      const n = Math.ceil(size / REGIONS.cellSize);
      const hot = (b: number): boolean => HOT_BIOMES.includes(b);
      const cold = (b: number): boolean => COLD_BIOMES.includes(b);
      for (let j = -n; j <= n; j++) {
        for (let i = -n; i <= n; i++) {
          const b = shape.regions.cellBiomeOf(i, j);
          if (!hot(b)) continue;
          for (let dj = -1; dj <= 1; dj++) {
            for (let di = -1; di <= 1; di++) {
              const nb = shape.regions.cellBiomeOf(i + di, j + dj);
              assert(!cold(nb), `seed ${seed} size ${size}: hot cell (${i}, ${j}) touches cold cell (${i + di}, ${j + dj})`);
            }
          }
        }
      }
    }
  }
});

test('island spawn is on the island: dry land inside the square, for 5 seeds', () => {
  for (const seed of [...SEEDS, 1, 2]) {
    const shape = new TerrainShape(seed, { island: ISLAND.defaultSize });
    const sp = findSpawn(shape, shape.regions);
    const h = shape.heightAt(sp.x, sp.z);
    const half = ISLAND.defaultSize / 2;
    assert(Math.abs(sp.x) < half && Math.abs(sp.z) < half && h > 0.5, `seed ${seed}: spawn (${sp.x}, ${sp.z}) at ${h.toFixed(1)} m`);
  }
});

test('island heights do not depend on evaluation order, and differ between seeds', () => {
  const pts: [number, number][] = [];
  for (let k = 0; k < 200; k++) pts.push([((k * 7919) % 2400) - 1200, ((k * 104729) % 2400) - 1200]);
  const a = new TerrainShape(12345, { island: 2000 });
  const b = new TerrainShape(12345, { island: 2000 });
  const c = new TerrainShape(777, { island: 2000 });
  const fwd = pts.map(([x, z]) => a.heightAt(x, z));
  const rev = [...pts].reverse().map(([x, z]) => b.heightAt(x, z)).reverse();
  let differs = 0;
  for (let k = 0; k < pts.length; k++) {
    assert(fwd[k] === rev[k], `point ${k} differs by order`);
    const [x, z] = pts[k] ?? [0, 0];
    if (c.heightAt(x, z) !== fwd[k]) differs++;
  }
  assert(differs > pts.length * 0.9, `only ${differs} of ${pts.length} heights differ between seeds`);
});

test('island coasts are mostly beaches: <= 35% of shore points rise > 20 m within 40 m inland, median rise <= 15 m', () => {
  for (const size of SIZES) {
    for (const seed of SEEDS) {
      const shape = new TerrainShape(seed, { island: size });
      const half = size / 2;
      const rays = 240;
      const rise: number[] = [];
      for (let k = 0; k < rays; k++) {
        const a = ((k + 0.5) / rays) * 2 * Math.PI;
        const cx = Math.cos(a);
        const cz = Math.sin(a);
        // The outermost shoreline along the ray from the centre.
        for (let r = 1.5 * half; r > 0; r -= 4) {
          if (shape.heightAt(cx * r, cz * r) > 0) {
            rise.push(shape.heightAt(cx * (r - 40), cz * (r - 40)));
            break;
          }
        }
      }
      rise.sort((p, q) => p - q);
      const cliffs = rise.filter((h) => h > 20).length / rise.length;
      const median = rise[rise.length >> 1] ?? Infinity;
      assert(rise.length >= rays * 0.95, `seed ${seed} size ${size}: only ${rise.length} rays reach land`);
      assert(cliffs <= 0.35 && median <= 15, `seed ${seed} size ${size}: cliffs ${(100 * cliffs).toFixed(0)}%, median rise ${median.toFixed(1)} m`);
    }
  }
});
