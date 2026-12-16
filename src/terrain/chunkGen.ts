import { BIOME_TEX_SIZE, BIOME_TEX_SPACING, CELL_SIZE, CHUNK_CELLS, CHUNK_SAMPLES, CHUNK_SIZE } from '../config.ts';
import { REGION_BIOME_COUNT, REGION_TEXTURES, quantizeRegionWeights } from '../biomes/biomes.ts';
import type { BiomeRegions } from '../biomes/regions.ts';
import { deriveSeed } from '../core/rng.ts';
import { TerrainShape } from './heightfield.ts';
import { EROSION, Eroder, erosionMargin, type ErosionParams } from './erosion.ts';
import { packSigned, type ChunkData } from './chunkTypes.ts';
import { placeVegetation } from '../vegetation/placement.ts';
import { type IslandPlan, planIsland } from '../world/islandPlan.ts';
import { PAD_ROAD, type Pad, applyPads, buildPads, fillSurface, padsBlock, padsIn } from '../world/pads.ts';
import { buildTownMesh, ownerChunk } from '../towns/buildingMesh.ts';

export interface GeneratorOptions {
  erosion?: boolean;
  /** Island size in m (see island.ts); 0 or absent is the infinite world. */
  island?: number;
  /** Test hook: simulate a wider margin than strictly required. */
  marginOverride?: number;
  erosionParams?: ErosionParams;
  /**
   * The island plan (see world/islandPlan.ts). Undefined: computed here for
   * an island (as Node tests do); null: no towns. Ignored for the infinite world.
   */
  plan?: IslandPlan | null;
  /** Test hook: false skips the town pads (terrain as before stage D2). */
  pads?: boolean;
  /** Test hook: false leaves the roads and tracks out of the pads (terrain as before stage R2). */
  roads?: boolean;
  /** Test hook: keep each chunk's heights from before the pads in `bareHeights`. */
  keepBare?: boolean;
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
  /** The island plan in use (null: none). */
  readonly plan: IslandPlan | null;
  private readonly pads: Pad[];
  private readonly applyTownPads: boolean;
  /** With `keepBare`: the last chunk's CHUNK_SAMPLES² heights before the pads. */
  readonly bareHeights: Float32Array | null;
  /** Chunks that own a building or structure (see ownerChunk). */
  private readonly townChunks = new Set<string>();
  private readonly cover: Float32Array;
  /** Erosion's change of height per sample (double, as the shading byte always used). */
  private readonly delta: Float64Array;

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
    this.cover = new Float32Array(n);
    this.delta = new Float64Array(n);
    this.plan = this.island > 0 ? (opts.plan === undefined ? planIsland(this.shape) : opts.plan) : null;
    this.pads = this.plan ? buildPads(this.plan).filter((p) => opts.roads !== false || p.kind !== PAD_ROAD) : [];
    this.applyTownPads = opts.pads ?? true;
    this.bareHeights = opts.keepBare ? new Float32Array(CHUNK_SAMPLES * CHUNK_SAMPLES) : null;
    for (const site of this.plan?.sites ?? []) {
      for (const r of [...site.buildings, ...site.structures, ...site.props]) this.townChunks.add(ownerChunk(r.x, r.z).join(','));
    }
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
    // Erosion's change of height, kept for the shading byte (pads replace the ground they cover).
    const delta = this.delta;
    if (this.erosion) {
      this.base.set(H);
      this.eroder.run(H, size, M, cellX0, cellZ0, this.erosionSeed, this.flow);
      for (let k = 0; k < size * size; k++) delta[k] = (H[k] ?? 0) - (this.base[k] ?? 0);
    }
    const x0 = cellX0 * CELL_SIZE;
    const z0 = cellZ0 * CELL_SIZE;
    const x1 = (cellX0 + size - 1) * CELL_SIZE;
    const z1 = (cellZ0 + size - 1) * CELL_SIZE;
    const pads = this.applyTownPads && this.pads.length > 0 ? padsIn(this.pads, x0, z0, x1, z1) : [];
    const cover = this.cover;
    const bare = this.bareHeights;
    if (bare) for (let j = 0; j < S; j++) bare.set(H.subarray((j + M) * size + M, (j + M) * size + M + S), j * S);
    if (pads.length > 0) applyPads(H, size, cellX0, cellZ0, pads, cover);
    else cover.fill(0);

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
        // Under pads, the stream marks and erosion's dirt and scree fade out.
        const keep = 1 - (cover[li] ?? 0);
        const f = (Math.log2(1 + this.flow[li]) / 7) * keep;
        normals[o + 2] = Math.round((f > 1 ? 1 : f) * 255);
        normals[o + 3] = this.erosion ? packSigned(((delta[li] ?? 0) * keep) / 4) : 128;
      }
    }
    this.shape.fillClimate(cx * CHUNK_CELLS, cz * CHUNK_CELLS, S, S, climate);
    const biome = new Uint8Array(REGION_TEXTURES * BIOME_TEX_SIZE * BIOME_TEX_SIZE * 4);
    fillBiomeTextures(this.shape.regions, cx, cz, biome);
    const surface = new Uint8Array(S * S * 4);
    fillSurface(surface, S, cx * CHUNK_CELLS, cz * CHUNK_CELLS, pads);
    const blocked = pads.length > 0 ? (x: number, z: number, built: number, street: number): boolean => padsBlock(pads, x, z, built, street) : null;
    const vegetation = placeVegetation(this.seed, cx, cz, heights, normals, climate, this.shape.regions, blocked);
    const town = this.plan && this.townChunks.has(`${cx},${cz}`) ? buildTownMesh(this.plan.sites, cx, cz, (x, z) => sampleGrid(H, size, cellX0, cellZ0, x, z)) : null;

    return {
      cx,
      cz,
      seed: this.seed,
      heights,
      normals,
      climate,
      biome,
      surface,
      minHeight,
      maxHeight,
      vegetation,
      town,
      genMs: performance.now() - t0,
    };
  }

  /** Read access to the padded working grid of the last generated chunk. */
  get paddedHeights(): { data: Float32Array; size: number; margin: number } {
    return { data: this.work, size: this.size, margin: this.margin };
  }
}

/** Bilinear height of the padded grid H (size², first cell at cellX0, cellZ0) at world (x, z), clamped to the grid. */
function sampleGrid(H: Float32Array, size: number, cellX0: number, cellZ0: number, x: number, z: number): number {
  let fx = x / CELL_SIZE - cellX0;
  let fz = z / CELL_SIZE - cellZ0;
  fx = fx < 0 ? 0 : fx > size - 1.001 ? size - 1.001 : fx;
  fz = fz < 0 ? 0 : fz > size - 1.001 ? size - 1.001 : fz;
  const i = Math.floor(fx);
  const j = Math.floor(fz);
  const tx = fx - i;
  const tz = fz - j;
  const k = j * size + i;
  const h00 = H[k] ?? 0;
  const h10 = H[k + 1] ?? 0;
  const h01 = H[k + size] ?? 0;
  const h11 = H[k + size + 1] ?? 0;
  return h00 + (h10 - h00) * tx + (h01 - h00) * tz + (h00 - h10 - h01 + h11) * tx * tz;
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
