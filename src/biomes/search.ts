import type { TerrainShape } from '../terrain/heightfield.ts';
import { BIOME_COUNT, BIOMES, biomeWeights, type BiomeName } from './legacyBiomes.ts';
import { BIOMES as NEW_BIOMES, BIOME_COUNT as NEW_BIOME_COUNT, REGION_BIOME_COUNT, composeBiomeWeights } from './biomes.ts';

export interface BiomeHit {
  x: number;
  z: number;
  height: number;
  /** Camera yaw (degrees, 0 looks toward −z) that faces uphill over about ±100 m. */
  uphillYaw?: number;
}

/**
 * Deterministic search for a spot that is clearly inside a biome, walking
 * outward from (x0, z0) in square rings. Used by the screenshot script and
 * handy for debugging (`__world.findBiome('desert')`).
 *
 * Heights come from the analytic shape (before erosion), which is close
 * enough for picking a location.
 */
export function findBiome(shape: TerrainShape, name: BiomeName, x0: number, z0: number, maxRadius = 24000): BiomeHit | null {
  const target = BIOMES.indexOf(name);
  if (target < 0) return null;
  const w = new Float64Array(BIOME_COUNT);
  const step = 160;
  const rings = Math.ceil(maxRadius / step);
  const minWeight = name === 'beach' ? 0.6 : 0.8;
  let best: BiomeHit | null = null;
  let bestHeight = -Infinity;
  for (let ring = 0; ring <= rings; ring++) {
    const r = ring * step;
    const count = ring === 0 ? 1 : ring * 8;
    for (let k = 0; k < count; k++) {
      let dx = 0;
      let dz = 0;
      if (ring > 0) {
        const side = ring * 2;
        const s = Math.floor(k / side);
        const t = (k % side) * step - r;
        if (s === 0) [dx, dz] = [t, -r];
        else if (s === 1) [dx, dz] = [r, t];
        else if (s === 2) [dx, dz] = [-t, r];
        else [dx, dz] = [-r, -t];
      }
      const x = x0 + dx;
      const z = z0 + dz;
      const h = shape.heightAt(x, z);
      const c = shape.climateAt(x, z);
      const hx = shape.heightAt(x + 4, z) - shape.heightAt(x - 4, z);
      const hz = shape.heightAt(x, z + 4) - shape.heightAt(x, z - 4);
      const gx = hx / 8;
      const gz = hz / 8;
      const slope = 1 - 1 / Math.sqrt(1 + gx * gx + gz * gz);
      biomeWeights(c.temp, c.moisture, c.forest, h, slope, w);
      if (w[target] < minWeight) continue;
      if (name === 'snowyPeaks') {
        // Prefer the highest snowy point among the first ones found.
        if (h > bestHeight) {
          bestHeight = h;
          best = { x, z, height: h };
        }
        continue;
      }
      return { x, z, height: h };
    }
    if (best && ring * step > Math.hypot(best.x - x0, best.z - z0) + 1500) return best;
  }
  return best;
}

/**
 * Square rings of points around (x0, z0), `step` apart, nearest first;
 * stops at the first point `visit` accepts and returns it.
 */
function searchRings(x0: number, z0: number, step: number, maxRadius: number, visit: (x: number, z: number) => boolean): BiomeHit | null {
  const rings = Math.ceil(maxRadius / step);
  for (let ring = 0; ring <= rings; ring++) {
    const r = ring * step;
    const count = ring === 0 ? 1 : ring * 8;
    for (let k = 0; k < count; k++) {
      let dx = 0;
      let dz = 0;
      if (ring > 0) {
        const side = ring * 2;
        const s = Math.floor(k / side);
        const t = (k % side) * step - r;
        if (s === 0) [dx, dz] = [t, -r];
        else if (s === 1) [dx, dz] = [r, t];
        else if (s === 2) [dx, dz] = [-t, r];
        else [dx, dz] = [-r, -t];
      }
      if (visit(x0 + dx, z0 + dz)) return { x: x0 + dx, z: z0 + dz, height: 0 };
    }
  }
  return null;
}

/** Slope (1 − normal.y) of the analytic shape at a position, from 4 m differences. */
function shapeSlope(shape: TerrainShape, x: number, z: number): number {
  const gx = (shape.heightAt(x + 4, z) - shape.heightAt(x - 4, z)) / 8;
  const gz = (shape.heightAt(x, z + 4) - shape.heightAt(x, z - 4)) / 8;
  return 1 - 1 / Math.sqrt(1 + gx * gx + gz * gz);
}

/** Indices of a biome group in the new set, written as names joined by '|' (e.g. 'taiga|deciduous'). */
export function parseBiomeGroup(group: string): number[] | null {
  const out: number[] = [];
  for (const name of group.split('|')) {
    const k = (NEW_BIOMES as readonly string[]).indexOf(name);
    if (k < 0) return null;
    out.push(k);
  }
  return out;
}

/**
 * Nearest spot (96 m rings) on land where the new biome weights (region map
 * plus overlays, analytic height) of group `a` and of group `b` are both at
 * least `minEach`; with `b` null, where group `a` alone is at least `minEach`.
 * Used for Stage A screenshots (`__world.findBiomeBorder('desert', 'mesa')`).
 */
export function findBiomeBorder(
  shape: TerrainShape,
  a: readonly number[],
  b: readonly number[] | null,
  x0: number,
  z0: number,
  minEach = 0.3,
  maxRadius = 24000,
): BiomeHit | null {
  const regions = shape.regions;
  const region = new Float64Array(REGION_BIOME_COUNT);
  const full = new Float64Array(NEW_BIOME_COUNT);
  const sum = (w: Float64Array, g: readonly number[]): number => g.reduce((s, k) => s + w[k], 0);
  const regionOnly = (g: readonly number[]): boolean => g.every((k) => k < REGION_BIOME_COUNT);
  const cheap = regionOnly(a) && (b === null || regionOnly(b));
  let height = 0;
  const hit = searchRings(x0, z0, 96, maxRadius, (x, z) => {
    regions.regionWeightsAt(x, z, region);
    // Region biomes keep at most their region share, so a cheap test rules most points out.
    if (cheap && (sum(region, a) < minEach || (b !== null && sum(region, b) < minEach))) return false;
    const h = shape.heightAt(x, z);
    if (h < 3) return false;
    const t0 = regions.temperature.at(x, z);
    composeBiomeWeights(region, t0, h, 0.1, full);
    if (sum(full, a) < minEach * 0.8 || (b !== null && sum(full, b) < minEach * 0.8)) return false;
    composeBiomeWeights(region, t0, h, shapeSlope(shape, x, z), full);
    if (sum(full, a) < minEach || (b !== null && sum(full, b) < minEach)) return false;
    height = h;
    return true;
  });
  if (!hit) return null;
  const gx = shape.heightAt(hit.x + 100, hit.z) - shape.heightAt(hit.x - 100, hit.z);
  const gz = shape.heightAt(hit.x, hit.z + 100) - shape.heightAt(hit.x, hit.z - 100);
  return { ...hit, height, uphillYaw: (Math.atan2(-gx, -gz) * 180) / Math.PI };
}
