/**
 * Deterministic vegetation placement for one chunk (runs in the workers).
 *
 * Candidates come from world-aligned jittered grids, one per layer (trees,
 * undergrowth, rocks). Every grid cell lies inside exactly one chunk and its
 * jittered point stays inside the cell, so each candidate is decided by one
 * chunk only, from a hash of (seed, layer, world cell): placement never
 * depends on which chunk is asked first, and chunks never disagree.
 *
 * Whether a candidate becomes a plant, and which species, follows the same
 * biome weights the terrain shader uses, plus slope, height and water flow.
 */
import { CHUNK_SIZE } from '../config.ts';
import { deriveSeed, hash3 } from '../core/rng.ts';
import { smoothstep } from '../noise/fbm.ts';
import {
  BIOME_BEACH,
  BIOME_COUNT,
  BIOME_DESERT,
  BIOME_FOREST,
  BIOME_GRASSLAND,
  BIOME_SNOW,
  BIOME_TUNDRA,
  biomeWeights,
  temperatureAt,
} from '../biomes/legacyBiomes.ts';
import { TEMP_MAX, TEMP_MIN } from '../terrain/heightfield.ts';
import { chunkByteAt, chunkHeightAt } from '../terrain/sampling.ts';
import { SP_BROADLEAF, SP_BUSH, SP_CACTUS, SP_CONIFER, SP_PALM, SP_ROCK, VEG_STRIDE } from './species.ts';

export interface VegetationData {
  /** `count` instances of VEG_STRIDE floats (see species.ts). */
  instances: Float32Array;
  count: number;
  /** The first `treeCount` instances are the species with a distant model. */
  treeCount: number;
}

interface Layer {
  /** Grid cells per chunk edge (cell size = CHUNK_SIZE / perChunk). */
  perChunk: number;
  salt: number;
  /** Jitter as a fraction of the cell (< 1 keeps points inside their cell). */
  jitter: number;
}

export const TREE_LAYER: Layer = { perChunk: 40, salt: 0x7e1, jitter: 0.8 };
export const UNDERGROWTH_LAYER: Layer = { perChunk: 32, salt: 0x8b2, jitter: 0.9 };
export const ROCK_LAYER: Layer = { perChunk: 16, salt: 0x93c, jitter: 0.9 };

const MAX_PER_LAYER = (s: Layer): number => s.perChunk * s.perChunk;
const MAX_TREES = MAX_PER_LAYER(TREE_LAYER);
const MAX_OTHERS = MAX_PER_LAYER(TREE_LAYER) + MAX_PER_LAYER(UNDERGROWTH_LAYER) + MAX_PER_LAYER(ROCK_LAYER);

// Scratch buffers, reused between chunks (one generator per worker).
const treeScratch = new Float32Array(MAX_TREES * VEG_STRIDE);
const otherScratch = new Float32Array(MAX_OTHERS * VEG_STRIDE);
const weights = new Float64Array(BIOME_COUNT);

