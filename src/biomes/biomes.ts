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
 * Pure module. `biomeGlsl()` emits the GLSL twin of `composeBiomeWeights`
 * and the material table from the same constants, so the terrain shader
 * and the CPU agree.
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

// ---------------------------------------------------------------------------
// Region weight textures
// ---------------------------------------------------------------------------

/**
 * Region weights at one texel are stored as 8 bytes, in two RGBA8 textures:
 * region biome k is channel k % 4 of texture k / 4.
 */
export const REGION_TEXTURES = 2;

/**
 * Quantises region weights (REGION_BIOME_COUNT, >= 0, sum 1) to bytes that
 * sum to exactly 255, each within 1 of weight x 255: every weight is rounded
 * down, then the bytes still missing go to the largest remainders (ties to
 * the lower index). Biomes 0-3 go to out[o0 .. o0 + 3], 4-7 to out[o1 .. o1 + 3].
 */
export function quantizeRegionWeights(w: Float64Array, out: Uint8Array, o0: number, o1: number): void {
  let missing = 255;
  let bumped = 0;
  for (let k = 0; k < REGION_BIOME_COUNT; k++) {
    const v = w[k] * 255;
    const b = v <= 0 ? 0 : v >= 255 ? 255 : Math.floor(v);
    out[(k < 4 ? o0 : o1) + (k & 3)] = b;
    missing -= b;
  }
  while (missing > 0) {
    let best = -1;
    let bestFrac = -1;
    for (let k = 0; k < REGION_BIOME_COUNT; k++) {
      if (bumped & (1 << k)) continue;
      const frac = w[k] * 255 - out[(k < 4 ? o0 : o1) + (k & 3)];
      if (frac > bestFrac) {
        bestFrac = frac;
        best = k;
      }
    }
    if (best < 0) break;
    bumped |= 1 << best;
    out[(best < 4 ? o0 : o1) + (best & 3)]++;
    missing--;
  }
}

// ---------------------------------------------------------------------------
// Materials (terrain shader)
// ---------------------------------------------------------------------------

type Rgb = readonly [number, number, number];

/**
 * How a biome's ground looks. Colours are linear albedo. The ground mixes
 * three layers (grass, dirt, sand) by their amounts with height-based
 * blending; rock takes over on slopes. Snow is not per biome: it caps alpine
 * ground by altitude temperature (SNOW).
 */
export interface BiomeMaterial {
  grass: Rgb;
  grassAmount: number;
  /** Soil, leaf or needle litter, scree, mud. */
  dirt: Rgb;
  dirtAmount: number;
  sand: Rgb;
  sandAmount: number;
  rock: Rgb;
  /** Slope (1 − normal.y) around which rock takes over. */
  rockSlope: number;
  /**
   * Tree cover 0..1 as seen from afar, and its colour. Tree placement uses
   * the same density (vegetation/species.ts), so near trees and the far
   * canopy agree.
   */
  canopy: Rgb;
  canopyDensity: number;
  /** Grass blades (vegetation/grass.ts): density 0..1 and blade height factor. */
  bladeDensity: number;
  bladeHeight: number;
}

const GREY_ROCK: Rgb = [0.24, 0.225, 0.21];
const COLD_ROCK: Rgb = [0.2, 0.205, 0.215];

