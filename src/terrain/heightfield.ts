import { CELL_SIZE } from '../config.ts';
import { deriveSeed, hash3, toUnit } from '../core/rng.ts';
import { Simplex2 } from '../noise/simplex.ts';
import { clamp, dampedFbm, fbm, lerp, ridged, smoothstep } from '../noise/fbm.ts';
import { BiomeRegions } from '../biomes/regions.ts';
import { IslandMask, normalizeIslandSize } from './island.ts';
import {
  BIOME_DESERT,
  BIOME_GRASSLAND,
  BIOME_MARSH,
  BIOME_MESA,
  BIOME_TUNDRA,
  OVERLAYS,
  REGION_BIOME_COUNT,
  temperatureAt,
} from '../biomes/biomes.ts';

/**
 * The world's large-scale shape, before erosion.
 *
 * Low-frequency fields (continents, domain warp, mountain belts, climate)
 * are evaluated on a coarse world-aligned grid every COARSE cells (16 m) and
 * bilinearly interpolated; they are smooth at that scale and this saves most
 * of the noise cost. High-frequency layers (hills, ridges, detail) are
 * evaluated per sample. Everything is a pure function of world coordinates,
 * so any chunk computes identical values for a shared sample.
 *
 * Two heights exist at every point:
 *   base   the shape without biome modifiers. Biome region cells are
 *          classified from the base height at their site, so it must never
 *          depend on the biomes (that would be circular).
 *   final  base plus the biome shape modifiers (SHAPE), blended by the
 *          region weights, which are a coarse field like the others.
 */

/** Coarse grid spacing, in cells. */
export const COARSE = 8;
const COARSE_SIZE = COARSE * CELL_SIZE;

/** Indices of the per-node coarse fields. */
const F_CONTINENT = 0;
const F_WARP_X = 1;
const F_WARP_Z = 2;
const F_MOUNTAIN = 3;
/** Sea-level temperature (°C) from the region map's temperature field. */
const F_TEMP = 4;
const F_MOIST = 5;
const F_FOREST = 6;
const F_VARIATION = 7;
const F_PEAK = 8;
/** Island mode: scale on hills, mountains and detail near the coast (1 inland and in the infinite world). */
const F_RELIEF = 9;
/** Fields up to here are the base fields; the rest feed the biome modifiers. */
const BASE_FIELD_COUNT = 10;
/**
 * Weights of the biomes that change the shape: grassland and tundra from the
 * wide shape blend (they damp relief, which moves heights a lot), the rest
 * from the region weights.
 */
const F_W_GRASSLAND = 10;
const F_W_TUNDRA = 11;
const F_W_DESERT = 12;
const F_W_MESA = 13;
const F_W_MARSH = 14;
/** Mesa from the wide shape blend: its lift and relief damping ramp over that width. */
const F_WS_MESA = 15;
const FIELD_COUNT = 16;

/** Mean of ridged(·, 8 octaves) and of its square, measured over many samples; used to damp relief around its mean. */
const RIDGE_MEAN = 0.262;
const RIDGE_MEAN_SQ = 0.111;

/**
 * Biome shape modifiers. Hill and detail factors scale those layers (both
 * have a mean near 0, so the average height is kept and borders stay low).
 * Heights in meters, wavelengths in meters.
 */
