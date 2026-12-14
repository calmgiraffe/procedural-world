/**
 * LEGACY biome classification from climate thresholds, still used by the
 * terrain shader, grass, vegetation placement, the HUD and `findBiome` until
 * Stage A replaces them (materials in A3, the rest in A4). The new biome set
 * lives in `biomes.ts` and `regions.ts`. Delete this file at the end of A4.
 *
 * One table drives both sides: the CPU uses `biomeWeights` (HUD readout,
 * vegetation placement, biome search), and `biomeGlsl()` emits the same
 * function with the same constants for the terrain shader, so what you see
 * matches what the HUD and the vegetation think.
 *
 * Weights are smooth and sum to 1, so biome boundaries blend.
 */
import { smoothstep } from '../noise/fbm.ts';

export const BIOMES = ['ocean', 'beach', 'grassland', 'forest', 'desert', 'tundra', 'snowyPeaks'] as const;
export type BiomeName = (typeof BIOMES)[number];

export const BIOME_OCEAN = 0;
export const BIOME_BEACH = 1;
export const BIOME_GRASSLAND = 2;
export const BIOME_FOREST = 3;
export const BIOME_DESERT = 4;
export const BIOME_TUNDRA = 5;
export const BIOME_SNOW = 6;
export const BIOME_COUNT = BIOMES.length;

export const BIOME_LABELS: Record<BiomeName, string> = {
  ocean: 'Ocean',
  beach: 'Beach',
  grassland: 'Grassland',
  forest: 'Forest',
  desert: 'Desert',
  tundra: 'Tundra',
  snowyPeaks: 'Snowy peaks',
};

/** The thresholds (°C, meters, 0..1 moisture, slope = 1 - normal.y). */
export const CLIMATE = {
  /** Temperature drop with altitude, °C per meter (a "game" lapse rate, steeper than Earth's). */
  lapseRate: 0.009,
  /** Snow fades out between these temperatures. */
  snowT: [-4, 0],
  /** Tundra gives way to temperate biomes between these temperatures. */
  tundraT: [3, 8],
  /** Deserts need low moisture... */
  desertM: [0.25, 0.42],
  /** ...and heat. */
  desertT: [14, 20],
  /** Forest takes over from grassland across this moisture band (shifted by clumping). */
  forestM: [0.42, 0.62],
  forestClump: 0.35,
  /** Below sea level fades into ocean floor. */
  oceanH: [-3, -0.5],
  /** Beaches: low, flat land next to the sea. */
  beachH: [2.5, 5],
  beachSlope: [0.25, 0.45],
} as const;

/** Temperature at a height, from the sea-level temperature. */
export function temperatureAt(seaLevelTemp: number, height: number): number {
  return seaLevelTemp - CLIMATE.lapseRate * Math.max(height, 0);
}

/**
 * Writes the BIOME_COUNT weights (sum 1) into `out`.
 * @param t0 sea-level temperature, °C
 * @param m moisture 0..1
 * @param f forest clumping 0..1
 * @param h height, m
 * @param slope 1 - normal.y
 */
export function biomeWeights(t0: number, m: number, f: number, h: number, slope: number, out: Float64Array): Float64Array {
  const c = CLIMATE;
  const t = temperatureAt(t0, h);
  const ocean = 1 - smoothstep(c.oceanH[0], c.oceanH[1], h);
  const beach = (1 - ocean) * (1 - smoothstep(c.beachH[0], c.beachH[1], h)) * (1 - smoothstep(c.beachSlope[0], c.beachSlope[1], slope));
  const land = 1 - ocean - beach;
  const snow = 1 - smoothstep(c.snowT[0], c.snowT[1], t);
  const warm = smoothstep(c.tundraT[0], c.tundraT[1], t);
  const tundra = 1 - snow - warm > 0 ? 1 - snow - warm : 0;
  const desert = (1 - smoothstep(c.desertM[0], c.desertM[1], m)) * smoothstep(c.desertT[0], c.desertT[1], t);
  const forest = smoothstep(c.forestM[0], c.forestM[1], m + c.forestClump * (f - 0.5));
  out[BIOME_OCEAN] = ocean;
  out[BIOME_BEACH] = beach;
  out[BIOME_GRASSLAND] = land * warm * (1 - desert) * (1 - forest);
  out[BIOME_FOREST] = land * warm * (1 - desert) * forest;
  out[BIOME_DESERT] = land * warm * desert;
  out[BIOME_TUNDRA] = land * tundra;
  out[BIOME_SNOW] = land * (1 - warm - tundra);
  return out;
}

export function dominantBiome(weights: Float64Array): number {
  let best = 0;
  for (let k = 1; k < BIOME_COUNT; k++) if (weights[k] > weights[best]) best = k;
  return best;
}

function f(v: number): string {
  return Number.isInteger(v) ? `${v}.0` : `${v}`;
}

/**
 * GLSL twin of `biomeWeights`. Defines
 *   void biomeWeights(float t0, float m, float f, float h, float slope, out vec4 wA, out vec4 wB)
 * with wA = (ocean, beach, grassland, forest), wB = (desert, tundra, snow, 0).
 */
export function biomeGlsl(): string {
  const c = CLIMATE;
  return `
const float LAPSE_RATE = ${f(c.lapseRate)};
float temperatureAt(float t0, float h) { return t0 - LAPSE_RATE * max(h, 0.0); }
void biomeWeights(float t0, float m, float f, float h, float slope, out vec4 wA, out vec4 wB) {
  float t = temperatureAt(t0, h);
  float ocean = 1.0 - smoothstep(${f(c.oceanH[0])}, ${f(c.oceanH[1])}, h);
  float beach = (1.0 - ocean) * (1.0 - smoothstep(${f(c.beachH[0])}, ${f(c.beachH[1])}, h))
              * (1.0 - smoothstep(${f(c.beachSlope[0])}, ${f(c.beachSlope[1])}, slope));
  float land = 1.0 - ocean - beach;
  float snow = 1.0 - smoothstep(${f(c.snowT[0])}, ${f(c.snowT[1])}, t);
  float warm = smoothstep(${f(c.tundraT[0])}, ${f(c.tundraT[1])}, t);
  float tundra = max(1.0 - snow - warm, 0.0);
  float desert = (1.0 - smoothstep(${f(c.desertM[0])}, ${f(c.desertM[1])}, m)) * smoothstep(${f(c.desertT[0])}, ${f(c.desertT[1])}, t);
  float forest = smoothstep(${f(c.forestM[0])}, ${f(c.forestM[1])}, m + ${f(c.forestClump)} * (f - 0.5));
  wA = vec4(ocean, beach, land * warm * (1.0 - desert) * (1.0 - forest), land * warm * (1.0 - desert) * forest);
  wB = vec4(land * warm * desert, land * tundra, land * (1.0 - warm - tundra), 0.0);
}
`;
}
