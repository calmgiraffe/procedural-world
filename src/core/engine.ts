import {
  ACESFilmicToneMapping,
  PCFShadowMap,
  PerspectiveCamera,
  SRGBColorSpace,
  WebGLRenderer,
} from 'three';
import { MAX_RENDER_PIXELS } from '../config.ts';

/**
 * Owns the WebGL renderer and the main camera, and keeps the drawing buffer
 * capped at a 1440p-equivalent pixel count (Retina displays would otherwise
 * render ~60% more pixels than a 2560x1440 screen).
 */
export class Engine {
  readonly renderer: WebGLRenderer;
  readonly camera: PerspectiveCamera;
  readonly canvas: HTMLCanvasElement;
  readonly rendererName: string;
  private resizeListeners: ((w: number, h: number) => void)[] = [];
  private readonly dprOverride: number | null;

  constructor(container: HTMLElement, dprOverride: number | null, shadows = true, antialias = false) {
    this.dprOverride = dprOverride;
    this.renderer = new WebGLRenderer({
      // Normally the scene is multisampled in the HDR target and the canvas
      // only receives the tone-mapped result.
      antialias,
      powerPreference: 'high-performance',
      stencil: false,
      alpha: false,
    });
    const r = this.renderer;
    r.outputColorSpace = SRGBColorSpace;
    r.toneMapping = ACESFilmicToneMapping;
    r.toneMappingExposure = 1.0;
    r.shadowMap.enabled = shadows;
    r.shadowMap.type = PCFShadowMap;
    // Shadow maps are refreshed explicitly once per frame (see App.render), so
    // auxiliary passes such as the water reflection don't re-render them.
    r.shadowMap.autoUpdate = false;
    // Stats accumulate over every pass of a frame; App resets them per frame.
    r.info.autoReset = false;

    this.canvas = r.domElement;
    this.canvas.id = 'world-canvas';
    container.appendChild(this.canvas);

    this.camera = new PerspectiveCamera(62, 1, 0.3, 6000);
    this.camera.rotation.order = 'YXZ';

    this.rendererName = readRendererName(r);
    window.addEventListener('resize', this.resize);
    this.resize();
  }

  onResize(cb: (w: number, h: number) => void): void {
    this.resizeListeners.push(cb);
  }

  /** Drawing-buffer size in physical pixels. */
  get bufferSize(): { width: number; height: number } {
    return { width: this.canvas.width, height: this.canvas.height };
  }

  readonly resize = (): void => {
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    const dpr = this.dprOverride ?? window.devicePixelRatio;
    const cap = Math.sqrt(MAX_RENDER_PIXELS / (w * h));
    this.renderer.setPixelRatio(Math.min(dpr, cap));
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    for (const cb of this.resizeListeners) cb(this.canvas.width, this.canvas.height);
  };
}

function readRendererName(renderer: WebGLRenderer): string {
  const gl = renderer.getContext();
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const value: unknown = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  return typeof value === 'string' ? value : 'unknown';
}
