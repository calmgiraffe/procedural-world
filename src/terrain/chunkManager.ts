import type { Group, WebGLRenderer } from 'three';
import {
  CHUNK_SIZE,
  LOAD_RADIUS,
  LOD_HYSTERESIS,
  LOD_LEVELS,
  LOD_MORPH_SECONDS,
  LOD_SWITCH_DISTANCES,
  UNLOAD_RADIUS,
} from '../config.ts';
import type { ChunkData } from './chunkTypes.ts';
import type { ChunkSource } from './chunkSource.ts';
import type { LodGrids } from './lodGrids.ts';
import { TerrainChunk } from './terrainChunk.ts';
import type { TerrainMaterials } from './terrainMaterial.ts';
import type { IslandPlan } from '../world/islandPlan.ts';

/** Exact integer key for chunk coordinates within ±2^20 chunks (±268,000 km). */
export function chunkKey(cx: number, cz: number): number {
  return (cx + 1048576) * 2097152 + (cz + 1048576);
}

export interface ChunkManagerOptions {
  loadRadius?: number;
  unloadRadius?: number;
  /** Per-frame time budget for turning finished chunks into GPU resources, ms. */
  uploadBudgetMs?: number;
  lod?: boolean;
  erosion?: boolean;
  /** Island size in m (see island.ts), 0 for the infinite world. */
  island?: number;
}

export interface ChunkStats {
  loaded: number;
  inFlight: number;
  uploadsQueued: number;
  missing: number;
  morphing: number;
  avgGenMs: number;
  levels: number[];
}

/** Camera state the manager needs, in world coordinates. */
export interface ViewState {
  x: number;
  y: number;
  z: number;
  /** Horizontal view direction (need not be normalized). */
  dirX: number;
  dirZ: number;
}

interface Candidate {
  cx: number;
  cz: number;
  score: number;
}

const STEP_OF_LEVEL = [1, 2, 4, 8, 16];

/**
 * Keeps the chunks around the camera loaded: requests missing chunks in
 * priority order, uploads finished ones under a time budget, drops far ones,
 * and picks each chunk's LOD level, morph and edge stitching every frame.
 */
export class ChunkManager {
  readonly chunks = new Map<number, TerrainChunk>();
  private readonly pending = new Set<number>();
  private readonly ready: ChunkData[] = [];
  private readonly polled: ChunkData[] = [];
  private readonly candidatePool: Candidate[] = [];
  private readonly candidates: Candidate[] = [];
  private readonly readyKeys = new Set<number>();
  private readonly renderer: WebGLRenderer;
  private readonly root: Group;
  private readonly materials: TerrainMaterials;
  private readonly grids: LodGrids;
  private readonly source: ChunkSource;
  private readonly loadRadius: number;
  private readonly unloadRadius: number;
  private readonly uploadBudgetMs: number;
  private readonly lodEnabled: boolean;
  private readonly erosion: boolean;
  private readonly island: number;
  private seed: number;
  /** The current world's island plan once known (undefined: still computing). */
  private knownPlan: IslandPlan | null | undefined = undefined;
  private missing = 0;
  private morphing = 0;
  private genMsTotal = 0;
  private genCount = 0;
  /** Called after a chunk is added to / removed from the scene. */
  onChunkAdded: ((c: TerrainChunk) => void) | null = null;
  onChunkRemoved: ((c: TerrainChunk) => void) | null = null;

  constructor(
    renderer: WebGLRenderer,
    root: Group,
    materials: TerrainMaterials,
    grids: LodGrids,
    source: ChunkSource,
    seed: number,
    opts: ChunkManagerOptions = {},
  ) {
    this.renderer = renderer;
    this.root = root;
    this.materials = materials;
    this.grids = grids;
    this.source = source;
    this.seed = seed;
    this.loadRadius = opts.loadRadius ?? LOAD_RADIUS;
    this.unloadRadius = opts.unloadRadius ?? Math.max(UNLOAD_RADIUS, this.loadRadius + CHUNK_SIZE * 1.5);
    this.uploadBudgetMs = opts.uploadBudgetMs ?? 2;
    this.lodEnabled = opts.lod ?? true;
    this.erosion = opts.erosion ?? true;
    this.island = opts.island ?? 0;
  }

  get currentSeed(): number {
    return this.seed;
  }

  /** Drops everything and starts over with a new seed. */
  setSeed(seed: number): void {
    this.seed = seed;
    this.knownPlan = undefined;
    for (const c of this.chunks.values()) this.removeChunk(c);
    this.chunks.clear();
    this.ready.length = 0;
    // Requests already sent still come back; `receive` drops them by seed.
    this.pending.clear();
  }

  update(view: ViewState, dt: number): void {
    this.receive(view);
    this.upload(view);
    this.unloadFar(view);
    this.requestMissing(view);
    this.updateLod(view, dt);
  }

  // --- loading ---------------------------------------------------------------

