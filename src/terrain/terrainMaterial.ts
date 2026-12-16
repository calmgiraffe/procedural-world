import {
  DataArrayTexture,
  DataTexture,
  FloatType,
  LinearFilter,
  LinearMipmapLinearFilter,
  NearestFilter,
  RedFormat,
  RGBAFormat,
  ShaderMaterial,
  RepeatWrapping,
  UniformsLib,
  UniformsUtils,
  UnsignedByteType,
  Vector4,
  type IUniform,
} from 'three';
import { BIOME_TEX_SIZE, CELL_SIZE, CHUNK_CELLS, CHUNK_SAMPLES } from '../config.ts';
import { biomeGlsl } from '../biomes/biomes.ts';
import { Environment } from '../sky/environment.ts';
import type { WorldUniforms } from '../sky/worldUniforms.ts';
import { DETAIL_LAYER_COUNT } from './detailTextures.ts';
import { TEMP_MAX, TEMP_MIN } from './heightfield.ts';
import { FADE_FRACTION, MAX_VEGETATION_DISTANCE } from '../vegetation/species.ts';
import { SURFACE_RANGE, SURFACE_SCALE } from '../world/pads.ts';
import displaceGlsl from './shaders/displace.glsl?raw';
import vertGlsl from './shaders/terrain.vert.glsl?raw';
import depthVertGlsl from './shaders/terrainDepth.vert.glsl?raw';
import fragGlsl from './shaders/terrain.frag.glsl?raw';

export interface ChunkTextures {
  height: DataTexture;
  normal: DataTexture;
  climate: DataTexture;
  /** Region biome weights: biomes 0-3 and 4-7 (see ChunkData.biome). */
  biomeA: DataTexture;
  biomeB: DataTexture;
  /** Town surface mask (see ChunkData.surface). */
  surface: DataTexture;
}

function byteTexture(data: Uint8Array, size: number = CHUNK_SAMPLES): DataTexture {
  const t = new DataTexture(data, size, size, RGBAFormat, UnsignedByteType);
  t.minFilter = LinearFilter;
  t.magFilter = LinearFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

/** Wraps a chunk's arrays as GPU textures (no copies on the CPU side). */
export function createChunkTextures(heights: Float32Array, normals: Uint8Array, climate: Uint8Array, biome: Uint8Array, surface: Uint8Array): ChunkTextures {
  const height = new DataTexture(heights, CHUNK_SAMPLES, CHUNK_SAMPLES, RedFormat, FloatType);
  height.internalFormat = 'R32F';
  height.minFilter = NearestFilter;
  height.magFilter = NearestFilter;
  height.generateMipmaps = false;
  height.needsUpdate = true;
  const half = BIOME_TEX_SIZE * BIOME_TEX_SIZE * 4;
  return {
    height,
    normal: byteTexture(normals),
    climate: byteTexture(climate),
    biomeA: byteTexture(biome.subarray(0, half), BIOME_TEX_SIZE),
    biomeB: byteTexture(biome.subarray(half, 2 * half), BIOME_TEX_SIZE),
    surface: byteTexture(surface),
  };
}

export function disposeChunkTextures(t: ChunkTextures): void {
  t.height.dispose();
  t.normal.dispose();
  t.climate.dispose();
  t.biomeA.dispose();
  t.biomeB.dispose();
  t.surface.dispose();
}

/** Terrain-specific uniforms shared by every chunk material. */
interface TerrainShared {
  [name: string]: IUniform;
  uDetail: IUniform<DataArrayTexture>;
  uWireTint: IUniform<number>;
}

const DEFINES = {
  CHUNK_CELLS_I: CHUNK_CELLS,
  CELL_SIZE_F: CELL_SIZE.toFixed(1),
  TEMP_MIN: TEMP_MIN.toFixed(1),
  TEMP_MAX: TEMP_MAX.toFixed(1),
  // Maps the chunk texel-centre uv (CHUNK_SAMPLES texels) to the biome
  // textures' texel-centre uv (BIOME_TEX_SIZE texels over the same span).
  BIOME_UV_SCALE: ((CHUNK_SAMPLES / CHUNK_CELLS) * ((BIOME_TEX_SIZE - 1) / BIOME_TEX_SIZE)).toFixed(9),
  BIOME_UV_OFFSET: ((0.5 - (0.5 / CHUNK_CELLS) * (BIOME_TEX_SIZE - 1)) / BIOME_TEX_SIZE).toFixed(9),
  // Distant trees shrink away over the last part of their range; the
  // terrain's canopy tint fades in over the same span.
  TREE_FADE_START: (MAX_VEGETATION_DISTANCE * (1 - 2 * FADE_FRACTION)).toFixed(1),
  TREE_FADE_END: MAX_VEGETATION_DISTANCE.toFixed(1),
  SURFACE_RANGE: SURFACE_RANGE.toFixed(1),
  SURFACE_SCALE: SURFACE_SCALE.toFixed(1),
};

/** Wraps generated detail layers (see detailTextures.ts) as a mipmapped texture array. */
export function createDetailTexture(data: Uint8Array, size: number, anisotropy: number): DataArrayTexture {
  const t = new DataArrayTexture(data, size, size, DETAIL_LAYER_COUNT);
  t.format = RGBAFormat;
  t.type = UnsignedByteType;
  t.wrapS = RepeatWrapping;
  t.wrapT = RepeatWrapping;
  t.minFilter = LinearMipmapLinearFilter;
  t.magFilter = LinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = anisotropy;
  t.needsUpdate = true;
  return t;
}

/** Neutral stand-in (flat, mid-grey) until the generated textures arrive. */
function neutralDetailTexture(): DataArrayTexture {
  const size = 4;
  const data = new Uint8Array(size * size * 4 * DETAIL_LAYER_COUNT);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 128;
    data[i + 1] = 128;
    data[i + 2] = 128;
    data[i + 3] = 128;
  }
  return createDetailTexture(data, size, 1);
}

