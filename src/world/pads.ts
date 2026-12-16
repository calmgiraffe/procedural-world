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
 *    Roads and tracks (stage R) are capsule chains along their polylines:
 *    the core is the surface plus a shoulder, set to the profile at the
 *    nearest point of the centreline (level across). They come last.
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
import { ROADS, type Road } from './roads.ts';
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
export const PAD_ROAD = 3;

/**
 * Road pads: the most cut or fill beside the surface (the agreed cap is 4 m;
 * routing keeps the shoulders within 3.5 m of Layer 0, so it rarely acts), m;
 * and the wear ramp (distance from the nearest settlement centre), m.
 */
export const ROAD_PADS = {
  cutFill: 3.95,
  wearStart: 80,
  wearFull: 500,
} as const;

export interface RectPad {
  kind: typeof PAD_BUILDING | typeof PAD_STRUCTURE | typeof PAD_STREET;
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

/**
 * A road or track: its centreline segments k (vertex k to k + 1). In a
 * chunk's list (padsIn) only the segments that can reach the chunk are kept;
 * every segment that reaches a sample is among them in every chunk, so the
 * nearest one, and with it the target, is the same everywhere.
 */
export interface RoadPad {
  kind: typeof PAD_ROAD;
  road: Road;
  /** Half the surface width, and of the levelled core (surface plus shoulder), m. */
  half: number;
  coreHalf: number;
  paved: boolean;
  /** Wear (0..1) at each vertex: worse away from settlements. */
  wear: Float32Array;
  /** Per segment (SEG_FIELDS each): unit direction x, z, length, and the tangents of its end bisectors (see nearSeg). */
  geom: Float64Array;
  /** Segment indices in this list, ascending. */
  segs: number[];
  x0: number;
  z0: number;
  x1: number;
  z1: number;
}

export type Pad = RectPad | RoadPad;

const SEG_FIELDS = 5;

/** How far a road pad changes anything from its centreline: heights (core plus longest skirt) or the surface mask. */
function roadReach(p: RoadPad): number {
  const a = p.coreHalf + PADS.skirtMax;
  const b = p.half + SURFACE_RANGE;
  return a > b ? a : b;
}

function segBox(p: RoadPad, k: number, reach: number): [number, number, number, number] {
  const pt = p.road.points;
  // A miter region reaches past the segment's ends by reach × tan of its bisectors.
  const ta = Math.abs(p.geom[k * SEG_FIELDS + 3] ?? 0);
  const tb = Math.abs(p.geom[k * SEG_FIELDS + 4] ?? 0);
  const grow = reach * Math.sqrt(1 + (ta > tb ? ta * ta : tb * tb));
  const ax = pt[2 * k] ?? 0;
  const az = pt[2 * k + 1] ?? 0;
  const bx = pt[2 * k + 2] ?? 0;
  const bz = pt[2 * k + 3] ?? 0;
  return [(ax < bx ? ax : bx) - grow, (az < bz ? az : bz) - grow, (ax > bx ? ax : bx) + grow, (az > bz ? az : bz) + grow];
}

function makeRoadPad(road: Road, sites: IslandPlan['sites']): RoadPad {
  const n = road.points.length / 2;
  const wear = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const x = road.points[2 * k] ?? 0;
    const z = road.points[2 * k + 1] ?? 0;
    let best = Infinity;
    for (const s of sites) {
      if (s.kind === 'lone') continue;
      const d = Math.sqrt((x - s.x) * (x - s.x) + (z - s.z) * (z - s.z));
      if (d < best) best = d;
    }
    const t = (best - ROAD_PADS.wearStart) / (ROAD_PADS.wearFull - ROAD_PADS.wearStart);
    wear[k] = t < 0 ? 0 : t > 1 ? 1 : t;
  }
  const geom = new Float64Array((n - 1) * SEG_FIELDS);
  const pt = road.points;
  for (let k = 0; k + 1 < n; k++) {
    const dx = (pt[2 * k + 2] ?? 0) - (pt[2 * k] ?? 0);
    const dz = (pt[2 * k + 3] ?? 0) - (pt[2 * k + 1] ?? 0);
    const L = Math.sqrt(dx * dx + dz * dz);
    geom[k * SEG_FIELDS] = L > 0 ? dx / L : 1;
    geom[k * SEG_FIELDS + 1] = L > 0 ? dz / L : 0;
    geom[k * SEG_FIELDS + 2] = L;
  }
  // Bisector at a vertex between segments j and k, as tan of its tilt in k's frame: m = d_j + d_k, tan = (m·n_k) / (m·d_k).
  const tilt = (j: number, k: number): number => {
    const jx = geom[j * SEG_FIELDS] ?? 0;
    const jz = geom[j * SEG_FIELDS + 1] ?? 0;
    const kx = geom[k * SEG_FIELDS] ?? 0;
    const kz = geom[k * SEG_FIELDS + 1] ?? 0;
    const mx = jx + kx;
    const mz = jz + kz;
    const along = mx * kx + mz * kz;
    return along > 1e-6 ? (kx * mz - kz * mx) / along : 0;
  };
  for (let k = 0; k + 1 < n; k++) {
    geom[k * SEG_FIELDS + 3] = k > 0 ? tilt(k - 1, k) : 0;
    geom[k * SEG_FIELDS + 4] = k + 2 < n ? tilt(k + 1, k) : 0;
  }
  const half = road.width / 2;
  const p: RoadPad = {
    kind: PAD_ROAD,
    road,
    half,
    coreHalf: half + ROADS.shoulder,
    paved: road.kind === 'road',
    wear,
    geom,
    segs: Array.from({ length: n - 1 }, (_, k) => k),
    x0: Infinity,
    z0: Infinity,
    x1: -Infinity,
    z1: -Infinity,
  };
  const g = roadReach(p);
  for (const k of p.segs) {
    const [a, b, c, d] = segBox(p, k, g);
    if (a < p.x0) p.x0 = a;
    if (b < p.z0) p.z0 = b;
    if (c > p.x1) p.x1 = c;
    if (d > p.z1) p.z1 = d;
  }
  return p;
}

