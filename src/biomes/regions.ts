/**
 * Biome regions: jittered Voronoi cells about 300 m across, looked up
 * through a ±85 m domain warp so borders are organic. Each cell's biome
 * comes from a Whittaker-style table, using the temperature and moisture at
 * the cell's site plus the site's base height.
 *
 * Hot biomes must never touch cold ones. This holds by construction:
 *   - Temperature classes (cold / temperate / hot) are each >= 8 °C wide.
 *   - The temperature field changes by at most TEMPERATURE.gradient per
 *     meter, and the sites of two cells in one 3x3 block are at most
 *     MAX_NEIGHBOUR_DISTANCE apart, so neighbouring sites differ by < 3 °C.
 *     A cold cell and a hot cell are therefore always separated by
 *     temperate cells.
 *   - Two cells that both have weight at a sample have sites at most
 *     MAX_BLEND_PAIR_DISTANCE apart (each is within dmin + R of the warped
 *     point), so their temperatures differ by less than the temperate
 *     class is wide: no sample has weight in both a hot and a cold biome.
 *
 * Pure module (no three): runs in workers and in Node tests. Everything is a
 * function of (seed, world position); the per-cell cache only memoises.
 */
import { deriveSeed, hash3, toUnit } from '../core/rng.ts';
import { Simplex2 } from '../noise/simplex.ts';
import { fbm } from '../noise/fbm.ts';
import { islandTemperatureGradient } from '../terrain/island.ts';
import {
  BIOME_DECIDUOUS,
  BIOME_DESERT,
  BIOME_GRASSLAND,
  BIOME_MARSH,
  BIOME_MESA,
  BIOME_RAINFOREST,
  BIOME_TAIGA,
  BIOME_TUNDRA,
  REGION_BIOME_COUNT,
  composeBiomeWeights,
} from './biomes.ts';

// ---------------------------------------------------------------------------
// Temperature
// ---------------------------------------------------------------------------

/**
 * Sea-level temperature: T = mid + clamp(g · (dCool − dWarm) / 2, ±K), where
 * dWarm / dCool are the distances to the nearest warm / cool *climate pole*.
 * Poles sit on a jittered, seeded-rotation lattice in a checkerboard of warm
 * and cool, so hot and cold areas alternate at a steady pace. A distance to
 * the nearest point of a set is 1-Lipschitz, so T is g-Lipschitz everywhere;
 * unlike fBm, whose steepest spots are about twice its typical slope, this
 * field changes at close to its limit almost everywhere.
 *
 * The world origin (where spawn is searched from) sits midway between an
 * unjittered warm and cool pole, so every seed starts in temperate land with
 * hot and cold regions within reach.
 */
export const TEMPERATURE = {
  /** Pole lattice spacing, m. */
  poleSpacing: 8700,
  /** Pole jitter, as a fraction of the spacing (each axis, ±). */
  poleJitter: 0.3,
  /** °C at a point equally far from a warm and a cool pole. */
  mid: 11,
  /** Gradient limit g, °C per meter. */
  gradient: 4.2 / 1000,
  /** Clamp K, °C either side of `mid`. */
  clamp: 14,
} as const;

/** Temperature classes for the table, °C (sea level). Each must be >= 8 °C wide. */
export const TEMPERATURE_CLASSES = {
  min: TEMPERATURE.mid - TEMPERATURE.clamp,
  coldBelow: 6.5,
  hotFrom: 15.5,
  max: TEMPERATURE.mid + TEMPERATURE.clamp,
} as const;

export const CLASS_COLD = 0;
export const CLASS_TEMPERATE = 1;
export const CLASS_HOT = 2;

export function temperatureClass(t: number): number {
  return t < TEMPERATURE_CLASSES.coldBelow ? CLASS_COLD : t >= TEMPERATURE_CLASSES.hotFrom ? CLASS_HOT : CLASS_TEMPERATE;
}

export class TemperatureField {
  private readonly seed: number;
  private readonly cos: number;
  private readonly sin: number;
  private readonly flip: number;
  /** Island mode: °C per meter along (cos, sin); 0 uses the climate poles. */
  readonly islandGradient: number;

  /** `islandSize` > 0 replaces the poles with a straight gradient across the island (see island.ts). */
  constructor(seed: number, islandSize = 0) {
    this.seed = deriveSeed(seed, 40);
    // A seeded rotation without trig functions (whose last bits may differ
    // between engines): with t = tan(angle / 2) in [-1, 1], cos and sin are
    // rational in t, and a seeded sign covers the other half-turn.
    const t = 2 * toUnit(hash3(this.seed, 1, 0, 0)) - 1;
    const side = hash3(this.seed, 2, 0, 0) & 1 ? -1 : 1;
    this.cos = (side * (1 - t * t)) / (1 + t * t);
    this.sin = (side * 2 * t) / (1 + t * t);
    this.flip = hash3(this.seed, 3, 0, 0) & 1;
    this.islandGradient = islandSize > 0 ? islandTemperatureGradient(islandSize) : 0;
  }

