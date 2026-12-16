import { Group, Scene } from 'three';
import { BIOME_TEX_SIZE, CHUNK_SAMPLES, ORIGIN_REBASE_DISTANCE, SEA_LEVEL } from './config.ts';
import { Engine } from './core/engine.ts';
import { Input } from './core/input.ts';
import { randomSeed, writeSeedToUrl, type WorldParams } from './core/params.ts';
import type { CameraPose, FrameSample, PlayerMode, WorldDebugApi } from './core/debugTypes.ts';
import { PlayerController } from './player/playerController.ts';
import { EYE_HEIGHT, FLY_NEAR, walkNearPlane, type WalkWorld } from './player/walkController.ts';
import { Hud } from './ui/hud.ts';
import { Overlay } from './ui/overlay.ts';
import { ChunkManager, type ViewState } from './terrain/chunkManager.ts';
import { LocalChunkSource, type ChunkSource } from './terrain/chunkSource.ts';
import { WorkerChunkSource } from './terrain/workerPool.ts';
import { LodGrids } from './terrain/lodGrids.ts';
import { TerrainMaterials, createChunkTextures, createDetailTexture } from './terrain/terrainMaterial.ts';
import { ChunkMesh, type TerrainChunk } from './terrain/terrainChunk.ts';
import { DETAIL_SIZE, generateDetailTextures } from './terrain/detailTextures.ts';
import { TerrainShape } from './terrain/heightfield.ts';
import { findSpawn, type SpawnPoint } from './terrain/spawn.ts';
import { findBiome, findBiomeBorder, findMeadow, parseBiomeGroup } from './biomes/search.ts';
import { BIOME_COUNT, BIOME_LABELS, BIOMES, dominantBiome, type BiomeName } from './biomes/biomes.ts';
import type { BiomeRegions } from './biomes/regions.ts';
import { Environment } from './sky/environment.ts';
import { Water, WATER_LAYER } from './water/water.ts';
import { HdrPipeline } from './render/hdrPipeline.ts';
import { Vegetation } from './vegetation/vegetation.ts';
import { Grass, GRASS_LAYER } from './vegetation/grass.ts';
import { Towns } from './towns/townRenderer.ts';
import { worldX, worldZ } from './world/geometry.ts';
import { findRoadSpot } from './world/roadSpots.ts';
import { BOX_STRIDE, buildingProbe, SiteColliders } from './world/collision.ts';
import type { IslandPlan } from './world/islandPlan.ts';

const DEG = Math.PI / 180;
const MAX_SAMPLES = 4000;

/** Worker pool, or main-thread generation where module workers are unavailable. */
function createChunkSource(): ChunkSource {
  try {
    return new WorkerChunkSource();
  } catch (err) {
    console.warn('Module workers unavailable, generating on the main thread:', err);
    return new LocalChunkSource(1);
  }
}

/** Owns every subsystem and runs the frame loop. */
export class App {
  private readonly engine: Engine;
  private readonly scene = new Scene();
  /** Everything placed in world coordinates; shifted by the floating origin. */
  private readonly worldRoot = new Group();
  private readonly input: Input;
  private readonly player = new PlayerController();
  private readonly hud: Hud;
  private readonly overlay: Overlay | null;
  private readonly env: Environment;
  private readonly terrainMaterials: TerrainMaterials;
  private readonly grids = new LodGrids();
  private readonly chunks: ChunkManager;
  private readonly water: Water;
  private readonly vegetation: Vegetation | null;
  private readonly grass: Grass | null;
  private readonly towns: Towns;
  /** Linear HDR render target + tone-mapping pass (null: draw straight to the canvas). */
  private readonly hdr: HdrPipeline | null;
  private shape: TerrainShape;
  /** The biome region map (with the overlays: the biome set the HUD, fog and vegetation use). */
  private regions: BiomeRegions;
  private spawn: SpawnPoint;
  private readonly view: ViewState = { x: 0, y: 0, z: 0, dirX: 0, dirZ: -1 };
  /** World position of the render-space origin (x/z only; y is never shifted). */
  private originX = 0;
  private originZ = 0;
  /** Eye height above ground to apply once the terrain under the camera loads. */
  private pendingGroundSnap: number | null = null;
  private detailReady = false;