export const SHAPE = {
  grassland: { hills: 0.55, detail: 0.6 },
  /** Mountains are damped around their mean height (see RIDGE_MEAN), so tundra keeps its elevation. */
  tundra: { hills: 0.3, mountains: 0.35, detail: 0.45 },
  /** Extra sharp ridged octaves where the alpine overlay applies (from the base height). */
  alpine: { amplitude: 55, wavelength: 900, octaves: 5 },
  /** Transverse dunes across a seeded wind; amplitude varies between dune fields and flats. */
  desert: {
    wavelength: 72,
    /** Fraction of a dune wavelength taken by the gentle windward slope (the rest is the slip face). */
    windward: 0.72,
    amplitude: [3, 9],
    fieldWavelength: 800,
    crestWarp: 22,
    crestWarpWavelength: 260,
  },
  /**
   * The underlying relief is damped (hills, mountains, detail factors) and
   * plateaus are lifted by `lift` with steep edges, both by the wide shape
   * weight; then the result is terraced in steps by the region weight.
   */
  mesa: {
    hills: 0.2,
    mountains: 0.2,
    detail: 0.2,
    lift: 55,
    plateauWavelength: 950,
    /** Plateau noise range over which the lift rises (sharper = steeper edges). */
    edge: [0.02, 0.12],
    step: 20,
    /** Fraction of each step's height range taken by the riser. */
    riser: 0.15,
    /** How much of the original slope stays on the treads. */
    tilt: 0.01,
  },
  /** Flattened to `level` with shallow undulation and pools dipping below sea level. */
  marsh: {
    level: 0.5,
    undulation: 0.25,
    undulationWavelength: 70,
    poolDepth: 1.35,
    poolWavelength: 240,
    pool: [0.34, 0.54],
    /** Base heights below this range stay sea floor. */
    keepBelow: [-14, -8],
  },
} as const;

/** Temperature range encoded into 8 bits (°C). */
export const TEMP_MIN = -25;
export const TEMP_MAX = 40;

export interface ClimateSample {
  /** Sea-level temperature, °C (altitude lapse is applied later). */
  temp: number;
  /** 0 (arid) .. 1 (wet). */
  moisture: number;
  /** Large-scale forest clumping, 0..1. */
  forest: number;
  /** Macro colour variation, 0..1. */
  variation: number;
}

export interface ShapeOptions {
  /** Island size in m (see island.ts); 0 or absent is the infinite world. */
  island?: number;
}

export class TerrainShape {
  readonly seed: number;
  /** Island size in m, 0 for the infinite world. */
  readonly islandSize: number;
  /** The island's coastline mask, or null in the infinite world. */
  readonly island: IslandMask | null;
  private readonly continent: Simplex2;
  private readonly warpX: Simplex2;
  private readonly warpZ: Simplex2;
  private readonly fineWarpX: Simplex2;
  private readonly fineWarpZ: Simplex2;
  private readonly mountainMask: Simplex2;
  private readonly hills: Simplex2;
  private readonly ridges: Simplex2;
  private readonly detail: Simplex2;
  private readonly moisture: Simplex2;
  private readonly forest: Simplex2;
  private readonly variation: Simplex2;
  private readonly peaks: Simplex2;
  private readonly alpineRidges: Simplex2;
  private readonly duneWarp: Simplex2;
  private readonly duneField: Simplex2;
  private readonly mesaPlateaus: Simplex2;
  private readonly marshGround: Simplex2;
  private readonly marshPools: Simplex2;
  /** Dune crests run along (windX, windZ)'s normal; a seeded unit vector. */
  private readonly windX: number;
  private readonly windZ: number;

  /** The biome region map, classified from this shape's base height. */
  readonly regions: BiomeRegions;

  private coarse = new Float64Array(0);
  private readonly node = new Float64Array(FIELD_COUNT);
  private readonly lerped = new Float64Array(FIELD_COUNT);
  private readonly baseLerped = new Float64Array(FIELD_COUNT);
  private readonly nodeFields = new Float64Array(FIELD_COUNT);
  private readonly regionScratch = new Float64Array(REGION_BIOME_COUNT);
  private readonly shapeScratch = new Float64Array(REGION_BIOME_COUNT);

  constructor(seed: number, opts: ShapeOptions = {}) {
    this.seed = seed;
    this.islandSize = normalizeIslandSize(opts.island ?? 0);
    this.island = this.islandSize > 0 ? new IslandMask(seed, this.islandSize) : null;
    const s = (salt: number): Simplex2 => new Simplex2(deriveSeed(seed, salt));
    this.continent = s(1);
    this.warpX = s(2);
    this.warpZ = s(3);
    this.fineWarpX = s(4);
    this.fineWarpZ = s(5);
    this.mountainMask = s(6);
    this.hills = s(7);
    this.ridges = s(8);
    this.detail = s(9);
    this.moisture = s(11);
    this.forest = s(12);
    this.variation = s(13);
    this.peaks = s(14);
    this.alpineRidges = s(15);
    this.duneWarp = s(16);
    this.duneField = s(17);
    this.mesaPlateaus = s(18);
    this.marshGround = s(19);
    this.marshPools = s(20);
    // A seeded direction without trig (see TemperatureField): t = tan(angle / 2).
    const ws = deriveSeed(seed, 21);
    const t = 2 * toUnit(hash3(ws, 1, 0, 0)) - 1;
    const side = hash3(ws, 2, 0, 0) & 1 ? -1 : 1;
    this.windX = (side * (1 - t * t)) / (1 + t * t);
    this.windZ = (side * 2 * t) / (1 + t * t);
    this.regions = new BiomeRegions(
      seed,
      {
        heightAt: (x, z) => this.baseHeightAt(x, z),
        climateAt: (x, z) => this.climateAt(x, z),
      },
      { island: this.islandSize },
    );
  }

