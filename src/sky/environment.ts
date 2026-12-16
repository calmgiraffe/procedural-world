import {
  BufferAttribute,
  BufferGeometry,
  Color,
  HalfFloatType,
  LessEqualDepth,
  LinearFilter,
  ClampToEdgeWrapping,
  Matrix4,
  Mesh,
  OrthographicCamera,
  Scene,
  ShaderMaterial,
  Vector3,
  WebGLRenderTarget,
  type Camera,
  type WebGLRenderer,
} from 'three';
import { SunLight } from 'three/addons/lights/SunLight.js';
import { skyAmbient, sunTransmittanceAt } from './atmosphere.ts';
import { TimeOfDay } from './timeOfDay.ts';
import { BiomeAtmosphere } from './biomeAtmosphere.ts';
import { createWorldUniforms, FOG_DENSITY, type WorldUniforms } from './worldUniforms.ts';
import atmosphereGlsl from './shaders/atmosphere.glsl?raw';
import skyLutFrag from './shaders/skyLut.frag.glsl?raw';
import fullscreenVert from './shaders/fullscreen.vert.glsl?raw';
import skyVert from './shaders/sky.vert.glsl?raw';
import skyFrag from './shaders/sky.frag.glsl?raw';
import worldGlsl from '../shaders/world.glsl?raw';

/** Sky radiance scale (sun irradiance at the top of the atmosphere, in display units). */
const SKY_INTENSITY = 20;
/** Sun irradiance on the ground for full transmittance. */
const SUN_LIGHT = 1.25;
const MOON_LIGHT = new Color(0.32, 0.4, 0.58).multiplyScalar(0.11);
const SHADOW_RANGE = 900;
/** Shadow depth bias in metres on the near cascade (walls are 0.25 m thick). */
const SHADOW_DEPTH_BIAS = 0.12;
/**
 * The shadow direction moves only once the light is this far from it: 0.25°,
 * one step per real second at normal speed (the sun moves 15° per minute).
 */
const SHADOW_STEP_COS = Math.cos((0.25 * Math.PI) / 180);

function fullscreenTriangle(): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  return g;
}

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

/**
 * Time of day, sun and moon, atmosphere and lighting: renders the sky-view
 * LUT each frame, draws the sky dome, drives the shadow-casting light, and
 * fills the shared world uniforms used by every material.
 */
export class Environment {
  readonly uniforms: WorldUniforms = createWorldUniforms();
  readonly time: TimeOfDay;
  readonly light: SunLight;
  readonly dome: Mesh;
  /** GLSL prefix for materials that use the world uniforms. */
  static readonly glsl = `${atmosphereGlsl}\n${worldGlsl}`;
  exposure = 1;
  /** Biome fog at the camera, eased (see biomeAtmosphere.ts). */
  readonly biomeFog = new BiomeAtmosphere();

  private readonly lutTarget: WebGLRenderTarget;
  private readonly lutScene = new Scene();
  private readonly lutCamera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly lutMaterial: ShaderMaterial;
  private readonly sunDir = new Vector3();
  private readonly moonDir = new Vector3();
  private readonly tmp3: [number, number, number] = [0, 0, 0];
  private readonly amb3: [number, number, number] = [0, 0, 0];
  private readonly tr3: [number, number, number] = [0, 0, 0];
  private ambientAge = Infinity;
  private readonly cameraRotation = new Matrix4();
  private readonly sunDisc = { value: 1 };
  private underwaterSaved = 0;
  /** Direction the shadow map is rendered from (see SHADOW_STEP_COS). */
  private readonly shadowDir = new Vector3(0, 1, 0);
  private shadowFromMoon = false;