  private seed: number;
  /** Island size in m, 0 for the infinite world; fixed for the session. */
  private readonly island: number;
  private wireframe = false;
  private hudVisible = true;
  private lastNow = -1;
  private framesRendered = 0;
  private fps = 0;
  private fpsFrames = 0;
  private fpsWindowStart = 0;
  private frameMsAvg = 16.7;
  private readonly samples: FrameSample[] = [];
  private readonly biomeScratch = new Float64Array(BIOME_COUNT);
  private readonly fogBiomeScratch = new Float64Array(BIOME_COUNT);
  private biomeLabel = '-';
  private biomeCheckedAt = -1;
  private initialLoadDone = false;
  private readonly chunkAt = (x: number, z: number): TerrainChunk | undefined => this.chunks.chunkAt(x, z);
  /** What walking collides with: the drawn terrain, trunks and boulders. */
  private readonly walkWorld: WalkWorld = {
    groundHeight: (x, z) => this.chunks.heightAt(x, z),
    obstacles: (x, z, range, out) => this.vegetation?.obstacles(x, z, range, out) ?? 0,
    boxes: (x, z, range, out) => this.colliders()?.query(x, z, range, out, this.groundAt) ?? 0,
  };
  /** Ground for fence collision (see SiteColliders.query). */
  private readonly groundAt = (x: number, z: number): number | null => this.chunks.heightAt(x, z);
  /** Collision boxes of the island plan's sites, built once the plan is known. */
  private siteColliders: { plan: IslandPlan; colliders: SiteColliders } | null = null;

  constructor(container: HTMLElement, params: WorldParams) {
    this.seed = params.seed;
    this.island = params.island;
    this.engine = new Engine(container, params.dpr, params.quality.shadows, !params.quality.hdr && params.quality.msaa > 0);
    this.input = new Input(this.engine.canvas);
    this.hud = new Hud(container);

    if (params.debug) {
      this.overlay = null;
    } else {
      this.overlay = new Overlay(container, () => this.input.requestLock());
      this.input.onLockChanged((locked) => this.overlay?.setLocked(locked));
    }
    this.engine.canvas.addEventListener('click', () => this.input.requestLock());

    this.scene.add(this.worldRoot);
    const renderer = this.engine.renderer;
    this.env = new Environment(this.scene, params.time ?? 10.5);
    this.terrainMaterials = new TerrainMaterials(this.env.uniforms);
    this.water = new Water(renderer, this.env.uniforms, this.terrainMaterials.terrain.uDetail);
    this.scene.add(this.water.mesh);
    this.engine.camera.layers.enable(WATER_LAYER);
    this.water.reflectionsEnabled = params.quality.reflections;
    this.hdr = params.quality.hdr && HdrPipeline.supported(renderer) ? new HdrPipeline(renderer, params.quality.msaa) : null;
    if (!this.hdr) console.warn('Half-float render targets unavailable: rendering without the HDR pass.');
    const resize = (w: number, h: number): void => {
      this.hdr?.setSize(w, h);
      this.water.setSize(w, h);
    };
    this.engine.onResize(resize);
    resize(this.engine.bufferSize.width, this.engine.bufferSize.height);

    this.shape = new TerrainShape(this.seed, { island: this.island });
    this.regions = this.shape.regions;
    this.spawn = findSpawn(this.shape, this.regions);
    this.chunks = new ChunkManager(
      this.engine.renderer,
      this.worldRoot,
      this.terrainMaterials,
      this.grids,
      createChunkSource(),
      this.seed,
      { erosion: params.erosion, island: this.island },
    );
    this.vegetation = params.quality.vegetation ? new Vegetation(this.worldRoot, this.env.uniforms) : null;
    this.grass = this.vegetation
      ? new Grass(this.worldRoot, this.env.uniforms, this.vegetation.viewPos, this.terrainMaterials.terrain.uDetail)
      : null;
    this.engine.camera.layers.enable(GRASS_LAYER);
    this.towns = new Towns(this.worldRoot, this.env.uniforms);
    this.chunks.onChunkAdded = (c) => {
      this.water.onChunkAdded(c);
      this.towns.onChunkAdded(c);
      this.vegetation?.onChunkAdded(c);
      this.grass?.onChunkChanged(c);
    };
    this.chunks.onChunkRemoved = (c) => {
      this.water.onChunkRemoved(c);
      this.towns.onChunkRemoved(c);
      this.vegetation?.onChunkRemoved(c);
      this.grass?.onChunkChanged(c);
    };

    const p = params.pos;
    if (p) {
      this.player.position.set(p.x, p.y ?? 0, p.z);
      if (p.y === null) this.snapToGround(p.x, p.z, 60);
    } else {
      this.player.position.set(this.spawn.x, 0, this.spawn.z);
      this.snapToGround(this.spawn.x, this.spawn.z, 60);
    }

    this.loadDetailTextures();
    this.warmUpShaders();
    if (params.debug) this.installDebugApi();
  }

