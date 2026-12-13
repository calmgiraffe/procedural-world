import { Rng } from '../core/rng.ts';

/**
 * Tileable 2D gradient (Perlin) noise: the lattice wraps with an integer
 * period, so a texture filled over one period repeats seamlessly. Used for
 * the terrain detail textures.
 */
export class PeriodicNoise {
  private readonly perm = new Uint8Array(512);
  private readonly gx = new Float32Array(256);
  private readonly gy = new Float32Array(256);

  constructor(seed: number) {
    const rng = new Rng(seed);
    const p = new Uint8Array(256);
    for (let i = 0; i < 256; i++) p[i] = i;
    for (let i = 255; i > 0; i--) {
      const j = rng.int(i + 1);
      const t = p[i];
      p[i] = p[j];
      p[j] = t;
    }
    for (let i = 0; i < 512; i++) this.perm[i] = p[i & 255];
    for (let i = 0; i < 256; i++) {
      const a = rng.next() * Math.PI * 2;
      this.gx[i] = Math.cos(a);
      this.gy[i] = Math.sin(a);
    }
  }

  private grad(ix: number, iy: number, x: number, y: number): number {
    const h = this.perm[(this.perm[ix & 255] + iy) & 511];
    return this.gx[h] * x + this.gy[h] * y;
  }

  /** Noise in about [-1, 1], periodic in x with period px and in y with period py (integers). */
  noise(x: number, y: number, px: number, py: number): number {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const ix0 = ((x0 % px) + px) % px;
    const iy0 = ((y0 % py) + py) % py;
    const ix1 = (ix0 + 1) % px;
    const iy1 = (iy0 + 1) % py;
    const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
    const v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
    const n00 = this.grad(ix0, iy0, fx, fy);
    const n10 = this.grad(ix1, iy0, fx - 1, fy);
    const n01 = this.grad(ix0, iy1, fx, fy - 1);
    const n11 = this.grad(ix1, iy1, fx - 1, fy - 1);
    const a = n00 + (n10 - n00) * u;
    const b = n01 + (n11 - n01) * u;
    return (a + (b - a) * v) * 1.6;
  }

  /**
   * Tileable fBm over the unit square: (u, v) in [0, 1), base lattice period
   * `period` cells, each octave doubles the period so it still tiles.
   */
  fbm(u: number, v: number, period: number, octaves: number, gain = 0.5): number {
    let sum = 0;
    let amp = 1;
    let norm = 0;
    let p = period;
    for (let o = 0; o < octaves; o++) {
      sum += amp * this.noise(u * p + o * 17, v * p + o * 31, p, p);
      norm += amp;
      amp *= gain;
      p *= 2;
    }
    return sum / norm;
  }
}

/**
 * Tileable cellular (Worley) noise over the unit square with `cells` x `cells`
 * jittered feature points. Returns F1 and F2 distances (in cell units).
 */
export function cellular(u: number, v: number, cells: number, seed: number, out: Float64Array): Float64Array {
  const x = u * cells;
  const y = v * cells;
  const cx = Math.floor(x);
  const cy = Math.floor(y);
  let f1 = 9;
  let f2 = 9;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const gx = cx + dx;
      const gy = cy + dy;
      const wx = ((gx % cells) + cells) % cells;
      const wy = ((gy % cells) + cells) % cells;
      let h = Math.imul(wx, 0x27d4eb2d) ^ Math.imul(wy, 0x165667b1) ^ Math.imul(seed, 0x61c88647);
      h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
      h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
      h ^= h >>> 16;
      const jx = (h & 0xffff) / 65536;
      const jy = ((h >>> 16) & 0xffff) / 65536;
      const px = gx + 0.1 + 0.8 * jx - x;
      const py = gy + 0.1 + 0.8 * jy - y;
      const d = Math.sqrt(px * px + py * py);
      if (d < f1) {
        f2 = f1;
        f1 = d;
      } else if (d < f2) {
        f2 = d;
      }
    }
  }
  out[0] = f1;
  out[1] = f2;
  return out;
}
