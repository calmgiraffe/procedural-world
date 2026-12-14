import type { TerrainShape } from '../terrain/heightfield.ts';
import { BIOME_COUNT, BIOMES, biomeWeights, type BiomeName } from './legacyBiomes.ts';

export interface BiomeHit {
  x: number;
  z: number;
  height: number;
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