function makePad(kind: RectPad['kind'], shape: Rect, apron: number, floor: number, street: Street | null, paved: boolean): RectPad {
  const core = apron > 0 ? grow(shape, apron) : shape;
  const [x0, z0, x1, z1] = bounds(grow(core, PADS.skirtMax));
  return { kind, shape, core, floor, street, paved, x0, z0, x1, z1 };
}

/**
 * Every pad of a plan, in pad order: the buildings and structures of each
 * site in plan order, then the streets of each site, then the roads.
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
  for (const r of plan.roads) if (r.points.length >= 4) out.push(makeRoadPad(r, plan.sites));
  return out;
}

/**
 * The pads whose bounds overlap the world box [x0, x1] × [z0, z1], in pad
 * order. Road pads are cut down to the segments that can reach the box.
 */
export function padsIn(pads: readonly Pad[], x0: number, z0: number, x1: number, z1: number): Pad[] {
  const out: Pad[] = [];
  for (const p of pads) {
    if (!(p.x1 >= x0 && p.x0 <= x1 && p.z1 >= z0 && p.z0 <= z1)) continue;
    if (p.kind !== PAD_ROAD) {
      out.push(p);
      continue;
    }
    const g = roadReach(p);
    const segs: number[] = [];
    let bx0 = Infinity;
    let bz0 = Infinity;
    let bx1 = -Infinity;
    let bz1 = -Infinity;
    for (const k of p.segs) {
      const [a, b, c, d] = segBox(p, k, g);
      if (c < x0 || a > x1 || d < z0 || b > z1) continue;
      segs.push(k);
      if (a < bx0) bx0 = a;
      if (b < bz0) bz0 = b;
      if (c > bx1) bx1 = c;
      if (d > bz1) bz1 = d;
    }
    if (segs.length > 0) out.push({ ...p, segs, x0: bx0, z0: bz0, x1: bx1, z1: bz1 });
  }
  return out;
}

/** Nearest point of a road pad's centreline to (x, z), over its segments within `range`. */
export interface RoadHit {
  /** Distance to the centreline, m (Infinity: none within range). */
  d: number;
  /** Profile height there. */
  h: number;
  /** Signed offset across (positive left of the direction of travel). */
  off: number;
  wear: number;
}

/**
 * Segment k's claim on (x, z), into `hit` if nearer than hit.d (ties keep the
 * lower segment). Segments meet on the bisectors of their corners (a miter):
 * lines of equal height run from the bisector at one vertex to the one at the
 * next, so the surface is level across the curve, and at a corner both
 * segments give the vertex's height. The distance is the offset across the
 * segment's line; past a road's first and last vertex, the distance to it.
 */