  /** Sea-level temperature, °C. */
  at(x: number, z: number): number {
    if (this.islandGradient > 0) {
      const K = TEMPERATURE.clamp;
      let t = this.islandGradient * (this.cos * x + this.sin * z);
      t = t < -K ? -K : t > K ? K : t;
      return TEMPERATURE.mid + t;
    }
    const S = TEMPERATURE.poleSpacing;
    const J = TEMPERATURE.poleJitter;
    // Lattice coordinates; the origin maps to (1, 0.5), the midpoint between poles (0, 0) and (1, 0).
    const u = (this.cos * x + this.sin * z) / S + 1;
    const v = (this.cos * z - this.sin * x) / S + 0.5;
    const pi = Math.floor(u);
    const pj = Math.floor(v);
    let warm2 = Infinity;
    let cool2 = Infinity;
    // 5x5 poles: with jitter <= 0.3 the nearest warm and nearest cool pole are always inside.
    for (let dj = -2; dj <= 2; dj++) {
      for (let di = -2; di <= 2; di++) {
        const i = pi + di;
        const j = pj + dj;
        const anchor = j === 0 && (i === 0 || i === 1);
        const jx = anchor ? 0 : J * (2 * toUnit(hash3(this.seed, i, j, 11)) - 1);
        const jz = anchor ? 0 : J * (2 * toUnit(hash3(this.seed, i, j, 12)) - 1);
        const ex = i + 0.5 + jx - u;
        const ez = j + 0.5 + jz - v;
        const d2 = ex * ex + ez * ez;
        if (((i + j + this.flip) & 1) === 0) {
          if (d2 < warm2) warm2 = d2;
        } else if (d2 < cool2) cool2 = d2;
      }
    }
    const delta = ((Math.sqrt(cool2) - Math.sqrt(warm2)) * S) / 2;
    const K = TEMPERATURE.clamp;
    let t = TEMPERATURE.gradient * delta;
    t = t < -K ? -K : t > K ? K : t;
    return TEMPERATURE.mid + t;
  }
}

// ---------------------------------------------------------------------------
// Region cells
// ---------------------------------------------------------------------------

export const REGIONS = {
  /** Voronoi cell lattice spacing, m. */
  cellSize: 300,
  /**
   * Site jitter, as a fraction of a cell (each axis, ±). At <= 0.3 every
   * cell within dmin + R of a point is in its 5x5 block for R up to about
   * 1.1 cells (see `blendAt`).
   */
  jitter: 0.28,
  /** Domain-warp amplitude (m) and wavelength (m); 2 octaves. */
  warpAmplitude: 85,
  warpWavelength: 530,
  /** Blend distance R, m: weight ∝ max(0, 1 − (d − dmin) / R). */
  blend: 90,
  /** Wider blend for terrain shape modifiers that change heights a lot (see `shapeWeightsAt`). */
  shapeBlend: 160,
  /**
   * Site moisture: the regional moisture field (~10 km) mixed with a finer
   * field (wavelength in m) and a per-cell offset (±), so biomes within one
   * climate zone form patches of a few km instead of tens.
   */
  moistureRegional: 0.4,
  moistureWavelength: 1330,
  moistureFineAmp: 0.75,
  moistureJitter: 0.08,
} as const;

/** Largest distance between the sites of two cells in one 3x3 block (diagonal neighbours). */
export const MAX_NEIGHBOUR_DISTANCE = Math.SQRT2 * (1 + 2 * REGIONS.jitter) * REGIONS.cellSize;

/** Largest distance between the sites of two cells that both have weight at one sample. */
export const MAX_BLEND_PAIR_DISTANCE = 2 * (Math.SQRT2 * (0.5 + REGIONS.jitter) * REGIONS.cellSize + REGIONS.blend);

/**
 * The Whittaker-style table's thresholds (moisture 0..1, base height in m).
 * Within a temperature class, boundaries may tilt with temperature (a
 * moisture threshold that moves per °C); only the class edges matter for
 * the hot/cold rule.
 */
