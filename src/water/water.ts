import {
  Box3,
  BufferAttribute,
  BufferGeometry,
  CustomBlending,
  DoubleSide,
  Frustum,
  HalfFloatType,
  LinearFilter,
  Matrix4,
  Mesh,
  OneFactor,
  OneMinusSrcAlphaFactor,
  PerspectiveCamera,
  Plane,
  ShaderMaterial,
  Sphere,
  UniformsLib,
  UniformsUtils,
  Vector3,
  Vector4,
  WebGLRenderTarget,
  type DataArrayTexture,
  type IUniform,
  type Object3D,
  type WebGLRenderer,
} from 'three';
import { CHUNK_SIZE, LOAD_RADIUS, SEA_LEVEL } from '../config.ts';
import { Environment } from '../sky/environment.ts';
import type { WorldUniforms } from '../sky/worldUniforms.ts';
import type { TerrainChunk } from '../terrain/terrainChunk.ts';
import { ATLAS_MAX_DEPTH, ATLAS_TEXELS, ATLAS_WORLD, WaterDepthAtlas } from './depthAtlas.ts';
import vertGlsl from './shaders/water.vert.glsl?raw';
import fragGlsl from './shaders/water.frag.glsl?raw';

/** Render layer of the water surface (the reflection camera doesn't see it). */
export const WATER_LAYER = 1;
/** The reflection is drawn at this fraction of the main resolution. */
const REFLECTION_SCALE = 0.5;
/** Below this eye height (and under water) the mirror pass is skipped. */
const MIN_REFLECTION_HEIGHT = 0.2;
/** The mirror clips slightly below the surface so shorelines meet their reflection. */
const CLIP_OFFSET = 0.05;

function surfaceGeometry(halfSize: number): BufferGeometry {
  const g = new BufferGeometry();
  const h = halfSize;
  g.setAttribute('position', new BufferAttribute(new Float32Array([-h, 0, -h, h, 0, -h, h, 0, h, -h, 0, h]), 3));
  // Counter-clockwise seen from above: the front face points up.
  g.setIndex([0, 2, 1, 0, 3, 2]);
  g.boundingSphere = new Sphere(new Vector3(), Math.SQRT2 * h);
  return g;
}

/**
 * The sea: one camera-following plane at sea level drawn after the opaque
 * world, plus a planar reflection rendered from a camera mirrored below the
 * surface (with an oblique near plane on the water so nothing under water
 * shows up in it). The mirror pass is skipped when no water is in view.
 */
export class Water {
  readonly mesh: Mesh<BufferGeometry, ShaderMaterial>;
  readonly atlas: WaterDepthAtlas;
  private readonly material: ShaderMaterial;
  private readonly target: WebGLRenderTarget;
  private readonly mirror = new PerspectiveCamera();
  private readonly mirrorMatrix = new Matrix4();
  private readonly reflectionOn: IUniform<number> = { value: 0 };
  private readonly waterChunks = new Set<TerrainChunk>();
  private readonly flipY = new Matrix4().makeScale(1, -1, 1);
  private readonly bias = new Matrix4().set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
  private readonly plane = new Plane();
  private readonly clip = new Vector4();
  private readonly q = new Vector4();
  private readonly frustum = new Frustum();
  private readonly projView = new Matrix4();
  private readonly box = new Box3();
  private readonly up = new Vector3(0, 1, 0);
  /** Whether the last frame rendered the mirror pass (for stats). */
  reflectionRendered = false;
  /** Set to false to always use the sky-only reflection. */
  reflectionsEnabled = true;

  constructor(renderer: WebGLRenderer, world: WorldUniforms, detail: IUniform<DataArrayTexture>) {
    this.atlas = new WaterDepthAtlas(renderer);
    this.target = new WebGLRenderTarget(1, 1, {
      type: HalfFloatType,
      magFilter: LinearFilter,
      minFilter: LinearFilter,
      generateMipmaps: false,
      depthBuffer: true,
      stencilBuffer: false,
    });

    this.material = new ShaderMaterial({
      vertexShader: vertGlsl,
      fragmentShader: `#include <common>\n#include <packing>\n#include <shadowmap_pars_fragment>\n${Environment.glsl}\n${fragGlsl}`,
      defines: {
        ATLAS_WORLD_F: ATLAS_WORLD.toFixed(1),
        ATLAS_TEXELS_F: ATLAS_TEXELS.toFixed(1),
        ATLAS_MAX_DEPTH_F: ATLAS_MAX_DEPTH.toFixed(1),
      },
      lights: true,
      uniforms: {
        ...UniformsUtils.clone(UniformsLib.lights),
        ...world,
        uDetail: detail,
        uReflection: { value: this.target.texture },
        uReflectionOn: this.reflectionOn,
        uMirrorMatrix: { value: this.mirrorMatrix },
        uDepthAtlas: { value: this.atlas.depth },
        uSlots: { value: this.atlas.slots },
        uAtlasOffset: { value: this.atlas.offset },
      },
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
      // Premultiplied: rgb already carries alpha, the seabed shows through 1 - alpha.
      blending: CustomBlending,
      blendSrc: OneFactor,
      blendDst: OneMinusSrcAlphaFactor,
      blendSrcAlpha: OneFactor,
      blendDstAlpha: OneMinusSrcAlphaFactor,
    });
    // One draw for both sides (three would otherwise split double-sided transparency).
    this.material.forceSinglePass = true;

    this.mesh = new Mesh(surfaceGeometry(LOAD_RADIUS), this.material);
    this.mesh.name = 'water';
    this.mesh.frustumCulled = false;
    this.mesh.layers.set(WATER_LAYER);
    this.mesh.matrixAutoUpdate = false;

    this.mirror.matrixAutoUpdate = false;
    this.mirror.matrixWorldAutoUpdate = false;
    this.mirror.layers.set(0);
  }

