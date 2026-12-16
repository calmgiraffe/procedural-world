/**
 * Draws the placed vegetation of every loaded chunk.
 *
 * - Simplified and distant models: per chunk, one draw each for all of its
 *   instances, whatever the species. The vertex shader pulls each instance's
 *   model from a small float texture by gl_VertexID, so mixing species costs
 *   no extra draw calls. The two draws share the chunk's instance buffer
 *   (trees first, so the distant draw just uses a shorter instance count).
 * - Full-detail models: one camera-centred draw per species and model
 *   variant, whose instance buffer is refilled on the CPU from nearby chunks
 *   as the camera moves.
 *
 * Which level draws an instance is decided per instance on the GPU from its
 * distance to the camera, so every instance is drawn exactly once.
 */
import {
  BufferAttribute,
  DataTexture,
  DynamicDrawUsage,
  FloatType,
  Group,
  InstancedBufferGeometry,
  InstancedInterleavedBuffer,
  InterleavedBufferAttribute,
  Mesh,
  NearestFilter,
  RGBAFormat,
  ShaderMaterial,
  Sphere,
  UniformsLib,
  UniformsUtils,
  Vector3,
  Vector4,
  type IUniform,
  type Object3D,
} from 'three';
import { CHUNK_SIZE } from '../config.ts';
import { Environment } from '../sky/environment.ts';
import type { WorldUniforms } from '../sky/worldUniforms.ts';
import type { TerrainChunk } from '../terrain/terrainChunk.ts';
import { buildModels, DISTANT_VERTS, SIMPLE_VERTS, type ModelData } from './models.ts';
import {
  FADE_FRACTION,
  MAX_DETAIL_DISTANCE,
  MAX_SIMPLE_DISTANCE,
  MAX_VEGETATION_HEIGHT,
  MIN_DETAIL_DISTANCE,
  SIMPLE_SHADOW_END,
  SP_BROADLEAF,
  SP_CACTUS,
  SP_CONIFER,
  SP_DEAD,
  SP_JUNGLE,
  SP_PALM,
  SP_ROCK,
  SPECIES_COUNT,
  SPECIES_RANGES,
  TREE_VARIANTS,
  VEG_STRIDE,
  hasDistantModel,
  treeVariant,
  variantCount,
} from './species.ts';
import vertGlsl from './shaders/vegetation.vert.glsl?raw';
import fragGlsl from './shaders/vegetation.frag.glsl?raw';

/** The detail buffers are refilled once the camera is this far from the last fill (m). */
const REFILL_DISTANCE = 8;
/** Extra radius around each species' detail range when filling (> REFILL_DISTANCE). */
const FILL_MARGIN = 12;
const INITIAL_DETAIL_CAPACITY = 2048;

/** Distant models: drawn from where trees' simplified models end... */
const DISTANT_START = Math.min(...SPECIES_RANGES.filter((_, s) => hasDistantModel(s)).map((r) => r.simple));
/** ...out to here. */
const DISTANT_END = Math.max(...SPECIES_RANGES.map((r) => r.distant));

/** First detail draw of each species; its variants follow (see detailIndex). */
const DETAIL_BASE: number[] = [];
for (let s = 0, n = 0; s < SPECIES_COUNT; n += variantCount(s), s++) DETAIL_BASE.push(n);
const DETAIL_DRAWS = DETAIL_BASE[SPECIES_COUNT - 1] + variantCount(SPECIES_COUNT - 1);

/** Detail draw of an instance from its species and tint. */
function detailIndex(species: number, tint: number): number {
  return DETAIL_BASE[species] + (variantCount(species) > 1 ? treeVariant(tint) : 0);
}

/** First texture row of a model: 3 rows per (species, variant); distant models after all simplified ones. */
const DISTANT_ROW = SPECIES_COUNT * TREE_VARIANTS * 3;
function modelRow(species: number, variant: number): number {
  return (species * TREE_VARIANTS + variant) * 3;
}