export const TABLE = {
  /** Cold: tundra below this moisture at the class's warm edge, rising by `tundraTilt` per °C colder; else taiga. */
  tundraM: 0.42,
  tundraTilt: 0.05,
  /** Temperate: deciduous forest from this moisture at the class's middle, falling by `forestTilt` per °C warmer; else grassland. */
  forestM: 0.52,
  forestTilt: 0.05,
  /** Temperate marsh: wet lowland. */
  marshM: 0.58,
  marshH: [0.5, 12],
  /** Hot: rainforest from this moisture; drier sites are mesa if high, desert if low. */
  rainforestM: 0.58,
  mesaH: 70,
} as const;

const TEMPERATE_MID = (TEMPERATURE_CLASSES.coldBelow + TEMPERATURE_CLASSES.hotFrom) / 2;

/** Classifies a cell from its site's sea-level temperature, moisture and base height. */
export function classifyCell(t: number, m: number, h: number): number {
  const c = temperatureClass(t);
  const tb = TABLE;
  if (c === CLASS_COLD) {
    const tundraM = tb.tundraM + tb.tundraTilt * (TEMPERATURE_CLASSES.coldBelow - t);
    return m < tundraM ? BIOME_TUNDRA : BIOME_TAIGA;
  }
  if (c === CLASS_HOT) {
    if (m >= tb.rainforestM) return BIOME_RAINFOREST;
    return h >= tb.mesaH ? BIOME_MESA : BIOME_DESERT;
  }
  if (m >= tb.marshM && h >= tb.marshH[0] && h <= tb.marshH[1]) return BIOME_MARSH;
  return m >= tb.forestM - tb.forestTilt * (t - TEMPERATE_MID) ? BIOME_DECIDUOUS : BIOME_GRASSLAND;
}

/** What a region map needs from the terrain at a cell's site. */
export interface SiteSource {
  /** Base height (before erosion and before any biome shape modifier). */
  heightAt(x: number, z: number): number;
  climateAt(x: number, z: number): { moisture: number };
}

export interface RegionCell {
  i: number;
  j: number;
  /** Site position, m. */
  x: number;
  z: number;
  biome: number;
  temp: number;
  moisture: number;
  height: number;
}

/** Packs a cell index into a safe integer key (|i|, |j| < 2^20, about ±1.9 million km). */
function cellKey(i: number, j: number): number {
  return (i + 1048576) * 2097152 + (j + 1048576);
}

const CACHE_LIMIT = 65536;

export class BiomeRegions {
  readonly seed: number;
  readonly temperature: TemperatureField;
  private readonly source: SiteSource;
  private readonly siteSeed: number;
  private readonly warpX: Simplex2;
  private readonly warpZ: Simplex2;
  private readonly moistureFine: Simplex2;
  private readonly cells = new Map<number, number>();
  private readonly region = new Float64Array(REGION_BIOME_COUNT);
  private readonly cellDist = new Float64Array(25);
  private qx = 0;
  private qz = 0;

  constructor(seed: number, source: SiteSource, opts: { island?: number } = {}) {
    this.seed = seed;
    this.source = source;
    this.temperature = new TemperatureField(seed, opts.island ?? 0);
    this.siteSeed = deriveSeed(seed, 41);
    this.warpX = new Simplex2(deriveSeed(seed, 42));
    this.warpZ = new Simplex2(deriveSeed(seed, 43));
    this.moistureFine = new Simplex2(deriveSeed(seed, 44));
  }

  /** Site of cell (i, j), x in meters. */
  siteX(i: number, j: number): number {
    return (i + 0.5 + REGIONS.jitter * (2 * toUnit(hash3(this.siteSeed, i, j, 1)) - 1)) * REGIONS.cellSize;
  }

  /** Site of cell (i, j), z in meters. */
  siteZ(i: number, j: number): number {
    return (j + 0.5 + REGIONS.jitter * (2 * toUnit(hash3(this.siteSeed, i, j, 2)) - 1)) * REGIONS.cellSize;
  }

  /** Full description of a cell (allocates; for tests and tools). */
  cell(i: number, j: number): RegionCell {
    const x = this.siteX(i, j);
    const z = this.siteZ(i, j);
    const temp = this.temperature.at(x, z);
    const moisture = this.siteMoisture(i, j, x, z);
    const height = this.source.heightAt(x, z);
    return { i, j, x, z, biome: classifyCell(temp, moisture, height), temp, moisture, height };
  }

