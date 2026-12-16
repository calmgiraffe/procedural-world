/**
 * Deterministic vegetation placement for one chunk (runs in the workers).
 *
 * Candidates come from world-aligned jittered grids, one per layer (trees,
 * undergrowth, rocks). Every grid cell lies inside exactly one chunk and its
 * jittered point stays inside the cell, so each candidate is decided by one
 * chunk only, from a hash of (seed, layer, world cell): placement never
 * depends on which chunk is asked first, and chunks never disagree.
 *
 * Whether a candidate becomes a plant, and which species, follows the biome
 * weights at its position (region map plus overlays, as the terrain shader
 * blends them) times each species' odds per biome (SPECIES_ODDS), lowered by
 * site factors: slope, height, stream beds and clearings. Trees follow each
 * biome's canopy density, which is also what the terrain shows past the
 * trees' draw distance.
 */
import { CHUNK_SIZE } from '../config.ts';
import { deriveSeed, hash3 } from '../core/rng.ts';
import { fbm, smoothstep } from '../noise/fbm.ts';
import { Simplex2 } from '../noise/simplex.ts';
import {
  BIOME_ALPINE,
  BIOME_COAST,
  BIOME_COUNT,
  BIOME_DESERT,
  BIOME_MESA,
  BIOME_TUNDRA,
  REGION_BIOME_COUNT,
  composeBiomeWeights,
  temperatureAt,
} from '../biomes/biomes.ts';
import type { BiomeRegions } from '../biomes/regions.ts';
import { chunkByteAt, chunkHeightAt } from '../terrain/sampling.ts';
import {
  SP_BROADLEAF,
  SP_BUSH,
  SP_CACTUS,
  SP_CONIFER,
  SP_DEAD,
  SP_JUNGLE,
  SP_PALM,
  SP_REEDS,
  SP_ROCK,
  VEG_STRIDE,
  speciesOdds,
} from './species.ts';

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

/**
 * World-space test for town ground (see world/pads.ts): true if a plant at
 * (x, z) would stand within `built` m of a footprint or structure, or within
 * `street` m of a street.
 */
export type TownBlock = (x: number, z: number, built: number, street: number) => boolean;

/** Clearances from footprints and streets per layer, m: trees keep their crowns off roofs. */
export const TOWN_CLEARANCE = {
  tree: [3, 2],
  undergrowth: [0.8, 0.6],
  rock: [3, 2],
} as const;

/** Reeds grow between these heights (m): in the shallows and on low, wet ground. */
export const REED_BAND = { low: [-0.6, -0.2], high: [0.9, 1.6] } as const;

// Scratch buffers, reused between chunks (one generator per worker).
const treeScratch = new Float32Array(MAX_TREES * VEG_STRIDE);
const otherScratch = new Float32Array(MAX_OTHERS * VEG_STRIDE);
const weights = new Float64Array(BIOME_COUNT);
const regionWeights = new Float64Array(REGION_BIOME_COUNT);

/** Stand-age noise of the current seed (one generator per worker, rebuilt when the seed changes). */
let standSeed: number | null = null;
let standNoise: Simplex2 | null = null;

/** Feature size of young and old stands of trees (m). */
const STAND_SCALE = 170;

/**
 * Age of the tree stand at world (x, z), 0 (young) to 1 (old): a pure
 * function of seed and position. It only sets tree sizes, never density.
 */
export function standAge(seed: number, x: number, z: number): number {
  if (standNoise === null || standSeed !== seed) {
    standNoise = new Simplex2(deriveSeed(seed, 0x57a9d));
    standSeed = seed;
  }
  return smoothstep(-0.5, 0.5, fbm(standNoise, x / STAND_SCALE, z / STAND_SCALE, 2));
}

/** Tree scale range (conifer and broadleaf, before the tree line): young stand, smallest roll .. old stand, largest roll. */
export const TREE_SCALE = { young: 0.62, age: 0.5, spread: 0.45 } as const;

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

