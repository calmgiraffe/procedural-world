/**
 * Draws the buildings and structures of every loaded chunk: one mesh per
 * chunk (built in the workers, see buildingMesh.ts), all sharing one
 * material, so a chunk's town costs one draw call (plus its shadow draw).
 * Ground-floor window glass is a second, transparent draw over the same
 * vertex buffers; it casts no shadow, so the sun shines in through it.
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

/** The opaque geometry, and the glass geometry over the same buffers (null without see-through glass). */
function geometriesOf(t: TownMeshData): [BufferGeometry, BufferGeometry | null] {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(t.positions, 3));
  g.setAttribute('aNormal', new BufferAttribute(t.normals, 4, true));
  g.setAttribute('aColor', new BufferAttribute(t.colors, 4, true));
  g.setAttribute('aInfo', new BufferAttribute(t.info, 4));
  const index = new BufferAttribute(t.indices, 1);
  g.setIndex(index);
  g.setDrawRange(0, t.glassStart);
  g.computeBoundingSphere();
  if (t.glassStart >= t.indices.length) return [g, null];
  const glass = new BufferGeometry();
  for (const name of ['position', 'aNormal', 'aColor', 'aInfo']) {
    const a = g.getAttribute(name);
    if (a) glass.setAttribute(name, a);
  }
  glass.setIndex(index);
  glass.setDrawRange(t.glassStart, t.indices.length - t.glassStart);
  glass.boundingSphere = g.boundingSphere;
  return [g, glass];
}

interface ChunkMeshes {
  opaque: Mesh<BufferGeometry, ShaderMaterial>;
  glass: Mesh<BufferGeometry, ShaderMaterial> | null;
}

export class Towns {
  private readonly root: Group;
  private readonly material: ShaderMaterial;
  private readonly glass: ShaderMaterial;
  private readonly depth: ShaderMaterial;
  private readonly meshes = new Map<number, ChunkMeshes>();
  private readonly lights: Record<string, IUniform> = UniformsUtils.clone(UniformsLib.lights);

  constructor(root: Group, world: WorldUniforms) {
    this.root = root;
    const frag = `#include <common>\n#include <packing>\n#include <shadowmap_pars_fragment>\n${Environment.glsl}\n${fragGlsl}`;
    const defines = { INFO_OFFSET_Y: INFO_OFFSET_Y.toFixed(1), INFO_OFFSET_U: INFO_OFFSET_U.toFixed(1), INFO_NONE: INFO_NONE.toFixed(1) };
    const uniforms = { ...this.lights, ...world };
    this.material = new ShaderMaterial({ vertexShader: vertGlsl, fragmentShader: frag, lights: true, defines, uniforms });
    this.glass = new ShaderMaterial({
      vertexShader: vertGlsl,
      fragmentShader: frag,
      lights: true,
      defines: { ...defines, GLASS_PASS: 1 },
      uniforms,
      transparent: true,
      depthWrite: false,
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
    const [g, gg] = geometriesOf(t);
    const opaque = this.place(new Mesh(g, this.material), c, `town ${c.cx},${c.cz}`);
    opaque.customDepthMaterial = this.depth;
    opaque.castShadow = true;
    const glass = gg ? this.place(new Mesh(gg, this.glass), c, `town glass ${c.cx},${c.cz}`) : null;
    this.meshes.set(c.key, { opaque, glass });
  }

  private place(mesh: Mesh<BufferGeometry, ShaderMaterial>, c: TerrainChunk, name: string): Mesh<BufferGeometry, ShaderMaterial> {
    mesh.receiveShadow = true;
    mesh.position.set(c.originX, 0, c.originZ);
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.name = name;
    this.root.add(mesh);
    return mesh;
  }

  onChunkRemoved(c: TerrainChunk): void {
    const m = this.meshes.get(c.key);
    if (!m) return;
    this.meshes.delete(c.key);
    Towns.disposeChunk(m);
  }

  private static disposeChunk(m: ChunkMeshes): void {
    m.opaque.removeFromParent();
    m.opaque.geometry.dispose();
    if (m.glass) {
      m.glass.removeFromParent();
      m.glass.geometry.dispose();
    }
  }

  setWireframe(on: boolean): void {
    this.material.wireframe = on;
    this.glass.wireframe = on;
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
    const glass = new Mesh(g, this.glass);
    glass.receiveShadow = true;
    return [m, glass, new Mesh(g, this.depth)];
  }

  dispose(): void {
    for (const m of this.meshes.values()) Towns.disposeChunk(m);
    this.meshes.clear();
  }
}
