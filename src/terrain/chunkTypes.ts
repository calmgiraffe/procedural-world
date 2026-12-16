/**
 * Data a generation worker hands back for one chunk. Every array is posted
 * in the transfer list, so ownership moves to the main thread with no copy.
 */
import type { VegetationData } from '../vegetation/placement.ts';
import { type TownMeshData, townMeshTransferables } from '../towns/buildingMesh.ts';

export interface ChunkData {
  cx: number;
  cz: number;
  seed: number;
  /** CHUNK_SAMPLES^2 heights in meters, row-major (x fastest). */
  heights: Float32Array;
  /**
   * CHUNK_SAMPLES^2 x RGBA8:
   *  R,G = normal x,z (0..255 -> -1..1; y is reconstructed),
   *  B = droplet flow (log scale), A = erosion delta (128 = none, ±4 m range).
   */
  normals: Uint8Array;
  /**
   * CHUNK_SAMPLES^2 x RGBA8:
   *  R = sea-level temperature from the region map (TEMP_MIN..TEMP_MAX),
   *  G = moisture, B = forest clumping, A = macro colour variation.
   */
  climate: Uint8Array;
  /**
   * Region biome weights, BIOME_TEX_SIZE^2 texels every BIOME_TEX_SPACING m,
   * as two RGBA8 textures one after the other: biomes 0-3, then 4-7. A
   * texel's 8 bytes sum to 255 (see `quantizeRegionWeights`). The ocean,
   * coast and alpine overlays are computed per pixel in the shader.
   */
  biome: Uint8Array;
  /**
   * CHUNK_SAMPLES^2 x RGBA8, the town surface mask (see world/pads.ts):
   *  R = signed distance to the nearest street, G = to the nearest footprint
   *  or structure, B = paved street, A = reserved. 255, 255, 0, 0 away from towns.
   */
  surface: Uint8Array;
  minHeight: number;
  maxHeight: number;
  /** Placed plants and rocks (see vegetation/placement.ts). */
  vegetation: VegetationData;
  /** Buildings and structures owned by this chunk, as one mesh (null: none). */
  town: TownMeshData | null;
  /** Generation time in the worker, ms. */
  genMs: number;
}

export function chunkTransferables(d: ChunkData): ArrayBuffer[] {
  const out = [d.heights.buffer, d.normals.buffer, d.climate.buffer, d.biome.buffer, d.surface.buffer, d.vegetation.instances.buffer] as ArrayBuffer[];
  if (d.town) out.push(...townMeshTransferables(d.town));
  return out;
}

/** Packs signed normal components / erosion deltas into bytes. */
export function packSigned(v: number): number {
  const b = Math.round((v * 0.5 + 0.5) * 255);
  return b < 0 ? 0 : b > 255 ? 255 : b;
}

export function unpackSigned(b: number): number {
  return (b / 255) * 2 - 1;
}
