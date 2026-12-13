import type { Simplex2 } from './simplex.ts';

/*
 * Fractal sums built on Simplex2. Each octave is rotated by a fixed angle
 * (a 3-4-5 triangle, so cos/sin are exact constants) and offset, which
 * hides the simplex lattice and decorrelates octaves.
 */

const RC = 0.8;
const RS = 0.6;
const OFFSET_X = 17.131;
const OFFSET_Y = -9.713;

/** Fractional Brownian motion, normalised to roughly [-1, 1]. */
export function fbm(n: Simplex2, x: number, y: number, octaves: number, lacunarity = 2, gain = 0.5): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    sum += amp * n.noise(x, y);
    norm += amp;
    amp *= gain;
    const nx = (RC * x - RS * y) * lacunarity + OFFSET_X;
    y = (RS * x + RC * y) * lacunarity + OFFSET_Y;
    x = nx;
  }
  return sum / norm;
}

/**
 * Ridged multifractal (Musgrave). Each octave is weighted by the previous
 * signal, so ridges get detail while valleys stay smooth. Roughly [0, 1].
 */
export function ridged(n: Simplex2, x: number, y: number, octaves: number, lacunarity = 2, gain = 2.2): number {
  let signal = 1 - Math.abs(n.noise(x, y));
  signal *= signal;
  let result = signal;
  let amp = 1;
  let norm = 1;
  for (let o = 1; o < octaves; o++) {
    const nx = (RC * x - RS * y) * lacunarity + OFFSET_X;
    y = (RS * x + RC * y) * lacunarity + OFFSET_Y;
    x = nx;
    let weight = signal * gain;
    if (weight > 1) weight = 1;
    else if (weight < 0) weight = 0;
    signal = 1 - Math.abs(n.noise(x, y));
    signal *= signal * weight;
    amp *= 0.5;
    result += signal * amp;
    norm += amp;
  }
  return result / norm;
}

const scratch = new Float64Array(3);

/**
 * Derivative-damped fBm (after Inigo Quilez): accumulated slope suppresses
 * the amplitude of finer octaves, so steep flanks come out smooth and detail
 * concentrates on flats and crests, which reads as weathered terrain.
 */
export function dampedFbm(n: Simplex2, x: number, y: number, octaves: number, damping = 1): number {
  let sum = 0;
  let amp = 1;
  let norm = 0;
  let dx = 0;
  let dy = 0;
  for (let o = 0; o < octaves; o++) {
    n.noiseDeriv(x, y, scratch);
    dx += scratch[1];
    dy += scratch[2];
    sum += (amp * scratch[0]) / (1 + damping * (dx * dx + dy * dy));
    norm += amp;
    amp *= 0.5;
    const nx = (RC * x - RS * y) * 2 + OFFSET_X;
    y = (RS * x + RC * y) * 2 + OFFSET_Y;
    x = nx;
  }
  return sum / norm;
}

/** Hermite smoothstep. */
export function smoothstep(e0: number, e1: number, x: number): number {
  let t = (x - e0) / (e1 - e0);
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return t * t * (3 - 2 * t);
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}