function nearSeg(p: RoadPad, k: number, x: number, z: number, hit: RoadHit): void {
  const pt = p.road.points;
  const g = p.geom;
  const o = k * SEG_FIELDS;
  const dx = g[o] ?? 0;
  const dz = g[o + 1] ?? 0;
  const L = g[o + 2] ?? 0;
  const tanA = g[o + 3] ?? 0;
  const tanB = g[o + 4] ?? 0;
  const qx = x - (pt[2 * k] ?? 0);
  const qz = z - (pt[2 * k + 1] ?? 0);
  const a = qx * dx + qz * dz;
  const u = dx * qz - dz * qx;
  const den = L - u * tanB + u * tanA;
  if (!(den > 0)) return;
  let t = (a + u * tanA) / den;
  let d = u < 0 ? -u : u;
  if (t < 0) {
    if (k !== 0) return;
    t = 0;
    d = Math.sqrt(qx * qx + qz * qz);
  } else if (t > 1) {
    if (k !== p.road.points.length / 2 - 2) return;
    t = 1;
    const ex = qx - L * dx;
    const ez = qz - L * dz;
    d = Math.sqrt(ex * ex + ez * ez);
  }
  if (d >= hit.d) return;
  const h0 = p.road.heights[k] ?? 0;
  const h1 = p.road.heights[k + 1] ?? 0;
  const w0 = p.wear[k] ?? 0;
  const w1 = p.wear[k + 1] ?? 0;
  hit.d = d;
  hit.h = h0 + t * (h1 - h0);
  hit.off = u;
  hit.wear = w0 + t * (w1 - w0);
}

/** The nearest claim of a road pad's segments on (x, z) within `range` of the centreline (d = Infinity: none). */
export function roadNearest(p: RoadPad, x: number, z: number, range: number, hit: RoadHit): RoadHit {
  hit.d = Infinity;
  hit.h = 0;
  hit.off = 0;
  hit.wear = 0;
  for (const k of p.segs) {
    const [bx0, bz0, bx1, bz1] = segBox(p, k, range);
    if (x < bx0 || x > bx1 || z < bz0 || z > bz1) continue;
    nearSeg(p, k, x, z, hit);
  }
  if (hit.d > range) hit.d = Infinity;
  return hit;
}

// Per-road scratch: nearest centreline distance, height, offset and wear per sample.
let rdD = new Float64Array(0);
let rdH = new Float64Array(0);
let rdOff = new Float64Array(0);
let rdWear = new Float64Array(0);
const segHit: RoadHit = { d: Infinity, h: 0, off: 0, wear: 0 };

/**
 * Rasterizes a road pad's nearest-centreline field into the scratch arrays
 * over the grid window [i0, i1] × [j0, j1] (of a `size`-wide grid starting
 * at world cell cellX0, cellZ0). Each segment visits the samples within
 * `range` of its box, keeping the nearest segment (ties: the lower index).
 */
function rasterRoad(p: RoadPad, size: number, cellX0: number, cellZ0: number, i0: number, i1: number, j0: number, j1: number, range: number): void {
  const n = size * size;
  if (rdD.length < n) {
    rdD = new Float64Array(n);
    rdH = new Float64Array(n);
    rdOff = new Float64Array(n);
    rdWear = new Float64Array(n);
  }
  for (let j = j0; j <= j1; j++) rdD.fill(Infinity, j * size + i0, j * size + i1 + 1);
  for (const k of p.segs) {
    const [bx0, bz0, bx1, bz1] = segBox(p, k, range);
    const si0 = Math.max(i0, Math.ceil(bx0 / CELL_SIZE) - cellX0);
    const si1 = Math.min(i1, Math.floor(bx1 / CELL_SIZE) - cellX0);
    const sj0 = Math.max(j0, Math.ceil(bz0 / CELL_SIZE) - cellZ0);
    const sj1 = Math.min(j1, Math.floor(bz1 / CELL_SIZE) - cellZ0);
    for (let j = sj0; j <= sj1; j++) {
      const z = (cellZ0 + j) * CELL_SIZE;
      for (let i = si0; i <= si1; i++) {
        const idx = j * size + i;
        const best = rdD[idx] ?? Infinity;
        segHit.d = best;
        nearSeg(p, k, (cellX0 + i) * CELL_SIZE, z, segHit);
        // Only claims within range count, so every chunk that lists the segments sees the same ones.
        if (segHit.d < best && segHit.d <= range) {
          rdD[idx] = segHit.d;
          rdH[idx] = segHit.h;
          rdOff[idx] = segHit.off;
          rdWear[idx] = segHit.wear;
        }
      }
    }
  }
}

