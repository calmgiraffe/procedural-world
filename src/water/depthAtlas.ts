import { DataTexture, LinearFilter, NearestFilter, RedFormat, RepeatWrapping, UnsignedByteType, Vector2, type WebGLRenderer } from 'three';
import { CHUNK_CELLS, CHUNK_SAMPLES, CHUNK_SIZE } from '../config.ts';
import type { TerrainChunk } from '../terrain/terrainChunk.ts';

/** Chunk slots per atlas edge; chunk (cx, cz) lives in slot (cx mod 32, cz mod 32). */
export const ATLAS_SLOTS = 32;
/** World meters covered by the atlas before it wraps (larger than the unload diameter). */
export const ATLAS_WORLD = ATLAS_SLOTS * CHUNK_SIZE;
/** Texels per atlas edge: one per terrain sample (2 m). */
export const ATLAS_TEXELS = ATLAS_SLOTS * CHUNK_CELLS;
/** Depths are stored square-root encoded up to this many meters. */
export const ATLAS_MAX_DEPTH = 64;

function mod(a: number, n: number): number {
  return ((a % n) + n) % n;
}

/**
 * Water depth around the camera for the water surface shader (shore foam,
 * calmer shallows), in one wrapping texture: each loaded chunk writes its
 * depths into the slot its coordinates map to, so the texture works as a
 * toroidal window onto the world that never needs re-centring. A second,
 * tiny texture marks which slots hold a loaded chunk; the water is not drawn
 * where the terrain has not arrived yet.
 */
export class WaterDepthAtlas {
  readonly depth: DataTexture;
  readonly slots: DataTexture;
  /** uv offset of the render-space origin, fract(origin / ATLAS_WORLD). */
  readonly offset = new Vector2();
  private readonly slotData = new Uint8Array(ATLAS_SLOTS * ATLAS_SLOTS);
  private readonly slotOwner = new Float64Array(ATLAS_SLOTS * ATLAS_SLOTS).fill(Number.NaN);
  private readonly staging: DataTexture;
  private readonly stagingData = new Uint8Array(CHUNK_CELLS * CHUNK_CELLS);
  private readonly dst = new Vector2();
  private readonly renderer: WebGLRenderer;

  constructor(renderer: WebGLRenderer) {
    this.renderer = renderer;
    this.depth = new DataTexture(new Uint8Array(ATLAS_TEXELS * ATLAS_TEXELS), ATLAS_TEXELS, ATLAS_TEXELS, RedFormat, UnsignedByteType);
    this.depth.wrapS = RepeatWrapping;
    this.depth.wrapT = RepeatWrapping;
    this.depth.minFilter = LinearFilter;
    this.depth.magFilter = LinearFilter;
    this.depth.generateMipmaps = false;
    this.depth.unpackAlignment = 1;
    this.depth.needsUpdate = true;
    renderer.initTexture(this.depth);
    // The initial contents are only needed for the first upload.
    this.depth.image.data = null;

    this.slots = new DataTexture(this.slotData, ATLAS_SLOTS, ATLAS_SLOTS, RedFormat, UnsignedByteType);
    this.slots.wrapS = RepeatWrapping;
    this.slots.wrapT = RepeatWrapping;
    this.slots.minFilter = NearestFilter;
    this.slots.magFilter = NearestFilter;
    this.slots.generateMipmaps = false;
    this.slots.unpackAlignment = 1;
    this.slots.needsUpdate = true;

    // Never uploaded itself: copyTextureToTexture then streams its array
    // straight into the atlas region with texSubImage2D.
    this.staging = new DataTexture(this.stagingData, CHUNK_CELLS, CHUNK_CELLS, RedFormat, UnsignedByteType);
    this.staging.unpackAlignment = 1;
  }

  /** Writes a newly loaded chunk's water depths into its slot. */
  add(chunk: TerrainChunk): void {
    const H = chunk.data.heights;
    const out = this.stagingData;
    const S = CHUNK_SAMPLES;
    const n = CHUNK_CELLS;
    const inv = 1 / ATLAS_MAX_DEPTH;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const d = -H[j * S + i];
        out[j * n + i] = d <= 0 ? 0 : d >= ATLAS_MAX_DEPTH ? 255 : Math.round(Math.sqrt(d * inv) * 255);
      }
    }
    const sx = mod(chunk.cx, ATLAS_SLOTS);
    const sz = mod(chunk.cz, ATLAS_SLOTS);
    this.dst.set(sx * n, sz * n);
    this.renderer.copyTextureToTexture(this.staging, this.depth, null, this.dst);
    const s = sz * ATLAS_SLOTS + sx;
    this.slotOwner[s] = chunk.key;
    this.slotData[s] = 255;
    this.slots.needsUpdate = true;
  }

  remove(chunk: TerrainChunk): void {
    const s = mod(chunk.cz, ATLAS_SLOTS) * ATLAS_SLOTS + mod(chunk.cx, ATLAS_SLOTS);
    if (this.slotOwner[s] !== chunk.key) return;
    this.slotOwner[s] = Number.NaN;
    this.slotData[s] = 0;
    this.slots.needsUpdate = true;
  }

  /** Follows the floating origin (render space = world - origin). */
  setOrigin(originX: number, originZ: number): void {
    this.offset.set(mod(originX, ATLAS_WORLD) / ATLAS_WORLD, mod(originZ, ATLAS_WORLD) / ATLAS_WORLD);
  }

  dispose(): void {
    this.depth.dispose();
    this.slots.dispose();
  }
}