/** Per-species instance tint, mixed from A (tint 0) to B (tint 1). */
const TINT_A: [number, number, number][] = [
  [0.78, 0.85, 0.85], // conifer: darker, bluer
  [0.85, 0.95, 0.78], // broadleaf: deep green
  [0.9, 0.95, 0.9], // palm
  [0.85, 0.9, 0.9], // cactus
  [1.0, 1.0, 1.0], // bush: lush
  [0.82, 0.82, 0.85], // rock: cool grey
  [0.85, 1.0, 0.85], // jungle: deep green
  [0.8, 0.76, 0.72], // dead tree: dark weathered wood
  [0.9, 1.0, 0.85], // reeds: fresh green
];
const TINT_B: [number, number, number][] = [
  [1.15, 1.15, 1.0], // conifer: lighter
  [1.35, 1.18, 0.62], // broadleaf: yellow-green
  [1.15, 1.1, 0.9], // palm
  [1.1, 1.1, 0.95], // cactus
  [2.4, 1.05, 1.5], // bush: dry olive-brown scrub
  [1.5, 1.12, 0.78], // rock: warm sandstone
  [1.15, 1.2, 0.8], // jungle: lighter, yellower
  [2.0, 1.95, 1.85], // dead tree: sun-bleached grey
  [2.2, 1.6, 1.0], // reeds: dry straw
];

/** A mesh with its own (chunk-sized) bounds for frustum culling; see ChunkMesh. */
class VegetationMesh extends Mesh<InstancedBufferGeometry, ShaderMaterial> {
  readonly boundingSphere: Sphere;

  constructor(geometry: InstancedBufferGeometry, material: ShaderMaterial, sphere: Sphere) {
    super(geometry, material);
    this.boundingSphere = sphere;
    this.matrixAutoUpdate = false;
  }
}

interface ChunkVegetation {
  key: number;
  originX: number;
  originZ: number;
  minY: number;
  maxY: number;
  instances: Float32Array;
  count: number;
  treeCount: number;
  simple: VegetationMesh;
  distant: VegetationMesh | null;
}

interface DetailDraw {
  mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  buffer: InstancedInterleavedBuffer;
  capacity: number;
  count: number;
}

/** Packs the simplified and distant models of every species and variant into one float texture. */
function modelTexture(simple: ModelData[][], distant: (ModelData | null)[][]): DataTexture {
  const width = Math.max(SIMPLE_VERTS, DISTANT_VERTS);
  const rows = DISTANT_ROW * 2;
  const data = new Float32Array(width * rows * 4);
  const put = (m: ModelData, firstRow: number): void => {
    for (let v = 0; v < m.count; v++) {
      const o0 = (firstRow * width + v) * 4;
      const o1 = ((firstRow + 1) * width + v) * 4;
      const o2 = ((firstRow + 2) * width + v) * 4;
      data[o0] = m.positions[v * 3];
      data[o0 + 1] = m.positions[v * 3 + 1];
      data[o0 + 2] = m.positions[v * 3 + 2];
      data[o0 + 3] = m.wind[v];
      data[o1] = m.normals[v * 3];
      data[o1 + 1] = m.normals[v * 3 + 1];
      data[o1 + 2] = m.normals[v * 3 + 2];
      data[o1 + 3] = m.colors[v * 4 + 3];
      data[o2] = m.colors[v * 4];
      data[o2 + 1] = m.colors[v * 4 + 1];
      data[o2 + 2] = m.colors[v * 4 + 2];
    }
  };
  for (let s = 0; s < SPECIES_COUNT; s++) {
    for (let v = 0; v < variantCount(s); v++) {
      put(simple[s][v], modelRow(s, v));
      const d = distant[s][v];
      if (d) put(d, DISTANT_ROW + modelRow(s, v));
    }
  }
  const t = new DataTexture(data, width, rows, RGBAFormat, FloatType);
  t.minFilter = NearestFilter;
  t.magFilter = NearestFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  return t;
}

