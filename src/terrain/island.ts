/**
 * Island mode: the world is one island, centred on the origin, inside a
 * square of edge `size` meters; everything outside is open ocean. Size 0
 * is the infinite world, bit-identical to the world without this module.
 *
 * The island is a mask on the continentalness field, applied before erosion,
 * so coasts erode like any other terrain and chunk borders stay seamless.
 * The coastline is a rounded square (an L4 "superellipse" distance), bent by
 * a domain warp; every length scales with `size`, so a bigger island has the
 * same character, only larger.
 *
 * Island mode also replaces the climate poles with a straight temperature
 * gradient across the island along a seeded direction (see TemperatureField),
 * so even a small island has a cold end and a hot end.
 *
 * Pure module (no three): runs in workers and in Node tests.
 */
import { deriveSeed } from '../core/rng.ts';
import { Simplex2 } from '../noise/simplex.ts';
import { fbm, lerp, smoothstep } from '../noise/fbm.ts';

export const ISLAND = {
  /** Island size (edge of its square, m) when the URL gives none. `?island=0` is the infinite world. */
  defaultSize: 2000,
  /** Smallest island allowed; below this the biome cells (300 m) and the climate span stop fitting. */
  minSize: 1000,
  /** Largest island allowed (keeps the climate gradient meaningful and the world bounded). */
  maxSize: 16000,
  /**
   * The mask falls from 1 to 0 between these normalised distances (1 = the
   * square's edge). With the continent values below, the shoreline sits
   * near 0.8, and the warp keeps all land inside the square.
   */
  coast: [0.72, 1.05],
  /** Continentalness far out at sea and the floor inland (> 0 is land; see TerrainShape). */
  oceanContinent: -0.4,
  landContinent: 0.15,
  /** Coastline warp: amplitude as a fraction of half the size, wavelength as a fraction of the size. */
  warp: 0.2,
  warpWavelength: 0.45,
  /** Outline between a disc (0) and a rounded square (1). */
  squareness: 0.35,
  warpOctaves: 3,
  /**
   * Climate: temperature changes by `halfSpan` °C from the centre to the
   * square's edge along the seeded axis, capped at `maxGradient` °C/m.
   * The cap keeps hot and cold cells apart (see regions.ts): two cells that
   * share a sample have sites at most 842 m apart, so they differ by
   * < 8 °C, less than the 9 °C temperate class.
   */
  halfSpan: 9.5,
  maxGradient: 0.0095,
  /**
   * Coastal relief: hills, mountains and detail fade out between these
   * normalised distances, so most shores are beaches...
   */
  reliefFade: [0.44, 0.84],
  /** ...except along stretches picked by a seeded noise (wavelength as a fraction of the size), which keep their cliffs. */
  cliffWavelength: 0.5,
  cliffRange: [-0.05, 0.55],
  cliffKeep: 0.65,
} as const;

/** Clamps a requested island size: 0 (or less) is the infinite world. */
export function normalizeIslandSize(size: number): number {
  if (!(size > 0)) return 0;
  return Math.round(Math.min(ISLAND.maxSize, Math.max(ISLAND.minSize, size)));
}

/** Temperature gradient (°C/m) across an island of this size. */
export function islandTemperatureGradient(size: number): number {
  return Math.min(ISLAND.halfSpan / (size / 2), ISLAND.maxGradient);
}

export class IslandMask {
  readonly size: number;
  private readonly half: number;
  private readonly warpX: Simplex2;
  private readonly warpZ: Simplex2;
  private readonly cliffs: Simplex2;

  constructor(seed: number, size: number) {
    this.size = size;
    this.half = size / 2;
    this.warpX = new Simplex2(deriveSeed(seed, 60));
    this.warpZ = new Simplex2(deriveSeed(seed, 61));
    this.cliffs = new Simplex2(deriveSeed(seed, 62));
  }

  /** Normalised L4 distance from the centre after the warp (1 = the square's edge, unwarped). */
  distanceAt(x: number, z: number): number {
    const I = ISLAND;
    const L = I.warpWavelength * this.size;
    const px = x / this.half + I.warp * fbm(this.warpX, x / L, z / L, I.warpOctaves);
    const pz = z / this.half + I.warp * fbm(this.warpZ, x / L, z / L, I.warpOctaves);
    const x2 = px * px;
    const z2 = pz * pz;
    // A mix of the round (L2) and square (L4) distance: rounder than a square, fuller than a disc.
    // sqrt is correctly rounded everywhere, unlike pow.
    return lerp(Math.sqrt(x2 + z2), Math.sqrt(Math.sqrt(x2 * x2 + z2 * z2)), I.squareness);
  }

  /** 1 inland, 0 at sea, from a distance given by `distanceAt`. */
  maskAt(d: number): number {
    return 1 - smoothstep(ISLAND.coast[0], ISLAND.coast[1], d);
  }

  /**
   * The continentalness `c` reshaped by the island, at distance `d` (from
   * `distanceAt`) with relief scale `k` (from `relief`). Inland it is at
   * least `landContinent`; where the relief fades, high ground also sinks
   * towards it, so beaches stay low.
   */
  continent(c: number, d: number, k: number): number {
    const L = ISLAND.landContinent;
    const inland = c > L ? L + (c - L) * k : L;
    return lerp(ISLAND.oceanContinent, inland, this.maskAt(d));
  }

  /** Scale on the terrain's relief at (x, z), distance `d`: 1 inland, low on beach coasts, kept on cliff stretches. */
  relief(x: number, z: number, d: number): number {
    const I = ISLAND;
    const fade = smoothstep(I.reliefFade[0], I.reliefFade[1], d);
    if (fade === 0) return 1;
    const L = I.cliffWavelength * this.size;
    const cliff = I.cliffKeep * smoothstep(I.cliffRange[0], I.cliffRange[1], fbm(this.cliffs, x / L, z / L, 2));
    return 1 - fade * (1 - cliff);
  }
}