/** mulberry32 state for the candidate being decided. */
let rngState = 0;
function rand(): number {
  rngState = (rngState + 0x6d2b79f5) | 0;
  let t = rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** Terrain at a candidate point, sampled like the terrain shader does. */
interface Site {
  h: number;
  slope: number;
  flow: number;
  /** Temperature at the site's height, °C. */
  t: number;
  moisture: number;
  variation: number;
}

const site: Site = { h: 0, slope: 0, flow: 0, t: 0, moisture: 0, variation: 0 };

function sampleSite(heights: Float32Array, normals: Uint8Array, climate: Uint8Array, x: number, z: number): Site {
  const h = chunkHeightAt(heights, x, z);
  const nx = chunkByteAt(normals, x, z, 0) * 2 - 1;
  const nz = chunkByteAt(normals, x, z, 1) * 2 - 1;
  const ny = Math.sqrt(Math.max(0, 1 - nx * nx - nz * nz));
  const t0 = TEMP_MIN + chunkByteAt(climate, x, z, 0) * (TEMP_MAX - TEMP_MIN);
  const moisture = chunkByteAt(climate, x, z, 1);
  const forest = chunkByteAt(climate, x, z, 2);
  site.h = h;
  site.slope = 1 - ny;
  site.flow = chunkByteAt(normals, x, z, 2);
  site.t = temperatureAt(t0, h);
  site.moisture = moisture;
  site.variation = chunkByteAt(climate, x, z, 3);
  biomeWeights(t0, moisture, forest, h, site.slope, weights);
  return site;
}

function write(out: Float32Array, n: number, x: number, y: number, z: number, scale: number, species: number, tint: number, shape: number): number {
  const o = n * VEG_STRIDE;
  out[o] = x;
  out[o + 1] = y;
  out[o + 2] = z;
  out[o + 3] = scale;
  out[o + 4] = rand() * Math.PI * 2;
  out[o + 5] = species;
  out[o + 6] = tint;
  out[o + 7] = shape;
  return n + 1;
}

/**
 * Places the vegetation of chunk (cx, cz) from its final (eroded) heights,
 * normals/flow and climate arrays (see ChunkData).
 */
export function placeVegetation(
  seed: number,
  cx: number,
  cz: number,
  heights: Float32Array,
  normals: Uint8Array,
  climate: Uint8Array,
): VegetationData {
  let trees = 0;
  let others = 0;
  const w = weights;

  // --- trees, palms and cacti ---
  forEachCandidate(seed, cx, cz, TREE_LAYER, (x, z) => {
    const s = sampleSite(heights, normals, climate, x, z);
    if (s.h < 1.2) return;
    const flat = 1 - smoothstep(0.2, 0.34, s.slope);
    if (flat <= 0) return;
    // Keep trees out of stream beds; thin forests into clearings.
    const dry = 1 - smoothstep(0.45, 0.8, s.flow);
    const clearing = 0.45 + 0.55 * smoothstep(0.2, 0.65, s.variation);
    const land = s.h > 1.8 ? 1 : 0;
    const pTree = (w[BIOME_FOREST] * 0.85 * clearing + w[BIOME_GRASSLAND] * 0.03 + w[BIOME_TUNDRA] * 0.09 + w[BIOME_SNOW] * 0.012) * flat * dry * land;
    const pPalm = w[BIOME_BEACH] * 0.14 * smoothstep(16, 22, s.t) * flat;
    const pCactus = w[BIOME_DESERT] * 0.045 * flat;
    const r = rand();
    if (r < pTree) {
      // Conifers in the cold, broadleaf trees in the warmth, mixed between.
      const cold = w[BIOME_TUNDRA] + w[BIOME_SNOW] > 0.5 ? 1 : 1 - smoothstep(6, 14, s.t);
      const species = rand() < cold ? SP_CONIFER : SP_BROADLEAF;
      // Stunted towards the tree line.
      const treeLine = 0.5 + 0.5 * smoothstep(1, 7, s.t);
      const scale = (0.78 + 0.5 * rand()) * treeLine;
      trees = write(treeScratch, trees, x, s.h - 0.3 * scale, z, scale, species, rand(), rand());
    } else if (r < pTree + pPalm) {
      const scale = 0.8 + 0.45 * rand();
      others = write(otherScratch, others, x, s.h - 0.2, z, scale, SP_PALM, rand(), rand());
    } else if (r < pTree + pPalm + pCactus) {
      const scale = 0.6 + 0.7 * rand();
      others = write(otherScratch, others, x, s.h - 0.15 * scale, z, scale, SP_CACTUS, rand(), rand());
    }
  });

  // --- bushes ---
  forEachCandidate(seed, cx, cz, UNDERGROWTH_LAYER, (x, z) => {
    const s = sampleSite(heights, normals, climate, x, z);
    if (s.h < 1.0) return;
    const ok = 1 - smoothstep(0.3, 0.46, s.slope);
    const p = (w[BIOME_GRASSLAND] * 0.1 + w[BIOME_FOREST] * 0.14 + w[BIOME_TUNDRA] * 0.16 + w[BIOME_DESERT] * 0.06 + w[BIOME_BEACH] * 0.025) * ok;
    if (rand() >= p) return;
    // Tint = dryness: lush green bushes to olive and brown scrub.
    const dry = w[BIOME_DESERT] + 0.65 * w[BIOME_TUNDRA] + 0.35 * (1 - s.moisture) + (rand() - 0.5) * 0.25;
    const scale = (0.6 + 0.8 * rand()) * (1 - 0.3 * w[BIOME_TUNDRA]);
    others = write(otherScratch, others, x, s.h - 0.15 * scale, z, scale, SP_BUSH, Math.min(Math.max(dry, 0), 1), rand());
  });

  // --- rocks ---
  forEachCandidate(seed, cx, cz, ROCK_LAYER, (x, z) => {
    const s = sampleSite(heights, normals, climate, x, z);
    if (s.h < 0.4) return;
    const steep = smoothstep(0.12, 0.45, s.slope) * (1 - smoothstep(0.7, 0.85, s.slope));
    const p = 0.02 + 0.35 * steep + w[BIOME_TUNDRA] * 0.1 + w[BIOME_SNOW] * 0.08 + w[BIOME_DESERT] * 0.08 + w[BIOME_BEACH] * 0.03;
    if (rand() >= p) return;
    // Mostly small stones, now and then a large boulder.
    const r = rand();
    const scale = 0.35 + 2.6 * r * r * r;
    const sink = scale * (0.25 + 0.6 * s.slope);
    // Tint = warmth: grey stone, sandstone in deserts and on beaches.
    const warm = Math.min(1, w[BIOME_DESERT] + 0.5 * w[BIOME_BEACH] + 0.3 * rand());
    others = write(otherScratch, others, x, s.h - sink, z, scale, SP_ROCK, warm, rand());
  });

  const count = trees + others;
  const instances = new Float32Array(count * VEG_STRIDE);
  instances.set(treeScratch.subarray(0, trees * VEG_STRIDE), 0);
  instances.set(otherScratch.subarray(0, others * VEG_STRIDE), trees * VEG_STRIDE);
  return { instances, count, treeCount: trees };
}

/**
 * Calls `fn` with the jittered point (chunk-local meters) of every cell of a
 * layer inside chunk (cx, cz), with the candidate's random stream seeded.
 */
function forEachCandidate(seed: number, cx: number, cz: number, layer: Layer, fn: (x: number, z: number) => void): void {
  const n = layer.perChunk;
  const cell = CHUNK_SIZE / n;
  const layerSeed = deriveSeed(seed, layer.salt);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      rngState = hash3(layerSeed, cx * n + i, cz * n + j, 0);
      const x = (i + 0.5 + (rand() - 0.5) * layer.jitter) * cell;
      const z = (j + 0.5 + (rand() - 0.5) * layer.jitter) * cell;
      fn(x, z);
    }
  }
}