export class Vegetation {
  /** Main-camera position in render space: drives every level-of-detail choice. */
  readonly viewPos = new Vector3();
  private readonly root: Group;
  private readonly chunks = new Map<number, ChunkVegetation>();
  private readonly shared: Record<string, IUniform>;
  private readonly lights: Record<string, IUniform> = UniformsUtils.clone(UniformsLib.lights);
  private readonly world: WorldUniforms;
  private readonly simpleMaterial: ShaderMaterial;
  private readonly simpleDepth: ShaderMaterial;
  private readonly distantMaterial: ShaderMaterial;
  private readonly distantDepth: ShaderMaterial;
  private readonly detailMaterial: ShaderMaterial;
  private readonly detailDepth: ShaderMaterial;
  private readonly models = buildModels();
  private readonly zeroPositions = new Float32Array(Math.max(SIMPLE_VERTS, DISTANT_VERTS) * 3);
  /** Per detail draw (see detailIndex): its model and its draw. */
  private readonly detailModels: ModelData[] = [];
  private readonly detail: DetailDraw[] = [];
  /** World x/z the detail buffers were filled around (NaN: refill now). */
  private fillX = Number.NaN;
  private fillZ = Number.NaN;
  private detailDirty = true;
  /** Instances drawn at full detail after the last fill (stats). */
  detailInstances = 0;

  constructor(root: Group, world: WorldUniforms) {
    this.root = root;
    this.world = world;
    const models = modelTexture(this.models.simple, this.models.distant);
    this.shared = {
      uViewPos: { value: this.viewPos },
      uRanges: { value: SPECIES_RANGES.map((r) => new Vector4(r.detail, r.simple, r.distant, 0)) },
      uTintA: { value: TINT_A.map(([r, g, b]) => new Vector3(r, g, b)) },
      uTintB: { value: TINT_B.map(([r, g, b]) => new Vector3(r, g, b)) },
      uWind: { value: new Vector3(0.8, 0.6, 0.3) },
      uModels: { value: models },
    };
    this.simpleMaterial = this.material(1, false, 0);
    this.simpleDepth = this.material(1, true, 0);
    this.distantMaterial = this.material(2, false, DISTANT_ROW);
    this.distantDepth = this.material(2, true, DISTANT_ROW);
    this.detailMaterial = this.material(0, false, 0);
    this.detailDepth = this.material(0, true, 0);
    for (let s = 0; s < SPECIES_COUNT; s++) {
      for (let v = 0; v < variantCount(s); v++) this.detailModels.push(this.models.detail[s][v]);
    }
    for (let i = 0; i < DETAIL_DRAWS; i++) this.detail.push(this.createDetailDraw(i, INITIAL_DETAIL_CAPACITY));
  }

  private material(lod: number, depthOnly: boolean, modelRow: number): ShaderMaterial {
    const defines: Record<string, string | number> = {
      VEG_LOD: lod,
      SPECIES_COUNT,
      SP_ROCK,
      SP_DEAD,
      SP_CONIFER,
      SP_BROADLEAF,
      SP_JUNGLE,
      TREE_VARIANTS,
      FADE_FRACTION: FADE_FRACTION.toFixed(3),
      SIMPLE_SHADOW_END: SIMPLE_SHADOW_END.toFixed(1),
    };
    if (depthOnly) defines.DEPTH_ONLY = 1;
    const uniforms: Record<string, IUniform> = { ...this.shared, uTime: this.world.uTime, uModelRow: { value: modelRow } };
    if (depthOnly) {
      return new ShaderMaterial({
        vertexShader: vertGlsl,
        fragmentShader: 'void main() { gl_FragColor = vec4(1.0); }',
        defines,
        uniforms,
      });
    }
    return new ShaderMaterial({
      vertexShader: vertGlsl,
      fragmentShader: `#include <common>\n#include <packing>\n#include <shadowmap_pars_fragment>\n${Environment.glsl}\n${fragGlsl}`,
      defines,
      lights: true,
      uniforms: { ...this.lights, ...this.world, ...uniforms },
    });
  }