export const BIOME_MATERIALS: Record<BiomeName, BiomeMaterial> = {
  grassland: {
    grass: [0.13, 0.18, 0.065], grassAmount: 1,
    dirt: [0.2, 0.14, 0.085], dirtAmount: 0.06,
    sand: [0.45, 0.37, 0.24], sandAmount: 0,
    rock: GREY_ROCK, rockSlope: 0.34,
    canopy: [0.055, 0.09, 0.035], canopyDensity: 0.04,
    bladeDensity: 1, bladeHeight: 0.6,
  },
  deciduous: {
    grass: [0.095, 0.14, 0.05], grassAmount: 0.75,
    dirt: [0.19, 0.12, 0.06], dirtAmount: 0.45,
    sand: [0.45, 0.37, 0.24], sandAmount: 0,
    rock: GREY_ROCK, rockSlope: 0.34,
    canopy: [0.055, 0.09, 0.035], canopyDensity: 0.85,
    bladeDensity: 0.55, bladeHeight: 0.4,
  },
  taiga: {
    grass: [0.07, 0.095, 0.05], grassAmount: 0.65,
    dirt: [0.13, 0.1, 0.07], dirtAmount: 0.45,
    sand: [0.45, 0.37, 0.24], sandAmount: 0,
    rock: COLD_ROCK, rockSlope: 0.32,
    canopy: [0.025, 0.055, 0.035], canopyDensity: 0.8,
    bladeDensity: 0.45, bladeHeight: 0.3,
  },
  tundra: {
    grass: [0.22, 0.21, 0.11], grassAmount: 0.75,
    dirt: [0.17, 0.15, 0.12], dirtAmount: 0.35,
    sand: [0.45, 0.37, 0.24], sandAmount: 0,
    rock: COLD_ROCK, rockSlope: 0.3,
    canopy: [0.03, 0.06, 0.035], canopyDensity: 0.06,
    bladeDensity: 0.5, bladeHeight: 0.2,
  },
  desert: {
    grass: [0.3, 0.26, 0.12], grassAmount: 0.05,
    dirt: [0.42, 0.28, 0.16], dirtAmount: 0.15,
    sand: [0.66, 0.46, 0.27], sandAmount: 1,
    rock: [0.42, 0.28, 0.17], rockSlope: 0.24,
    canopy: [0.1, 0.1, 0.05], canopyDensity: 0,
    bladeDensity: 0.06, bladeHeight: 0.3,
  },
  mesa: {
    grass: [0.28, 0.22, 0.1], grassAmount: 0.08,
    dirt: [0.42, 0.18, 0.09], dirtAmount: 0.7,
    sand: [0.58, 0.32, 0.17], sandAmount: 0.5,
    // Banded by height in the shader (MESA_BANDS).
    rock: [0.45, 0.22, 0.12], rockSlope: 0.22,
    canopy: [0.08, 0.09, 0.04], canopyDensity: 0.01,
    bladeDensity: 0.08, bladeHeight: 0.28,
  },
  marsh: {
    grass: [0.1, 0.13, 0.055], grassAmount: 0.8,
    // Mud; the shader also darkens wet ground near the water and gives it a sheen.
    dirt: [0.1, 0.085, 0.06], dirtAmount: 0.6,
    sand: [0.45, 0.37, 0.24], sandAmount: 0,
    rock: GREY_ROCK, rockSlope: 0.34,
    canopy: [0.05, 0.09, 0.03], canopyDensity: 0.12,
    bladeDensity: 0.9, bladeHeight: 0.85,
  },
  rainforest: {
    grass: [0.07, 0.15, 0.05], grassAmount: 0.8,
    dirt: [0.13, 0.08, 0.045], dirtAmount: 0.4,
    sand: [0.45, 0.37, 0.24], sandAmount: 0,
    rock: [0.2, 0.2, 0.17], rockSlope: 0.36,
    canopy: [0.04, 0.085, 0.03], canopyDensity: 0.95,
    bladeDensity: 0.6, bladeHeight: 0.55,
  },
  alpine: {
    grass: [0.13, 0.15, 0.07], grassAmount: 0.55,
    dirt: [0.2, 0.19, 0.17], dirtAmount: 0.45,
    sand: [0.45, 0.37, 0.24], sandAmount: 0,
    rock: COLD_ROCK, rockSlope: 0.28,
    canopy: [0.03, 0.06, 0.035], canopyDensity: 0.012,
    bladeDensity: 0.4, bladeHeight: 0.18,
  },
  coast: {
    grass: [0.15, 0.18, 0.075], grassAmount: 0.12,
    dirt: [0.2, 0.14, 0.085], dirtAmount: 0,
    // Wet near the waterline (shader).
    sand: [0.45, 0.37, 0.24], sandAmount: 1,
    rock: [0.25, 0.235, 0.22], rockSlope: 0.34,
    canopy: [0.055, 0.09, 0.035], canopyDensity: 0,
    bladeDensity: 0.12, bladeHeight: 0.35,
  },
  ocean: {
    grass: [0.15, 0.18, 0.075], grassAmount: 0,
    dirt: [0.16, 0.14, 0.1], dirtAmount: 0.25,
    sand: [0.3, 0.27, 0.2], sandAmount: 1,
    rock: [0.22, 0.21, 0.2], rockSlope: 0.34,
    canopy: [0.055, 0.09, 0.035], canopyDensity: 0,
    bladeDensity: 0, bladeHeight: 0.3,
  },
};

/** Snow on alpine ground: fades in as the altitude temperature drops across this range (°C). */
export const SNOW = { t: [-3, 1] } as const;

/** Mesa rock and soil bands: colours cycled by height (m per band) with a little wobble. */
export const MESA_BANDS = {
  colors: [
    [0.5, 0.22, 0.11],
    [0.56, 0.42, 0.29],
    [0.36, 0.16, 0.1],
    [0.64, 0.36, 0.19],
  ] as readonly Rgb[],
  spacing: 2.6,
} as const;