  /**
   * Compiles every world shader up front (in parallel where the browser
   * supports it), so the first chunk or the first view of the sea never
   * stalls a frame on a shader compile. A stand-in chunk carries the terrain
   * material; all chunk materials share its program.
   */
  private warmUpShaders(): void {
    const n = CHUNK_SAMPLES * CHUNK_SAMPLES;
    const tex = createChunkTextures(
      new Float32Array(n),
      new Uint8Array(n * 4),
      new Uint8Array(n * 4),
      new Uint8Array(2 * BIOME_TEX_SIZE * BIOME_TEX_SIZE * 4),
      new Uint8Array(n * 4),
    );
    const uniforms = this.terrainMaterials.chunkUniforms(tex);
    const stand = new ChunkMesh(this.grids.geometries[0], this.terrainMaterials.create(uniforms), 0, 0, 0);
    stand.customDepthMaterial = this.terrainMaterials.createDepth(uniforms);
    stand.castShadow = true;
    stand.receiveShadow = true;
    this.worldRoot.add(stand);
    const vegetationStandIns = [
      ...(this.vegetation?.warmUpObjects() ?? []),
      ...(this.grass?.warmUpObjects() ?? []),
      ...this.towns.warmUpObjects(),
    ];
    for (const o of vegetationStandIns) this.worldRoot.add(o);
    const r = this.engine.renderer;
    r.setRenderTarget(this.hdr?.target ?? null);
    r.compileAsync(this.scene, this.engine.camera)
      .catch((err: unknown) => console.warn('Shader warm-up failed:', err));
    r.setRenderTarget(null);
    // The programs stay cached as long as this material lives; it is kept
    // (out of the scene) so the program survives until real chunks use it.
    stand.removeFromParent();
    for (const o of vegetationStandIns) o.removeFromParent();
  }

  /** Generates the terrain detail textures in a worker (main thread as a fallback). */
  private loadDetailTextures(): void {
    const anisotropy = Math.min(8, this.engine.renderer.capabilities.getMaxAnisotropy());
    const apply = (data: Uint8Array): void => {
      const tex = createDetailTexture(data, DETAIL_SIZE, anisotropy);
      this.engine.renderer.initTexture(tex);
      this.terrainMaterials.setDetailTexture(tex);
      this.detailReady = true;
    };
    try {
      const worker = new Worker(new URL('./terrain/detail.worker.ts', import.meta.url), { type: 'module', name: 'detail-textures' });
      worker.onmessage = (e: MessageEvent<{ data: Uint8Array }>) => {
        apply(e.data.data);
        worker.terminate();
      };
      worker.onerror = () => {
        worker.terminate();
        apply(generateDetailTextures(DETAIL_SIZE));
      };
      worker.postMessage({ size: DETAIL_SIZE });
    } catch {
      apply(generateDetailTextures(DETAIL_SIZE));
    }
  }

  start(): void {
    requestAnimationFrame(this.frame);
  }

  private readonly frame = (now: number): void => {
    requestAnimationFrame(this.frame);
    const t0 = performance.now();
    const dtMs = this.lastNow < 0 ? 16.7 : now - this.lastNow;
    this.lastNow = now;
    const dt = Math.min(0.1, dtMs / 1000);

    this.handleKeys();
    this.player.update(dt, this.input, this.walkWorld);
    const near = this.player.mode === 'walk' ? walkNearPlane(this.engine.camera.fov, this.engine.camera.aspect) : FLY_NEAR;
    if (this.engine.camera.near !== near) {
      this.engine.camera.near = near;
      this.engine.camera.updateProjectionMatrix();
    }

    const pp = this.player.position;
    const v = this.view;
    v.x = pp.x;
    v.y = pp.y;
    v.z = pp.z;
    v.dirX = -Math.sin(this.player.yaw);
    v.dirZ = -Math.cos(this.player.yaw);
    this.chunks.update(v, dt);
    this.applyGroundSnap();
    this.updateOrigin();
    this.vegetation?.update(pp.x, pp.y, pp.z, this.originX, this.originZ);
    this.grass?.update(pp.x, pp.z, pp.y - this.groundHeight(pp.x, pp.z), this.chunkAt);

    const cam = this.engine.camera;
    cam.position.set(pp.x - this.originX, pp.y, pp.z - this.originZ);
    cam.rotation.set(this.player.pitch, this.player.yaw, 0, 'YXZ');
    cam.updateMatrixWorld();

    const r = this.engine.renderer;
    r.info.reset();
    // Sky LUT, light and exposure for this frame.
    this.env.update(dt, r, pp.y);
    this.env.updateBiomeFog(this.biomeWeightsAt(pp.x, pp.z, this.fogBiomeScratch), dt);
    r.toneMappingExposure = this.env.exposure;
    // Mirror pass (reuses last frame's shadow maps), then the main view.
    this.env.setUnderwater(false);
    this.water.update(r, this.scene, cam, this.originX, this.originZ, this.env);
    this.env.setUnderwater(pp.y < SEA_LEVEL);
    r.setRenderTarget(this.hdr?.target ?? null);
    r.shadowMap.needsUpdate = true;
    r.render(this.scene, cam);
    this.hdr?.present(r);
    this.framesRendered++;

    this.updateStats(now, dtMs, performance.now() - t0);
    this.input.endFrame();
  };