  private createDetailDraw(index: number, capacity: number): DetailDraw {
    const m = this.detailModels[index];
    const g = new InstancedBufferGeometry();
    g.setAttribute('position', new BufferAttribute(m.positions, 3));
    g.setAttribute('normal', new BufferAttribute(m.normals, 3));
    g.setAttribute('aColor', new BufferAttribute(m.colors, 4));
    g.setAttribute('aWind', new BufferAttribute(m.wind, 1));
    const buffer = new InstancedInterleavedBuffer(new Float32Array(capacity * VEG_STRIDE), VEG_STRIDE, 1);
    buffer.setUsage(DynamicDrawUsage);
    g.setAttribute('iPosScale', new InterleavedBufferAttribute(buffer, 4, 0));
    g.setAttribute('iParams', new InterleavedBufferAttribute(buffer, 4, 4));
    g.instanceCount = 0;
    const mesh = new Mesh(g, this.detailMaterial);
    mesh.customDepthMaterial = this.detailDepth;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    // Surrounds the camera: always potentially in view.
    mesh.frustumCulled = false;
    mesh.visible = false;
    mesh.matrixAutoUpdate = false;
    mesh.name = `vegetation detail ${index}`;
    this.root.add(mesh);
    return { mesh, buffer, capacity, count: 0 };
  }

  onChunkAdded(c: TerrainChunk): void {
    const v = c.data.vegetation;
    if (v.count === 0) return;
    const buffer = new InstancedInterleavedBuffer(v.instances, VEG_STRIDE, 1);
    const iPosScale = new InterleavedBufferAttribute(buffer, 4, 0);
    const iParams = new InterleavedBufferAttribute(buffer, 4, 4);
    const minY = c.data.minHeight - 2;
    const maxY = c.data.maxHeight + MAX_VEGETATION_HEIGHT;
    const half = CHUNK_SIZE / 2;
    const halfY = (maxY - minY) / 2;
    const sphere = new Sphere(new Vector3(half, (minY + maxY) / 2, half), Math.sqrt(2 * (half + 6) * (half + 6) + halfY * halfY));

    const make = (verts: number, count: number, material: ShaderMaterial, depth: ShaderMaterial, castShadow: boolean): VegetationMesh => {
      const g = new InstancedBufferGeometry();
      // Only the vertex count matters: models are pulled from a texture.
      g.setAttribute('position', new BufferAttribute(this.zeroPositions.subarray(0, verts * 3), 3));
      g.setAttribute('iPosScale', iPosScale);
      g.setAttribute('iParams', iParams);
      g.instanceCount = count;
      const mesh = new VegetationMesh(g, material, sphere);
      mesh.customDepthMaterial = depth;
      mesh.castShadow = castShadow;
      mesh.receiveShadow = true;
      mesh.position.set(c.originX, 0, c.originZ);
      mesh.updateMatrix();
      mesh.visible = false;
      this.root.add(mesh);
      return mesh;
    };

    const entry: ChunkVegetation = {
      key: c.key,
      originX: c.originX,
      originZ: c.originZ,
      minY,
      maxY,
      instances: v.instances,
      count: v.count,
      treeCount: v.treeCount,
      simple: make(SIMPLE_VERTS, v.count, this.simpleMaterial, this.simpleDepth, true),
      distant: v.treeCount > 0 ? make(DISTANT_VERTS, v.treeCount, this.distantMaterial, this.distantDepth, false) : null,
    };
    entry.simple.name = `vegetation ${c.cx},${c.cz}`;
    this.chunks.set(c.key, entry);
    if (this.nearDetail(entry)) this.detailDirty = true;
  }

  onChunkRemoved(c: TerrainChunk): void {
    const entry = this.chunks.get(c.key);
    if (!entry) return;
    this.chunks.delete(c.key);
    for (const m of [entry.simple, entry.distant]) {
      if (!m) continue;
      m.removeFromParent();
      m.geometry.dispose();
    }
    if (this.nearDetail(entry)) this.detailDirty = true;
  }