  constructor(scene: Scene, startHours: number) {
    this.time = new TimeOfDay(startHours);
    this.lutTarget = new WebGLRenderTarget(192, 108, {
      type: HalfFloatType,
      depthBuffer: false,
      magFilter: LinearFilter,
      minFilter: LinearFilter,
      wrapS: ClampToEdgeWrapping,
      wrapT: ClampToEdgeWrapping,
      generateMipmaps: false,
    });
    this.uniforms.uSkyLut.value = this.lutTarget.texture;

    this.lutMaterial = new ShaderMaterial({
      vertexShader: fullscreenVert,
      fragmentShader: `${atmosphereGlsl}\n${skyLutFrag}`,
      uniforms: { uSunDir: this.uniforms.uSunDir, uCameraHeight: { value: 0 } },
      depthTest: false,
      depthWrite: false,
    });
    const lutMesh = new Mesh(fullscreenTriangle(), this.lutMaterial);
    lutMesh.frustumCulled = false;
    this.lutScene.add(lutMesh);

    const domeMaterial = new ShaderMaterial({
      vertexShader: skyVert,
      fragmentShader: `${Environment.glsl}\n${skyFrag}`,
      uniforms: {
        ...this.uniforms,
        uCameraRotation: { value: this.cameraRotation },
        uMoonDir: { value: this.moonDir },
        uTimeHours: { value: 0 },
        uSunDisc: this.sunDisc,
      },
      depthWrite: false,
      depthTest: true,
      depthFunc: LessEqualDepth,
    });
    this.dome = new Mesh(fullscreenTriangle(), domeMaterial);
    this.dome.frustumCulled = false;
    // After opaque terrain (fills only uncovered pixels), before transparent water.
    this.dome.renderOrder = 1000;
    this.dome.onBeforeRender = (_r, _s, camera: Camera) => {
      this.cameraRotation.extractRotation(camera.matrixWorld);
    };
    scene.add(this.dome);

    this.light = new SunLight(0xffffff, 1);
    this.light.castShadow = true;
    this.light.shadow.mapSize.set(2048, 2048);
    this.light.shadow.camera.near = 1;
    this.light.shadow.camera.far = SHADOW_RANGE;
    this.light.shadow.normalBias = 0.35;
    this.light.shadow.radius = 1.5;
    // three's bias is in depth-buffer units, and the cascades' depth range
    // follows the view direction (1.2–2.3 km for the near cascade), so a
    // fixed bias was 0.5–0.9 m of depth: more than a wall (0.25 m), letting
    // sun through walls in a patch that moved as the camera turned. Hold it
    // at SHADOW_DEPTH_BIAS metres on the near cascade instead (the far one
    // shares the uniform and gets proportionally more, which it can use).
    const shadow = this.light.shadow;
    const fitCascades = shadow.updateMatrices.bind(shadow);
    shadow.updateMatrices = (light, viewCamera) => {
      fitCascades(light, viewCamera);
      const near = shadow.getCamera(0);
      shadow.bias = -SHADOW_DEPTH_BIAS / Math.max(1, near.far - near.near);
    };
    scene.add(this.light);
  }

  get isNight(): boolean {
    return this.uniforms.uNight.value > 0.5;
  }

  /** Sets whether the camera about to render the main view is under water. */
  setUnderwater(on: boolean): void {
    this.uniforms.uUnderwater.value = on ? 1 : 0;
  }

  /**
   * Switches the shared uniforms to the water-reflection pass: no underwater
   * murk (the mirrored camera is below the surface), mirrored-path fog, and
   * no sun disc (the water shader draws the sun's glint itself).
   */
  beginReflection(): void {
    const u = this.uniforms;
    this.underwaterSaved = u.uUnderwater.value;
    u.uUnderwater.value = 0;
    u.uReflectionPass.value = 1;
    this.sunDisc.value = 0;
  }

  endReflection(): void {
    const u = this.uniforms;
    u.uUnderwater.value = this.underwaterSaved;
    u.uReflectionPass.value = 0;
    this.sunDisc.value = 1;
  }

