/**
 * Grass around the camera: two rings of blades (dense near, sparser further
 * out) drawn as instanced triangles with no per-blade data; see
 * grass.vert.glsl. The CPU side only keeps a small terrain window (heights,
 * normals and climate copied from the loaded chunks, on the chunks' own 2 m
 * grid, plus the region biome weights interpolated there from the chunks'
 * 8 m textures) centred near the camera, and tells each ring which world
 * cells it covers.
 */
import {
  BufferAttribute,
  DataTexture,
  DoubleSide,
  FloatType,
  Group,
  InstancedBufferGeometry,
  Mesh,
  NearestFilter,
  RedFormat,
  RGBAFormat,
  ShaderMaterial,
  UniformsLib,
  UniformsUtils,
  UnsignedByteType,
  Vector2,
  Vector4,
  type DataArrayTexture,
  type IUniform,
  type Vector3,
} from 'three';
import { BIOME_TEX_SIZE, BIOME_TEX_SPACING, CELL_SIZE, CHUNK_SAMPLES, CHUNK_SIZE } from '../config.ts';
import { biomeGlsl } from '../biomes/biomes.ts';
import { Environment } from '../sky/environment.ts';
import type { WorldUniforms } from '../sky/worldUniforms.ts';
import { TEMP_MAX, TEMP_MIN } from '../terrain/heightfield.ts';
import { GRASS_CLEARANCE, SURFACE_RANGE, SURFACE_SCALE } from '../world/pads.ts';
import type { TerrainChunk } from '../terrain/terrainChunk.ts';
import vertGlsl from './shaders/grass.vert.glsl?raw';
import fragGlsl from './shaders/grass.frag.glsl?raw';

/** Grass is drawn by the main camera only (not in the water reflection). */
export const GRASS_LAYER = 2;

/** Terrain window: samples per edge, CELL_SIZE apart (odd: centred on a sample). */
const WINDOW_SAMPLES = 97;
const WINDOW_HALF = ((WINDOW_SAMPLES - 1) / 2) * CELL_SIZE;
/** The window re-centres (snapped to this step) once the camera is this far from its centre. */
const RECENTER_STEP = 16;
const RECENTER_DISTANCE = 24;
/** Above this height over the ground the blades are too small to matter. */
const MAX_VIEW_HEIGHT = 70;
/** Height stored for samples whose chunk isn't loaded (no grass there). */
const NO_GROUND = -1e4;

interface RingConfig {
  /** Distance between blade cells, m. */
  spacing: number;
  /** Blades end at this distance from the camera. */
  radius: number;
  /** The inner ring covers distances below this (0: none). */
  inner: number;
  /** Density thins from thin[0] to thin[1] m down to thin[2]; blades shrink from thin[3] m. */
  thin: [number, number, number, number];
  /** Blade half-width at the root, m. */
  width: number;
}

const RINGS: RingConfig[] = [
  { spacing: 0.2, radius: 20, inner: 0, thin: [11, 20, 0.25, 20], width: 0.042 },
  // A quarter of the density, matching where the inner ring ends.
  { spacing: 0.4, radius: 62, inner: 20, thin: [20, 62, 0.3, 46], width: 0.06 },
];

/** Window must hold every blade of the outer ring wherever the camera is inside the re-centre slack. */
const OUTER = Math.max(...RINGS.map((r) => r.radius + r.spacing));
if (OUTER + RECENTER_DISTANCE + 2 * CELL_SIZE > WINDOW_HALF) throw new Error('grass window too small');

interface Ring {
  config: RingConfig;
  n: number;
  mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  cell0: Vector2;
  offset: Vector2;
}

/** One blade: root pair, middle pair, tip; x = side (-1..1, tapering), y = height fraction. */
function bladeGeometry(instances: number): InstancedBufferGeometry {
  const g = new InstancedBufferGeometry();
  const pos = new Float32Array([-1, 0, 0, 1, 0, 0, -0.75, 0.45, 0, 0.75, 0.45, 0, 0, 1, 0]);
  g.setAttribute('position', new BufferAttribute(pos, 3));
  g.setIndex([0, 1, 2, 1, 3, 2, 2, 3, 4]);
  g.instanceCount = instances;
  return g;
}

export class Grass {
  private readonly heights = new Float32Array(WINDOW_SAMPLES * WINDOW_SAMPLES);
  private readonly normals = new Uint8Array(WINDOW_SAMPLES * WINDOW_SAMPLES * 4);
  private readonly climate = new Uint8Array(WINDOW_SAMPLES * WINDOW_SAMPLES * 4);
  /** Region biome weights 0-3 and 4-7 (as ChunkData.biome), bilinear from the chunks' 8 m texels. */
  private readonly biomeA = new Uint8Array(WINDOW_SAMPLES * WINDOW_SAMPLES * 4);
  private readonly biomeB = new Uint8Array(WINDOW_SAMPLES * WINDOW_SAMPLES * 4);
  /** Town surface mask (see ChunkData.surface): no blades on streets or footprints. */
  private readonly surface = new Uint8Array(WINDOW_SAMPLES * WINDOW_SAMPLES * 4);
  private readonly heightTex: DataTexture;
  private readonly normalTex: DataTexture;
  private readonly climateTex: DataTexture;
  private readonly biomeATex: DataTexture;
  private readonly biomeBTex: DataTexture;
  private readonly surfaceTex: DataTexture;
  private readonly rings: Ring[] = [];
  /** World x/z of the window centre (NaN: not filled yet). */
  private centreX = Number.NaN;
  private centreZ = Number.NaN;
  private dirty = true;
  private visible = false;