  /** Whether a chunk can hold instances inside the detail fill radius. */
  private nearDetail(e: ChunkVegetation): boolean {
    if (Number.isNaN(this.fillX)) return true;
    const r = MAX_DETAIL_DISTANCE + FILL_MARGIN;
    const dx = Math.max(e.originX - this.fillX, 0, this.fillX - (e.originX + CHUNK_SIZE));
    const dz = Math.max(e.originZ - this.fillZ, 0, this.fillZ - (e.originZ + CHUNK_SIZE));
    return dx * dx + dz * dz < r * r;
  }

  /**
   * Per frame: level-of-detail visibility of the chunk draws and refilling
   * of the full-detail buffers. `x/y/z` is the camera in world coordinates.
   */
  update(x: number, y: number, z: number, originX: number, originZ: number): void {
    this.viewPos.set(x - originX, y, z - originZ);
    for (const e of this.chunks.values()) {
      const dx = Math.max(e.originX - x, 0, x - (e.originX + CHUNK_SIZE));
      const dz = Math.max(e.originZ - z, 0, z - (e.originZ + CHUNK_SIZE));
      const dy = Math.max(e.minY - y, 0, y - e.maxY);
      const dMin = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const fx = Math.max(Math.abs(x - e.originX), Math.abs(x - e.originX - CHUNK_SIZE));
      const fz = Math.max(Math.abs(z - e.originZ), Math.abs(z - e.originZ - CHUNK_SIZE));
      const fy = Math.max(Math.abs(y - e.minY), Math.abs(y - e.maxY));
      const dMax = Math.sqrt(fx * fx + fy * fy + fz * fz);
      e.simple.visible = dMin < MAX_SIMPLE_DISTANCE && dMax > MIN_DETAIL_DISTANCE;
      // Toggling castShadow per mesh changes no program (only the light's flag would).
      e.simple.castShadow = dMin < SIMPLE_SHADOW_END;
      if (e.distant) e.distant.visible = dMin < DISTANT_END && dMax > DISTANT_START;
    }
    const moved = Math.hypot(x - this.fillX, z - this.fillZ);
    if (this.detailDirty || !(moved < REFILL_DISTANCE)) this.fillDetail(x, z);
  }

  /** Copies the instances within each species' detail range (+ margin) into the detail draws of their variants. */
  private fillDetail(x: number, z: number): void {
    this.fillX = x;
    this.fillZ = z;
    this.detailDirty = false;
    const counts = this.detail.map(() => 0);
    const r = MAX_DETAIL_DISTANCE + FILL_MARGIN;
    for (const e of this.chunks.values()) {
      const bx = Math.max(e.originX - x, 0, x - (e.originX + CHUNK_SIZE));
      const bz = Math.max(e.originZ - z, 0, z - (e.originZ + CHUNK_SIZE));
      if (bx * bx + bz * bz >= r * r) continue;
      const src = e.instances;
      const ox = e.originX - x;
      const oz = e.originZ - z;
      for (let k = 0; k < e.count; k++) {
        const o = k * VEG_STRIDE;
        const s = src[o + 5];
        const rr = SPECIES_RANGES[s].detail + FILL_MARGIN;
        const px = ox + src[o];
        const pz = oz + src[o + 2];
        if (px * px + pz * pz >= rr * rr) continue;
        const di = detailIndex(s, src[o + 6]);
        let d = this.detail[di];
        if (counts[di] >= d.capacity) d = this.growDetail(di, d.capacity * 2, counts[di]);
        const dst = d.buffer.array as Float32Array;
        const w = counts[di] * VEG_STRIDE;
        dst[w] = px;
        dst[w + 1] = src[o + 1];
        dst[w + 2] = pz;
        for (let i = 3; i < VEG_STRIDE; i++) dst[w + i] = src[o + i];
        counts[di]++;
      }
    }
    let total = 0;
    for (let s = 0; s < this.detail.length; s++) {
      const d = this.detail[s];
      const n = counts[s];
      d.count = n;
      d.mesh.geometry.instanceCount = n;
      d.mesh.visible = n > 0;
      d.mesh.position.set(x, 0, z);
      d.mesh.updateMatrix();
      if (n > 0) {
        d.buffer.clearUpdateRanges();
        d.buffer.addUpdateRange(0, n * VEG_STRIDE);
        d.buffer.needsUpdate = true;
      }
      total += n;
    }
    this.detailInstances = total;
  }

