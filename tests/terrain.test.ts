import { CHUNK_SAMPLES, CHUNK_SIZE } from '../src/config.ts';
import { BIOMES, BIOME_ALPINE, BIOME_COUNT, BIOME_DESERT, BIOME_MARSH, BIOME_MESA, REGION_BIOME_COUNT, composeBiomeWeights } from '../src/biomes/biomes.ts';
import { ChunkGenerator } from '../src/terrain/chunkGen.ts';
import type { ChunkData } from '../src/terrain/chunkTypes.ts';
import { assert, test } from './harness.ts';

const SEED = 12345;
const S = CHUNK_SAMPLES;
// A mountainous area for this seed, where erosion is active.
const CX = 1;
const CZ = 13;

const gen = new ChunkGenerator(SEED);
const cache = new Map<string, ChunkData>();
function chunk(cx: number, cz: number): ChunkData {
  const key = `${cx},${cz}`;
  let d = cache.get(key);
  if (!d) {
    d = gen.generate(cx, cz);
    cache.set(key, d);
  }
  return d;
}

function hashBytes(view: ArrayBufferView): number {
  const b = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i++) {
    h ^= b[i] ?? 0;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Compares sample (ia, ja) of chunk a with (ib, jb) of chunk b, exactly. */
function sameSample(a: ChunkData, ia: number, ja: number, b: ChunkData, ib: number, jb: number): string | null {
  const ka = ja * S + ia;
  const kb = jb * S + ib;
  if (a.heights[ka] !== b.heights[kb]) return `height ${a.heights[ka]} vs ${b.heights[kb]}`;
  for (let c = 0; c < 4; c++) {
    if (a.normals[ka * 4 + c] !== b.normals[kb * 4 + c]) return `normal/flow byte ${c}`;
    if (a.climate[ka * 4 + c] !== b.climate[kb * 4 + c]) return `climate byte ${c}`;
  }
  return null;
}

test('east/west chunk border is bit-identical (heights, normals, flow, climate)', () => {
  const a = chunk(CX, CZ);
  const b = chunk(CX + 1, CZ);
  for (let j = 0; j < S; j++) {
    const diff = sameSample(a, S - 1, j, b, 0, j);
    assert(diff === null, `row ${j}: ${diff ?? ''}`);
  }
});

test('north/south chunk border is bit-identical', () => {
  const a = chunk(CX, CZ);
  const b = chunk(CX, CZ + 1);
  for (let i = 0; i < S; i++) {
    const diff = sameSample(a, i, S - 1, b, i, 0);
    assert(diff === null, `column ${i}: ${diff ?? ''}`);
  }
});

test('four chunks agree on their shared corner', () => {
  const a = chunk(CX, CZ);
  const b = chunk(CX + 1, CZ);
  const c = chunk(CX, CZ + 1);
  const d = chunk(CX + 1, CZ + 1);
  assert(sameSample(a, S - 1, S - 1, b, 0, S - 1) === null, 'a/b corner');
  assert(sameSample(a, S - 1, S - 1, c, S - 1, 0) === null, 'a/c corner');
  assert(sameSample(a, S - 1, S - 1, d, 0, 0) === null, 'a/d corner');
});

test('erosion margin is sufficient: a wider margin changes nothing', () => {
  const wide = new ChunkGenerator(SEED, { marginOverride: gen.margin + 14 });
  const a = chunk(CX, CZ);
  const b = wide.generate(CX, CZ);
  assert(hashBytes(a.heights) === hashBytes(b.heights), 'interior heights differ with a wider margin');
  assert(hashBytes(a.normals) === hashBytes(b.normals), 'interior normals/flow differ with a wider margin');
});

test('generation is deterministic per seed', () => {
  const other = new ChunkGenerator(SEED).generate(CX, CZ);
  assert(hashBytes(other.heights) === hashBytes(chunk(CX, CZ).heights), 'same seed gave different heights');
  const different = new ChunkGenerator(SEED + 1).generate(CX, CZ);
  assert(hashBytes(different.heights) !== hashBytes(other.heights), 'different seeds gave identical heights');
});

test('erosion visibly changes mountain terrain', () => {
  const raw = new ChunkGenerator(SEED, { erosion: false }).generate(CX, CZ);
  const eroded = chunk(CX, CZ);
  let maxDiff = 0;
  let sumDiff = 0;
  for (let k = 0; k < S * S; k++) {
    const d = Math.abs((eroded.heights[k] ?? 0) - (raw.heights[k] ?? 0));
    maxDiff = Math.max(maxDiff, d);
    sumDiff += d;
  }
  const mean = sumDiff / (S * S);
  console.log(`        erosion delta: mean ${mean.toFixed(2)} m, max ${maxDiff.toFixed(2)} m`);
  assert(maxDiff > 1 && mean > 0.15, `erosion too weak (mean ${mean}, max ${maxDiff})`);
});

/**
 * The nearest chunk to the origin whose centre is inside `biome` (weight
 * > 0.95, analytic height), so its borders with the east and south
 * neighbours run through that biome's shape modifier.
 */
function biomeChunk(biome: number): [number, number] {
  const shape = gen.shape;
  const region = new Float64Array(REGION_BIOME_COUNT);
  const full = new Float64Array(BIOME_COUNT);
  for (let ring = 0; ring < 120; ring++) {
    for (let dz = -ring; dz <= ring; dz++) {
      for (let dx = -ring; dx <= ring; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== ring) continue;
        const x = (dx + 0.5) * CHUNK_SIZE;
        const z = (dz + 0.5) * CHUNK_SIZE;
        shape.regions.regionWeightsAt(x, z, region);
        composeBiomeWeights(region, shape.regions.temperature.at(x, z), shape.heightAt(x, z), 0.05, full);
        if (full[biome] > 0.95) return [dx, dz];
      }
    }
  }
  throw new Error(`no ${BIOMES[biome]} chunk found`);
}

for (const biome of [BIOME_MESA, BIOME_MARSH, BIOME_ALPINE, BIOME_DESERT]) {
  test(`${BIOMES[biome]}: chunk borders are bit-identical and a wider erosion margin changes nothing`, () => {
    const [bx, bz] = biomeChunk(biome);
    const a = chunk(bx, bz);
    const east = chunk(bx + 1, bz);
    const south = chunk(bx, bz + 1);
    for (let k = 0; k < S; k++) {
      const de = sameSample(a, S - 1, k, east, 0, k);
      assert(de === null, `chunk ${bx},${bz} east border row ${k}: ${de ?? ''}`);
      const ds = sameSample(a, k, S - 1, south, k, 0);
      assert(ds === null, `chunk ${bx},${bz} south border column ${k}: ${ds ?? ''}`);
    }
    const wide = new ChunkGenerator(SEED, { marginOverride: gen.margin + 14 }).generate(bx, bz);
    assert(hashBytes(a.heights) === hashBytes(wide.heights), `chunk ${bx},${bz}: heights differ with a wider margin`);
    assert(hashBytes(a.normals) === hashBytes(wide.normals), `chunk ${bx},${bz}: normals/flow differ with a wider margin`);
  });
}

test('generation time per chunk (informational)', () => {
  const g = new ChunkGenerator(SEED + 7);
  g.generate(0, 0);
  let total = 0;
  const n = 6;
  for (let k = 0; k < n; k++) total += g.generate(k, 3).genMs;
  console.log(`        ${(total / n).toFixed(1)} ms per chunk (margin ${g.margin} cells, single thread)`);
});