  /** Moisture 0..1 at the site (x, z) of cell (i, j); see REGIONS.moisture*. */
  private siteMoisture(i: number, j: number, x: number, z: number): number {
    const R = REGIONS;
    const L = R.moistureWavelength;
    const fine = 0.5 + R.moistureFineAmp * fbm(this.moistureFine, x / L, z / L, 2);
    const jitter = R.moistureJitter * (2 * toUnit(hash3(this.siteSeed, i, j, 3)) - 1);
    const m = R.moistureRegional * this.source.climateAt(x, z).moisture + (1 - R.moistureRegional) * fine + jitter;
    return m < 0 ? 0 : m > 1 ? 1 : m;
  }

  /** Biome of cell (i, j), memoised. */
  cellBiomeOf(i: number, j: number): number {
    const key = cellKey(i, j);
    const hit = this.cells.get(key);
    if (hit !== undefined) return hit;
    if (this.cells.size >= CACHE_LIMIT) this.cells.clear();
    const b = this.cell(i, j).biome;
    this.cells.set(key, b);
    return b;
  }

  /**
   * Region biome weights (REGION_BIOME_COUNT, >= 0, sum 1) at a world
   * position. Each of the 5x5 cells around the warped position gets
   * max(0, 1 − (d − dmin) / R), summed per biome and normalised.
   */
  regionWeightsAt(x: number, z: number, out: Float64Array): Float64Array {
    this.warp(x, z);
    return this.blendAt(this.qx, this.qz, REGIONS.blend, 2, out);
  }

  /**
   * Shape weights: the same map blended over REGIONS.shapeBlend (5x5 cells),
   * for terrain modifiers whose heights differ a lot between biomes, so their
   * borders ramp instead of stepping.
   */
  shapeWeightsAt(x: number, z: number, out: Float64Array): Float64Array {
    this.warp(x, z);
    return this.blendAt(this.qx, this.qz, REGIONS.shapeBlend, 2, out);
  }

  /** Both of the above with one warp evaluation. */
  regionAndShapeWeightsAt(x: number, z: number, region: Float64Array, shape: Float64Array): void {
    this.warp(x, z);
    this.blendAt(this.qx, this.qz, REGIONS.blend, 2, region);
    this.blendAt(this.qx, this.qz, REGIONS.shapeBlend, 2, shape);
  }

  private warp(x: number, z: number): void {
    const A = REGIONS.warpAmplitude;
    const L = REGIONS.warpWavelength;
    this.qx = x + A * fbm(this.warpX, x / L, z / L, 2);
    this.qz = z + A * fbm(this.warpZ, x / L, z / L, 2);
  }

  /**
   * Weights at warped position (qx, qz) over the (2n+1)^2 cells around it,
   * with blend distance R. Exact while every cell within dmin + R is in the
   * block. The nearest site is at most √2 (0.5 + jitter) = 1.10 cells away,
   * and a site n + 1 cells away is at least n + 0.22 cells away, so this
   * holds for R <= (n − 0.88) cells: 0.12 cells for n = 1, 1.12 for n = 2.
   */
  private blendAt(qx: number, qz: number, R: number, n: number, out: Float64Array): Float64Array {
    const C = REGIONS.cellSize;
    const ci = Math.floor(qx / C);
    const cj = Math.floor(qz / C);
    const dist = this.cellDist;
    let dmin = Infinity;
    let k = 0;
    for (let dj = -n; dj <= n; dj++) {
      for (let di = -n; di <= n; di++, k++) {
        const ex = this.siteX(ci + di, cj + dj) - qx;
        const ez = this.siteZ(ci + di, cj + dj) - qz;
        const d = Math.sqrt(ex * ex + ez * ez);
        dist[k] = d;
        if (d < dmin) dmin = d;
      }
    }
    out.fill(0, 0, REGION_BIOME_COUNT);
    const invR = 1 / R;
    let sum = 0;
    k = 0;
    for (let dj = -n; dj <= n; dj++) {
      for (let di = -n; di <= n; di++, k++) {
        const a = 1 - (dist[k] - dmin) * invR;
        if (a <= 0) continue;
        out[this.cellBiomeOf(ci + di, cj + dj)] += a;
        sum += a;
      }
    }
    const inv = 1 / sum;
    for (let b = 0; b < REGION_BIOME_COUNT; b++) out[b] *= inv;
    return out;
  }

  /**
   * Full biome weights (BIOME_COUNT, sum 1) at a world position, given the
   * terrain height and slope there (1 − normal.y). The main thread passes
   * the loaded chunk height; tools can pass the analytic one.
   */
  biomeWeightsAt(x: number, z: number, h: number, slope: number, out: Float64Array): Float64Array {
    this.regionWeightsAt(x, z, this.region);
    return composeBiomeWeights(this.region, this.temperature.at(x, z), h, slope, out);
  }
}
