import { Rng } from '../core/rng.ts';

/**
 * Seeded 2D simplex noise (after Gustavson's reference implementation), with
 * an optional analytic derivative.
 *
 * Gradients are 16 unit vectors written as literal constants, and the code
 * only uses + - * and floor, so output is bit-identical across JS engines.
 */

const F2 = 0.5 * (Math.sqrt(3) - 1);
const G2 = (3 - Math.sqrt(3)) / 6;
/** Scales the raw sum to roughly [-1, 1] for unit-length gradients. */
const SCALE = 99.2;

const DIR_X = [
  1, 0.9238795325112867, 0.7071067811865476, 0.3826834323650898, 0, -0.3826834323650898,
  -0.7071067811865476, -0.9238795325112867, -1, -0.9238795325112867, -0.7071067811865476,
  -0.3826834323650898, 0, 0.3826834323650898, 0.7071067811865476, 0.9238795325112867,
];
const DIR_Y = [
  0, 0.3826834323650898, 0.7071067811865476, 0.9238795325112867, 1, 0.9238795325112867,
  0.7071067811865476, 0.3826834323650898, 0, -0.3826834323650898, -0.7071067811865476,
  -0.9238795325112867, -1, -0.9238795325112867, -0.7071067811865476, -0.3826834323650898,
];

export class Simplex2 {
  private readonly perm = new Uint8Array(512);
  /** Gradient of each permutation value (indexed by perm entry, 0..255). */
  private readonly gx = new Float64Array(256);
  private readonly gy = new Float64Array(256);

  constructor(seed: number) {
    const rng = new Rng(seed);
    const p = new Uint8Array(256);
    for (let i = 0; i < 256; i++) p[i] = i;
    for (let i = 255; i > 0; i--) {
      const j = rng.int(i + 1);
      const t = p[i] ?? 0;
      p[i] = p[j] ?? 0;
      p[j] = t;
    }
    for (let i = 0; i < 512; i++) this.perm[i] = p[i & 255] ?? 0;
    for (let v = 0; v < 256; v++) {
      this.gx[v] = DIR_X[v & 15] ?? 0;
      this.gy[v] = DIR_Y[v & 15] ?? 0;
    }
  }

  /** Noise value in roughly [-1, 1]. */
  noise(x: number, y: number): number {
    const perm = this.perm;
    const gx = this.gx;
    const gy = this.gy;
    const s = (x + y) * F2;
    const i = Math.floor(x + s);
    const j = Math.floor(y + s);
    const t = (i + j) * G2;
    const x0 = x - (i - t);
    const y0 = y - (j - t);
    const i1 = x0 > y0 ? 1 : 0;
    const j1 = 1 - i1;
    const x1 = x0 - i1 + G2;
    const y1 = y0 - j1 + G2;
    const x2 = x0 - 1 + 2 * G2;
    const y2 = y0 - 1 + 2 * G2;
    const ii = i & 255;
    const jj = j & 255;

    let n = 0;
    let t0 = 0.5 - x0 * x0 - y0 * y0;
    if (t0 > 0) {
      const g = perm[ii + perm[jj]];
      t0 *= t0;
      n += t0 * t0 * (gx[g] * x0 + gy[g] * y0);
    }
    let t1 = 0.5 - x1 * x1 - y1 * y1;
    if (t1 > 0) {
      const g = perm[ii + i1 + perm[jj + j1]];
      t1 *= t1;
      n += t1 * t1 * (gx[g] * x1 + gy[g] * y1);
    }
    let t2 = 0.5 - x2 * x2 - y2 * y2;
    if (t2 > 0) {
      const g = perm[ii + 1 + perm[jj + 1]];
      t2 *= t2;
      n += t2 * t2 * (gx[g] * x2 + gy[g] * y2);
    }
    return SCALE * n;
  }

  /**
   * Noise value plus its partial derivatives, written to `out` as
   * [value, d/dx, d/dy]. Returns the value.
   */
  noiseDeriv(x: number, y: number, out: Float64Array): number {
    const perm = this.perm;
    const gx = this.gx;
    const gy = this.gy;
    const s = (x + y) * F2;
    const i = Math.floor(x + s);
    const j = Math.floor(y + s);
    const t = (i + j) * G2;
    const x0 = x - (i - t);
    const y0 = y - (j - t);
    const i1 = x0 > y0 ? 1 : 0;
    const j1 = 1 - i1;
    const x1 = x0 - i1 + G2;
    const y1 = y0 - j1 + G2;
    const x2 = x0 - 1 + 2 * G2;
    const y2 = y0 - 1 + 2 * G2;
    const ii = i & 255;
    const jj = j & 255;

    let n = 0;
    let dx = 0;
    let dy = 0;
    const t0 = 0.5 - x0 * x0 - y0 * y0;
    if (t0 > 0) {
      const g = perm[ii + perm[jj]];
      const ax = gx[g];
      const ay = gy[g];
      const dot = ax * x0 + ay * y0;
      const tt = t0 * t0;
      const t4 = tt * tt;
      const k = -8 * tt * t0 * dot;
      n += t4 * dot;
      dx += k * x0 + t4 * ax;
      dy += k * y0 + t4 * ay;
    }
    const t1 = 0.5 - x1 * x1 - y1 * y1;
    if (t1 > 0) {
      const g = perm[ii + i1 + perm[jj + j1]];
      const ax = gx[g];
      const ay = gy[g];
      const dot = ax * x1 + ay * y1;
      const tt = t1 * t1;
      const t4 = tt * tt;
      const k = -8 * tt * t1 * dot;
      n += t4 * dot;
      dx += k * x1 + t4 * ax;
      dy += k * y1 + t4 * ay;
    }
    const t2 = 0.5 - x2 * x2 - y2 * y2;
    if (t2 > 0) {
      const g = perm[ii + 1 + perm[jj + 1]];
      const ax = gx[g];
      const ay = gy[g];
      const dot = ax * x2 + ay * y2;
      const tt = t2 * t2;
      const t4 = tt * tt;
      const k = -8 * tt * t2 * dot;
      n += t4 * dot;
      dx += k * x2 + t4 * ax;
      dy += k * y2 + t4 * ay;
    }
    out[0] = SCALE * n;
    out[1] = SCALE * dx;
    out[2] = SCALE * dy;
    return SCALE * n;
  }
}