/** Target height of a building, structure or street pad at (x, z). */
export function padTarget(p: RectPad, x: number, z: number): number {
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
    if (i0 > i1 || j0 > j1) continue;
    const road = p.kind === PAD_ROAD ? p : null;
    if (road) rasterRoad(road, size, cellX0, cellZ0, i0, i1, j0, j1, road.coreHalf + PADS.skirtMax);
    for (let j = j0; j <= j1; j++) {
      const z = (cellZ0 + j) * CELL_SIZE;
      for (let i = i0; i <= i1; i++) {
        const k = j * size + i;
        // An earlier core owns this sample.
        if (!Number.isNaN(coreH[k])) continue;
        let d: number;
        let t: number;
        if (road) {
          const rd = rdD[k] ?? Infinity;
          if (rd === Infinity) continue;
          d = rd > road.coreHalf ? rd - road.coreHalf : 0;
          t = rdH[k] ?? 0;
          // Beside the surface, cut and fill are capped (the surface itself follows the profile).
          if (rd > road.half) {
            const h = H[k] ?? 0;
            const c = ROAD_PADS.cutFill;
            t = t > h + c ? h + c : t < h - c ? h - c : t;
          }
        } else {
          const rp = p as RectPad;
          const x = (cellX0 + i) * CELL_SIZE;
          d = pointRectDistance(rp.core, x, z);
          t = padTarget(rp, x, z);
        }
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
 *  R: signed distance to the nearest street, road, track or paved forecourt,
 *  G: signed distance to the nearest footprint or structure,
 *  B: 0 where the nearest street surface is unpaved; paved: 255 on streets,
 *     255 − 127 × wear on roads (so B ≥ 128 means paved),
 *  A: on roads and tracks, the signed offset across from the centreline
 *     (encoded like the distances); 0 elsewhere (−8 m, no centreline near).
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
    if (p.kind === PAD_ROAD) {
      const g = p.half + R;
      const i0 = Math.max(0, Math.ceil(p.x0 / CELL_SIZE) - cellX0);
      const i1 = Math.min(count - 1, Math.floor(p.x1 / CELL_SIZE) - cellX0);
      const j0 = Math.max(0, Math.ceil(p.z0 / CELL_SIZE) - cellZ0);
      const j1 = Math.min(count - 1, Math.floor(p.z1 / CELL_SIZE) - cellZ0);
      if (i0 > i1 || j0 > j1) continue;
      rasterRoad(p, count, cellX0, cellZ0, i0, i1, j0, j1, g);
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const k = j * count + i;
          const rd = rdD[k] ?? Infinity;
          if (rd === Infinity) continue;
          const o = k * 4;
          const v = encodeSurface(rd - p.half);
          const b = p.paved ? 255 - Math.round(127 * (rdWear[k] ?? 0)) : 0;
          if (v < (out[o] ?? 255)) {
            out[o] = v;
            out[o + 2] = b;
            out[o + 3] = encodeSurface(rdOff[k] ?? 0);
          } else if (v === out[o] && v < 255 && b > (out[o + 2] ?? 0)) {
            out[o + 2] = b;
          }
        }
      }
      continue;
    }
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
            out[o + 3] = 0;
          } else if (v === out[o] && p.paved) {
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

const blockHit: RoadHit = { d: Infinity, h: 0, off: 0, wear: 0 };

/**
 * True if a plant of radius `r` at (x, z) would stand on a footprint or
 * structure grown by `built`, or on a street, road or track grown by `street`.
 */
export function padsBlock(pads: readonly Pad[], x: number, z: number, built: number, street: number): boolean {
  for (const p of pads) {
    if (p.kind === PAD_ROAD) {
      if (x < p.x0 || x > p.x1 || z < p.z0 || z > p.z1) continue;
      if (roadNearest(p, x, z, p.half + street, blockHit).d <= p.half + street) return true;
      continue;
    }
    const g = p.kind === PAD_STREET ? street : built;
    if (x < p.x0 - g || x > p.x1 + g || z < p.z0 - g || z > p.z1 + g) continue;
    if (pointRectDistance(p.shape, x, z) <= g) return true;
  }
  return false;
}