  /** Re-centres render space on the camera when it drifts too far (float32 precision). */
  private updateOrigin(): void {
    const p = this.player.position;
    if (Math.abs(p.x - this.originX) < ORIGIN_REBASE_DISTANCE && Math.abs(p.z - this.originZ) < ORIGIN_REBASE_DISTANCE) return;
    this.originX = Math.round(p.x / 1024) * 1024;
    this.originZ = Math.round(p.z / 1024) * 1024;
    this.worldRoot.position.set(-this.originX, 0, -this.originZ);
  }

  private snapToGround(x: number, z: number, above: number): void {
    this.player.position.y = this.groundHeight(x, z) + above;
    this.pendingGroundSnap = above;
  }

  /** Exact loaded height, or the analytic (pre-erosion) estimate while loading. */
  private groundHeight(x: number, z: number): number {
    return this.chunks.heightAt(x, z) ?? this.shape.heightAt(x, z);
  }

  private applyGroundSnap(): void {
    if (this.pendingGroundSnap === null) return;
    const p = this.player.position;
    const h = this.chunks.heightAt(p.x, p.z);
    if (h === null) return;
    p.y = Math.max(h, 0) + this.pendingGroundSnap;
    this.pendingGroundSnap = null;
  }

  /** Name of the dominant biome under a world position (HUD). */
  private biomeAt(x: number, z: number): string {
    return BIOME_LABELS[BIOMES[dominantBiome(this.biomeWeightsAt(x, z))]];
  }

  /**
   * Biome weights (BIOME_COUNT, sum 1) at a world position: the region map
   * plus the ocean, coast and alpine overlays at the loaded ground height
   * and slope. For the HUD, the fog and (later) audio.
   */
  biomeWeightsAt(x: number, z: number, out: Float64Array = this.biomeScratch): Float64Array {
    const h = this.groundHeight(x, z);
    const gx = (this.groundHeight(x + 2, z) - this.groundHeight(x - 2, z)) / 4;
    const gz = (this.groundHeight(x, z + 2) - this.groundHeight(x, z - 2)) / 4;
    const slope = 1 - 1 / Math.sqrt(1 + gx * gx + gz * gz);
    return this.regions.biomeWeightsAt(x, z, h, slope, out);
  }

  private handleKeys(): void {
    const i = this.input;
    if (i.wasPressed('KeyG')) this.player.setMode(this.player.mode === 'fly' ? 'walk' : 'fly', this.walkWorld);
    if (i.wasPressed('KeyF')) this.setWireframe(!this.wireframe);
    if (i.wasPressed('KeyR')) this.setSeed(randomSeed());
    if (i.wasPressed('KeyH')) {
      this.hudVisible = !this.hudVisible;
      this.hud.visible = this.hudVisible;
    }
  }

  private setWireframe(on: boolean): void {
    this.wireframe = on;
    this.terrainMaterials.setWireframe(on);
    this.vegetation?.setWireframe(on);
    this.grass?.setWireframe(on);
    this.towns.setWireframe(on);
  }

  private colliders(): SiteColliders | null {
    const plan = this.chunks.plan;
    if (!plan) return null;
    if (this.siteColliders?.plan !== plan) this.siteColliders = { plan, colliders: new SiteColliders(plan.sites) };
    return this.siteColliders.colliders;
  }

