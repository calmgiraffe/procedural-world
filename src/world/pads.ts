/**
 * Town pads: the chunk overlay that levels the ground under buildings,
 * structures and streets after erosion, and the per-sample surface mask the
 * terrain and grass shaders read (streets, built ground).
 *
 * Every pad has a core and a skirt:
 *  - core: a building's footprint (walls and porch) plus the layout's apron,
 *    or a structure's rectangle plus the apron, set exactly to its floor; or a
 *    street, set to its surface (its height profile, and the square's tilt).
 *    Where cores meet, the first in pad order wins: buildings and structures
 *    before streets, each in plan order.
 *  - skirt: around the cores the ground blends back to the terrain. A pad's
 *    weight falls from 1 at its core to 0 at `skirtLength` from it, longer
 *    where more height has to be made up. Pads blend with each other by
 *    inverse squared distance to their cores, so the nearest core wins
 *    smoothly and every core edge is met exactly.
 *
 * Everything is a pure function of (plan, world position, eroded height):
 * sums run in pad order, which is the same in every chunk, and a pad that
 * doesn't reach a sample adds nothing there. Chunk borders therefore stay
 * bit-identical, and the overlay is applied to the padded margin too.
 *
 * Pure module (no three).
 */
import { CELL_SIZE } from '../config.ts';
import { type Rect, bounds, grow, localA, localB, pointRectDistance } from './geometry.ts';
import type { IslandPlan } from './islandPlan.ts';
import { LAYOUT, type Street, buildingFootprint, streetSurfaceAt } from './towns.ts';

export const PADS = {
  /** Skirt length = base + perMeter × |target − ground|, at most max, m. */
  skirtBase: 2,
  skirtPerMeter: 2.5,
  skirtMax: 10,
} as const;

/** What a pad levels. */
export const PAD_BUILDING = 0;
export const PAD_STRUCTURE = 1;
export const PAD_STREET = 2;

export interface Pad {
  kind: number;
  /** The thing itself: a footprint (walls and porch), a structure, a street. */
  shape: Rect;
  /** Where the ground is set to the target: the shape plus the apron (streets: the shape). */
  core: Rect;
  /** Target height of buildings and structures (streets follow `street`). */
  floor: number;
  street: Street | null;
  /** Paved surface (streets but lanes, the gas station's forecourt). */
  paved: boolean;
  /** World bounds of everything the pad changes: the core grown by the longest skirt. */
  x0: number;
  z0: number;
  x1: number;
  z1: number;
}

function makePad(kind: number, shape: Rect, apron: number, floor: number, street: Street | null, paved: boolean): Pad {
  const core = apron > 0 ? grow(shape, apron) : shape;
  const [x0, z0, x1, z1] = bounds(grow(core, PADS.skirtMax));
  return { kind, shape, core, floor, street, paved, x0, z0, x1, z1 };
}

/**
 * Every pad of a plan, in pad order: the buildings and structures of each
 * site in plan order, then the streets of each site.
 */
export function buildPads(plan: IslandPlan): Pad[] {
  const out: Pad[] = [];
  for (const site of plan.sites) {
    for (const b of site.buildings) out.push(makePad(PAD_BUILDING, buildingFootprint(b), LAYOUT.apron, b.floor, null, false));
    for (const s of site.structures) out.push(makePad(PAD_STRUCTURE, s, LAYOUT.apron, s.base, null, s.kind === 'canopy'));
  }
  for (const site of plan.sites) {
    for (const s of site.streets) out.push(makePad(PAD_STREET, s, 0, 0, s, s.kind !== 'lane'));
  }
  return out;
}

/** The pads whose bounds overlap the world box [x0, x1] × [z0, z1], in pad order. */
export function padsIn(pads: readonly Pad[], x0: number, z0: number, x1: number, z1: number): Pad[] {
  return pads.filter((p) => p.x1 >= x0 && p.x0 <= x1 && p.z1 >= z0 && p.z0 <= z1);
}

/** Target height of a pad at (x, z). */
export function padTarget(p: Pad, x: number, z: number): number {
  return p.street ? streetSurfaceAt(p.street, x, z) : p.floor;
}

/** Skirt length of a pad for a height difference to make up, m. */
export function skirtLength(dh: number): number {
  const L = PADS.skirtBase + PADS.skirtPerMeter * Math.abs(dh);
  return L > PADS.skirtMax ? PADS.skirtMax : L;
}

/** Reused per-sample accumulators (one generator per worker). */
let sumU = new Float64Array(0);
let sumUT = new Float64Array(0);
let coreH = new Float64Array(0);
let alphaW = new Float64Array(0);

/**
 * Levels the pads into a square height grid of `size`² samples whose sample
 * (0, 0) is world cell (cellX0, cellZ0). `cover` receives each sample's pad
 * weight (1 in cores, 0 untouched), so callers can fade erosion marks.
 */
