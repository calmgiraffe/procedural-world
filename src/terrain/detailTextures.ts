import { PeriodicNoise, cellular } from '../noise/periodic.ts';

/**
 * Procedural, tileable surface detail for the terrain materials, generated at
 * startup in a worker and uploaded as one texture array.
 *
 * Each layer is RGBA8:
 *   R, G = tangent-space detail normal x, y (z is reconstructed),
 *   B    = albedo modulation (128 = x1.0),
 *   A    = height, for height-based blending between materials.
 */
export const DETAIL_LAYERS = ['rock', 'grass', 'dirt', 'sand', 'snow', 'water'] as const;
export const DETAIL_LAYER_COUNT = DETAIL_LAYERS.length;
export const DETAIL_SIZE = 512;

interface LayerRecipe {
  /** Height in [0, 1] and albedo modulation (around 1) at (u, v) in [0, 1). */
  sample(u: number, v: number, out: Float64Array): void;
  /** Normal strength. */
  bump: number;
}

function recipes(seed: number): LayerRecipe[] {
  const n = new PeriodicNoise(seed);
  const c = new Float64Array(2);
  const u01 = (x: number): number => x * 0.5 + 0.5;
  const sstep = (a: number, b: number, x: number): number => {
    const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  return [
    {
      // rock: irregular fractures, layered roughness and grain
      bump: 1.7,
      sample(u, v, out) {
        const wu = u + 0.07 * n.fbm(u, v, 3, 3);
        const wv = v + 0.07 * n.fbm(u + 0.5, v + 0.5, 3, 3);
        cellular(wu, wv, 5, seed + 11, c);
        const crackDepth = 0.5 + 0.5 * n.fbm(u, v + 0.25, 2, 2);
        const block = 1 - (1 - sstep(0.0, 0.22, c[1] - c[0])) * crackDepth;
        const big = u01(n.fbm(u, v, 4, 6));
        const ridge = 1 - Math.abs(n.fbm(u + 0.7, v, 8, 4));
        const grain = u01(n.fbm(u, v, 32, 3));
        out[0] = 0.32 * block + 0.38 * big + 0.18 * ridge + 0.12 * grain;
        out[1] = 0.9 + 0.26 * n.fbm(u + 0.3, v, 3, 4) - 0.22 * (1 - block) + 0.12 * n.fbm(u, v, 48, 2);
      },
    },
    {
      // grass: fine clumpy turf
      bump: 0.8,
      sample(u, v, out) {
        const clumps = u01(n.fbm(u, v, 24, 4));
        const fine = u01(n.fbm(u + 0.5, v, 96, 2));
        out[0] = 0.6 * clumps + 0.4 * fine;
        out[1] = 0.9 + 0.3 * n.fbm(u, v + 0.7, 5, 3) + 0.18 * (fine - 0.5);
      },
    },
    {
      // dirt: soil with small pebbles
      bump: 0.9,
      sample(u, v, out) {
        cellular(u, v, 40, seed + 23, c);
        const pebble = (1 - sstep(0.1, 0.36, c[0])) * (0.4 + 0.6 * u01(n.fbm(u, v, 6, 2)));
        const soil = u01(n.fbm(u, v, 8, 5));
        out[0] = 0.5 * pebble + 0.5 * soil;
        out[1] = 0.86 + 0.24 * n.fbm(u + 0.2, v + 0.4, 4, 4) + 0.2 * pebble * (c[1] - c[0] - 0.3);
      },
    },
    {
      // sand: wind ripples and grain
      bump: 0.9,
      sample(u, v, out) {
        const phase = v * 14 + 0.9 * n.fbm(u, v, 3, 3) + 0.15 * n.fbm(u, v, 12, 2);
        const s = Math.sin(phase * Math.PI * 2);
        const ripple = Math.pow(0.5 + 0.5 * s, 1.6);
        const grain = u01(n.fbm(u + 0.9, v, 64, 2));
        out[0] = 0.62 * ripple + 0.38 * grain;
        out[1] = 0.96 + 0.1 * n.fbm(u, v + 0.3, 5, 3) + 0.14 * (grain - 0.5);
      },
    },
    {
      // snow: soft drifts
      bump: 0.7,
      sample(u, v, out) {
        const drift = u01(n.fbm(u, v, 3, 5));
        const fine = u01(n.fbm(u + 0.4, v + 0.1, 40, 2));
        out[0] = 0.75 * drift + 0.25 * fine;
        out[1] = 0.98 + 0.05 * n.fbm(u, v, 8, 2);
      },
    },
    {
      // water: isotropic ripples with sharpened crests (normals scroll in the water shader)
      bump: 1.0,
      sample(u, v, out) {
        const a = n.fbm(u, v, 6, 4, 0.55);
        const b = 1 - Math.abs(n.fbm(u + 0.37, v + 0.11, 10, 3));
        out[0] = 0.55 * (a * 0.5 + 0.5) + 0.45 * b * b;
        out[1] = 1;
      },
    },
  ];
}

/** Generates all layers: DETAIL_LAYER_COUNT x size x size x RGBA8. */
export function generateDetailTextures(size = DETAIL_SIZE, seed = 1337): Uint8Array {
  const layers = recipes(seed);
  const out = new Uint8Array(layers.length * size * size * 4);
  const height = new Float32Array(size * size);
  const albedo = new Float32Array(size * size);
  const s = new Float64Array(2);
  for (let l = 0; l < layers.length; l++) {
    const r = layers[l];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        r.sample(x / size, y / size, s);
        height[y * size + x] = s[0];
        albedo[y * size + x] = s[1];
      }
    }
    const base = l * size * size * 4;
    const k = r.bump * (size / 64);
    for (let y = 0; y < size; y++) {
      const ym = ((y - 1 + size) % size) * size;
      const yp = ((y + 1) % size) * size;
      for (let x = 0; x < size; x++) {
        const xm = (x - 1 + size) % size;
        const xp = (x + 1) % size;
        const dx = (height[y * size + xp] - height[y * size + xm]) * k;
        const dy = (height[yp + x] - height[ym + x]) * k;
        const inv = 1 / Math.sqrt(dx * dx + dy * dy + 1);
        const o = base + (y * size + x) * 4;
        out[o] = clampByte((-dx * inv * 0.5 + 0.5) * 255);
        out[o + 1] = clampByte((-dy * inv * 0.5 + 0.5) * 255);
        out[o + 2] = clampByte(albedo[y * size + x] * 128);
        out[o + 3] = clampByte(height[y * size + x] * 255);
      }
    }
  }
  return out;
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}