  /**
   * Evaluates the coarse fields at a world position into `out`: the base
   * fields always, the biome fields too when `biomes` is set.
   */
  private coarseFields(x: number, z: number, out: Float64Array, biomes: boolean): void {
    let c = fbm(this.continent, x / 11000, z / 11000, 5) * 1.25 + 0.12;
    let relief = 1;
    if (this.island) {
      const d = this.island.distanceAt(x, z);
      relief = this.island.relief(x, z, d);
      c = this.island.continent(c, d, relief);
    }
    out[F_CONTINENT] = c;
    out[F_RELIEF] = relief;
    out[F_WARP_X] = 360 * fbm(this.warpX, x / 3600, z / 3600, 3);
    out[F_WARP_Z] = 360 * fbm(this.warpZ, x / 3600, z / 3600, 3);
    const inland = smoothstep(0.0, 0.55, c);
    const belt = fbm(this.mountainMask, x / 9000, z / 9000, 3) + 0.22 * inland - 0.05;
    out[F_MOUNTAIN] = smoothstep(-0.2, 0.45, belt) * smoothstep(0.02, 0.2, c);
    out[F_TEMP] = this.regions.temperature.at(x, z);
    out[F_MOIST] = clamp(0.48 + 0.85 * fbm(this.moisture, x / 10000, z / 10000, 3) + 0.18 * (1 - inland), 0, 1);
    out[F_FOREST] = clamp(0.5 + 0.9 * fbm(this.forest, x / 900, z / 900, 3), 0, 1);
    out[F_VARIATION] = clamp(0.5 + 0.8 * fbm(this.variation, x / 380, z / 380, 2), 0, 1);
    // Crest height along mountain ranges: separate peaks and saddles.
    out[F_PEAK] = clamp(0.62 + 0.75 * fbm(this.peaks, x / 2400, z / 2400, 3), 0.15, 1.15);
    if (!biomes) {
      out.fill(0, BASE_FIELD_COUNT);
      return;
    }
    // May classify new cells, which reads base heights (base fields only, no recursion).
    const w = this.regionScratch;
    const ws = this.shapeScratch;
    this.regions.regionAndShapeWeightsAt(x, z, w, ws);
    out[F_W_GRASSLAND] = ws[BIOME_GRASSLAND];
    out[F_W_TUNDRA] = ws[BIOME_TUNDRA];
    out[F_W_DESERT] = w[BIOME_DESERT];
    out[F_W_MESA] = w[BIOME_MESA];
    out[F_W_MARSH] = w[BIOME_MARSH];
    out[F_WS_MESA] = ws[BIOME_MESA];
  }