/**
 * Fog per biome: a tint on the haze near the horizon (sky and fog alike)
 * and a scale on the fog density. Blended by the biome weights under the
 * camera and eased over about 2 s (sky/biomeAtmosphere.ts).
 */
export interface BiomeAtmosphere {
  fogTint: Rgb;
  fogDensity: number;
}

export const BIOME_ATMOSPHERE: Record<BiomeName, BiomeAtmosphere> = {
  grassland: { fogTint: [1, 1, 1], fogDensity: 1 },
  deciduous: { fogTint: [0.97, 1, 0.95], fogDensity: 1.15 },
  taiga: { fogTint: [0.92, 0.97, 1.04], fogDensity: 1.35 },
  tundra: { fogTint: [0.97, 0.99, 1.04], fogDensity: 1.2 },
  // Dusty, warm and clear.
  desert: { fogTint: [1.12, 1.01, 0.84], fogDensity: 0.75 },
  mesa: { fogTint: [1.14, 0.98, 0.82], fogDensity: 0.85 },
  // Humid: thick, greyish-green haze.
  marsh: { fogTint: [0.93, 1, 0.88], fogDensity: 2.4 },
  rainforest: { fogTint: [0.94, 1.02, 0.95], fogDensity: 1.9 },
  alpine: { fogTint: [1, 1, 1.02], fogDensity: 0.7 },
  coast: { fogTint: [0.98, 1, 1.03], fogDensity: 1.15 },
  ocean: { fogTint: [0.98, 1, 1.03], fogDensity: 1.1 },
};

function f(v: number): string {
  return Number.isInteger(v) ? `${v}.0` : `${v}`;
}

function vec(v: readonly number[]): string {
  return `vec${v.length}(${v.map((x) => f(Number(x.toPrecision(5)))).join(', ')})`;
}

/** GLSL name of the channel holding region biome k: `rA.x` .. `rB.w`. */
function regionChannel(k: number): string {
  return `${k < 4 ? 'rA' : 'rB'}.${'xyzw'[k & 3]}`;
}

/**
 * One material parameter (a vec4 per biome) as the 3 matrices the shader
 * blends with: region biomes 0-3, 4-7, then the overlays (alpine, coast,
 * ocean). Matrix columns are biomes, so `M * weights` is the blend.
 */
function paramMatrices(name: string, param: (m: BiomeMaterial) => readonly number[]): string {
  const cols = (from: number, to: number): string => BIOMES.slice(from, to).map((b) => vec(param(BIOME_MATERIALS[b]))).join(',\n  ');
  return `const mat4 ${name}_A = mat4(\n  ${cols(0, 4)});
const mat4 ${name}_B = mat4(\n  ${cols(4, 8)});
const mat3x4 ${name}_O = mat3x4(\n  ${cols(8, 11)});
`;
}

const premultiplied = (c: Rgb, a: number): number[] => [c[0] * a, c[1] * a, c[2] * a, a];

/**
 * GLSL twin of `composeBiomeWeights` plus the material table. Defines
 *   void biomeWeights(vec4 rA, vec4 rB, float t0, float h, float slope, out vec4 wA, out vec4 wB, out vec3 wO)
 * with rA/rB the region weights (biomes 0-3, 4-7) and wO = (alpine, coast,
 * ocean), BiomeParams biomeParams(wA, wB, wO, wOg) to blend the
 * material parameters, and grassParams() for the grass blades. Parameters (premultiplied by their amount where noted):
 *   GRASS, DIRT, SAND  (rgb × amount, amount)
 *   ROCK               (rgb, rockSlope)
 *   CANOPY             (rgb × density, density)
 *   BLADES             (density × height, density, 0, 0)
 * and a fallback colour per layer (*_DEFAULT) for where no biome uses it.
 */