/** Slope (1 − normal.y) of a chunk at chunk-local (x, z), from its arrays. */
export function chunkSlopeAt(normals: Uint8Array, x: number, z: number): number {
  const nx = chunkByteAt(normals, x, z, 0) * 2 - 1;
  const nz = chunkByteAt(normals, x, z, 1) * 2 - 1;
  return 1 - Math.sqrt(Math.max(0, 1 - nx * nx - nz * nz));
}

/**
 * Samples the terrain at chunk-local (x, z) into `site`, and the full biome
 * weights there into `weights`: the region map at the exact world position,
 * plus the overlays from the drawn height and slope.
 */
function sampleSite(regions: BiomeRegions, ox: number, oz: number, heights: Float32Array, normals: Uint8Array, climate: Uint8Array, x: number, z: number): Site {
  const h = chunkHeightAt(heights, x, z);
  const slope = chunkSlopeAt(normals, x, z);
  const t0 = regions.temperature.at(ox + x, oz + z);
  site.h = h;
  site.slope = slope;
  site.flow = chunkByteAt(normals, x, z, 2);
  site.t = temperatureAt(t0, h);
  site.moisture = chunkByteAt(climate, x, z, 1);
  site.variation = chunkByteAt(climate, x, z, 3);
  regions.regionWeightsAt(ox + x, oz + z, regionWeights);
  composeBiomeWeights(regionWeights, t0, h, slope, weights);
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
 * normals/flow and climate arrays (see ChunkData) and the biome region map,
 * keeping clear of town ground where `blocked` is given.
 */
export function placeVegetation(
  seed: number,
  cx: number,
  cz: number,
  heights: Float32Array,
  normals: Uint8Array,
  climate: Uint8Array,
  regions: BiomeRegions,
  blocked: TownBlock | null = null,
): VegetationData {
  let trees = 0;
  let others = 0;
  const w = weights;
  const ox = cx * CHUNK_SIZE;
  const oz = cz * CHUNK_SIZE;
  const sample = (x: number, z: number): Site => sampleSite(regions, ox, oz, heights, normals, climate, x, z);

  // --- trees, palms, cacti and dead trees ---
  const clear = (x: number, z: number, c: readonly [number, number]): boolean => blocked === null || !blocked(ox + x, oz + z, c[0], c[1]);
  forEachCandidate(seed, cx, cz, TREE_LAYER, (x, z) => {
    if (chunkHeightAt(heights, x, z) < 1.2 || !clear(x, z, TOWN_CLEARANCE.tree)) return;
    const s = sample(x, z);
    const flat = 1 - smoothstep(0.2, 0.34, s.slope);
    if (flat <= 0) return;
    // Keep trees out of stream beds; thin forests into clearings. The
    // terrain's far canopy uses the same factors (terrain.frag.glsl).
    const dry = 1 - smoothstep(0.45, 0.8, s.flow);
    const clearing = 0.45 + 0.55 * smoothstep(0.2, 0.65, s.variation);
    const land = s.h > 1.8 ? 1 : 0;
    const forest = flat * dry * land * clearing;
    const pConifer = speciesOdds(SP_CONIFER, w) * forest;
    const pBroadleaf = speciesOdds(SP_BROADLEAF, w) * forest;
    const pJungle = speciesOdds(SP_JUNGLE, w) * forest;
    const pPalm = speciesOdds(SP_PALM, w) * smoothstep(16, 22, s.t) * flat;
    const pCactus = speciesOdds(SP_CACTUS, w) * flat;
    const pDead = speciesOdds(SP_DEAD, w) * flat * land;
    let r = rand();
    if (r < pConifer + pBroadleaf) {
      const species = r < pConifer ? SP_CONIFER : SP_BROADLEAF;
      // Stunted towards the tree line.
      const treeLine = 0.5 + 0.5 * smoothstep(1, 7, s.t);
      const age = standAge(seed, ox + x, oz + z);
      const scale = (TREE_SCALE.young + TREE_SCALE.age * age + TREE_SCALE.spread * rand()) * treeLine;
      trees = write(treeScratch, trees, x, s.h - 0.3 * scale, z, scale, species, rand(), rand());
      return;
    }
    r -= pConifer + pBroadleaf;
    if (r < pJungle) {
      const scale = 0.76 + 0.27 * standAge(seed, ox + x, oz + z) + 0.27 * rand();
      trees = write(treeScratch, trees, x, s.h - 0.4 * scale, z, scale, SP_JUNGLE, rand(), rand());
      return;
    }
    r -= pJungle;
    if (r < pPalm) {
      const scale = 0.8 + 0.45 * rand();
      others = write(otherScratch, others, x, s.h - 0.2, z, scale, SP_PALM, rand(), rand());
      return;
    }
    r -= pPalm;
    if (r < pCactus) {
      const scale = 0.6 + 0.7 * rand();
      others = write(otherScratch, others, x, s.h - 0.15 * scale, z, scale, SP_CACTUS, rand(), rand());
      return;
    }
    r -= pCactus;
    if (r < pDead) {
      // Tint = bleaching: dark weathered wood to sun-bleached grey.
      const bleached = Math.min(1, w[BIOME_DESERT] + w[BIOME_MESA] + 0.4 * rand());
      const scale = 0.6 + 0.6 * rand();
      others = write(otherScratch, others, x, s.h - 0.25 * scale, z, scale, SP_DEAD, bleached, rand());
    }
  });

  // --- bushes and reeds ---
  forEachCandidate(seed, cx, cz, UNDERGROWTH_LAYER, (x, z) => {
    if (chunkHeightAt(heights, x, z) < REED_BAND.low[0] || !clear(x, z, TOWN_CLEARANCE.undergrowth)) return;
    const s = sample(x, z);
    const ok = 1 - smoothstep(0.3, 0.46, s.slope);
    const pBush = speciesOdds(SP_BUSH, w) * ok * (s.h >= 1.0 ? 1 : 0);
    const reedBand = smoothstep(REED_BAND.low[0], REED_BAND.low[1], s.h) * (1 - smoothstep(REED_BAND.high[0], REED_BAND.high[1], s.h));
    const pReeds = speciesOdds(SP_REEDS, w) * ok * reedBand;
    const r = rand();
    if (r < pBush) {
      // Tint = dryness: lush green bushes to olive and brown scrub.
      const arid = w[BIOME_DESERT] + w[BIOME_MESA] + 0.65 * w[BIOME_TUNDRA] + 0.3 * w[BIOME_ALPINE];
      const dry = arid + 0.35 * (1 - s.moisture) + (rand() - 0.5) * 0.25;
      const scale = (0.6 + 0.8 * rand()) * (1 - 0.3 * (w[BIOME_TUNDRA] + w[BIOME_ALPINE]));
      others = write(otherScratch, others, x, s.h - 0.15 * scale, z, scale, SP_BUSH, Math.min(Math.max(dry, 0), 1), rand());
    } else if (r < pBush + pReeds) {
      // Tint = fresh green to dry straw.
      const scale = 0.7 + 0.6 * rand();
      others = write(otherScratch, others, x, s.h - 0.1, z, scale, SP_REEDS, rand(), rand());
    }
  });

  // --- rocks ---
  forEachCandidate(seed, cx, cz, ROCK_LAYER, (x, z) => {
    if (chunkHeightAt(heights, x, z) < 0.4 || !clear(x, z, TOWN_CLEARANCE.rock)) return;
    const s = sample(x, z);
    const steep = smoothstep(0.12, 0.45, s.slope) * (1 - smoothstep(0.7, 0.85, s.slope));
    // Every biome has some rocks; steep ground adds more.
    const odds = speciesOdds(SP_ROCK, w);
    const p = odds > 0 ? odds + 0.35 * steep : 0;
    if (rand() >= p) return;
    // Mostly small stones, now and then a large boulder.
    const r = rand();
    const scale = 0.35 + 2.6 * r * r * r;
    const sink = scale * (0.25 + 0.6 * s.slope);
    // Tint = warmth: grey stone, sandstone in deserts, mesas and on beaches.
    const warm = Math.min(1, w[BIOME_DESERT] + w[BIOME_MESA] + 0.5 * w[BIOME_COAST] + 0.3 * rand());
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
