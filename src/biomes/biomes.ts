/**
 * The biome set and the per-sample overlays.
 *
 * The first REGION_BIOME_COUNT biomes are *region* biomes: each comes from
 * the Voronoi region map (`regions.ts`), whose weights sum to 1. The rest are
 * *overlays* computed per sample from height, slope and temperature:
 *   ocean   below sea level (marsh pools excepted)
 *   coast   the shoreline band, taller where the shore is steep (cliffs)
 *   alpine  above a temperature-dependent treeline
 * An overlay takes its share first and the region biomes split the rest, so
 * the full weights are >= 0 and sum to 1.
 *
 * Pure module: the CPU uses it now; A3 adds the GLSL twin for the shaders.
 */
import { smoothstep } from '../noise/fbm.ts';

export const BIOMES = [
  'grassland',
  'deciduous',
  'taiga',
  'tundra',
  'desert',
  'mesa',
  'marsh',
  'rainforest',
  'alpine',
  'coast',
  'ocean',
] as const;
export type BiomeName = (typeof BIOMES)[number];

export const BIOME_GRASSLAND = 0;
export const BIOME_DECIDUOUS = 1;
export const BIOME_TAIGA = 2;
export const BIOME_TUNDRA = 3;
export const BIOME_DESERT = 4;
export const BIOME_MESA = 5;
export const BIOME_MARSH = 6;
export const BIOME_RAINFOREST = 7;
export const BIOME_ALPINE = 8;
export const BIOME_COAST = 9;
export const BIOME_OCEAN = 10;
export const BIOME_COUNT = BIOMES.length;
/** Region biomes are indices 0 .. REGION_BIOME_COUNT - 1 (two RGBA8 textures' worth). */
export const REGION_BIOME_COUNT = 8;

export const BIOME_LABELS: Record<BiomeName, string> = {
  grassland: 'Grassland',
  deciduous: 'Deciduous forest',
  taiga: 'Taiga',
  tundra: 'Tundra',
  desert: 'Desert',
  mesa: 'Mesa',
  marsh: 'Marsh',
  rainforest: 'Rainforest',
  alpine: 'Alpine',
  coast: 'Coast',
  ocean: 'Ocean',
};

/** Hot region biomes never touch cold ones (see the temperature classes in `regions.ts`). */
export const HOT_BIOMES: readonly number[] = [BIOME_DESERT, BIOME_MESA, BIOME_RAINFOREST];
export const COLD_BIOMES: readonly number[] = [BIOME_TAIGA, BIOME_TUNDRA];

/** Overlay thresholds (meters, °C, slope = 1 - normal.y). */
export const OVERLAYS = {
  /** Temperature drop with altitude, °C per meter (a "game" lapse rate, steeper than Earth's). */
  lapseRate: 0.009,
  /** Ocean fades in below sea level between these heights. */
  oceanH: [-3, -0.5],
  /** In marsh, water shallower than this band is a marsh pool, not ocean. */
  marshPoolH: [-8, -4],
  /** Top of the coast band on gentle shores (beaches)... */
  coastTopGentle: 4.5,
  /** ...and on steep ones (cliffs), blended by slope across this range. */
  coastTopSteep: 20,
  coastSlope: [0.2, 0.5],
  /** The coast band fades out over this many meters below its top. */
  coastFade: 2.5,
  /** Alpine above the treeline: where the altitude temperature drops across this range... */
  alpineT: [1, 4],
  /** ...and only above this height, so cold lowlands stay tundra or taiga. */
  alpineH: [220, 320],
} as const;

/** Temperature at a height, from the sea-level temperature. */
export function temperatureAt(seaLevelTemp: number, height: number): number {
  return seaLevelTemp - OVERLAYS.lapseRate * Math.max(height, 0);
}

/**
 * Full biome weights (BIOME_COUNT, sum 1) from the region weights at a
 * sample plus its height, slope and sea-level temperature.
 * @param region REGION_BIOME_COUNT weights summing to 1 (from `BiomeRegions.regionWeightsAt`)
 * @param t0 sea-level temperature, °C
 * @param h height, m
 * @param slope 1 - normal.y
 */
export function composeBiomeWeights(region: Float64Array, t0: number, h: number, slope: number, out: Float64Array): Float64Array {
  const o = OVERLAYS;
  const marsh = region[BIOME_MARSH];
  const ocean = (1 - smoothstep(o.oceanH[0], o.oceanH[1], h)) * (1 - marsh * smoothstep(o.marshPoolH[0], o.marshPoolH[1], h));
  const top = o.coastTopGentle + (o.coastTopSteep - o.coastTopGentle) * smoothstep(o.coastSlope[0], o.coastSlope[1], slope);
  const coast = (1 - ocean) * (1 - smoothstep(top - o.coastFade, top, h)) * (1 - marsh);
  const land = 1 - ocean - coast;
  const t = temperatureAt(t0, h);
  const alpine = (1 - smoothstep(o.alpineT[0], o.alpineT[1], t)) * smoothstep(o.alpineH[0], o.alpineH[1], h);
  const rest = land * (1 - alpine);
  for (let k = 0; k < REGION_BIOME_COUNT; k++) out[k] = rest * region[k];
  out[BIOME_ALPINE] = land * alpine;
  out[BIOME_COAST] = coast;
  out[BIOME_OCEAN] = ocean;
  return out;
}

export function dominantBiome(weights: Float64Array, count: number = BIOME_COUNT): number {
  let best = 0;
  for (let k = 1; k < count; k++) if (weights[k] > weights[best]) best = k;
  return best;
}