export function biomeGlsl(): string {
  const o = OVERLAYS;
  if (BIOMES[BIOME_ALPINE + 1] !== 'coast' || BIOME_OCEAN !== BIOME_COUNT - 1 || BIOME_ALPINE !== REGION_BIOME_COUNT) {
    throw new Error('biomeGlsl: overlay order changed');
  }
  const bands = MESA_BANDS.colors.map((c, k) => `const vec3 MESA_BAND_${k} = ${vec(c)};`).join('\n');
  return `
const float LAPSE_RATE = ${f(o.lapseRate)};
float temperatureAt(float t0, float h) { return t0 - LAPSE_RATE * max(h, 0.0); }
void biomeWeights(vec4 rA, vec4 rB, float t0, float h, float slope, out vec4 wA, out vec4 wB, out vec3 wO) {
  float marsh = ${regionChannel(BIOME_MARSH)};
  float ocean = (1.0 - smoothstep(${f(o.oceanH[0])}, ${f(o.oceanH[1])}, h)) * (1.0 - marsh * smoothstep(${f(o.marshPoolH[0])}, ${f(o.marshPoolH[1])}, h));
  float top = ${f(o.coastTopGentle)} + ${f(o.coastTopSteep - o.coastTopGentle)} * smoothstep(${f(o.coastSlope[0])}, ${f(o.coastSlope[1])}, slope);
  float coast = (1.0 - ocean) * (1.0 - smoothstep(top - ${f(o.coastFade)}, top, h)) * (1.0 - marsh);
  float land = 1.0 - ocean - coast;
  float t = temperatureAt(t0, h);
  float alpine = (1.0 - smoothstep(${f(o.alpineT[0])}, ${f(o.alpineT[1])}, t)) * smoothstep(${f(o.alpineH[0])}, ${f(o.alpineH[1])}, h);
  float rest = land * (1.0 - alpine);
  wA = rest * rA;
  wB = rest * rB;
  wO = vec3(land * alpine, coast, ocean);
}
${paramMatrices('GRASS', (m) => premultiplied(m.grass, m.grassAmount))}
${paramMatrices('DIRT', (m) => premultiplied(m.dirt, m.dirtAmount))}
${paramMatrices('SAND', (m) => premultiplied(m.sand, m.sandAmount))}
${paramMatrices('ROCK', (m) => [...m.rock, m.rockSlope])}
${paramMatrices('CANOPY', (m) => premultiplied(m.canopy, m.canopyDensity))}
${paramMatrices('BLADES', (m) => [m.bladeDensity * m.bladeHeight, m.bladeDensity, 0, 0])}
// A layer's colour from its premultiplied blend (rgb x amount, amount);
// where no biome uses the layer, the fallback colour.
vec3 layerColor(vec4 p, vec3 fallback) {
  return (p.rgb + fallback * 0.02) / (p.a + 0.02);
}
// Grass blades: the grass layer (as in biomeParams) and the blade
// parameters (density x height, density) for the ground weights.
void grassParams(vec4 wA, vec4 wB, vec3 wOg, out vec4 grass, out vec4 blades) {
  grass = GRASS_A * wA + GRASS_B * wB + GRASS_O * wOg;
  blades = BLADES_A * wA + BLADES_B * wB + BLADES_O * wOg;
}
struct BiomeParams { vec4 grass; vec4 dirt; vec4 sand; vec4 rock; vec4 canopy; };
// Blends every material parameter. The ground layers use wOg (the overlays
// with snow-covered alpine ground removed); rock and canopy use wO. Groups
// with no weight are skipped: most pixels lie in one temperature class and
// away from the overlays, so whole warps skip them together.
BiomeParams biomeParams(vec4 wA, vec4 wB, vec3 wO, vec3 wOg) {
  BiomeParams p = BiomeParams(vec4(0.0), vec4(0.0), vec4(0.0), vec4(0.0), vec4(0.0));
  if (any(greaterThan(wA, vec4(0.0)))) {
    p.grass = GRASS_A * wA;
    p.dirt = DIRT_A * wA;
    p.sand = SAND_A * wA;
    p.rock = ROCK_A * wA;
    p.canopy = CANOPY_A * wA;
  }
  if (any(greaterThan(wB, vec4(0.0)))) {
    p.grass += GRASS_B * wB;
    p.dirt += DIRT_B * wB;
    p.sand += SAND_B * wB;
    p.rock += ROCK_B * wB;
    p.canopy += CANOPY_B * wB;
  }
  if (any(greaterThan(wO, vec3(0.0)))) {
    p.grass += GRASS_O * wOg;
    p.dirt += DIRT_O * wOg;
    p.sand += SAND_O * wOg;
    p.rock += ROCK_O * wO;
    p.canopy += CANOPY_O * wO;
  }
  return p;
}
const vec3 GRASS_DEFAULT = ${vec(BIOME_MATERIALS.grassland.grass)};
const vec3 DIRT_DEFAULT = ${vec(BIOME_MATERIALS.grassland.dirt)};
const vec3 SAND_DEFAULT = ${vec(BIOME_MATERIALS.coast.sand)};
const vec3 CANOPY_DEFAULT = ${vec(BIOME_MATERIALS.grassland.canopy)};
const vec2 SNOW_T = ${vec(SNOW.t)};
const float MESA_BAND_SPACING = ${f(MESA_BANDS.spacing)};
${bands}
`;
}
