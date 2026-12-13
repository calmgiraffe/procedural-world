import { SEA_LEVEL } from '../config.ts';
import { hash3, toUnit } from '../core/rng.ts';

/**
 * Hydraulic (droplet) + thermal erosion on a padded heightfield.
 *
 * Seamless by construction, with no blending between chunks:
 *  - Droplets are spawned from a hash of *world* cell coordinates, so every
 *    chunk spawns the same droplets in shared areas.
 *  - Within a batch every droplet reads the same frozen heightfield and
 *    writes into a separate delta buffer, so droplets don't interact and
 *    order doesn't matter. Deltas are applied between batches.
 *  - Thermal erosion is a Jacobi update (double-buffered): each iteration
 *    reads only immediate neighbours.
 *  - Droplet positions are integer cell + fractional offset, so the float
 *    arithmetic doesn't depend on where the chunk sits in the world.
 *
 * Together these give each output cell a bounded dependency radius
 * (see `erosionMargin`). A chunk that erodes its interior plus that margin
 * gets results bit-identical to its neighbours on shared samples.
 */
export interface ErosionParams {
  batches: number;
  lifetime: number;
  brushRadius: number;
  dropletsPerCell: number;
  inertia: number;
  capacity: number;
  minCapacity: number;
  erodeSpeed: number;
  depositSpeed: number;
  evaporate: number;
  gravity: number;
  /** Terminal droplet speed: keeps steep faces from eroding without limit. */
  maxSpeed: number;
  /** Height drop per step (m) below which erosion fades out, to keep flats smooth. */
  flatDrop: number;
  /** Per-batch clamp on height change, meters. */
  maxErode: number;
  maxDeposit: number;
  /** Drop the sediment a droplet still carries when its lifetime ends (conserves mass). */
  depositOnDeath: boolean;
  /** Smooths each batch's delta with a 3x3 kernel (removes per-droplet pitting). */
  smoothDelta: boolean;
  thermalIterations: number;
  /** Max stable height difference between orthogonal neighbours (2 m apart), meters. */
  talus: number;
  thermalRate: number;
}

export const EROSION: ErosionParams = {
  batches: 3,
  lifetime: 14,
  brushRadius: 2,
  dropletsPerCell: 0.6,
  inertia: 0.3,
  capacity: 1.4,
  minCapacity: 0.01,
  erodeSpeed: 0.02,
  depositSpeed: 0.1,
  evaporate: 0.035,
  gravity: 4,
  maxSpeed: 4,
  flatDrop: 0.15,
  maxErode: 5,
  maxDeposit: 2.5,
  depositOnDeath: false,
  smoothDelta: true,
  thermalIterations: 4,
  talus: 1.5,
  thermalRate: 0.06,
};

/**
 * Dependency radius of one droplet batch: a droplet only writes within
 * `brushRadius + 1` of its path, and its state when it writes depends only on
 * the path before that point (at most `lifetime` cells long, plus 1 for the
 * bilinear reads).
 */
export function batchRadius(p: ErosionParams): number {
  return p.lifetime + p.brushRadius + 2 + (p.smoothDelta ? 1 : 0);
}

/** Cells around the interior that must be simulated for exact results. */
export function erosionMargin(p: ErosionParams): number {
  return p.batches * batchRadius(p) + p.thermalIterations + 4;
}

const DIAG = Math.SQRT2;

export class Eroder {
  readonly params: ErosionParams;
  private delta = new Float32Array(0);
  private scratch = new Float32Array(0);
  private readonly brushOffX: number[] = [];
  private readonly brushOffZ: number[] = [];
  private readonly brushW: number[] = [];

