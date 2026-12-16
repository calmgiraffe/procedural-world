/** Island plans shared by the stage D tests (each computed once per run). */
import { TerrainShape } from '../src/terrain/heightfield.ts';
import { type IslandPlan, planIsland } from '../src/world/islandPlan.ts';
import { assert } from './harness.ts';

export interface Planned {
  shape: TerrainShape;
  plan: IslandPlan;
}

const cache = new Map<string, Planned>();

export function planned(seed: number, size: number): Planned {
  const key = `${seed}/${size}`;
  let p = cache.get(key);
  if (!p) {
    const shape = new TerrainShape(seed, { island: size });
    const plan = planIsland(shape);
    assert(plan !== null, `seed ${seed} size ${size}: a plan`);
    cache.set(key, (p = { shape, plan }));
  }
  return p;
}