  /**
   * Height from the per-sample layers, given interpolated coarse fields.
   * With `biomes` false this is the base height and the biome fields are
   * ignored.
   */
  private compose(x: number, z: number, f: Float64Array, biomes: boolean): number {
    const c = f[F_CONTINENT];
    const qx0 = x + f[F_WARP_X];
    const qz0 = z + f[F_WARP_Z];
    // Second, finer warp: bends ridges and valleys at the hill scale.
    const qx = qx0 + 32 * fbm(this.fineWarpX, qx0 / 620, qz0 / 620, 2);
    const qz = qz0 + 32 * fbm(this.fineWarpZ, qx0 / 620, qz0 / 620, 2);

    const landBlend = smoothstep(-0.06, 0.06, c);
    const shelf = smoothstep(-0.55, 0.0, c);
    const inland = smoothstep(0.0, 0.55, c);
    const oceanFloor = lerp(-175, -9, shelf);
    const plains = 3 + 50 * inland;
    let h = lerp(oceanFloor, plains, landBlend);

    // Multiplying by exactly 1 (the infinite world) changes nothing.
    const relief = f[F_RELIEF];
    const hillAmp = lerp(7, 95, inland) * (0.35 + 0.65 * landBlend) * relief;
    const hills = hillAmp * dampedFbm(this.hills, qx / 1250, qz / 1250, 6, 0.6);

    const m = f[F_MOUNTAIN];
    let mountains = 0;
    let mountainMean = 0;
    if (m > 1e-4) {
      const r = ridged(this.ridges, qx / 4200, qz / 4200, 8);
      // Foothills at the edge of a belt, full ranges only in its core.
      mountains = (m * (90 + 90 * r) + m * m * f[F_PEAK] * 1000 * r * r) * relief;
      if (biomes) mountainMean = (m * (90 + 90 * RIDGE_MEAN) + m * m * f[F_PEAK] * 1000 * RIDGE_MEAN_SQ) * relief;
    }

    const detail = (2.5 + 5 * m) * fbm(this.detail, qx0 / 190, qz0 / 190, 4) * relief;
    const base = h + hills + mountains + detail;
    if (!biomes) return coastFlatten(base);

    // Alpine is a height overlay; it takes its share before the region biomes.
    const S = SHAPE;
    const o = OVERLAYS;
    const t = temperatureAt(f[F_TEMP], base);
    const alpine = (1 - smoothstep(o.alpineT[0], o.alpineT[1], t)) * smoothstep(o.alpineH[0], o.alpineH[1], base);
    const rest = 1 - alpine;
    const wg = rest * f[F_W_GRASSLAND];
    const wt = rest * f[F_W_TUNDRA];
    const wd = rest * f[F_W_DESERT];
    const wm = rest * f[F_W_MESA];
    const hillK = 1 - (1 - S.grassland.hills) * wg - (1 - S.tundra.hills) * wt;
    const detailK = 1 - (1 - S.grassland.detail) * wg - (1 - S.tundra.detail) * wt;
    const mountainK = 1 - (1 - S.tundra.mountains) * wt;
    const plainsH = h;
    h += hillK * hills + mountainMean + mountainK * (mountains - mountainMean) + detailK * detail;

    if (alpine > 0) {
      const A = S.alpine;
      const r = ridged(this.alpineRidges, qx / A.wavelength, qz / A.wavelength, A.octaves);
      h += alpine * A.amplitude * r * r;
    }
    if (wd > 0) h += wd * this.dunes(x, z);
    const wmWide = rest * f[F_WS_MESA];
    if (wmWide > 0 || wm > 0) {
      // Damping and lift follow the wide weight, so they ramp instead of stepping at the border;
      // the terraces follow the region weight, and only move heights within one step.
      const M = S.mesa;
      const damped = plainsH + M.hills * hills + mountainMean + M.mountains * (mountains - mountainMean) + M.detail * detail;
      const L = M.plateauWavelength;
      const plateau = smoothstep(M.edge[0], M.edge[1], fbm(this.mesaPlateaus, x / L, z / L, 3));
      h = lerp(h, damped, wmWide) + wmWide * M.lift * plateau;
      if (wm > 0) h = lerp(h, terrace(h), wm);
    }
    h = coastFlatten(h);
    // Marsh comes after the coast flattening, which would lift its pools out of the water.
    const wmarsh = rest * f[F_W_MARSH] * smoothstep(S.marsh.keepBelow[0], S.marsh.keepBelow[1], h);
    if (wmarsh > 0) h = lerp(h, this.marsh(x, z), wmarsh);
    return h;
  }