  private setSeed(seed: number): void {
    this.seed = seed;
    writeSeedToUrl(seed);
    this.shape = new TerrainShape(seed, { island: this.island });
    this.regions = this.shape.regions;
    this.spawn = findSpawn(this.shape, this.regions);
    this.chunks.setSeed(seed);
    this.env.biomeFog.snap();
    this.player.position.set(this.spawn.x, 0, this.spawn.z);
    this.player.stop();
    this.snapToGround(this.spawn.x, this.spawn.z, this.player.mode === 'walk' ? EYE_HEIGHT : 60);
  }

  private updateStats(now: number, dtMs: number, cpuMs: number): void {
    this.samples.push({ dt: dtMs, cpu: cpuMs });
    if (this.samples.length > MAX_SAMPLES) this.samples.splice(0, this.samples.length - MAX_SAMPLES);

    this.frameMsAvg += (dtMs - this.frameMsAvg) * 0.05;
    this.fpsFrames++;
    if (now - this.fpsWindowStart >= 500) {
      this.fps = (this.fpsFrames * 1000) / (now - this.fpsWindowStart);
      this.fpsFrames = 0;
      this.fpsWindowStart = now;
    }

    if (now - this.biomeCheckedAt > 250) {
      this.biomeCheckedAt = now;
      this.biomeLabel = this.biomeAt(this.player.position.x, this.player.position.z);
    }
    const info = this.engine.renderer.info.render;
    const p = this.player.position;
    const cs = this.chunks.stats();
    if (!this.initialLoadDone && this.overlay) {
      // Progress of the first load only; streaming later stays silent.
      const outstanding = cs.missing + cs.inFlight + cs.uploadsQueued;
      const total = cs.loaded + outstanding;
      this.initialLoadDone = cs.loaded > 0 && outstanding === 0;
      this.overlay.setLoading(this.initialLoadDone ? 1 : total > 0 ? cs.loaded / total : 0);
    }
    this.hud.update(now, {
      fps: this.fps,
      frameMs: this.frameMsAvg,
      seed: this.seed,
      x: p.x,
      y: p.y,
      z: p.z,
      biome: this.biomeLabel,
      timeOfDay: this.env.time.hours,
      timeSpeed: this.env.time.effectiveSpeed,
      mode: this.player.modeLabel,
      speed: this.player.speed,
      chunksLoaded: cs.loaded,
      chunksPending: cs.inFlight + cs.uploadsQueued + cs.missing,
      drawCalls: info.calls,
      triangles: info.triangles,
    });
  }

  private setCamera(pose: CameraPose): void {
    this.player.position.set(pose.x, pose.y ?? 0, pose.z);
    if (pose.y === undefined) this.snapToGround(pose.x, pose.z, pose.aboveGround ?? 2);
    else this.pendingGroundSnap = null;
    this.player.yaw = pose.yaw * DEG;
    this.player.pitch = pose.pitch * DEG;
    this.player.stop();
    this.env.biomeFog.snap();
  }

