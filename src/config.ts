/**
 * World-wide constants. Units are meters; sea level is y = 0.
 *
 * Pure module (no DOM / three imports) so it can be shared by the main thread,
 * the generation workers and the Node tests.
 */

/** Edge length of a terrain chunk. */
export const CHUNK_SIZE = 256;
/** Height-grid cells per chunk edge. */
export const CHUNK_CELLS = 128;
/** Distance between height samples (2 m). */
export const CELL_SIZE = CHUNK_SIZE / CHUNK_CELLS;
/** Height samples per chunk edge (border samples are shared with neighbours). */
export const CHUNK_SAMPLES = CHUNK_CELLS + 1;
/** Spacing of the per-chunk biome weight textures (8 m). */
export const BIOME_TEX_SPACING = 8;
/** Biome weight texels per chunk edge (border texels are shared with neighbours). */
export const BIOME_TEX_SIZE = CHUNK_SIZE / BIOME_TEX_SPACING + 1;

export const SEA_LEVEL = 0;

/** Chunks whose centre is within this horizontal distance of the camera are loaded. */
export const LOAD_RADIUS = 2500;
/** Loaded chunks are dropped once their centre is farther than this (hysteresis). */
export const UNLOAD_RADIUS = LOAD_RADIUS + CHUNK_SIZE * 1.5;

/** Number of terrain LOD levels; level k samples every 2^k cells. */
export const LOD_LEVELS = 4;
/** Distance (camera to chunk bounds) at which level k switches to level k + 1. */
export const LOD_SWITCH_DISTANCES: readonly number[] = [300, 700, 1400];
/** Relative hysteresis band around each LOD switch distance. */
export const LOD_HYSTERESIS = 0.1;
/** Duration of the vertex morph between two LOD levels, seconds. */
export const LOD_MORPH_SECONDS = 0.3;

/** Render-space origin is re-centred on the camera when it drifts this far. */
export const ORIGIN_REBASE_DISTANCE = 4096;

/** Render resolution is capped to this many pixels (2560 x 1440). */
export const MAX_RENDER_PIXELS = 2560 * 1440;

/** Default seed used by tests and screenshots. */
export const DEFAULT_TEST_SEED = 12345;
