/**
 * Deterministic integer hashing and seeded PRNGs.
 *
 * Only integer ops (Math.imul, shifts, xor) are used, so results are
 * bit-identical in every JS engine.
 */

const PRIME32_2 = 0x85ebca77;
const PRIME32_3 = 0xc2b2ae3d;
const PRIME32_4 = 0x27d4eb2f;
const PRIME32_5 = 0x165667b1;

function rotl(x: number, r: number): number {
  return (x << r) | (x >>> (32 - r));
}

function avalanche(h: number): number {
  h ^= h >>> 15;
  h = Math.imul(h, PRIME32_2);
  h ^= h >>> 13;
  h = Math.imul(h, PRIME32_3);
  h ^= h >>> 16;
  return h >>> 0;
}

/** xxHash32-style hash of a seed and two integers. Returns an unsigned 32-bit int. */
export function hash2(seed: number, x: number, y: number): number {
  let h = (seed + PRIME32_5) | 0;
  h = Math.imul(rotl((h + Math.imul(x | 0, PRIME32_3)) | 0, 17), PRIME32_4);
  h = Math.imul(rotl((h + Math.imul(y | 0, PRIME32_3)) | 0, 17), PRIME32_4);
  return avalanche(h);
}

/** Hash of a seed and three integers. */
export function hash3(seed: number, x: number, y: number, z: number): number {
  let h = (seed + PRIME32_5) | 0;
  h = Math.imul(rotl((h + Math.imul(x | 0, PRIME32_3)) | 0, 17), PRIME32_4);
  h = Math.imul(rotl((h + Math.imul(y | 0, PRIME32_3)) | 0, 17), PRIME32_4);
  h = Math.imul(rotl((h + Math.imul(z | 0, PRIME32_3)) | 0, 17), PRIME32_4);
  return avalanche(h);
}

/** Maps an unsigned 32-bit hash to [0, 1). */
export function toUnit(h: number): number {
  return (h >>> 0) / 4294967296;
}

/** Derives an independent sub-seed (e.g. one per noise layer). */
export function deriveSeed(seed: number, salt: number): number {
  return hash2(seed, salt, 0x51ed270b);
}

/** Small fast seeded PRNG (mulberry32). */
export class Rng {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** Next unsigned 32-bit integer. */
  nextU32(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }

  /** Uniform float in [0, 1). */
  next(): number {
    return this.nextU32() / 4294967296;
  }

  /** Uniform float in [lo, hi). */
  range(lo: number, hi: number): number {
    return lo + (hi - lo) * this.next();
  }

  /** Uniform integer in [0, n). */
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
}

/** FNV-1a hash of a string, used for non-numeric seeds in the URL. */
export function hashString(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