  private receive(view: ViewState): void {
    this.polled.length = 0;
    this.source.poll(this.polled);
    for (const d of this.polled) {
      // Results for an old seed are still in flight after a reset; drop them.
      if (d.seed !== this.seed) continue;
      const key = chunkKey(d.cx, d.cz);
      this.pending.delete(key);
      this.genMsTotal += d.genMs;
      this.genCount++;
      if (this.chunks.has(key)) continue;
      if (this.horizontalDistance(view, d.cx, d.cz) > this.unloadRadius) continue;
      this.ready.push(d);
    }
  }

  private upload(view: ViewState): void {
    if (this.ready.length === 0) return;
    if (this.ready.length > 1) {
      this.ready.sort((a, b) => this.horizontalDistance(view, b.cx, b.cz) - this.horizontalDistance(view, a.cx, a.cz));
    }
    const t0 = performance.now();
    let n = 0;
    while (this.ready.length > 0) {
      if (n > 0 && performance.now() - t0 > this.uploadBudgetMs) break;
      const d = this.ready.pop();
      if (!d) break;
      const key = chunkKey(d.cx, d.cz);
      if (this.chunks.has(key)) continue;
      const level = this.lodEnabled ? this.selectLevel(this.boxDistance(view, d.cx, d.cz, d.minHeight, d.maxHeight), LOD_LEVELS - 1) : 0;
      const chunk = new TerrainChunk(d, this.materials, this.grids.geometries[level], key);
      chunk.level = level;
      chunk.targetLevel = level;
      this.renderer.initTexture(chunk.textures.height);
      this.renderer.initTexture(chunk.textures.normal);
      this.renderer.initTexture(chunk.textures.climate);
      this.renderer.initTexture(chunk.textures.biomeA);
      this.renderer.initTexture(chunk.textures.biomeB);
      this.renderer.initTexture(chunk.textures.surface);
      this.chunks.set(key, chunk);
      this.root.add(chunk.mesh);
      this.onChunkAdded?.(chunk);
      n++;
    }
  }

  private unloadFar(view: ViewState): void {
    for (const [key, c] of this.chunks) {
      if (this.horizontalDistance(view, c.cx, c.cz) > this.unloadRadius) {
        this.removeChunk(c);
        this.chunks.delete(key);
      }
    }
  }

  private removeChunk(c: TerrainChunk): void {
    this.onChunkRemoved?.(c);
    c.dispose(this.materials);
  }

