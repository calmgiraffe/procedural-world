/**
 * Point sampling of a chunk's arrays at chunk-local coordinates (meters).
 * Pure: used by the main thread (collision, HUD) and by vegetation placement
 * in the workers, so both agree with what the terrain draws.
 */
import { CELL_SIZE, CHUNK_CELLS, CHUNK_SAMPLES } from '../config.ts';

/**
 * Height of the full-resolution (L0) surface: the same triangles the terrain
 * draws, split along the diagonal from sample (i, j) to (i + 1, j + 1).
 * Coordinates outside the chunk are clamped to its edge.
 */
export function chunkHeightAt(heights: Float32Array, x: number, z: number): number {
  const S = CHUNK_SAMPLES;
  let u = x / CELL_SIZE;
  let v = z / CELL_SIZE;
  u = u < 0 ? 0 : u > CHUNK_CELLS ? CHUNK_CELLS : u;
  v = v < 0 ? 0 : v > CHUNK_CELLS ? CHUNK_CELLS : v;
  let i = Math.floor(u);
  let j = Math.floor(v);
  if (i >= CHUNK_CELLS) i = CHUNK_CELLS - 1;
  if (j >= CHUNK_CELLS) j = CHUNK_CELLS - 1;
  const fx = u - i;
  const fz = v - j;
  const h00 = heights[j * S + i];
  const h11 = heights[(j + 1) * S + i + 1];
  if (fz >= fx) {
    const h01 = heights[(j + 1) * S + i];
    return h00 + (h11 - h01) * fx + (h01 - h00) * fz;
  }
  const h10 = heights[j * S + i + 1];
  return h00 + (h10 - h00) * fx + (h11 - h10) * fz;
}

/**
 * Bilinear sample of one channel of a CHUNK_SAMPLES^2 RGBA8 array, as 0..1.
 */
export function chunkByteAt(bytes: Uint8Array, x: number, z: number, channel: number): number {
  const S = CHUNK_SAMPLES;
  let u = x / CELL_SIZE;
  let v = z / CELL_SIZE;
  u = u < 0 ? 0 : u > CHUNK_CELLS ? CHUNK_CELLS : u;
  v = v < 0 ? 0 : v > CHUNK_CELLS ? CHUNK_CELLS : v;
  let i = Math.floor(u);
  let j = Math.floor(v);
  if (i >= CHUNK_CELLS) i = CHUNK_CELLS - 1;
  if (j >= CHUNK_CELLS) j = CHUNK_CELLS - 1;
  const fx = u - i;
  const fz = v - j;
  const o = (j * S + i) * 4 + channel;
  const a = bytes[o];
  const b = bytes[o + 4];
  const c = bytes[o + S * 4];
  const d = bytes[o + S * 4 + 4];
  const top = a + (b - a) * fx;
  const bottom = c + (d - c) * fx;
  return (top + (bottom - top) * fz) / 255;
}