/** The per-chunk uniforms both the colour and the depth material read. */
export interface ChunkUniforms {
  [name: string]: IUniform;
  uHeight: IUniform<DataTexture>;
  uNormal: IUniform<DataTexture>;
  uClimate: IUniform<DataTexture>;
  uBiomeA: IUniform<DataTexture>;
  uBiomeB: IUniform<DataTexture>;
  uSurface: IUniform<DataTexture>;
  uLod: IUniform<Vector4>;
  uEdge: IUniform<Vector4>;
}

/**
 * Creates one material per chunk. All of them have identical shader source,
 * so three.js compiles a single program; only the per-chunk uniforms
 * (textures, LOD state) differ, and the shared uniforms are shared objects.
 */
export class TerrainMaterials {
  readonly terrain: TerrainShared = {
    uDetail: { value: neutralDetailTexture() },
    uWireTint: { value: 0 },
  };
  private readonly world: WorldUniforms;
  /** Light/shadow uniforms three.js fills in; shared by all chunk materials. */
  private readonly lights: Record<string, IUniform> = UniformsUtils.clone(UniformsLib.lights);
  private readonly vertexShader = `${displaceGlsl}\n${vertGlsl}`;
  private readonly fragmentShader =
    `#include <common>\n#include <packing>\n#include <shadowmap_pars_fragment>\n${Environment.glsl}\n${biomeGlsl()}\n${fragGlsl}`;
  private readonly depthVertexShader = `${displaceGlsl}\n${depthVertGlsl}`;
  private wireframe = false;
  private readonly live = new Set<ShaderMaterial>();

  constructor(world: WorldUniforms) {
    this.world = world;
  }

  chunkUniforms(tex: ChunkTextures): ChunkUniforms {
    return {
      uHeight: { value: tex.height },
      uNormal: { value: tex.normal },
      uClimate: { value: tex.climate },
      uBiomeA: { value: tex.biomeA },
      uBiomeB: { value: tex.biomeB },
      uSurface: { value: tex.surface },
      uLod: { value: new Vector4(1, 0, 5, 0) },
      uEdge: { value: new Vector4(1, 1, 1, 1) },
    };
  }

  create(chunk: ChunkUniforms): ShaderMaterial {
    const m = new ShaderMaterial({
      vertexShader: this.vertexShader,
      fragmentShader: this.fragmentShader,
      defines: DEFINES,
      lights: true,
      uniforms: { ...this.lights, ...this.world, ...this.terrain, ...chunk },
    });
    m.wireframe = this.wireframe;
    this.live.add(m);
    return m;
  }

  /** Depth-only material for the shadow pass, displaced exactly like the colour pass. */
  createDepth(chunk: ChunkUniforms): ShaderMaterial {
    return new ShaderMaterial({
      vertexShader: this.depthVertexShader,
      fragmentShader: 'void main() { gl_FragColor = vec4(1.0); }',
      defines: DEFINES,
      uniforms: { uHeight: chunk.uHeight, uLod: chunk.uLod, uEdge: chunk.uEdge },
    });
  }

  release(m: ShaderMaterial): void {
    this.live.delete(m);
    m.dispose();
  }

  setWireframe(on: boolean): void {
    this.wireframe = on;
    this.terrain.uWireTint.value = on ? 1 : 0;
    for (const m of this.live) m.wireframe = on;
  }

  /** Swaps in the generated detail textures (shared by every chunk). */
  setDetailTexture(t: DataArrayTexture): void {
    this.terrain.uDetail.value.dispose();
    this.terrain.uDetail.value = t;
  }
}
