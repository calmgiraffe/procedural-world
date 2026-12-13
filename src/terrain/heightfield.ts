import { CELL_SIZE } from '../config.ts';
import { deriveSeed } from '../core/rng.ts';
import { Simplex2 } from '../noise/simplex.ts';
import { clamp, dampedFbm, fbm, lerp, ridged, smoothstep } from '../noise/fbm.ts';

/**
 * The world's large-scale shape, before erosion.
 *
 * Low-frequency fields (continents, domain warp, mountain belts, climate)
 * are evaluated on a coarse world-aligned grid every COARSE cells (16 m) and
 * bilinearly interpolated; they are smooth at that scale and this saves most
 * of the noise cost. High-frequency layers (hills, ridges, detail) are
 * evaluated per sample. Everything is a pure function of world coordinates,
 * so any chunk computes identical values for a shared sample.
 */

/** Coarse grid spacing, in cells. */
export const COARSE = 8;
const COARSE_SIZE = COARSE * CELL_SIZE;

/** Indices of the per-node coarse fields. */
const F_CONTINENT = 0;
const F_WARP_X = 1;
const F_WARP_Z = 2;
const F_MOUNTAIN = 3;
const F_TEMP = 4;
const F_MOIST = 5;
const F_FOREST = 6;
const F_VARIATION = 7;
const F_PEAK = 8;
const FIELD_COUNT = 9;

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

export class TerrainShape {
  readonly seed: number;
  private readonly continent: Simplex2;
  private readonly warpX: Simplex2;
  private readonly warpZ: Simplex2;
  private readonly fineWarpX: Simplex2;
  private readonly fineWarpZ: Simplex2;
  private readonly mountainMask: Simplex2;
  private readonly hills: Simplex2;
  private readonly ridges: Simplex2;
  private readonly detail: Simplex2;
  private readonly temperature: Simplex2;
  private readonly moisture: Simplex2;
  private readonly forest: Simplex2;
  private readonly variation: Simplex2;
  private readonly peaks: Simplex2;

  private coarse = new Float64Array(0);
  private readonly node = new Float64Array(FIELD_COUNT);
  private readonly lerped = new Float64Array(FIELD_COUNT);

  constructor(seed: number) {
    this.seed = seed;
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
    this.temperature = s(10);
    this.moisture = s(11);
    this.forest = s(12);
    this.variation = s(13);
    this.peaks = s(14);
  }

  /** Evaluates all coarse fields at a world position into `out`. */
  private coarseFields(x: number, z: number, out: Float64Array): void {
    const c = fbm(this.continent, x / 11000, z / 11000, 5) * 1.25 + 0.12;
    out[F_CONTINENT] = c;
    out[F_WARP_X] = 360 * fbm(this.warpX, x / 3600, z / 3600, 3);
    out[F_WARP_Z] = 360 * fbm(this.warpZ, x / 3600, z / 3600, 3);
    const inland = smoothstep(0.0, 0.55, c);
    const belt = fbm(this.mountainMask, x / 9000, z / 9000, 3) + 0.22 * inland - 0.05;
    out[F_MOUNTAIN] = smoothstep(-0.2, 0.45, belt) * smoothstep(0.02, 0.2, c);
    out[F_TEMP] = 14 + 26 * fbm(this.temperature, x / 15000, z / 15000, 3);
    out[F_MOIST] = clamp(0.48 + 0.85 * fbm(this.moisture, x / 10000, z / 10000, 3) + 0.18 * (1 - inland), 0, 1);
    out[F_FOREST] = clamp(0.5 + 0.9 * fbm(this.forest, x / 900, z / 900, 3), 0, 1);
    out[F_VARIATION] = clamp(0.5 + 0.8 * fbm(this.variation, x / 380, z / 380, 2), 0, 1);
    // Crest height along mountain ranges: separate peaks and saddles.
    out[F_PEAK] = clamp(0.62 + 0.75 * fbm(this.peaks, x / 2400, z / 2400, 3), 0.15, 1.15);
  }

  /** Height from the per-sample layers, given interpolated coarse fields. */
  private compose(x: number, z: number, f: Float64Array): number {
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

    const hillAmp = lerp(7, 95, inland) * (0.35 + 0.65 * landBlend);
    h += hillAmp * dampedFbm(this.hills, qx / 1250, qz / 1250, 6, 0.6);

    const m = f[F_MOUNTAIN];
    if (m > 1e-4) {
      const r = ridged(this.ridges, qx / 4200, qz / 4200, 8);
      // Foothills at the edge of a belt, full ranges only in its core.
      h += m * (90 + 90 * r) + m * m * f[F_PEAK] * 1000 * r * r;
    }

    h += (2.5 + 5 * m) * fbm(this.detail, qx0 / 190, qz0 / 190, 4);
    return coastFlatten(h);
  }

  /**
   * Fills `out` (row-major, `w` x `h`) with heights for the cell rectangle
   * whose first sample is world cell (cellX0, cellZ0).
   */
  fillHeights(cellX0: number, cellZ0: number, w: number, h: number, out: Float32Array): void {
    const g = this.prepareCoarse(cellX0, cellZ0, w, h);
    const f = this.lerped;
    for (let j = 0; j < h; j++) {
      const cz = cellZ0 + j;
      for (let i = 0; i < w; i++) {
        const cx = cellX0 + i;
        this.interpolate(g, cx, cz, f);
        out[j * w + i] = this.compose(cx * CELL_SIZE, cz * CELL_SIZE, f);
      }
    }
  }

  /** Writes per-sample climate for a cell rectangle (RGBA8, 4 bytes per sample). */
  fillClimate(cellX0: number, cellZ0: number, w: number, h: number, out: Uint8Array): void {
    const g = this.prepareCoarse(cellX0, cellZ0, w, h);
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
    this.pointFields(x, z);
    return this.compose(x, z, this.lerped);
  }

  /** Climate at an arbitrary world position. */
  climateAt(x: number, z: number): ClimateSample {
    const f = this.pointFields(x, z);
    return { temp: f[F_TEMP], moisture: f[F_MOIST], forest: f[F_FOREST], variation: f[F_VARIATION] };
  }

  /** Continentalness at a position (> ~0 is land). */
  continentAt(x: number, z: number): number {
    return this.pointFields(x, z)[F_CONTINENT];
  }

  private pointFields(x: number, z: number): Float64Array {
    const gx = Math.floor(x / COARSE_SIZE);
    const gz = Math.floor(z / COARSE_SIZE);
    const tx = x / COARSE_SIZE - gx;
    const tz = z / COARSE_SIZE - gz;
    const corners: Float64Array[] = [];
    for (let k = 0; k < 4; k++) {
      const v = new Float64Array(FIELD_COUNT);
      this.coarseFields((gx + (k & 1)) * COARSE_SIZE, (gz + (k >> 1)) * COARSE_SIZE, v);
      corners.push(v);
    }
    const out = this.lerped;
    const [a, b, c, d] = corners as [Float64Array, Float64Array, Float64Array, Float64Array];
    for (let fi = 0; fi < FIELD_COUNT; fi++) {
      const top = a[fi] + (b[fi] - a[fi]) * tx;
      const bottom = c[fi] + (d[fi] - c[fi]) * tx;
      out[fi] = top + (bottom - top) * tz;
    }
    return out;
  }

  /** Coarse-grid bookkeeping for a rectangle: node origin and row length. */
  private prepareCoarse(cellX0: number, cellZ0: number, w: number, h: number): CoarseGrid {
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
        this.coarseFields((gx0 + i) * COARSE_SIZE, (gz0 + j) * COARSE_SIZE, node);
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