  private requestMissing(view: ViewState): void {
    const R = this.loadRadius;
    const ccx = Math.floor(view.x / CHUNK_SIZE);
    const ccz = Math.floor(view.z / CHUNK_SIZE);
    const r = Math.ceil(R / CHUNK_SIZE) + 1;
    const dl = Math.hypot(view.dirX, view.dirZ) || 1;
    const fx = view.dirX / dl;
    const fz = view.dirZ / dl;
    const cand = this.candidates;
    const pool = this.candidatePool;
    cand.length = 0;
    const readyKeys = this.readyKeys;
    readyKeys.clear();
    for (const d of this.ready) readyKeys.add(chunkKey(d.cx, d.cz));
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        const cx = ccx + dx;
        const cz = ccz + dz;
        const dist = this.horizontalDistance(view, cx, cz);
        if (dist > R) continue;
        const key = chunkKey(cx, cz);
        if (this.chunks.has(key) || this.pending.has(key) || readyKeys.has(key)) continue;
        // Chunks ahead of the camera first (beyond the immediate surroundings).
        const mx = (cx + 0.5) * CHUNK_SIZE - view.x;
        const mz = (cz + 0.5) * CHUNK_SIZE - view.z;
        const ml = Math.hypot(mx, mz) || 1;
        const facing = Math.max(0, (mx * fx + mz * fz) / ml);
        let c = pool[cand.length];
        if (!c) {
          c = { cx: 0, cz: 0, score: 0 };
          pool.push(c);
        }
        c.cx = cx;
        c.cz = cz;
        c.score = dist < 400 ? dist : dist * (1 - 0.45 * facing);
        cand.push(c);
      }
    }
    this.missing = cand.length;
    // An island's chunks wait for its plan (the pads and buildings come from it).
    if (this.plan === undefined) return;
    const free = this.source.capacity - this.source.inFlight;
    if (free <= 0 || cand.length === 0) return;
    cand.sort((a, b) => a.score - b.score);
    for (let k = 0; k < free && k < cand.length; k++) {
      const c = cand[k];
      this.pending.add(chunkKey(c.cx, c.cz));
      this.source.request(this.seed, c.cx, c.cz, this.erosion, this.island);
    }
  }

  // --- LOD --------------------------------------------------------------------

  private selectLevel(dist: number, current: number): number {
    let level = 0;
    for (let k = 0; k < LOD_LEVELS - 1; k++) {
      const t = LOD_SWITCH_DISTANCES[k] * (current > k ? 1 - LOD_HYSTERESIS : 1 + LOD_HYSTERESIS);
      if (dist > t) level = k + 1;
      else break;
    }
    return level;
  }

  private updateLod(view: ViewState, dt: number): void {
    const rate = dt / LOD_MORPH_SECONDS;
    let morphing = 0;
    for (const c of this.chunks.values()) {
      if (this.lodEnabled) {
        const dist = this.boxDistance(view, c.cx, c.cz, c.data.minHeight, c.data.maxHeight);
        const shown = c.morph > 0 ? c.level + 1 : c.level;
        c.targetLevel = this.selectLevel(dist, shown);
      } else {
        c.targetLevel = 0;
      }
      if (c.targetLevel > c.level) {
        // Coarser: morph the current grid toward the next one, then swap.
        c.morph += rate;
        if (c.morph >= 1) {
          c.level++;
          c.morph = 0;
          c.mesh.geometry = this.grids.geometries[c.level];
        }
      } else if (c.targetLevel < c.level || c.morph > 0) {
        if (c.morph <= 0) {
          // Finer: swap to the finer grid shaped like the coarse one, then unmorph.
          c.level--;
          c.morph = 1;
          c.mesh.geometry = this.grids.geometries[c.level];
        }
        c.morph = Math.max(0, c.morph - rate);
      }
      if (c.morph > 0) morphing++;
    }
    this.morphing = morphing;

    // Edge stitching: both sides of an edge snap to the coarser of the two
    // chunks' current-or-target grids.
    for (const c of this.chunks.values()) {
      const own = c.morph > 0 ? c.level + 1 : c.level;
      const u = c.uniforms;
      const lod = u.uLod.value;
      const step = STEP_OF_LEVEL[c.level];
      lod.set(step, c.morph, 2 + 4 * STEP_OF_LEVEL[own], c.level);
      const e = u.uEdge.value;
      e.set(
        STEP_OF_LEVEL[Math.max(own, this.shownLevel(c.cx - 1, c.cz, own))],
        STEP_OF_LEVEL[Math.max(own, this.shownLevel(c.cx + 1, c.cz, own))],
        STEP_OF_LEVEL[Math.max(own, this.shownLevel(c.cx, c.cz - 1, own))],
        STEP_OF_LEVEL[Math.max(own, this.shownLevel(c.cx, c.cz + 1, own))],
      );
    }
  }

  private shownLevel(cx: number, cz: number, fallback: number): number {
    const n = this.chunks.get(chunkKey(cx, cz));
    if (!n) return fallback;
    return n.morph > 0 ? n.level + 1 : n.level;
  }

  // --- queries ---------------------------------------------------------------

  /** Distance from the camera to the nearest point of a chunk's square (x/z). */
  horizontalDistance(view: ViewState, cx: number, cz: number): number {
    const x0 = cx * CHUNK_SIZE;
    const z0 = cz * CHUNK_SIZE;
    const dx = Math.max(x0 - view.x, 0, view.x - (x0 + CHUNK_SIZE));
    const dz = Math.max(z0 - view.z, 0, view.z - (z0 + CHUNK_SIZE));
    return Math.sqrt(dx * dx + dz * dz);
  }

  private boxDistance(view: ViewState, cx: number, cz: number, minH: number, maxH: number): number {
    const x0 = cx * CHUNK_SIZE;
    const z0 = cz * CHUNK_SIZE;
    const dx = Math.max(x0 - view.x, 0, view.x - (x0 + CHUNK_SIZE));
    const dz = Math.max(z0 - view.z, 0, view.z - (z0 + CHUNK_SIZE));
    const dy = Math.max(minH - view.y, 0, view.y - maxH);
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  /** The island plan of the current world: undefined while it is computed, null for none (or the infinite world). */
  get plan(): IslandPlan | null | undefined {
    if (this.island <= 0) return null;
    if (this.knownPlan === undefined) this.knownPlan = this.source.plan(this.seed, this.island);
    return this.knownPlan;
  }

  chunkAt(x: number, z: number): TerrainChunk | undefined {
    return this.chunks.get(chunkKey(Math.floor(x / CHUNK_SIZE), Math.floor(z / CHUNK_SIZE)));
  }

  /** Exact drawn (L0) ground height, or null when that chunk isn't loaded. */
  heightAt(x: number, z: number): number | null {
    const c = this.chunkAt(x, z);
    return c ? c.heightAt(x, z) : null;
  }

  /** Nothing in flight, queued, missing or morphing. */
  get settled(): boolean {
    return this.source.inFlight === 0 && this.ready.length === 0 && this.missing === 0 && this.morphing === 0;
  }

  stats(): ChunkStats {
    const levels = [0, 0, 0, 0];
    for (const c of this.chunks.values()) levels[c.level]++;
    return {
      loaded: this.chunks.size,
      inFlight: this.source.inFlight,
      uploadsQueued: this.ready.length,
      missing: this.missing,
      morphing: this.morphing,
      avgGenMs: this.genCount > 0 ? this.genMsTotal / this.genCount : 0,
      levels,
    };
  }

  dispose(): void {
    for (const c of this.chunks.values()) this.removeChunk(c);
    this.chunks.clear();
    this.source.dispose();
  }
}