  constructor(root: Group, world: WorldUniforms, viewPos: Vector3, detail: IUniform<DataArrayTexture>) {
    this.heights.fill(NO_GROUND);
    this.heightTex = new DataTexture(this.heights, WINDOW_SAMPLES, WINDOW_SAMPLES, RedFormat, FloatType);
    this.heightTex.internalFormat = 'R32F';
    this.normalTex = new DataTexture(this.normals, WINDOW_SAMPLES, WINDOW_SAMPLES, RGBAFormat, UnsignedByteType);
    this.climateTex = new DataTexture(this.climate, WINDOW_SAMPLES, WINDOW_SAMPLES, RGBAFormat, UnsignedByteType);
    this.biomeATex = new DataTexture(this.biomeA, WINDOW_SAMPLES, WINDOW_SAMPLES, RGBAFormat, UnsignedByteType);
    this.biomeBTex = new DataTexture(this.biomeB, WINDOW_SAMPLES, WINDOW_SAMPLES, RGBAFormat, UnsignedByteType);
    this.surface.fill(255);
    this.surfaceTex = new DataTexture(this.surface, WINDOW_SAMPLES, WINDOW_SAMPLES, RGBAFormat, UnsignedByteType);
    for (const t of [this.heightTex, this.normalTex, this.climateTex, this.biomeATex, this.biomeBTex, this.surfaceTex]) {
      t.minFilter = NearestFilter;
      t.magFilter = NearestFilter;
      t.generateMipmaps = false;
      t.needsUpdate = true;
    }
    const lights: Record<string, IUniform> = UniformsUtils.clone(UniformsLib.lights);
    const shared: Record<string, IUniform> = {
      uGrassHeight: { value: this.heightTex },
      uGrassNormal: { value: this.normalTex },
      uGrassClimate: { value: this.climateTex },
      uGrassBiomeA: { value: this.biomeATex },
      uGrassBiomeB: { value: this.biomeBTex },
      uGrassSurface: { value: this.surfaceTex },
      uDetail: detail,
      uViewPos: { value: viewPos },
      uWind: { value: new Vector2(0.8, 0.6) },
    };
    for (const config of RINGS) {
      const n = Math.ceil((2 * (config.radius + config.spacing)) / config.spacing);
      const cell0 = new Vector2();
      const offset = new Vector2();
      const material = new ShaderMaterial({
        vertexShader: `${biomeGlsl()}\n${vertGlsl}`,
        fragmentShader: `#include <common>\n#include <packing>\n#include <shadowmap_pars_fragment>\n${Environment.glsl}\n${fragGlsl}`,
        defines: {
          CELL_SIZE_F: CELL_SIZE.toFixed(1),
          TEMP_MIN: TEMP_MIN.toFixed(1),
          TEMP_MAX: TEMP_MAX.toFixed(1),
          SURFACE_RANGE: SURFACE_RANGE.toFixed(1),
          SURFACE_SCALE: SURFACE_SCALE.toFixed(1),
          GRASS_CLEARANCE: GRASS_CLEARANCE.toFixed(2),
        },
        lights: true,
        side: DoubleSide,
        uniforms: {
          ...lights,
          ...world,
          ...shared,
          uSpacing: { value: config.spacing },
          uGridN: { value: n },
          uCell0: { value: cell0 },
          uOffset: { value: offset },
          uInner: { value: config.inner },
          uThin: { value: new Vector4(...config.thin) },
          uRadius: { value: config.radius },
          uWidth: { value: config.width },
        },
      });
      const mesh = new Mesh(bladeGeometry(n * n), material);
      mesh.frustumCulled = false;
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      mesh.matrixAutoUpdate = false;
      mesh.visible = false;
      mesh.layers.set(GRASS_LAYER);
      mesh.name = `grass ring ${config.spacing}`;
      root.add(mesh);
      this.rings.push({ config, n, mesh, cell0, offset });
    }
  }

  /** A chunk near the camera arrived or left: the window needs a refill. */
  onChunkChanged(c: TerrainChunk): void {
    if (Number.isNaN(this.centreX)) return;
    const dx = Math.max(c.originX - this.centreX, 0, this.centreX - (c.originX + CHUNK_SIZE));
    const dz = Math.max(c.originZ - this.centreZ, 0, this.centreZ - (c.originZ + CHUNK_SIZE));
    if (dx <= WINDOW_HALF && dz <= WINDOW_HALF) this.dirty = true;
  }

