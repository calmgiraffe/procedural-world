import type { TerrainShape } from './heightfield.ts';
import { BIOME_MARSH, REGION_BIOME_COUNT } from '../biomes/biomes.ts';
import type { BiomeRegions } from '../biomes/regions.ts';

export interface SpawnPoint {
  x: number;
  z: number;
}

/**
 * Finds a dry, fairly flat spot near the world origin to start at, walking
 * outward in square rings, never in (or blending into) marsh. Deterministic
 * per seed.
 */
export function findSpawn(shape: TerrainShape, regions: BiomeRegions, maxRadius = 40000): SpawnPoint {
  const step = 96;
  // On an island, search the island only (its square's half-diagonal).
  if (shape.islandSize > 0) maxRadius = Math.min(maxRadius, shape.islandSize * 0.71);
  const w = new Float64Array(REGION_BIOME_COUNT);
  const rings = Math.ceil(maxRadius / step);
  for (let ring = 0; ring <= rings; ring++) {
    const r = ring * step;
    const count = ring === 0 ? 1 : ring * 8;
    for (let k = 0; k < count; k++) {
      let x = 0;
      let z = 0;
      if (ring > 0) {
        // Perimeter of the square ring, starting at its north-west corner.
        const side = ring * 2;
        const s = Math.floor(k / side);
        const t = (k % side) * step - r;
        if (s === 0) [x, z] = [t, -r];
        else if (s === 1) [x, z] = [r, t];
        else if (s === 2) [x, z] = [-t, r];
        else [x, z] = [-r, -t];
      }
      const h = shape.heightAt(x, z);
      if (h < 6 || h > 160) continue;
      const hx = shape.heightAt(x + 8, z) - shape.heightAt(x - 8, z);
      const hz = shape.heightAt(x, z + 8) - shape.heightAt(x, z - 8);
      if (Math.hypot(hx, hz) / 16 >= 0.22) continue;
      if (regions.regionWeightsAt(x, z, w)[BIOME_MARSH] > 0) continue;
      return { x, z };
    }
  }
  return { x: 0, z: 0 };
}
