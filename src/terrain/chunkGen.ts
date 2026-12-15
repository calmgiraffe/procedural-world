import { BIOME_TEX_SIZE, BIOME_TEX_SPACING, CELL_SIZE, CHUNK_CELLS, CHUNK_SAMPLES, CHUNK_SIZE } from '../config.ts';
import { REGION_BIOME_COUNT, REGION_TEXTURES, quantizeRegionWeights } from '../biomes/biomes.ts';
import type { BiomeRegions } from '../biomes/regions.ts';
import { deriveSeed } from '../core/rng.ts';
import { TerrainShape } from './heightfield.ts';
import { EROSION, Eroder, erosionMargin, type ErosionParams } from './erosion.ts';
import { packSigned, type ChunkData } from './chunkTypes.ts';
import { placeVegetation } from '../vegetation/placement.ts';

export interface GeneratorOptions {
  erosion?: boolean;
  /** Island size in m (see island.ts); 0 or absent is the infinite world. */
  island?: number;
  /** Test hook: simulate a wider margin than strictly required. */
  marginOverride?: number;
  erosionParams?: ErosionParams;
}

/**
 * Pure chunk generation: (seed, cx, cz) -> ChunkData.
 * Runs inside workers and in Node tests. Buffers are reused between chunks.
 */
export class ChunkGenerator {
  readonly seed: number;
  readonly erosion: boolean;
  /** Island size in m after clamping, 0 for the infinite world. */
  readonly island: number;
  readonly margin: number;
  readonly shape: TerrainShape;
  private readonly eroder: Eroder;
  private readonly size: number;
  private readonly work: Float32Array;
  private readonly base: Float32Array;
  private readonly flow: Float32Array;
  private readonly erosionSeed: number;

  constructor(seed: number, opts: GeneratorOptions = {}) {
    this.seed = seed;
    this.erosion = opts.erosion ?? true;
    const params = opts.erosionParams ?? EROSION;
    this.margin = opts.marginOverride ?? (this.erosion ? erosionMargin(params) : 1);
    this.shape = new TerrainShape(seed, { island: opts.island ?? 0 });
    this.island = this.shape.islandSize;
    this.eroder = new Eroder(params);
    this.size = CHUNK_SAMPLES + 2 * this.margin;
    const n = this.size * this.size;
    this.work = new Float32Array(n);
    this.base = new Float32Array(n);
    this.flow = new Float32Array(n);
    this.erosionSeed = deriveSeed(seed, 101);
  }

  generate(cx: number, cz: number): ChunkData {
    const t0 = performance.now();
    const S = CHUNK_SAMPLES;
    const M = this.margin;
    const size = this.size;
    const H = this.work;
    const cellX0 = cx * CHUNK_CELLS - M;
    const cellZ0 = cz * CHUNK_CELLS - M;

    this.shape.fillHeights(cellX0, cellZ0, size, size, H);
    this.flow.fill(0);
    if (this.erosion) {
      this.base.set(H);
      this.eroder.run(H, size, M, cellX0, cellZ0, this.erosionSeed, this.flow);
    }

    const heights = new Float32Array(S * S);
    const normals = new Uint8Array(S * S * 4);
    const climate = new Uint8Array(S * S * 4);
    const inv2 = 1 / (2 * CELL_SIZE);
    let minHeight = Infinity;
    let maxHeight = -Infinity;
    for (let j = 0; j < S; j++) {
      for (let i = 0; i < S; i++) {
        const li = (j + M) * size + (i + M);
        const h = H[li];
        heights[j * S + i] = h;
        if (h < minHeight) minHeight = h;
        if (h > maxHeight) maxHeight = h;
        // Central differences read the margin, so border normals match neighbours.
        const dx = (H[li + 1] - H[li - 1]) * inv2;
        const dz = (H[li + size] - H[li - size]) * inv2;
        const inv = 1 / Math.sqrt(dx * dx + 1 + dz * dz);
        const o = (j * S + i) * 4;
        normals[o] = packSigned(-dx * inv);
        normals[o + 1] = packSigned(-dz * inv);
        const f = Math.log2(1 + this.flow[li]) / 7;
        normals[o + 2] = Math.round((f > 1 ? 1 : f) * 255);
        normals[o + 3] = this.erosion ? packSigned((h - this.base[li]) / 4) : 128;
      }
    }
    this.shape.fillClimate(cx * CHUNK_CELLS, cz * CHUNK_CELLS, S, S, climate);
    const biome = new Uint8Array(REGION_TEXTURES * BIOME_TEX_SIZE * BIOME_TEX_SIZE * 4);
    fillBiomeTextures(this.shape.regions, cx, cz, biome);
    const vegetation = placeVegetation(this.seed, cx, cz, heights, normals, climate, this.shape.regions);

    return {
      cx,
      cz,
      seed: this.seed,
      heights,
      normals,
      climate,
      biome,
      minHeight,
      maxHeight,
      vegetation,
      genMs: performance.now() - t0,
    };
  }

  /** Read access to the padded working grid of the last generated chunk. */
  get paddedHeights(): { data: Float32Array; size: number; margin: number } {
    return { data: this.work, size: this.size, margin: this.margin };
  }
}

const regionScratch = new Float64Array(REGION_BIOME_COUNT);

/**
 * Region weight textures of chunk (cx, cz) (see `ChunkData.biome`). Texels
 * sit at exact world positions shared with the neighbouring chunks, so the
 * border texels are bit-identical.
 */
export function fillBiomeTextures(regions: BiomeRegions, cx: number, cz: number, out: Uint8Array): void {
  const N = BIOME_TEX_SIZE;
  const second = N * N * 4;
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      regions.regionWeightsAt(cx * CHUNK_SIZE + i * BIOME_TEX_SPACING, cz * CHUNK_SIZE + j * BIOME_TEX_SPACING, regionScratch);
      const o = (j * N + i) * 4;
      quantizeRegionWeights(regionScratch, out, o, second + o);
    }
  }
}
