/**
 * Types for the `window.__world` debug API used by the Playwright scripts.
 * Shared by the app and by scripts/ (type-only).
 */
import type { BuildingProbe } from '../world/collision.ts';

export type PlayerMode = 'fly' | 'walk';

export interface CameraPose {
  x: number;
  z: number;
  /** Absolute eye height; if omitted, `aboveGround` is used. */
  y?: number;
  /** Eye height above the terrain at (x, z). Default 2. */
  aboveGround?: number;
  /** Degrees; 0 looks towards -Z, 90 towards -X. */
  yaw: number;
  /** Degrees; negative looks down. */
  pitch: number;
}

export interface DebugStats {
  seed: number;
  /** Island size in m, 0 for the infinite world. */
  island: number;
  renderer: string;
  fps: number;
  frameMs: number;
  drawCalls: number;
  triangles: number;
  chunksLoaded: number;
  chunksPending: number;
  chunksInFlight: number;
  uploadsQueued: number;
  position: [number, number, number];
  velocity: [number, number, number];
  grounded: boolean;
  /** Walking mode in deep water. */
  swimming: boolean;
  mode: PlayerMode;
  biome: string;
  timeOfDay: number;
  avgChunkMs: number;
  /** Shader programs compiled so far (growth after start-up means a hitch). */
  programs: number;
  /** Chunks drawing buildings (one mesh, one draw call each). */
  townMeshes: number;
}

export interface TownLocation {
  kind: string;
  /** Site centre. */
  x: number;
  z: number;
  buildings: number;
  /** A spot on the main street, and the yaw (degrees) looking along it towards the centre. */
  streetX: number;
  streetZ: number;
  streetYaw: number;
}

export interface FrameSample {
  /** Wall-clock time between this frame and the previous one, ms. */
  dt: number;
  /** Main-thread time spent inside the frame callback, ms. */
  cpu: number;
}

export interface BiomeLocation {
  x: number;
  z: number;
  height: number;
  /** Camera yaw (degrees) that looks uphill at this spot, where the search computes it. */
  uphillYaw?: number;
}

export interface WorldDebugApi {
  /** True once the first frame has rendered. */
  ready(): boolean;
  /** True when no chunk work, upload or LOD morph is pending around the camera. */
  settled(): boolean;
  setCamera(pose: CameraPose): void;
  setTime(hours: number, speed?: number): void;
  setMode(mode: PlayerMode): void;
  setWireframe(on: boolean): void;
  /** Turns the planar water reflection on or off (sky-only reflection when off). */
  setReflections(on: boolean): void;
  setSeed(seed: number): void;
  /** Simulates a held key (by `KeyboardEvent.code`). */
  setKey(code: string, down: boolean): void;
  /** A spot clearly inside a biome of the biome set (by name, e.g. 'marsh'), nearest the spawn. */
  findBiome(name: string): BiomeLocation | null;
  /**
   * Nearest land where two groups of the biome set (names joined by '|')
   * each have weight >= minEach; with `b` null, where group `a` has.
   */
  findBiomeBorder(a: string, b: string | null, minEach?: number): BiomeLocation | null;
  /**
   * Flat, open grassland with deciduous forest 50-160 m away, nearest the
   * spawn; `yaw` faces the wood. For eye-level checks (grass and trees).
   */
  findMeadow(): (BiomeLocation & { yaw: number }) | null;
  /** The first site of a kind ('town', 'village', 'hamlet', 'lone') of the island plan; null before the plan is known or without one. */
  findTown(kind: string): TownLocation | null;
  /**
   * The `nth` building of a kind (house, shop, church, ...) of the island
   * plan, towns first: its door (outside face) and the yaw (degrees) that
   * looks at its front. Null before the plan is known or without one.
   */
  findBuilding(kind: string, nth?: number): { x: number; z: number; yaw: number; storeys: number } | null;
  /** Spots to test the `nth` building of a kind (towns first): its door, a solid wall and a window (see world/collision.ts). */
  buildingProbe(kind: string, nth?: number): BuildingProbe | null;
  /** Collision boxes (walls, windows, furniture, posts, structure parts) near a position. */
  boxes(x: number, z: number, range: number): { x: number; z: number; ax: number; az: number; ha: number; hb: number; y0: number; y1: number }[];
  /**
   * A spot on a road or track of the island plan (see world/roadSpots.ts:
   * 'mid', 'town', 'yard' or 'straight') and the yaw (degrees) to look along
   * it. Null before the plan is known or without one.
   */
  findRoad(kind: 'road' | 'track', where: 'mid' | 'town' | 'yard' | 'straight'): { x: number; z: number; yaw: number } | null;
  /** Biome weights (region map plus overlays) by name; they sum to 1. */
  biomeWeightsAt(x: number, z: number): Record<string, number>;
  groundHeight(x: number, z: number): number | null;
  /** Solid obstacles walking collides with (trunks, boulders) near a position. */
  obstacles(x: number, z: number, range: number): { x: number; z: number; r: number }[];
  /** Where the player starts in this world (x/z). */
  spawnPoint(): { x: number; z: number };
  stats(): DebugStats;
  /** Recent frame samples; `clear` empties the buffer afterwards. */
  frameSamples(clear?: boolean): FrameSample[];
}

declare global {
  interface Window {
    __world?: WorldDebugApi;
  }
}