  private installDebugApi(): void {
    const api: WorldDebugApi = {
      ready: () => this.framesRendered > 2,
      settled: () => this.framesRendered > 5 && this.detailReady && this.chunks.settled && this.pendingGroundSnap === null,
      setCamera: (pose) => this.setCamera(pose),
      setTime: (hours, speed) => {
        this.env.time.hours = ((hours % 24) + 24) % 24;
        // `speed` is in game minutes per real second (1 = normal, 0 = frozen).
        if (speed !== undefined) this.env.time.speed = speed / 60;
      },
      setMode: (mode: PlayerMode) => this.player.setMode(mode, this.walkWorld),
      setWireframe: (on) => this.setWireframe(on),
      setReflections: (on) => {
        this.water.reflectionsEnabled = on;
      },
      setSeed: (seed) => this.setSeed(seed),
      setKey: (code, down) => this.input.setKey(code, down),
      findBiome: (name) => {
        if (!(BIOMES as readonly string[]).includes(name)) return null;
        return findBiome(this.shape, name as BiomeName, this.spawn.x, this.spawn.z);
      },
      findBiomeBorder: (a, b, minEach) => {
        const ga = parseBiomeGroup(a);
        const gb = b === null ? null : parseBiomeGroup(b);
        if (!ga || (b !== null && !gb)) return null;
        return findBiomeBorder(this.shape, ga, gb, this.spawn.x, this.spawn.z, minEach);
      },
      findMeadow: () => findMeadow(this.shape, this.spawn.x, this.spawn.z),
      findTown: (kind) => {
        const plan = this.chunks.plan;
        const site = plan?.sites.find((s) => s.kind === kind);
        const main = site?.streets[0];
        if (!site) return null;
        // On the main street, 60% of the way from its middle to one end, looking back along it.
        const a = main ? -0.6 * main.ha : 0;
        const sx = main ? worldX(main, a, 0) : site.x;
        const sz = main ? worldZ(main, a, 0) : site.z;
        const ax = main ? main.ax : site.ax;
        const az = main ? main.az : site.az;
        return {
          kind: site.kind,
          x: site.x,
          z: site.z,
          buildings: site.buildings.length,
          streetX: sx,
          streetZ: sz,
          streetYaw: (Math.atan2(-ax, -az) * 180) / Math.PI,
        };
      },
      findBuilding: (kind, nth = 0) => {
        const sites = [...(this.chunks.plan?.sites ?? [])].sort((p, q) => Number(q.kind === 'town') - Number(p.kind === 'town'));
        const b = sites.flatMap((s) => s.buildings).filter((o) => o.kind === kind)[nth];
        if (!b) return null;
        return {
          x: worldX(b, b.ha + b.porch, b.door.offset),
          z: worldZ(b, b.ha + b.porch, b.door.offset),
          yaw: (Math.atan2(b.ax, b.az) * 180) / Math.PI,
          storeys: b.storeys,
        };
      },
      buildingProbe: (kind, nth = 0) => {
        const sites = [...(this.chunks.plan?.sites ?? [])].sort((p, q) => Number(q.kind === 'town') - Number(p.kind === 'town'));
        const b = sites.flatMap((s) => s.buildings).filter((o) => o.kind === kind)[nth];
        return b ? buildingProbe(b) : null;
      },
      boxes: (x, z, range) => {
        const raw: number[] = [];
        const n = this.walkWorld.boxes(x, z, range, raw);
        const out: { x: number; z: number; ax: number; az: number; ha: number; hb: number; y0: number; y1: number }[] = [];
        for (let i = 0; i < n; i++) {
          const k = i * BOX_STRIDE;
          out.push({ x: raw[k], z: raw[k + 1], ax: raw[k + 2], az: raw[k + 3], ha: raw[k + 4], hb: raw[k + 5], y0: raw[k + 6], y1: raw[k + 7] });
        }
        return out;
      },
      findRoad: (kind, where) => {
        const plan = this.chunks.plan;
        return plan ? findRoadSpot(plan, kind, where) : null;
      },
      biomeWeightsAt: (x, z) => {
        const w = this.biomeWeightsAt(x, z);
        const out: Record<string, number> = {};
        BIOMES.forEach((name, k) => {
          out[name] = w[k];
        });
        return out;
      },
      groundHeight: (x, z) => this.chunks.heightAt(x, z),
      obstacles: (x, z, range) => {
        const raw: number[] = [];
        const n = this.walkWorld.obstacles(x, z, range, raw);
        const out: { x: number; z: number; r: number }[] = [];
        for (let i = 0; i < n; i++) out.push({ x: raw[i * 3], z: raw[i * 3 + 1], r: raw[i * 3 + 2] });
        return out;
      },
      spawnPoint: () => ({ x: this.spawn.x, z: this.spawn.z }),
      stats: () => {
        const info = this.engine.renderer.info.render;
        const p = this.player.position;
        const v = this.player.velocity;
        const cs = this.chunks.stats();
        return {
          seed: this.seed,
          island: this.island,
          renderer: this.engine.rendererName,
          fps: this.fps,
          frameMs: this.frameMsAvg,
          drawCalls: info.calls,
          triangles: info.triangles,
          chunksLoaded: cs.loaded,
          chunksPending: cs.missing,
          chunksInFlight: cs.inFlight,
          uploadsQueued: cs.uploadsQueued,
          position: [p.x, p.y, p.z],
          velocity: [v.x, v.y, v.z],
          grounded: this.player.mode === 'walk' && this.player.walk.grounded,
          swimming: this.player.mode === 'walk' && this.player.walk.swimming,
          mode: this.player.mode,
          biome: this.biomeLabel,
          timeOfDay: this.env.time.hours,
          avgChunkMs: cs.avgGenMs,
          programs: this.engine.renderer.info.programs?.length ?? 0,
          townMeshes: this.towns.meshCount,
        };
      },
      frameSamples: (clear) => {
        const out = this.samples.slice();
        if (clear) this.samples.length = 0;
        return out;
      },
    };
    window.__world = api;
  }
}