  /** Desert dune height (mean near 0) at a world position. */
  private dunes(x: number, z: number): number {
    const D = SHAPE.desert;
    const along = this.windX * x + this.windZ * z;
    const across = this.windX * z - this.windZ * x;
    const W = D.crestWarpWavelength;
    const phase = (along + D.crestWarp * fbm(this.duneWarp, x / W, z / W, 2)) / D.wavelength;
    const u = phase - Math.floor(phase);
    // Gentle windward rise, then a steep slip face; sharp crest.
    const p = u < D.windward ? smoothstep(0, D.windward, u) : smoothstep(1, D.windward, u);
    const F = D.fieldWavelength;
    const field = smoothstep(-0.35, 0.35, fbm(this.duneField, x / F, z / F, 2));
    // Crests break up along their length.
    const segment = 0.55 + 0.45 * smoothstep(-0.4, 0.4, fbm(this.duneField, across / 190 + 31.7, along / 520 - 12.3, 2));
    const amp = D.amplitude[0] + (D.amplitude[1] - D.amplitude[0]) * field * segment;
    return amp * (p - 0.5);
  }

  /** Marsh ground: near-flat with pools below sea level. */
  private marsh(x: number, z: number): number {
    const M = SHAPE.marsh;
    const U = M.undulationWavelength;
    const P = M.poolWavelength;
    const ground = M.level + M.undulation * fbm(this.marshGround, x / U, z / U, 3);
    const pool = smoothstep(M.pool[0], M.pool[1], fbm(this.marshPools, x / P, z / P, 3));
    return ground - M.poolDepth * pool;
  }

  /**
   * Fills `out` (row-major, `w` x `h`) with heights for the cell rectangle
   * whose first sample is world cell (cellX0, cellZ0).
   */
  fillHeights(cellX0: number, cellZ0: number, w: number, h: number, out: Float32Array): void {
    const g = this.prepareCoarse(cellX0, cellZ0, w, h, true);
    const f = this.lerped;
    for (let j = 0; j < h; j++) {
      const cz = cellZ0 + j;
      for (let i = 0; i < w; i++) {
        const cx = cellX0 + i;
        this.interpolate(g, cx, cz, f);
        out[j * w + i] = this.compose(cx * CELL_SIZE, cz * CELL_SIZE, f, true);
      }
    }
  }

  /** Writes per-sample climate for a cell rectangle (RGBA8, 4 bytes per sample). */
  fillClimate(cellX0: number, cellZ0: number, w: number, h: number, out: Uint8Array): void {
    const g = this.prepareCoarse(cellX0, cellZ0, w, h, false);
    const f = this.lerped;
    const tRange = TEMP_MAX - TEMP_MIN;
    for (let j = 0; j < h; j++) {
      for (let i = 0; i < w; i++) {
        this.interpolate(g, cellX0 + i, cellZ0 + j, f);
        const o = (j * w + i) * 4;
        out[o] = Math.round(clamp((f[F_TEMP] - TEMP_MIN) / tRange, 0, 1) * 255);
        out[o + 1] = Math.round(f[F_MOIST] * 255);
        out[o + 2] = Math.round(f[F_FOREST] * 255);
        out[o + 3] = Math.round(f[F_VARIATION] * 255);
      }
    }
  }

  /** Height at an arbitrary world position (matches fillHeights at cell centres). */
  heightAt(x: number, z: number): number {
    const f = this.pointFields(x, z, true, this.lerped);
    return this.compose(x, z, f, true);
  }

  /**
   * Height at coarse node (gx, gz), at world (gx, gz) × 16 m: exactly what
   * fillHeights and heightAt give there (interpolating with weight 0 returns
   * the node's fields), for a quarter of heightAt's work. Planning grids use it.
   */
  heightAtNode(gx: number, gz: number): number {
    const f = this.nodeFields;
    this.coarseFields(gx * COARSE_SIZE, gz * COARSE_SIZE, f, true);
    return this.compose(gx * COARSE_SIZE, gz * COARSE_SIZE, f, true);
  }

  /** Height without biome modifiers (what region cells are classified from). */
  baseHeightAt(x: number, z: number): number {
    const f = this.pointFields(x, z, false, this.baseLerped);
    return this.compose(x, z, f, false);
  }

  /** Climate at an arbitrary world position. */
  climateAt(x: number, z: number): ClimateSample {
    const f = this.pointFields(x, z, false, this.baseLerped);
    return { temp: f[F_TEMP], moisture: f[F_MOIST], forest: f[F_FOREST], variation: f[F_VARIATION] };
  }

