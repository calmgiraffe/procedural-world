/**
 * Draws the buildings and structures of every loaded chunk: one mesh per
 * chunk (built in the workers, see buildingMesh.ts), all sharing one
 * material, so a chunk's town costs one draw call (plus its shadow draw).
 */
import {
  BufferAttribute,
  BufferGeometry,
  Group,
  Mesh,
  ShaderMaterial,
  UniformsLib,
  UniformsUtils,
  type IUniform,
  type Object3D,
} from 'three';
import { Environment } from '../sky/environment.ts';
import type { WorldUniforms } from '../sky/worldUniforms.ts';
import type { TerrainChunk } from '../terrain/terrainChunk.ts';
import { INFO_NONE, INFO_OFFSET_U, INFO_OFFSET_Y, type TownMeshData } from './buildingMesh.ts';
import vertGlsl from './shaders/building.vert.glsl?raw';
import fragGlsl from './shaders/building.frag.glsl?raw';

function geometryOf(t: TownMeshData): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(t.positions, 3));
  g.setAttribute('aNormal', new BufferAttribute(t.normals, 4, true));
  g.setAttribute('aColor', new BufferAttribute(t.colors, 4, true));
  g.setAttribute('aInfo', new BufferAttribute(t.info, 4));
  g.setIndex(new BufferAttribute(t.indices, 1));
  return g;
}

export class Towns {
  private readonly root: Group;
  private readonly material: ShaderMaterial;
  private readonly depth: ShaderMaterial;
  private readonly meshes = new Map<number, Mesh<BufferGeometry, ShaderMaterial>>();
  private readonly lights: Record<string, IUniform> = UniformsUtils.clone(UniformsLib.lights);

  constructor(root: Group, world: WorldUniforms) {
    this.root = root;
    this.material = new ShaderMaterial({
      vertexShader: vertGlsl,
      fragmentShader: `#include <common>\n#include <packing>\n#include <shadowmap_pars_fragment>\n${Environment.glsl}\n${fragGlsl}`,
      lights: true,
      defines: { INFO_OFFSET_Y: INFO_OFFSET_Y.toFixed(1), INFO_OFFSET_U: INFO_OFFSET_U.toFixed(1), INFO_NONE: INFO_NONE.toFixed(1) },
      uniforms: { ...this.lights, ...world },
    });
    this.depth = new ShaderMaterial({
      vertexShader: vertGlsl,
      fragmentShader: 'void main() { gl_FragColor = vec4(1.0); }',
      defines: { DEPTH_ONLY: 1 },
    });
  }

  /** Chunks with buildings currently drawn (one mesh, one draw call each). */
  get meshCount(): number {
    return this.meshes.size;
  }

  onChunkAdded(c: TerrainChunk): void {
    const t = c.data.town;
    if (!t) return;
    const g = geometryOf(t);
    g.computeBoundingSphere();
    const mesh = new Mesh(g, this.material);
    mesh.customDepthMaterial = this.depth;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.position.set(c.originX, 0, c.originZ);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.name = `town ${c.cx},${c.cz}`;
    this.root.add(mesh);
    this.meshes.set(c.key, mesh);
  }

  onChunkRemoved(c: TerrainChunk): void {
    const mesh = this.meshes.get(c.key);
    if (!mesh) return;
    this.meshes.delete(c.key);
    mesh.removeFromParent();
    mesh.geometry.dispose();
  }

  setWireframe(on: boolean): void {
    this.material.wireframe = on;
  }

  /** Stand-ins for shader warm-up: the colour and the shadow program. */
  warmUpObjects(): Object3D[] {
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(new Float32Array(9), 3));
    g.setAttribute('aNormal', new BufferAttribute(new Int8Array(12), 4, true));
    g.setAttribute('aColor', new BufferAttribute(new Uint8Array(12), 4, true));
    g.setAttribute('aInfo', new BufferAttribute(new Uint16Array(12), 4));
    const m = new Mesh(g, this.material);
    m.customDepthMaterial = this.depth;
    m.castShadow = true;
    m.receiveShadow = true;
    return [m, new Mesh(g, this.depth)];
  }

  dispose(): void {
    for (const m of this.meshes.values()) {
      m.removeFromParent();
      m.geometry.dispose();
    }
    this.meshes.clear();
  }
}
