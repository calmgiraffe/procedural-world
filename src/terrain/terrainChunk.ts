import { Mesh, Sphere, Vector3, type BufferGeometry, type ShaderMaterial } from 'three';
import { CHUNK_SIZE } from '../config.ts';
import type { ChunkData } from './chunkTypes.ts';
import { chunkHeightAt } from './sampling.ts';
import { createChunkTextures, disposeChunkTextures, type ChunkTextures, type ChunkUniforms, type TerrainMaterials } from './terrainMaterial.ts';

/**
 * A chunk mesh that draws a shared LOD grid. Its own bounding sphere (chunk
 * local, meters) is what three.js uses for frustum culling and sorting, so the
 * shared geometry never needs per-chunk bounds.
 */
export class ChunkMesh extends Mesh<BufferGeometry, ShaderMaterial> {
  readonly boundingSphere: Sphere;

  constructor(geometry: BufferGeometry, material: ShaderMaterial, minH: number, maxH: number, skirt: number) {
    super(geometry, material);
    const half = CHUNK_SIZE / 2;
    const lo = minH - skirt;
    const center = new Vector3(half, (lo + maxH) / 2, half);
    const halfY = (maxH - lo) / 2;
    this.boundingSphere = new Sphere(center, Math.sqrt(2 * half * half + halfY * halfY));
  }
}

/** Main-thread state of one loaded chunk. */
export class TerrainChunk {
  readonly cx: number;
  readonly cz: number;
  readonly key: number;
  readonly data: ChunkData;
  readonly textures: ChunkTextures;
  readonly uniforms: ChunkUniforms;
  readonly material: ShaderMaterial;
  readonly depthMaterial: ShaderMaterial;
  readonly mesh: ChunkMesh;
  /** LOD level currently drawn (grid), target level, and morph progress. */
  level = 0;
  targetLevel = 0;
  morph = 0;

  constructor(data: ChunkData, materials: TerrainMaterials, grid: BufferGeometry, key: number) {
    this.cx = data.cx;
    this.cz = data.cz;
    this.key = key;
    this.data = data;
    this.textures = createChunkTextures(data.heights, data.normals, data.climate, data.biome, data.surface);
    this.uniforms = materials.chunkUniforms(this.textures);
    this.material = materials.create(this.uniforms);
    this.depthMaterial = materials.createDepth(this.uniforms);
    // Skirts can hang down as far as the coarsest LOD needs.
    this.mesh = new ChunkMesh(grid, this.material, data.minHeight, data.maxHeight, 40);
    this.mesh.position.set(data.cx * CHUNK_SIZE, 0, data.cz * CHUNK_SIZE);
    this.mesh.matrixAutoUpdate = false;
    this.mesh.updateMatrix();
    this.mesh.name = `chunk ${data.cx},${data.cz}`;
    this.mesh.customDepthMaterial = this.depthMaterial;
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
  }

  /** World x/z of the chunk's (0, 0) corner. */
  get originX(): number {
    return this.cx * CHUNK_SIZE;
  }

  get originZ(): number {
    return this.cz * CHUNK_SIZE;
  }

  /**
   * Exact height of the drawn full-resolution surface at a world position
   * inside this chunk (same triangles as the L0 grid).
   */
  heightAt(x: number, z: number): number {
    return chunkHeightAt(this.data.heights, x - this.originX, z - this.originZ);
  }

  dispose(materials: TerrainMaterials): void {
    this.mesh.removeFromParent();
    materials.release(this.material);
    this.depthMaterial.dispose();
    disposeChunkTextures(this.textures);
  }
}