  /** Continentalness at a position (> ~0 is land). */
  continentAt(x: number, z: number): number {
    return this.pointFields(x, z, false, this.baseLerped)[F_CONTINENT];
  }

  private pointFields(x: number, z: number, biomes: boolean, out: Float64Array): Float64Array {
    const gx = Math.floor(x / COARSE_SIZE);
    const gz = Math.floor(z / COARSE_SIZE);
    const tx = x / COARSE_SIZE - gx;
    const tz = z / COARSE_SIZE - gz;
    const corners: Float64Array[] = [];
    for (let k = 0; k < 4; k++) {
      const v = new Float64Array(FIELD_COUNT);
      this.coarseFields((gx + (k & 1)) * COARSE_SIZE, (gz + (k >> 1)) * COARSE_SIZE, v, biomes);
      corners.push(v);
    }
    const [a, b, c, d] = corners as [Float64Array, Float64Array, Float64Array, Float64Array];
    for (let fi = 0; fi < FIELD_COUNT; fi++) {
      const top = a[fi] + (b[fi] - a[fi]) * tx;
      const bottom = c[fi] + (d[fi] - c[fi]) * tx;
      out[fi] = top + (bottom - top) * tz;
    }
    return out;
  }

  /** Coarse-grid bookkeeping for a rectangle: node origin and row length. */
  private prepareCoarse(cellX0: number, cellZ0: number, w: number, h: number, biomes: boolean): CoarseGrid {
    const gx0 = Math.floor(cellX0 / COARSE);
    const gz0 = Math.floor(cellZ0 / COARSE);
    const gx1 = Math.floor((cellX0 + w - 1) / COARSE) + 1;
    const gz1 = Math.floor((cellZ0 + h - 1) / COARSE) + 1;
    const nx = gx1 - gx0 + 1;
    const nz = gz1 - gz0 + 1;
    const need = nx * nz * FIELD_COUNT;
    if (this.coarse.length < need) this.coarse = new Float64Array(need);
    const node = this.node;
    for (let j = 0; j < nz; j++) {
      for (let i = 0; i < nx; i++) {
        this.coarseFields((gx0 + i) * COARSE_SIZE, (gz0 + j) * COARSE_SIZE, node, biomes);
        this.coarse.set(node, (j * nx + i) * FIELD_COUNT);
      }
    }
    return { gx0, gz0, nx };
  }

  private interpolate(g: CoarseGrid, cx: number, cz: number, out: Float64Array): void {
    const gx = Math.floor(cx / COARSE);
    const gz = Math.floor(cz / COARSE);
    const tx = (cx - gx * COARSE) / COARSE;
    const tz = (cz - gz * COARSE) / COARSE;
    const base = ((gz - g.gz0) * g.nx + (gx - g.gx0)) * FIELD_COUNT;
    const row = g.nx * FIELD_COUNT;
    const c = this.coarse;
    for (let fi = 0; fi < FIELD_COUNT; fi++) {
      const a = c[base + fi];
      const b = c[base + FIELD_COUNT + fi];
      const d0 = c[base + row + fi];
      const d1 = c[base + row + FIELD_COUNT + fi];
      const top = a + (b - a) * tx;
      const bottom = d0 + (d1 - d0) * tx;
      out[fi] = top + (bottom - top) * tz;
    }
  }
}

interface CoarseGrid {
  gx0: number;
  gz0: number;
  nx: number;
}

/** Mesa terraces: flat treads (keeping SHAPE.mesa.tilt of the slope) and steep risers. */
function terrace(h: number): number {
  const M = SHAPE.mesa;
  const s = h / M.step;
  const k = Math.floor(s);
  const u = s - k;
  const riseFrom = 1 - M.riser;
  const g = u <= riseFrom ? 0 : smoothstep(riseFrom, 1, u);
  return lerp(M.step * (k + g), h, M.tilt);
}

/**
 * Compresses heights near sea level (slope x0.25 at +1 m) so gently sloping
 * coasts form beaches; steep coasts stay cliffs. C1-continuous.
 */
function coastFlatten(h: number): number {
  const u = (h - 1) / 4;
  if (u <= -1 || u >= 1) return h;
  const w = 1 - u * u;
  return h - 0.75 * (h - 1) * w * w;
}