  constructor(params: ErosionParams = EROSION) {
    this.params = params;
    const r = params.brushRadius;
    let sum = 0;
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        const d = Math.sqrt(dx * dx + dz * dz);
        if (d < r) {
          this.brushOffX.push(dx);
          this.brushOffZ.push(dz);
          this.brushW.push(r - d);
          sum += r - d;
        }
      }
    }
    for (let k = 0; k < this.brushW.length; k++) this.brushW[k] = (this.brushW[k] ?? 0) / sum;
  }

  /**
   * Erodes `heights` (size x size, row-major) in place.
   * @param margin distance from the grid edge to the cells that must be exact
   * @param worldCellX0 world cell index of local cell (0, 0)
   * @param flow accumulates droplet water per cell (for shading); same size
   */
  run(
    heights: Float32Array,
    size: number,
    margin: number,
    worldCellX0: number,
    worldCellZ0: number,
    seed: number,
    flow: Float32Array,
  ): void {
    const p = this.params;
    const n = size * size;
    if (this.delta.length < n) {
      this.delta = new Float32Array(n);
      this.scratch = new Float32Array(n);
    }
    const delta = this.delta;
    const perBatch = batchRadius(p);
    const threshold = Math.floor(p.dropletsPerCell * 4294967296);

    for (let b = 0; b < p.batches; b++) {
      delta.fill(0, 0, n);
      // Only droplets that can still influence the exact region are spawned;
      // that region shrinks by one batch radius per batch.
      const inset = Math.max(1, margin - (p.batches - b) * perBatch - p.thermalIterations - 1);
      for (let lz = inset; lz < size - 1 - inset; lz++) {
        const wz = worldCellZ0 + lz;
        for (let lx = inset; lx < size - 1 - inset; lx++) {
          const wx = worldCellX0 + lx;
          const h = hash3(seed, wx, wz, b + 1);
          if (h >= threshold) continue;
          const fx = toUnit(hash3(seed ^ 0x2f6b, wx, wz, b + 7));
          const fz = toUnit(hash3(seed ^ 0x51c3, wx, wz, b + 13));
          this.droplet(heights, size, lx, lz, fx, fz, flow);
        }
      }
      if (p.smoothDelta) this.smooth(size);
      for (let i = 0; i < n; i++) {
        let d = delta[i];
        if (d < -p.maxErode) d = -p.maxErode;
        else if (d > p.maxDeposit) d = p.maxDeposit;
        heights[i] += d;
      }
    }
    this.thermal(heights, size);
  }

  private droplet(H: Float32Array, size: number, startX: number, startZ: number, startFx: number, startFz: number, flow: Float32Array): void {
    const p = this.params;
    const D = this.delta;
    const bx = this.brushOffX;
    const bz = this.brushOffZ;
    const bw = this.brushW;
    const brushN = bw.length;
    const r = p.brushRadius;
    const lim = size - 1;

    let ix = startX;
    let iz = startZ;
    let fx = startFx;
    let fz = startFz;
    let dirX = 0;
    let dirZ = 0;
    let speed = 1;
    let water = 1;
    let sediment = 0;

    for (let step = 0; step < p.lifetime; step++) {
      const idx = iz * size + ix;
      const h00 = H[idx];
      const h10 = H[idx + 1];
      const h01 = H[idx + size];
      const h11 = H[idx + size + 1];
      const height = h00 * (1 - fx) * (1 - fz) + h10 * fx * (1 - fz) + h01 * (1 - fx) * fz + h11 * fx * fz;

      if (height < SEA_LEVEL) {
        // Reached the sea: drop everything here (builds deltas and shelves).
        this.depositBilinear(idx, size, fx, fz, sediment);
        return;
      }

      const gx = (h10 - h00) * (1 - fz) + (h11 - h01) * fz;
      const gz = (h01 - h00) * (1 - fx) + (h11 - h10) * fx;
      dirX = dirX * p.inertia - gx * (1 - p.inertia);
      dirZ = dirZ * p.inertia - gz * (1 - p.inertia);
      const len = Math.sqrt(dirX * dirX + dirZ * dirZ);
      if (len < 1e-9) {
        this.depositBilinear(idx, size, fx, fz, sediment);
        return;
      }
      dirX /= len;
      dirZ /= len;

      let nfx = fx + dirX;
      let nfz = fz + dirZ;
      const cx = Math.floor(nfx);
      const cz = Math.floor(nfz);
      const nix = ix + cx;
      const niz = iz + cz;
      nfx -= cx;
      nfz -= cz;
      if (nix < r || niz < r || nix >= lim - r || niz >= lim - r) return;

      const nidx = niz * size + nix;
      const newHeight =
        H[nidx] * (1 - nfx) * (1 - nfz) +
        H[nidx + 1] * nfx * (1 - nfz) +
        H[nidx + size] * (1 - nfx) * nfz +
        H[nidx + size + 1] * nfx * nfz;
      const dh = newHeight - height;

      let capacity = -dh * speed * water * p.capacity;
      if (capacity < p.minCapacity) capacity = p.minCapacity;

      if (sediment > capacity || dh > 0) {
        const amount = dh > 0 ? Math.min(dh, sediment) : (sediment - capacity) * p.depositSpeed;
        sediment -= amount;
        this.depositBilinear(idx, size, fx, fz, amount);
      } else {
        let amount = Math.min((capacity - sediment) * p.erodeSpeed, -dh);
        if (-dh < p.flatDrop) amount *= -dh / p.flatDrop;
        for (let k = 0; k < brushN; k++) {
          D[idx + bz[k] * size + bx[k]] -= amount * bw[k];
        }
        sediment += amount;
      }

      flow[idx] += water;
      const v2 = speed * speed - dh * p.gravity;
      speed = v2 > 0 ? Math.min(Math.sqrt(v2), p.maxSpeed) : 0;
      water *= 1 - p.evaporate;
      ix = nix;
      iz = niz;
      fx = nfx;
      fz = nfz;
    }
    if (p.depositOnDeath) this.depositBilinear(iz * size + ix, size, fx, fz, sediment);
  }

  /** 3x3 binomial blur of the delta buffer (edges copied). */
  private smooth(size: number): void {
    const src = this.delta;
    const dst = this.scratch;
    for (let z = 0; z < size; z++) {
      for (let x = 0; x < size; x++) {
        const i = z * size + x;
        if (x === 0 || z === 0 || x === size - 1 || z === size - 1) {
          dst[i] = src[i];
          continue;
        }
        dst[i] =
          (4 * src[i] +
            2 * (src[i - 1] + src[i + 1] + src[i - size] + src[i + size]) +
            src[i - size - 1] + src[i - size + 1] + src[i + size - 1] + src[i + size + 1]) /
          16;
      }
    }
    src.set(dst.subarray(0, size * size));
  }

  private depositBilinear(idx: number, size: number, fx: number, fz: number, amount: number): void {
    if (amount <= 0) return;
    const D = this.delta;
    D[idx] += amount * (1 - fx) * (1 - fz);
    D[idx + 1] += amount * fx * (1 - fz);
    D[idx + size] += amount * (1 - fx) * fz;
    D[idx + size + 1] += amount * fx * fz;
  }

  /**
   * Talus relaxation: material moves between each pair of neighbours whose
   * height difference exceeds the talus threshold. The flux is pairwise
   * symmetric (mass-conserving) and depends only on the two cells involved.
   */
  private thermal(H: Float32Array, size: number): void {
    const p = this.params;
    let src: Float32Array = H;
    let dst: Float32Array = this.scratch;
    const k = p.thermalRate;
    const t = p.talus;
    const td = p.talus * DIAG;
    for (let it = 0; it < p.thermalIterations; it++) {
      for (let z = 0; z < size; z++) {
        for (let x = 0; x < size; x++) {
          const i = z * size + x;
          const h = src[i];
          if (x === 0 || z === 0 || x === size - 1 || z === size - 1) {
            dst[i] = h;
            continue;
          }
          let acc = 0;
          acc += pairFlux(h, src[i - 1], t);
          acc += pairFlux(h, src[i + 1], t);
          acc += pairFlux(h, src[i - size], t);
          acc += pairFlux(h, src[i + size], t);
          acc += pairFlux(h, src[i - size - 1], td);
          acc += pairFlux(h, src[i - size + 1], td);
          acc += pairFlux(h, src[i + size - 1], td);
          acc += pairFlux(h, src[i + size + 1], td);
          dst[i] = h + k * acc;
        }
      }
      const tmp = src;
      src = dst;
      dst = tmp;
    }
    if (src !== H) H.set(src.subarray(0, size * size));
  }
}

/** Signed flux into a cell of height `h` from a neighbour of height `n`. */
function pairFlux(h: number, n: number, talus: number): number {
  const d = n - h;
  if (d > talus) return d - talus;
  if (d < -talus) return d + talus;
  return 0;
}
