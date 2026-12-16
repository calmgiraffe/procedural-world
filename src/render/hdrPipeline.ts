import {
  BufferAttribute,
  BufferGeometry,
  HalfFloatType,
  Mesh,
  NearestFilter,
  OrthographicCamera,
  Scene,
  ShaderMaterial,
  WebGLRenderTarget,
  type WebGLRenderer,
} from 'three';

const PRESENT_VERT = /* glsl */ `
void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

const PRESENT_FRAG = /* glsl */ `
uniform sampler2D tScene;
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
void main() {
  gl_FragColor = vec4(texelFetch(tScene, ivec2(gl_FragCoord.xy), 0).rgb, 1.0);
  #include <tonemapping_fragment>
  // Illustrative grade: a little richer, cool shadows, warm lights. Kept
  // gentle: the palettes are muted on purpose so the accents stand out.
  vec3 c = gl_FragColor.rgb;
  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = max(mix(vec3(l), c, 1.12), 0.0);
  c *= mix(vec3(0.93, 0.97, 1.07), vec3(1.05, 1.0, 0.92), smoothstep(0.03, 0.45, l));
  gl_FragColor.rgb = c;
  #include <colorspace_fragment>
  // Dither away 8-bit banding in the sky gradients.
  gl_FragColor.rgb += (hash12(gl_FragCoord.xy) - 0.5) / 255.0;
}`;

/**
 * Renders the world into a linear, multisampled half-float target and then
 * tone maps it to the screen in one fullscreen pass, so transparent surfaces
 * (water) blend in linear HDR light instead of after tone mapping.
 */
export class HdrPipeline {
  readonly target: WebGLRenderTarget;
  private readonly scene = new Scene();
  private readonly camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly material: ShaderMaterial;

  constructor(renderer: WebGLRenderer, samples: number) {
    const maxSamples = renderer.capabilities.maxSamples;
    this.target = new WebGLRenderTarget(1, 1, {
      type: HalfFloatType,
      samples: Math.min(samples, maxSamples),
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
      minFilter: NearestFilter,
      magFilter: NearestFilter,
    });
    // Only colour is needed after the frame: skip resolving the multisampled
    // depth and let the driver discard it.
    this.target.resolveDepthBuffer = false;
    this.target.storeMultisampledDepthBuffer = false;
    this.material = new ShaderMaterial({
      vertexShader: PRESENT_VERT,
      fragmentShader: PRESENT_FRAG,
      uniforms: { tScene: { value: this.target.texture } },
      depthTest: false,
      depthWrite: false,
    });
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    const quad = new Mesh(g, this.material);
    quad.frustumCulled = false;
    this.scene.add(quad);
  }

  /** True when half-float colour buffers can be rendered to (EXT_color_buffer_float). */
  static supported(renderer: WebGLRenderer): boolean {
    return renderer.extensions.has('EXT_color_buffer_float');
  }

  setSize(width: number, height: number): void {
    this.target.setSize(width, height);
  }

  /** Tone maps the rendered target onto the canvas. */
  present(renderer: WebGLRenderer): void {
    renderer.setRenderTarget(null);
    renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    this.target.dispose();
    this.material.dispose();
  }
}
