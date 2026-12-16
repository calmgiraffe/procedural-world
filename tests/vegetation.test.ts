import { CHUNK_SIZE } from '../src/config.ts';
import { ChunkGenerator } from '../src/terrain/chunkGen.ts';
import { chunkHeightAt } from '../src/terrain/sampling.ts';
import { TREE_SCALE, placeVegetation, standAge } from '../src/vegetation/placement.ts';
import { buildModels, DISTANT_VERTS, MAX_DETAIL_VERTS, SIMPLE_VERTS, type ModelData } from '../src/vegetation/models.ts';
import {
  MAX_VEGETATION_HEIGHT,
  SP_JUNGLE,
  SPECIES_COUNT,
  TREE_VARIANTS,
  VEG_STRIDE,
  hasDistantModel,
  treeVariant,
  variantCount,
} from '../src/vegetation/species.ts';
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
    const n = variantCount(s);
    assert(n === (hasDistantModel(s) ? TREE_VARIANTS : 1), `species ${s}: ${n} variants`);
    assert(m.detail[s].length === n && m.simple[s].length === n && m.distant[s].length === n, `species ${s}: model lists don't match its ${n} variants`);
    for (let v = 0; v < n; v++) {
      const d = m.detail[s][v];
      assert(d.count > 0 && d.count % 3 === 0, `species ${s}/${v}: detail model is not a triangle list`);
      assert(d.count <= MAX_DETAIL_VERTS, `species ${s}/${v}: detail model has ${d.count} vertices (budget ${MAX_DETAIL_VERTS})`);
      assert(m.simple[s][v].count === SIMPLE_VERTS, `species ${s}/${v}: simplified model has ${m.simple[s][v].count} vertices`);
      const distant = m.distant[s][v];
      assert(hasDistantModel(s) === (distant !== null), `species ${s}/${v}: distant model presence`);
      if (distant) assert(distant.count === DISTANT_VERTS, `species ${s}/${v}: distant model has ${distant.count} vertices`);
    }
  }
});

function sameModel(a: ModelData, b: ModelData): boolean {
  if (a.count !== b.count) return false;
  for (const k of ['positions', 'normals', 'colors', 'wind'] as const) {
    const x = a[k];
    const y = b[k];
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  }
  return true;
}

test('tree variants are deterministic and differ from each other', () => {
  const a = buildModels();
  const b = buildModels();
  for (let s = 0; s < SPECIES_COUNT; s++) {
    for (let v = 0; v < variantCount(s); v++) {
      assert(sameModel(a.detail[s][v], b.detail[s][v]) && sameModel(a.simple[s][v], b.simple[s][v]), `species ${s}/${v}: models differ between builds`);
      const da = a.distant[s][v];
      const db = b.distant[s][v];
      assert(da === null ? db === null : db !== null && sameModel(da, db), `species ${s}/${v}: distant models differ between builds`);
      for (let w = 0; w < v; w++) {
        assert(!sameModel(a.detail[s][v], a.detail[s][w]), `species ${s}: variants ${w} and ${v} have the same detail model`);
        assert(!sameModel(a.simple[s][v], a.simple[s][w]), `species ${s}: variants ${w} and ${v} have the same simplified model`);
      }
    }
  }
});

test('tree variant decoding: float32 tints map to buckets as floor(t x 4), including 1', () => {
  const f = new Float32Array([0, 0.2499999, 0.25, 0.5, 0.7499999, 0.75, 0.9999999, 1]);
  const expect = [0, 0, 1, 2, 2, 3, 3, 3];
  for (let i = 0; i < f.length; i++) assert(treeVariant(f[i]) === expect[i], `tint ${f[i]} -> variant ${treeVariant(f[i])}, expected ${expect[i]}`);
  // A tint just below 1 in float64 rounds to 1 in the instance buffer: still the last variant.
  assert(treeVariant(new Float32Array([1 - 1e-9])[0]) === TREE_VARIANTS - 1, 'tint rounded to 1 must stay in range');
});

test('the tallest tree at its largest scale fits the vegetation bounds', () => {
  const m = buildModels();
  const maxScale = TREE_SCALE.young + TREE_SCALE.age + TREE_SCALE.spread;
  // Per-instance proportions stretch height by up to 1.15 (vegetation.vert.glsl).
  for (let s = 0; s < SPECIES_COUNT; s++) {
    if (!hasDistantModel(s)) continue;
    const scale = s === SP_JUNGLE ? 1.3 : maxScale;
    for (const d of m.detail[s]) {
      let top = 0;
      for (let i = 1; i < d.positions.length; i += 3) top = Math.max(top, d.positions[i]);
      assert(top * scale * 1.15 < MAX_VEGETATION_HEIGHT, `species ${s}: ${(top * scale * 1.15).toFixed(1)} m tall, bound ${MAX_VEGETATION_HEIGHT} m`);
    }
  }
});

test('tree scales stay in range and follow stand age', () => {
  let young = 0;
  let old = 0;
  for (const [cx, cz] of [[0, 0], [1, 13], [-5, 3], [6, 5]] as const) {
    const d = cx === 0 && cz === 0 ? FOREST : gen.generate(cx, cz);
    const v = d.vegetation;
    for (let k = 0; k < v.treeCount; k++) {
      const o = k * VEG_STRIDE;
      const scale = v.instances[o + 3];
      const max = v.instances[o + 5] === SP_JUNGLE ? 1.3 : TREE_SCALE.young + TREE_SCALE.age + TREE_SCALE.spread;
      assert(scale > 0.25 && scale <= max + 1e-6, `chunk ${cx},${cz} tree ${k}: scale ${scale}`);
      const age = standAge(SEED, cx * CHUNK_SIZE + v.instances[o], cz * CHUNK_SIZE + v.instances[o + 2]);
      assert(age >= 0 && age <= 1, `stand age ${age}`);
      if (age < 0.2) young++;
      if (age > 0.8) old++;
    }
  }
  assert(young > 0 && old > 0, `expected both young and old stands among the sampled trees (young ${young}, old ${old})`);
});