  setSize(width: number, height: number): void {
    this.target.setSize(Math.max(1, Math.round(width * REFLECTION_SCALE)), Math.max(1, Math.round(height * REFLECTION_SCALE)));
  }

  onChunkAdded(c: TerrainChunk): void {
    this.atlas.add(c);
    if (c.data.minHeight < SEA_LEVEL) this.waterChunks.add(c);
  }

  onChunkRemoved(c: TerrainChunk): void {
    this.atlas.remove(c);
    this.waterChunks.delete(c);
  }

  /**
   * Places the surface under the camera and, if any water is in view,
   * renders the reflection. `camera` must have up-to-date matrices.
   */
  update(renderer: WebGLRenderer, scene: Object3D, camera: PerspectiveCamera, originX: number, originZ: number, env: Environment): void {
    this.atlas.setOrigin(originX, originZ);
    // Snapped to the 2 m grid so the plane's own vertices never swim.
    this.mesh.position.set(Math.round(camera.position.x / 2) * 2, SEA_LEVEL, Math.round(camera.position.z / 2) * 2);
    this.mesh.updateMatrix();
    this.mesh.updateMatrixWorld();

    const visible = this.reflectionsEnabled && camera.position.y > SEA_LEVEL + MIN_REFLECTION_HEIGHT && this.waterInView(camera, originX, originZ);
    this.reflectionOn.value = visible ? 1 : 0;
    this.reflectionRendered = visible;
    if (!visible) return;

    this.updateMirror(camera);
    env.beginReflection();
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    renderer.render(scene, this.mirror);
    renderer.setRenderTarget(prev);
    env.endReflection();
  }

  /** Any loaded chunk with ground below sea level whose water area is in the view frustum. */
  private waterInView(camera: PerspectiveCamera, originX: number, originZ: number): boolean {
    if (this.waterChunks.size === 0) return false;
    this.projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projView);
    const b = this.box;
    for (const c of this.waterChunks) {
      const x = c.cx * CHUNK_SIZE - originX;
      const z = c.cz * CHUNK_SIZE - originZ;
      b.min.set(x, c.data.minHeight, z);
      b.max.set(x + CHUNK_SIZE, SEA_LEVEL, z + CHUNK_SIZE);
      if (this.frustum.intersectsBox(b)) return true;
    }
    return false;
  }

  /**
   * Mirror camera: the main camera reflected through the water plane (its
   * rotation stays proper, so culling is unchanged), with the near plane
   * replaced by the water surface (Lengyel's oblique projection).
   */
  private updateMirror(camera: PerspectiveCamera): void {
    const m = this.mirror;
    m.matrixWorld.multiplyMatrices(this.flipY, camera.matrixWorld).multiply(this.flipY);
    m.matrixWorldInverse.copy(m.matrixWorld).invert();
    m.projectionMatrix.copy(camera.projectionMatrix);
    // x, y and w rows are untouched by the oblique clip, so this also serves
    // as the lookup matrix for the water shader.
    this.mirrorMatrix.multiplyMatrices(this.bias, m.projectionMatrix).multiply(m.matrixWorldInverse);

    // Keep y > SEA_LEVEL - CLIP_OFFSET, expressed in mirror view space.
    this.plane.set(this.up, CLIP_OFFSET - SEA_LEVEL).applyMatrix4(m.matrixWorldInverse);
    const clip = this.clip.set(this.plane.normal.x, this.plane.normal.y, this.plane.normal.z, this.plane.constant);
    const e = m.projectionMatrix.elements;
    const q = this.q;
    q.x = (Math.sign(clip.x) + e[8]) / e[0];
    q.y = (Math.sign(clip.y) + e[9]) / e[5];
    q.z = -1;
    q.w = (1 + e[10]) / e[14];
    clip.multiplyScalar(2 / clip.dot(q));
    e[2] = clip.x;
    e[6] = clip.y;
    e[10] = clip.z + 1;
    e[14] = clip.w;
    m.projectionMatrixInverse.copy(m.projectionMatrix).invert();
  }

  dispose(): void {
    this.target.dispose();
    this.material.dispose();
    this.mesh.geometry.dispose();
    this.atlas.dispose();
  }
}