  /**
   * Per frame. `x/y/z` is the camera in world coordinates, `aboveGround` its
   * height over the terrain; `chunkAt` finds the loaded chunk at a position.
   */
  update(x: number, z: number, aboveGround: number, chunkAt: (x: number, z: number) => TerrainChunk | undefined): void {
    const visible = aboveGround < MAX_VIEW_HEIGHT;
    if (visible !== this.visible) {
      this.visible = visible;
      for (const r of this.rings) r.mesh.visible = visible;
    }
    if (!visible) return;
    if (this.dirty || !(Math.max(Math.abs(x - this.centreX), Math.abs(z - this.centreZ)) < RECENTER_DISTANCE)) {
      this.fill(Math.round(x / RECENTER_STEP) * RECENTER_STEP, Math.round(z / RECENTER_STEP) * RECENTER_STEP, chunkAt);
    }
    const ox = this.centreX - WINDOW_HALF;
    const oz = this.centreZ - WINDOW_HALF;
    for (const r of this.rings) {
      const s = r.config.spacing;
      const half = Math.floor(r.n / 2);
      const cx = Math.floor(x / s) - half;
      const cz = Math.floor(z / s) - half;
      r.cell0.set(cx, cz);
      r.offset.set(cx * s - ox, cz * s - oz);
    }
  }

  /**
   * Copies heights, normals and climate of the loaded chunks into the window
   * around (cx, cz), and interpolates their region biome weights there.
   */
  private fill(cx: number, cz: number, chunkAt: (x: number, z: number) => TerrainChunk | undefined): void {
    this.centreX = cx;
    this.centreZ = cz;
    this.dirty = false;
    const W = WINDOW_SAMPLES;
    const x0 = cx - WINDOW_HALF;
    const z0 = cz - WINDOW_HALF;
    for (let j = 0; j < W; j++) {
      const z = z0 + j * CELL_SIZE;
      let chunk: TerrainChunk | undefined;
      for (let i = 0; i < W; i++) {
        const x = x0 + i * CELL_SIZE;
        if (!chunk || x < chunk.originX || x >= chunk.originX + CHUNK_SIZE) chunk = chunkAt(x, z);
        const k = j * W + i;
        if (!chunk) {
          this.heights[k] = NO_GROUND;
          this.surface.fill(255, k * 4, k * 4 + 4);
          continue;
        }
        const si = Math.round((x - chunk.originX) / CELL_SIZE);
        const sj = Math.round((z - chunk.originZ) / CELL_SIZE);
        const sk = sj * CHUNK_SAMPLES + si;
        const d = chunk.data;
        this.heights[k] = d.heights[sk];
        for (let c = 0; c < 4; c++) {
          this.normals[k * 4 + c] = d.normals[sk * 4 + c];
          this.climate[k * 4 + c] = d.climate[sk * 4 + c];
          this.surface[k * 4 + c] = d.surface[sk * 4 + c];
        }
        // Bilinear between the 8 m biome texels, as the terrain's filtered lookup.
        const bu = (si * CELL_SIZE) / BIOME_TEX_SPACING;
        const bv = (sj * CELL_SIZE) / BIOME_TEX_SPACING;
        const bi = Math.min(Math.floor(bu), BIOME_TEX_SIZE - 2);
        const bj = Math.min(Math.floor(bv), BIOME_TEX_SIZE - 2);
        const fx = bu - bi;
        const fz = bv - bj;
        const o00 = (bj * BIOME_TEX_SIZE + bi) * 4;
        const o10 = o00 + 4;
        const o01 = o00 + BIOME_TEX_SIZE * 4;
        const o11 = o01 + 4;
        const second = BIOME_TEX_SIZE * BIOME_TEX_SIZE * 4;
        const bt = d.biome;
        for (let c = 0; c < 4; c++) {
          for (let half = 0; half < 2; half++) {
            const b0 = half * second + c;
            const top = bt[b0 + o00] + (bt[b0 + o10] - bt[b0 + o00]) * fx;
            const bottom = bt[b0 + o01] + (bt[b0 + o11] - bt[b0 + o01]) * fx;
            (half === 0 ? this.biomeA : this.biomeB)[k * 4 + c] = Math.round(top + (bottom - top) * fz);
          }
        }
      }
    }
    for (const t of [this.heightTex, this.normalTex, this.climateTex, this.biomeATex, this.biomeBTex, this.surfaceTex]) t.needsUpdate = true;
    for (const r of this.rings) {
      r.mesh.position.set(x0, 0, z0);
      r.mesh.updateMatrix();
    }
  }

  setWireframe(on: boolean): void {
    for (const r of this.rings) r.mesh.material.wireframe = on;
  }

  /** Stand-ins for shader warm-up. */
  warmUpObjects(): Mesh[] {
    return this.rings.map((r) => {
      const m = new Mesh(r.mesh.geometry, r.mesh.material);
      m.receiveShadow = true;
      m.layers.set(GRASS_LAYER);
      return m;
    });
  }
}
