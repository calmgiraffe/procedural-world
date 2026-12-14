import { CHUNK_SIZE } from '../src/config.ts';
import { ChunkGenerator } from '../src/terrain/chunkGen.ts';
import { chunkHeightAt } from '../src/terrain/sampling.ts';
import { placeVegetation } from '../src/vegetation/placement.ts';
import { buildModels, DISTANT_VERTS, SIMPLE_VERTS } from '../src/vegetation/models.ts';
import { SPECIES_COUNT, VEG_STRIDE, hasDistantModel } from '../src/vegetation/species.ts';
import { assert, test } from './harness.ts';

const SEED = 12345;
const gen = new ChunkGenerator(SEED);
// The spawn area for this seed: forest, grassland and beach.
const FOREST = gen.generate(0, 0);

test('vegetation placement is deterministic per seed and position', () => {
  const again = placeVegetation(SEED, 0, 0, FOREST.heights, FOREST.normals, FOREST.climate, gen.shape.regions);
  const v = FOREST.vegetation;
  assert(v.count > 100, `expected a wooded chunk, got ${v.count} instances`);
  assert(again.count === v.count && again.treeCount === v.treeCount, 'counts differ between runs');
  for (let i = 0; i < v.instances.length; i++) {
    assert(again.instances[i] === v.instances[i], `instance float ${i} differs between runs`);
  }
  const other = placeVegetation(SEED + 1, 0, 0, FOREST.heights, FOREST.normals, FOREST.climate, gen.shape.regions);
  let same = other.count === v.count;
  for (let i = 0; same && i < v.instances.length; i++) same = other.instances[i] === v.instances[i];
  assert(!same, 'a different seed placed identical vegetation');
});

test('every instance lies inside its chunk, on the ground, trees first', () => {
  for (const [cx, cz] of [[0, 0], [1, 13], [-5, 3], [6, 5]] as const) {
    const d = cx === 0 && cz === 0 ? FOREST : gen.generate(cx, cz);
    const v = d.vegetation;
    for (let k = 0; k < v.count; k++) {
      const o = k * VEG_STRIDE;
      const x = v.instances[o];
      const y = v.instances[o + 1];
      const z = v.instances[o + 2];
      const species = v.instances[o + 5];
      assert(x >= 0 && x < CHUNK_SIZE && z >= 0 && z < CHUNK_SIZE, `chunk ${cx},${cz} instance ${k} outside (${x}, ${z})`);
      const ground = chunkHeightAt(d.heights, x, z);
      // Feet are sunk a little (more for big rocks on slopes), never floating.
      assert(y <= ground + 1e-3 && y > ground - 3.5, `chunk ${cx},${cz} instance ${k}: y ${y} vs ground ${ground}`);
      assert(Number.isInteger(species) && species >= 0 && species < SPECIES_COUNT, `bad species ${species}`);
      assert(hasDistantModel(species) === k < v.treeCount, `instance ${k} (species ${species}) on the wrong side of treeCount ${v.treeCount}`);
    }
  }
});

test('vegetation models fit their vertex budgets', () => {
  const m = buildModels();
  for (let s = 0; s < SPECIES_COUNT; s++) {
    assert(m.detail[s].count > 0 && m.detail[s].count % 3 === 0, `species ${s}: detail model is not a triangle list`);
    assert(m.simple[s].count === SIMPLE_VERTS, `species ${s}: simplified model has ${m.simple[s].count} vertices`);
    const distant = m.distant[s];
    assert(hasDistantModel(s) === (distant !== null), `species ${s}: distant model presence`);
    if (distant) assert(distant.count === DISTANT_VERTS, `species ${s}: distant model has ${distant.count} vertices`);
  }
});