export function applyPads(H: Float32Array, size: number, cellX0: number, cellZ0: number, pads: readonly Pad[], cover: Float32Array): void {
  const n = size * size;
  cover.fill(0, 0, n);
  if (pads.length === 0) return;
  if (sumU.length < n) {
    sumU = new Float64Array(n);
    sumUT = new Float64Array(n);
    coreH = new Float64Array(n);
    alphaW = new Float64Array(n);
  }
  sumU.fill(0, 0, n);
  sumUT.fill(0, 0, n);
  alphaW.fill(0, 0, n);
  coreH.fill(Number.NaN, 0, n);
  for (const p of pads) {
    const i0 = Math.max(0, Math.ceil(p.x0 / CELL_SIZE) - cellX0);
    const i1 = Math.min(size - 1, Math.floor(p.x1 / CELL_SIZE) - cellX0);
    const j0 = Math.max(0, Math.ceil(p.z0 / CELL_SIZE) - cellZ0);
    const j1 = Math.min(size - 1, Math.floor(p.z1 / CELL_SIZE) - cellZ0);
    for (let j = j0; j <= j1; j++) {
      const z = (cellZ0 + j) * CELL_SIZE;
      for (let i = i0; i <= i1; i++) {
        const k = j * size + i;
        // An earlier core owns this sample.
        if (!Number.isNaN(coreH[k])) continue;
        const x = (cellX0 + i) * CELL_SIZE;
        const d = pointRectDistance(p.core, x, z);
        const t = padTarget(p, x, z);
        if (d === 0) {
          coreH[k] = t;
          continue;
        }
        const L = skirtLength(t - (H[k] ?? 0));
        if (d >= L) continue;
        const s = 1 - d / L;
        const w = s * s * (3 - 2 * s);
        const u = w / (d * d);
        sumU[k] += u;
        sumUT[k] += u * t;
        if (w > alphaW[k]) alphaW[k] = w;
      }
    }
  }
  for (let k = 0; k < n; k++) {
    const c = coreH[k];
    if (!Number.isNaN(c)) {
      H[k] = c;
      cover[k] = 1;
    } else if (sumU[k] > 0) {
      const h = H[k] ?? 0;
      const a = alphaW[k];
      H[k] = h + a * (sumUT[k] / sumU[k] - h);
      cover[k] = a;
    }
  }
}

// --- Surface mask ---------------------------------------------------------

/**
 * The surface mask stores signed distances (negative inside), clamped to
 * ±SURFACE_RANGE m, as bytes: b = (d + SURFACE_RANGE) × SURFACE_SCALE.
 */
export const SURFACE_RANGE = 8;
export const SURFACE_SCALE = 16;
/** No grass blade roots closer than this to a street or footprint (covers bilinear error at corners), m. */
export const GRASS_CLEARANCE = 0.75;

/** Signed distance from (x, z) to a rectangle's edge: negative inside. */
export function rectSdf(r: Rect, x: number, z: number): number {
  const a = Math.abs(localA(r, x, z)) - r.ha;
  const b = Math.abs(localB(r, x, z)) - r.hb;
  if (a <= 0 && b <= 0) return a > b ? a : b;
  const ea = a > 0 ? a : 0;
  const eb = b > 0 ? b : 0;
  return Math.sqrt(ea * ea + eb * eb);
}

export function encodeSurface(d: number): number {
  const v = Math.round((d + SURFACE_RANGE) * SURFACE_SCALE);
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

export function decodeSurface(byte: number): number {
  return byte / SURFACE_SCALE - SURFACE_RANGE;
}

/**
 * Fills a chunk's surface mask, `count`² samples (RGBA8) from world cell
 * (cellX0, cellZ0):
 *  R: signed distance to the nearest street or paved forecourt,
 *  G: signed distance to the nearest footprint or structure,
 *  B: 255 where the nearest street surface is paved, else 0,
 *  A: 0 (reserved for road age in stage C).
 */
export function fillSurface(out: Uint8Array, count: number, cellX0: number, cellZ0: number, pads: readonly Pad[]): void {
  for (let k = 0; k < count * count; k++) {
    out[k * 4] = 255;
    out[k * 4 + 1] = 255;
    out[k * 4 + 2] = 0;
    out[k * 4 + 3] = 0;
  }
  const R = SURFACE_RANGE;
  for (const p of pads) {
    const street = p.kind === PAD_STREET || p.paved;
    const [bx0, bz0, bx1, bz1] = bounds(grow(p.shape, R));
    const i0 = Math.max(0, Math.ceil(bx0 / CELL_SIZE) - cellX0);
    const i1 = Math.min(count - 1, Math.floor(bx1 / CELL_SIZE) - cellX0);
    const j0 = Math.max(0, Math.ceil(bz0 / CELL_SIZE) - cellZ0);
    const j1 = Math.min(count - 1, Math.floor(bz1 / CELL_SIZE) - cellZ0);
    for (let j = j0; j <= j1; j++) {
      const z = (cellZ0 + j) * CELL_SIZE;
      for (let i = i0; i <= i1; i++) {
        const x = (cellX0 + i) * CELL_SIZE;
        const o = (j * count + i) * 4;
        const v = encodeSurface(rectSdf(p.shape, x, z));
        if (street) {
          if (v < (out[o] ?? 255)) {
            out[o] = v;
            out[o + 2] = p.paved ? 255 : 0;
          } else if (v === out[o] && p.paved) {
            // Ties go to paved, so the result doesn't depend on pad order.
            out[o + 2] = 255;
          }
        } else if (v < (out[o + 1] ?? 255)) {
          out[o + 1] = v;
        }
      }
    }
  }
}

/** Whether a grass blade may grow at mask distances (m) to streets and to footprints. */
export function grassAllowed(streetD: number, builtD: number): boolean {
  return streetD >= GRASS_CLEARANCE && builtD >= GRASS_CLEARANCE;
}

/**
 * True if a plant of radius `r` at (x, z) would stand on a footprint or
 * structure grown by `built`, or on a street grown by `street`.
 */
export function padsBlock(pads: readonly Pad[], x: number, z: number, built: number, street: number): boolean {
  for (const p of pads) {
    const g = p.kind === PAD_STREET ? street : built;
    if (x < p.x0 - g || x > p.x1 + g || z < p.z0 - g || z > p.z1 + g) continue;
    if (pointRectDistance(p.shape, x, z) <= g) return true;
  }
  return false;
}