  /**
   * Advances the clock and updates the light, ambient, exposure and the sky
   * LUT for a camera at `altitude` meters.
   */
  update(dt: number, renderer: WebGLRenderer, altitude: number): void {
    const u = this.uniforms;
    this.time.update(dt);
    u.uTime.value += dt;
    const domeU = (this.dome.material as ShaderMaterial).uniforms;
    domeU.uTimeHours.value = this.time.hours;

    const sun = this.time.sunDirection(this.sunDir);
    this.time.moonDirection(this.moonDir);
    u.uSunDir.value.copy(sun);
    const s3 = this.tmp3;
    s3[0] = sun.x;
    s3[1] = sun.y;
    s3[2] = sun.z;

    const tr = sunTransmittanceAt(altitude, s3, this.tr3);
    u.uSunTransmittance.value.setRGB(tr[0], tr[1], tr[2]);
    u.uSunIntensity.value = SKY_INTENSITY;

    // Night factor: 0 by day, 1 once the sun is well below the horizon.
    const night = smoothstep(0.0, -0.16, sun.y);
    u.uNight.value = night;

    // Ambient from the sky dome, refreshed a few times per second.
    this.ambientAge += dt;
    if (this.ambientAge > 0.2 || this.time.fastForward) {
      this.ambientAge = 0;
      skyAmbient(altitude, s3, this.amb3);
    }
    const a = this.amb3;
    const amb = u.uSkyAmbient.value.setRGB(a[0], a[1], a[2]).multiplyScalar(SKY_INTENSITY * 1.25);
    // Single scattering alone makes skylight far too blue (blue/red ~4.4,
    // while a real clear-sky illuminant of ~10-20k K is ~1.3-1.5, because
    // multiple scattering whitens it). Pull it toward grey to land near 1.5.
    const lum = 0.2126 * amb.r + 0.7152 * amb.g + 0.0722 * amb.b;
    amb.r += (lum - amb.r) * 0.75;
    amb.g += (lum - amb.g) * 0.75;
    amb.b += (lum - amb.b) * 0.75;
    amb.r += 0.012 * night;
    amb.g += 0.017 * night;
    amb.b += 0.03 * night;

    // Dominant light: the sun, handing over to the moon during dusk.
    const sunUp = smoothstep(-0.035, 0.03, sun.y);
    // The moon takes over only once the sun is fully down, fading in so the
    // light direction switch is invisible (both lights are ~0 at that moment).
    const moonUp = smoothstep(-0.02, 0.1, this.moonDir.y) * smoothstep(-0.04, -0.12, sun.y);
    const useMoon = sun.y < -0.04 && this.moonDir.y > 0;
    const dir = useMoon ? this.moonDir : sun;
    u.uLightDir.value.copy(dir);
    const lc = u.uLightColor.value;
    if (useMoon) lc.copy(MOON_LIGHT).multiplyScalar(moonUp);
    else lc.setRGB(tr[0], tr[1], tr[2]).multiplyScalar(SUN_LIGHT * sunUp);
    const g = u.uGroundAmbient.value;
    const groundAlbedo = 0.11;
    g.setRGB(
      (lc.r * Math.max(dir.y, 0) + amb.r) * groundAlbedo,
      (lc.g * Math.max(dir.y, 0) + amb.g) * groundAlbedo,
      (lc.b * Math.max(dir.y, 0) + amb.b) * groundAlbedo,
    );

    // Shadows from the dominant light; fade them out as it gets dim. The
    // shadow direction follows the light in steps: the cascades are snapped
    // to texels in light space, which only holds still while the direction
    // does. Rotating it a little every frame re-rasterizes every edge on a
    // new grid, and the shadows shimmer.
    if (useMoon !== this.shadowFromMoon || dir.dot(this.shadowDir) < SHADOW_STEP_COS) {
      this.shadowDir.copy(dir);
      this.shadowFromMoon = useMoon;
    }
    this.light.position.copy(this.shadowDir).multiplyScalar(100);
    this.light.updateMatrixWorld();
    // castShadow stays on (toggling it would recompile every material);
    // a dim light just gets faint shadows.
    const strength = Math.max(lc.r, lc.g, lc.b);
    this.light.shadow.intensity = Math.min(1, strength * (useMoon ? 12 : 4));
    this.light.intensity = 0; // lighting is done by the world uniforms

    // Simple exposure: brighter at night so the moonlit world stays readable.
    this.exposure = 1 + 2.6 * night;

    // Sky-view LUT for this frame.
    this.lutMaterial.uniforms.uCameraHeight.value = altitude;
    const prev = renderer.getRenderTarget();
    renderer.setRenderTarget(this.lutTarget);
    renderer.render(this.lutScene, this.lutCamera);
    renderer.setRenderTarget(prev);
  }

  /**
   * Eases the fog tint and density toward the blend for the biome weights
   * under the camera (BIOME_COUNT, sum 1) over `dt` seconds.
   */
  updateBiomeFog(weights: Float64Array, dt: number): void {
    const f = this.biomeFog;
    f.update(weights, dt);
    this.uniforms.uFogTint.value.setRGB(f.tint[0], f.tint[1], f.tint[2]);
    this.uniforms.uFogDensity.value = FOG_DENSITY * f.density;
  }

  dispose(): void {
    this.lutTarget.dispose();
    this.lutMaterial.dispose();
    (this.dome.material as ShaderMaterial).dispose();
    this.light.dispose();
  }
}