  /** Replaces a detail draw with a larger one, keeping the first `keep` instances. */
  private growDetail(index: number, capacity: number, keep: number): DetailDraw {
    const old = this.detail[index];
    const next = this.createDetailDraw(index, capacity);
    (next.buffer.array as Float32Array).set((old.buffer.array as Float32Array).subarray(0, keep * VEG_STRIDE));
    old.mesh.removeFromParent();
    old.mesh.geometry.dispose();
    this.detail[index] = next;
    return next;
  }

  /** Stand-in objects carrying every vegetation material, for shader warm-up. */
  warmUpObjects(): Object3D[] {
    const g = new InstancedBufferGeometry();
    g.setAttribute('position', new BufferAttribute(this.zeroPositions.subarray(0, 9), 3));
    g.instanceCount = 0;
    // The detail variant needs a geometry with normals (it changes the program).
    const detailGeometry = this.detail[0].mesh.geometry;
    const out: Object3D[] = [];
    for (const [geo, mat, depth] of [
      [g, this.simpleMaterial, this.simpleDepth],
      [g, this.distantMaterial, this.distantDepth],
      [detailGeometry, this.detailMaterial, this.detailDepth],
    ] as const) {
      const m = new Mesh(geo, mat);
      m.customDepthMaterial = depth;
      m.castShadow = true;
      m.receiveShadow = true;
      out.push(m, new Mesh(geo, depth));
    }
    return out;
  }

  /**
   * Solid obstacles for walking near world (x, z): tree trunks, cacti and
   * boulders too big to step over, as x, z, radius triples in `out`.
   */
  obstacles(x: number, z: number, range: number, out: number[]): number {
    let n = 0;
    for (const e of this.chunks.values()) {
      const bx = Math.max(e.originX - x, 0, x - (e.originX + CHUNK_SIZE));
      const bz = Math.max(e.originZ - z, 0, z - (e.originZ + CHUNK_SIZE));
      if (bx * bx + bz * bz > range * range) continue;
      const src = e.instances;
      for (let k = 0; k < e.count; k++) {
        const o = k * VEG_STRIDE;
        const species = src[o + 5];
        const scale = src[o + 3];
        const shape = src[o + 7];
        let r: number;
        if (species === SP_CONIFER) r = 0.3 * scale;
        else if (species === SP_BROADLEAF) r = 0.36 * scale;
        else if (species === SP_PALM) r = 0.24 * scale;
        else if (species === SP_CACTUS) r = 0.34 * scale;
        else if (species === SP_JUNGLE) r = 0.5 * scale;
        else if (species === SP_DEAD) r = 0.26 * scale;
        else if (species === SP_ROCK && scale > 0.9) r = 0.6 * scale * (1 + 0.35 * shape);
        else continue;
        const px = e.originX + src[o] - x;
        const pz = e.originZ + src[o + 2] - z;
        if (px * px + pz * pz > (range + r) * (range + r)) continue;
        out[n * 3] = x + px;
        out[n * 3 + 1] = z + pz;
        out[n * 3 + 2] = r;
        n++;
      }
    }
    return n;
  }

  /** Wireframe view (F): every vegetation material draws its edges. */
  setWireframe(on: boolean): void {
    for (const m of [this.simpleMaterial, this.distantMaterial, this.detailMaterial]) m.wireframe = on;
  }

  /** Draw counts for stats: chunk draws visible (simple, distant). */
  stats(): { chunks: number; detailInstances: number } {
    return { chunks: this.chunks.size, detailInstances: this.detailInstances };
  }
}
