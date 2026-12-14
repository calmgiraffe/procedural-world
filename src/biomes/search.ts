import type { TerrainShape } from '../terrain/heightfield.ts';
import { BIOME_ALPINE, BIOME_COAST, BIOME_COUNT, BIOME_MARSH, BIOME_OCEAN, BIOMES, REGION_BIOME_COUNT, composeBiomeWeights, type BiomeName } from './biomes.ts';

export interface BiomeHit {
  x: number;
  z: number;
  height: number;
  /** Camera yaw (degrees, 0 looks toward −z) that faces uphill over about ±100 m. */
  uphillYaw?: number;
}

/**
 * Deterministic search for a spot that is clearly inside a biome of the
 * biome set (region map plus overlays), walking outward from (x0, z0) in
 * square rings of 160 m. Alpine returns the highest point among the first
 * ones found; marsh a point on its wet flat (at most 1.5 m high). Used by the screenshot and walk scripts and handy for
 * debugging (`__world.findBiome('desert')`).
 *
 * Heights come from the analytic shape (before erosion), which is close
 * enough for picking a location.
 */
export function findBiome(shape: TerrainShape, name: BiomeName, x0: number, z0: number, maxRadius = 24000): BiomeHit | null {
  const target = BIOMES.indexOf(name);
  if (target < 0) return null;
  const regions = shape.regions;
  const region = new Float64Array(REGION_BIOME_COUNT);
  const w = new Float64Array(BIOME_COUNT);
  const minWeight = target === BIOME_COAST ? 0.6 : 0.8;
  const overlay = target >= REGION_BIOME_COUNT;
  let best: BiomeHit | null = null;
  let stopAt = Infinity;
  searchRings(x0, z0, 160, maxRadius, (x, z) => {
    // Alpine: keep looking 1.5 km (in ring distance) past the first hit for a higher one.
    if (Math.max(Math.abs(x - x0), Math.abs(z - z0)) > stopAt) return true;
    // Region biomes keep at most their region share: a cheap test first.
    regions.regionWeightsAt(x, z, region);
    if (!overlay && region[target] < minWeight) return false;
    const h = shape.heightAt(x, z);
    if (target === BIOME_OCEAN ? h > 0 : h < 0) return false;
    // Marsh: on the wet flat, not on a bank above it.
    if (target === BIOME_MARSH && h > 1.5) return false;
    composeBiomeWeights(region, regions.temperature.at(x, z), h, shapeSlope(shape, x, z), w);
    if (w[target] < minWeight) return false;
    if (target !== BIOME_ALPINE) {
      best = { x, z, height: h };
      return true;
    }
    if (!best) stopAt = Math.max(Math.abs(x - x0), Math.abs(z - z0)) + 1500;
    if (!best || h > best.height) best = { x, z, height: h };
    return false;
  });
  return best;
}

/**
 * A meadow by a wood: flat, open grassland (grassland weight >= 0.9, slope
 * under 6% over ±12 m, dry ground) with deciduous forest (weight >= 0.6)
 * 50-160 m away. Returns the spot and the yaw that faces the wood, for
 * eye-level checks that need grass and full-detail trees in view.
 */
export function findMeadow(shape: TerrainShape, x0: number, z0: number, maxRadius = 24000): (BiomeHit & { yaw: number }) | null {
  const regions = shape.regions;
  const grassland = BIOMES.indexOf('grassland');
  const deciduous = BIOMES.indexOf('deciduous');
  const region = new Float64Array(REGION_BIOME_COUNT);
  const w = new Float64Array(BIOME_COUNT);
  let result: (BiomeHit & { yaw: number }) | null = null;
  searchRings(x0, z0, 48, maxRadius, (x, z) => {
    if (regions.regionWeightsAt(x, z, region)[grassland] < 0.9) return false;
    const h = shape.heightAt(x, z);
    if (h < 6 || h > 200) return false;
    for (const [dx, dz] of [[12, 0], [0, 12], [-12, 0], [0, -12]]) {
      if (Math.abs(shape.heightAt(x + dx, z + dz) - h) > 0.72) return false;
    }
    composeBiomeWeights(region, regions.temperature.at(x, z), h, shapeSlope(shape, x, z), w);
    if (w[grassland] < 0.9) return false;
    // The wood: the nearest direction with deciduous forest 50-160 m out.
    for (const r of [50, 80, 110, 140, 160]) {
      for (let a = 0; a < 16; a++) {
        const yaw = a * 22.5;
        const rad = (yaw * Math.PI) / 180;
        // Yaw 0 looks toward −z, 90 toward −x.
        const fx = x - Math.sin(rad) * r;
        const fz = z - Math.cos(rad) * r;
        if (regions.regionWeightsAt(fx, fz, region)[deciduous] < 0.6) continue;
        if (shape.heightAt(fx, fz) < 3) continue;
        result = { x, z, height: h, yaw };
        return true;
      }
    }
    return false;
  });
  return result;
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
    const k = (BIOMES as readonly string[]).indexOf(name);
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
  const full = new Float64Array(BIOME_COUNT);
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
