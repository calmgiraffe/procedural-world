/**
 * Site layouts: streets, the town square, lots and lone buildings, levelled
 * on pads cut from the terrain's Layer 0 height (before erosion).
 *
 * Every street is a straight strip, level across and following a smoothed
 * height profile along its length; every building and structure sits on a
 * flat pad. Stage D2 applies these pads to the terrain after erosion.
 *
 * Pure module (no three).
 */
import { CELL_SIZE } from '../config.ts';
import type { Rng } from '../core/rng.ts';
import { BIOME_MARSH, BIOME_TUNDRA, REGION_BIOME_COUNT, dominantBiome, temperatureAt } from '../biomes/biomes.ts';
import type { TerrainShape } from '../terrain/heightfield.ts';
import { type Building, type BuildingKind, type BuildingShape, BUILDINGS, fitOut, rollBuildingShape } from './buildings.ts';
import {
  type Rect,
  bounds,
  corners,
  grow,
  insideRect,
  localA,
  localB,
  pointRectDistance,
  rectDistance,
  rectsOverlap,
  subRect,
  worldX,
  worldZ,
} from './geometry.ts';
import type { LootKind } from './loot.ts';
import type { Prop } from './props.ts';

export type SiteKind = 'town' | 'village' | 'hamlet' | 'lone';
export type SettlementKind = 'town' | 'village' | 'hamlet';
export type StreetKind = 'main' | 'side' | 'square' | 'lane';

/** A straight strip; its axis a runs along it. */
export interface Street extends Rect {
  kind: StreetKind;
  /** Surface height on the centreline at nodes STREET_NODE apart from a = −ha to a = +ha. */
  heights: number[];
  /**
   * Rise per meter across (along b). Streets are level across (0); the town
   * square may tilt, meeting the main street at its height along their edge.
   */
  cross: number;
}

export type StructureKind = 'waterTower' | 'canopy';
export type PartKind = 'leg' | 'pillar' | 'pump';

/** A solid part of a structure: it blocks walking. */
export interface Part extends Rect {
  kind: PartKind;
  height: number;
}

/** Something built that can't be entered: a water tower, or a gas station's canopy over its pumps. */
export interface Structure extends Rect {
  kind: StructureKind;
  /** Height of its pad, m. */
  base: number;
  /** Top of the structure above its base, m. */
  height: number;
  /** Legs, pillars and pumps. Everything else is overhead. */
  solids: Part[];
}

export interface Site {
  id: number;
  kind: SiteKind;
  /** Centre, m. */
  x: number;
  z: number;
  /** Main-street axis (a lone building's facing). */
  ax: number;
  az: number;
  /** Every footprint, street and structure lies within this distance of the centre, m. */
  radius: number;
  /**
   * A town laid out by the fallback for ground too rugged for the full
   * layout: its square, side streets, water tower and civic buildings are
   * optional. False for every other site.
   */
  plain: boolean;
  /** Dominant region biome at the centre (for the biome tint in D4). */
  biome: number;
  streets: Street[];
  buildings: Building[];
  structures: Structure[];
  /** Cars, poles, fences and rubble (stage D4; see props.ts), placed after the roads. */
  props: Prop[];
}

/** Rules every layout keeps. Planner limits sit inside the agreed checks, which allow 3 m of cut or fill. */
export const LAYOUT = {
  /** Most a pad may cut or fill the Layer 0 terrain, m. Erosion moves gentle ground by ≤ 0.7 m (p99), which still leaves the agreed 3 m. */
  maxCutFill: 2.5,
  /** Ground under a pad must be at least this high (no building on the beach), m. */
  minGround: 1.5,
  minFloor: 2,
  /** Steepest street, rise per run (hill towns need more than stage C's 12% roads). */
  streetGrade: 0.15,
  /** Steepest tilt of the town square across, rise per run. */
  squareCross: 0.1,
  /** The yard between a street and a door rises at most this much per meter (walkable is 1.0). */
  yardGrade: 0.35,
  /** Valid ground (no marsh, alpine or sea) extends this far around every footprint, m. */
  validPad: 4,
  /** A pad extends this far beyond the footprint, level, m. */
  apron: 1,
  /** Gaps kept between footprints, from streets, and around door paths, m. */
  buildingGap: 2,
  streetGap: 1,
  pathGap: 0.3,
  /** A door path is this much wider than the door on each side, m. */
  pathSide: 0.4,
  /** A lone building's yard: this deep in front of its porch, m. */
  loneYard: 4,
} as const;

/** Spacing of street height nodes, m. */
export const STREET_NODE = 8;

interface StreetSpec {
  length: readonly [number, number];
  width: number;
  /** Shortest acceptable length after trimming to good ground, m. */
  min: number;
}

export interface SettlementSpec {
  buildings: readonly [number, number];
  /** Radius of the ground examined for a layout, m. */
  radius: number;
  main: StreetSpec;
  sides: { count: readonly [number, number]; spec: StreetSpec };
  /** Seeded mix of lot buildings: [kind, weight]. */
  mix: readonly (readonly [BuildingKind, number])[];
  /** Lot width beyond the building, m. */
  lotGap: readonly [number, number];
}

export const SETTLEMENTS: Record<SettlementKind, SettlementSpec> = {
  town: {
    buildings: [25, 40],
    radius: 215,
    main: { length: [304, 360], width: 10, min: 160 },
    sides: { count: [1, 3], spec: { length: [96, 144], width: 8, min: 40 } },
    mix: [
      ['house', 0.55],
      ['cottage', 0.15],
      ['shop', 0.3],
    ],
    lotGap: [3, 6],
  },
  village: {
    buildings: [10, 20],
    radius: 140,
    main: { length: [192, 240], width: 8, min: 120 },
    sides: { count: [0, 1], spec: { length: [64, 96], width: 7, min: 40 } },
    mix: [
      ['house', 0.6],
      ['cottage', 0.25],
      ['shop', 0.15],
    ],
    lotGap: [3, 6],
  },
  hamlet: {
    buildings: [4, 6],
    radius: 72,
    main: { length: [72, 104], width: 6, min: 48 },
    sides: { count: [0, 0], spec: { length: [0, 0], width: 6, min: 0 } },
    mix: [
      ['house', 0.45],
      ['cottage', 0.4],
      ['barn', 0.15],
    ],
    lotGap: [4, 8],
  },
};

/**
 * The fallback town (see Site.plain): a shorter main street is enough, and
 * more side streets make up the lots.
 */
export const PLAIN_TOWN: SettlementSpec = {
  ...SETTLEMENTS.town,
  main: { ...SETTLEMENTS.town.main, min: 96 },
  sides: { count: [2, 4], spec: { length: [96, 160], width: 8, min: 40 } },
};

/**
 * The town square: an open plaza beside the main street, a whole number of
 * street nodes long. The smaller size is tried where the full one doesn't fit
 * (hilly islands).
 */
const SQUARES: readonly { width: number; depth: readonly [number, number] }[] = [
  { width: 6 * STREET_NODE, depth: [30, 36] },
  { width: 5 * STREET_NODE, depth: [24, 28] },
];

/** Bits of the validity grid. */
export const GROUND_INVALID = 1;
export const GROUND_TUNDRA = 2;

/**
 * Layer 0 terrain around a candidate site: heights every 2 m (the chunk
 * grid, before erosion) and validity every 4 m.
 */
/** Cells per edge of a ground cache tile (64 m). */
const TILE = 32;
/** The cache is emptied when it holds more tiles than this (about 35 MB); its values never change, so that is safe. */
const TILE_LIMIT = 8192;

interface GroundTile {
  /** Heights at the tile's TILE² cells, row-major. */
  h: Float32Array;
  /** Validity bits at its even cells, (TILE / 2)², row-major. */
  flags: Uint8Array;
}

/**
 * Layer 0 heights (every 2 m) and validity bits (every 4 m), computed in
 * tiles on demand and kept: neighbouring candidate sites examine mostly the
 * same ground. Every value is a pure function of its world position.
 */
export class GroundCache {
  readonly shape: TerrainShape;
  private readonly tiles = new Map<number, GroundTile>();
  private readonly w = new Float64Array(REGION_BIOME_COUNT);

  constructor(shape: TerrainShape) {
    this.shape = shape;
  }

  /** The tile whose first cell is (ti, tj) × TILE. */
  tile(ti: number, tj: number): GroundTile {
    const key = (ti + 32768) * 65536 + (tj + 32768);
    const hit = this.tiles.get(key);
    if (hit) return hit;
    if (this.tiles.size >= TILE_LIMIT) this.tiles.clear();
    const h = new Float32Array(TILE * TILE);
    this.shape.fillHeights(ti * TILE, tj * TILE, TILE, TILE, h);
    const half = TILE / 2;
    const flags = new Uint8Array(half * half);
    const regions = this.shape.regions;
    const w = this.w;
    for (let vj = 0; vj < half; vj++) {
      for (let vi = 0; vi < half; vi++) {
        const x = (ti * TILE + 2 * vi) * CELL_SIZE;
        const z = (tj * TILE + 2 * vj) * CELL_SIZE;
        regions.regionWeightsAt(x, z, w);
        let f = 0;
        if (groundInvalid(h[2 * vj * TILE + 2 * vi] ?? 0, w[BIOME_MARSH] ?? 0, regions.temperature.at(x, z))) f |= GROUND_INVALID;
        if (dominantBiome(w, REGION_BIOME_COUNT) === BIOME_TUNDRA) f |= GROUND_TUNDRA;
        flags[vj * half + vi] = f;
      }
    }
    const t: GroundTile = { h, flags };
    this.tiles.set(key, t);
    return t;
  }
}

export class SiteGround {
  /** World position of sample (0, 0), m. */
  readonly x0: number;
  readonly z0: number;
  /** Samples per edge (2 m apart). */
  readonly n: number;
  readonly h: Float32Array;
  /** Validity samples per edge (4 m apart, on every other height sample). */
  readonly vn: number;
  readonly flags: Uint8Array;

  /**
   * The ground within `radius` m of (cx, cz): copied out of a cache (for
   * settlements, whose candidates overlap), or sampled directly from the
   * terrain (for small, scattered sites).
   */
  constructor(source: GroundCache | TerrainShape, cx: number, cz: number, radius: number) {
    // Start on an even cell, so validity samples sit on multiples of 4 m.
    let i0 = Math.floor((cx - radius) / CELL_SIZE);
    let j0 = Math.floor((cz - radius) / CELL_SIZE);
    i0 -= i0 & 1;
    j0 -= j0 & 1;
    let n = Math.ceil((2 * radius) / CELL_SIZE) + 3;
    n += 1 - (n & 1);
    this.n = n;
    this.x0 = i0 * CELL_SIZE;
    this.z0 = j0 * CELL_SIZE;
    this.h = new Float32Array(n * n);
    this.vn = (n + 1) / 2;
    this.flags = new Uint8Array(this.vn * this.vn);
    if (source instanceof GroundCache) this.copy(source, i0, j0);
    else this.sample(source, i0, j0);
  }

  private sample(shape: TerrainShape, i0: number, j0: number): void {
    const n = this.n;
    shape.fillHeights(i0, j0, n, n, this.h);
    const w = new Float64Array(REGION_BIOME_COUNT);
    const regions = shape.regions;
    for (let vj = 0; vj < this.vn; vj++) {
      for (let vi = 0; vi < this.vn; vi++) {
        const x = this.x0 + vi * 2 * CELL_SIZE;
        const z = this.z0 + vj * 2 * CELL_SIZE;
        regions.regionWeightsAt(x, z, w);
        let f = 0;
        if (groundInvalid(this.h[2 * vj * n + 2 * vi] ?? 0, w[BIOME_MARSH] ?? 0, regions.temperature.at(x, z))) f |= GROUND_INVALID;
        if (dominantBiome(w, REGION_BIOME_COUNT) === BIOME_TUNDRA) f |= GROUND_TUNDRA;
        this.flags[vj * this.vn + vi] = f;
      }
    }
  }

  private copy(cache: GroundCache, i0: number, j0: number): void {
    const n = this.n;
    const half = TILE / 2;
    for (let j = 0; j < n; j++) {
      const cj = j0 + j;
      const tj = Math.floor(cj / TILE);
      const lj = cj - tj * TILE;
      for (let i = 0; i < n; i++) {
        const ci = i0 + i;
        const ti = Math.floor(ci / TILE);
        const li = ci - ti * TILE;
        const t = cache.tile(ti, tj);
        this.h[j * n + i] = t.h[lj * TILE + li] ?? 0;
        if ((i & 1) === 0 && (j & 1) === 0) this.flags[(j / 2) * this.vn + i / 2] = t.flags[(lj / 2) * half + li / 2] ?? 0;
      }
    }
  }

  /** Bilinear height between samples (clamped to the grid). */
  heightAt(x: number, z: number): number {
    const n = this.n;
    let u = (x - this.x0) / CELL_SIZE;
    let v = (z - this.z0) / CELL_SIZE;
    u = u < 0 ? 0 : u > n - 1 ? n - 1 : u;
    v = v < 0 ? 0 : v > n - 1 ? n - 1 : v;
    const i = Math.min(n - 2, Math.floor(u));
    const j = Math.min(n - 2, Math.floor(v));
    const fx = u - i;
    const fz = v - j;
    const h = this.h;
    const a = h[j * n + i] ?? 0;
    const b = h[j * n + i + 1] ?? 0;
    const c = h[(j + 1) * n + i] ?? 0;
    const d = h[(j + 1) * n + i + 1] ?? 0;
    const top = a + (b - a) * fx;
    return top + (c + (d - c) * fx - top) * fz;
  }

  /** Least-squares slope along the rectangle's b axis of (height − base), through 0 at b = b0. */
  slopeAcross(r: Rect, base: (x: number, z: number) => number, b0: number): number {
    let num = 0;
    let den = 0;
    this.visit(r, 0, (x, z, h) => {
      const t = localB(r, x, z) - b0;
      num += t * (h - base(x, z));
      den += t * t;
    });
    return den > 0 ? num / den : 0;
  }

  /** Visits every height sample inside the rectangle grown by `pad`. Returns false if it runs off the grid. */
  private visit(r: Rect, pad: number, fn: (x: number, z: number, h: number) => void): boolean {
    const [x0, z0, x1, z1] = bounds(grow(r, pad));
    const i0 = Math.ceil((x0 - this.x0) / CELL_SIZE);
    const i1 = Math.floor((x1 - this.x0) / CELL_SIZE);
    const j0 = Math.ceil((z0 - this.z0) / CELL_SIZE);
    const j1 = Math.floor((z1 - this.z0) / CELL_SIZE);
    if (i0 < 0 || j0 < 0 || i1 >= this.n || j1 >= this.n) return false;
    for (let j = j0; j <= j1; j++) {
      const z = this.z0 + j * CELL_SIZE;
      for (let i = i0; i <= i1; i++) {
        const x = this.x0 + i * CELL_SIZE;
        if (insideRect(r, x, z, pad)) fn(x, z, this.h[j * this.n + i] ?? 0);
      }
    }
    return true;
  }

  /** Lowest and highest sample inside the rectangle grown by `pad`, or null off the grid. */
  span(r: Rect, pad: number): [number, number] | null {
    let lo = Infinity;
    let hi = -Infinity;
    const ok = this.visit(r, pad, (_x, _z, h) => {
      if (h < lo) lo = h;
      if (h > hi) hi = h;
    });
    return ok && lo <= hi ? [lo, hi] : null;
  }

  /** Largest |h − target| over the samples inside the rectangle grown by `pad` (Infinity off the grid). */
  deviation(r: Rect, pad: number, target: (x: number, z: number) => number): number {
    let worst = 0;
    const ok = this.visit(r, pad, (x, z, h) => {
      const d = Math.abs(h - target(x, z));
      if (d > worst) worst = d;
    });
    return ok ? worst : Infinity;
  }

  /** True if no validity sample inside the rectangle grown by `pad` has any bit of `mask` (false off the grid). */
  clear(r: Rect, pad: number, mask: number): boolean {
    const s = 2 * CELL_SIZE;
    const [x0, z0, x1, z1] = bounds(grow(r, pad));
    const i0 = Math.floor((x0 - this.x0) / s);
    const i1 = Math.ceil((x1 - this.x0) / s);
    const j0 = Math.floor((z0 - this.z0) / s);
    const j1 = Math.ceil((z1 - this.z0) / s);
    if (i0 < 0 || j0 < 0 || i1 >= this.vn || j1 >= this.vn) return false;
    // Every validity sample whose 4 m cell touches the rectangle counts.
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        if (((this.flags[j * this.vn + i] ?? 0) & mask) === 0) continue;
        if (insideRect(r, this.x0 + i * s, this.z0 + j * s, pad + s)) return false;
      }
    }
    return true;
  }
}

/**
 * Ground no site may use: below `minGround` (sea and beach), marsh, or
 * near the alpine overlay (it starts above 220 m where the altitude
 * temperature is under 4 °C; the planner keeps 10 m and 0.5 °C away).
 */
export function groundInvalid(h: number, marsh: number, seaLevelTemp: number): boolean {
  if (h < LAYOUT.minGround || marsh > 0) return true;
  return alpineGround(h, seaLevelTemp);
}

/** Ground at or near the alpine overlay's snow (see groundInvalid). */
export function alpineGround(h: number, seaLevelTemp: number): boolean {
  return h > 210 && temperatureAt(seaLevelTemp, h) < 4.5;
}

/** Centreline height of a street at local coordinate a (clamped to its ends). */
export function streetHeightAt(s: Street, a: number): number {
  const n = s.heights.length;
  let t = (a + s.ha) / STREET_NODE;
  t = t < 0 ? 0 : t > n - 1 ? n - 1 : t;
  const k = Math.min(n - 2, Math.floor(t));
  const h0 = s.heights[k] ?? 0;
  const h1 = s.heights[k + 1] ?? h0;
  return h0 + (h1 - h0) * (t - k);
}

/** Surface height of a street at the point of it nearest to (x, z). */
export function streetSurfaceAt(s: Street, x: number, z: number): number {
  const b = localB(s, x, z);
  return streetHeightAt(s, localA(s, x, z)) + s.cross * (b < -s.hb ? -s.hb : b > s.hb ? s.hb : b);
}

/** A building's footprint: its walls plus the porch in front. */
export function buildingFootprint(b: Building): Rect {
  return subRect(b, -b.ha, b.ha + b.porch, -b.hb, b.hb);
}

/** World position of the middle of a building's doorway (on the outside face of the front wall). */
export function doorPoint(b: Building): [number, number] {
  return [worldX(b, b.ha, b.door.offset), worldZ(b, b.ha, b.door.offset)];
}

/** The strip in front of a door, `length` m long, that must stay clear for walking in. */
export function doorPath(b: Building, length: number): Rect {
  const w = b.door.width / 2 + LAYOUT.pathSide;
  return subRect(b, b.ha, b.ha + length, b.door.offset - w, b.door.offset + w);
}

function cm(v: number): number {
  return Math.round(v * 100) / 100;
}

/** A street from (x, z) along (ax, az), its heights averaged across it and smoothed; node 0 can be pinned. */
function profileStreet(
  g: SiteGround,
  kind: StreetKind,
  x: number,
  z: number,
  ax: number,
  az: number,
  length: number,
  width: number,
  pin: number | null,
): Street {
  const ha = length / 2;
  const hb = width / 2;
  const s: Street = { kind, x, z, ax, az, ha, hb, heights: [], cross: 0 };
  const n = Math.round(length / STREET_NODE) + 1;
  let h: number[] = [];
  for (let k = 0; k < n; k++) {
    const a = -ha + k * STREET_NODE;
    let sum = 0;
    for (const b of [-hb, 0, hb]) sum += g.heightAt(worldX(s, a, b), worldZ(s, a, b));
    h.push(sum / 3);
  }
  for (let pass = 0; pass < 3; pass++) {
    if (pin !== null) h[0] = pin;
    h = h.map((v, k) => ((h[k - 1] ?? v) + 2 * v + (h[k + 1] ?? v)) / 4);
  }
  if (pin !== null) h[0] = pin;
  s.heights = h.map(cm);
  return s;
}

/** True if a street's node interval k has a gentle grade, little cut and fill, and valid ground. */
function intervalOk(g: SiteGround, s: Street, k: number, mask: number): boolean {
  const h0 = s.heights[k] ?? 0;
  const h1 = s.heights[k + 1] ?? 0;
  if (Math.abs(h1 - h0) / STREET_NODE > LAYOUT.streetGrade) return false;
  const a0 = -s.ha + k * STREET_NODE;
  const sub = subRect(s, a0, a0 + STREET_NODE, -s.hb, s.hb);
  if (g.deviation(sub, 0, (x, z) => streetSurfaceAt(s, x, z)) > LAYOUT.maxCutFill) return false;
  return g.clear(sub, 1, mask);
}

/** The street cut down to node interval [k0, k1). */
function trimStreet(s: Street, k0: number, k1: number): Street {
  const a0 = -s.ha + k0 * STREET_NODE;
  const a1 = -s.ha + k1 * STREET_NODE;
  const mid = (a0 + a1) / 2;
  return { ...s, x: worldX(s, mid, 0), z: worldZ(s, mid, 0), ha: (a1 - a0) / 2, heights: s.heights.slice(k0, k1 + 1) };
}

/** Layout state for one site attempt. */
class Layout {
  readonly g: SiteGround;
  readonly kind: SiteKind;
  readonly loot: LootKind;
  readonly mask: number;
  readonly rng: Rng;
  readonly streets: Street[] = [];
  readonly buildings: Building[] = [];
  /** Lower is kept first when trimming to the target count; square buildings are always kept. */
  readonly priority: number[] = [];
  readonly structures: Structure[] = [];
  /** Door paths, kept clear of later footprints and structures. */
  readonly paths: Rect[] = [];

  constructor(g: SiteGround, kind: SiteKind, rng: Rng) {
    this.g = g;
    this.kind = kind;
    this.loot = kind;
    this.rng = rng;
    this.mask = GROUND_INVALID | (kind === 'town' || kind === 'village' ? GROUND_TUNDRA : 0);
  }

  /** True if a rectangle is clear of every footprint, street, structure and door path. */
  free(r: Rect, buildingGap: number, streetGap: number): boolean {
    for (const b of this.buildings) if (rectsOverlap(r, buildingFootprint(b), buildingGap)) return false;
    for (const s of this.streets) if (rectsOverlap(r, s, streetGap)) return false;
    for (const s of this.structures) if (rectsOverlap(r, s, buildingGap)) return false;
    for (const p of this.paths) if (rectsOverlap(r, p, LAYOUT.pathGap)) return false;
    return true;
  }

  /**
   * Places a building at centre (x, z), front facing (fx, fz), if its pad,
   * ground, overlaps and door path all pass. `street` is the index of the
   * street it faces, or −1 (lone: it faces a yard).
   */
  tryBuilding(shape: BuildingShape, x: number, z: number, fx: number, fz: number, street: number, priority: number): Building | null {
    const L = LAYOUT;
    const b: Building = {
      kind: shape.kind,
      x,
      z,
      ax: fx,
      az: fz,
      ha: shape.depth / 2,
      hb: shape.width / 2,
      floor: 0,
      storeys: shape.storeys,
      storeyHeight: BUILDINGS[shape.kind].storeyHeight,
      roof: shape.roof,
      roofPitch: shape.roofPitch,
      porch: shape.porch,
      door: shape.door,
      furniture: [],
      loot: [],
      street,
      variant: shape.variant,
    };
    const fp = buildingFootprint(b);
    if (!this.free(fp, L.buildingGap, L.streetGap)) return null;
    const [dx, dz] = doorPoint(b);
    const s = street >= 0 ? this.streets[street] : undefined;
    const yard = s ? pointRectDistance(s, dx, dz) : b.porch + L.loneYard;
    const path = doorPath(b, yard + (s ? 0.5 : 0));
    for (const o of this.buildings) if (rectsOverlap(path, buildingFootprint(o), L.pathGap)) return null;
    for (const o of this.structures) for (const solid of o.solids) if (rectsOverlap(path, solid, L.pathGap)) return null;
    if (!this.g.clear(fp, L.validPad, this.mask) || !this.g.clear(path, 0, GROUND_INVALID)) return null;
    const span = this.g.span(fp, L.apron);
    if (!span || span[0] < L.minGround) return null;
    let floor = (span[0] + span[1]) / 2;
    // The yard from the street (or the ground in front) up to the door stays walkable.
    const front = s
      ? streetSurfaceAt(s, dx, dz)
      : this.g.heightAt(worldX(b, b.ha + yard, b.door.offset), worldZ(b, b.ha + yard, b.door.offset));
    const rise = Math.max(0.3, (s ? yard - b.porch : L.loneYard) * L.yardGrade);
    floor = cm(Math.max(L.minFloor, Math.min(front + rise, Math.max(front - rise, floor))));
    if (span[1] - floor > L.maxCutFill || floor - span[0] > L.maxCutFill) return null;
    b.floor = floor;
    fitOut(b, this.loot, this.rng);
    if (b.loot.length === 0) return null;
    this.buildings.push(b);
    this.priority.push(priority);
    this.paths.push(path);
    return b;
  }

  /** A building on side `side` (±1) of street `si`, centred at a along it, facing it. */
  lot(si: number, a: number, side: number, shape: BuildingShape, priority: number): Building | null {
    const s = this.streets[si];
    if (!s) return null;
    const t = side * (s.hb + shape.setback + shape.porch + shape.depth / 2);
    return this.tryBuilding(shape, worldX(s, a, t), worldZ(s, a, t), side * s.az, -side * s.ax, si, priority);
  }

  /** A building beyond end `end` (±1) of street `si`, facing back along it. */
  endLot(si: number, end: number, shape: BuildingShape, priority: number): Building | null {
    const s = this.streets[si];
    if (!s) return null;
    const a = end * (s.ha + shape.setback + shape.porch + shape.depth / 2);
    return this.tryBuilding(shape, worldX(s, a, 0), worldZ(s, a, 0), -end * s.ax, -end * s.az, si, priority);
  }

  /** Adds a structure on a flat pad if it fits; its parts' boxes are in its local coordinates. */
  tryStructure(
    kind: StructureKind,
    r: Rect,
    height: number,
    parts: readonly (readonly [PartKind, number, number, number, number, number])[],
  ): Structure | null {
    const L = LAYOUT;
    if (!this.free(r, L.buildingGap, L.streetGap)) return null;
    if (!this.g.clear(r, L.validPad, this.mask)) return null;
    const span = this.g.span(r, L.apron);
    if (!span || span[0] < L.minGround) return null;
    const b = cm(Math.max(L.minFloor, (span[0] + span[1]) / 2));
    if (span[1] - b > L.maxCutFill || b - span[0] > L.maxCutFill) return null;
    const solids = parts.map(([k, a0, a1, b0, b1, h]): Part => ({ kind: k, ...subRect(r, a0, a1, b0, b1), height: h }));
    for (const p of solids) for (const path of this.paths) if (rectsOverlap(p, path, L.pathGap)) return null;
    const st: Structure = { kind, ...r, base: b, height, solids };
    this.structures.push(st);
    return st;
  }

  /** A seeded lot building from a settlement's mix. */
  rollKind(mix: SettlementSpec['mix'], shopBoost: number): BuildingKind {
    let total = 0;
    for (const [k, w] of mix) total += k === 'shop' ? w * shopBoost : w;
    let r = this.rng.next() * total;
    for (const [k, w] of mix) {
      r -= k === 'shop' ? w * shopBoost : w;
      if (r < 0) return k;
    }
    return mix[0]?.[0] ?? 'house';
  }

  /** Fills one side of a street with lots from a0 to a1 (street-local). */
  fillSide(
    si: number,
    side: number,
    a0: number,
    a1: number,
    spec: SettlementSpec,
    priority: (a: number) => number,
    shopNear: number,
  ): void {
    let cursor = a0;
    while (cursor < a1) {
      const s = this.streets[si];
      if (!s) return;
      const nearCentre = Math.abs(priority(cursor)) < shopNear;
      const shape = rollBuildingShape(this.rollKind(spec.mix, nearCentre ? 2 : 0.4), this.rng);
      const gap = this.rng.range(spec.lotGap[0], spec.lotGap[1]);
      const a = cursor + gap / 2 + shape.width / 2;
      if (a + shape.width / 2 > a1 + 2) return;
      if (this.lot(si, a, side, shape, priority(a))) cursor = a + shape.width / 2 + gap / 2;
      else cursor += 3;
    }
  }
}

/**
 * Lays out a settlement centred at (x, z) with its main street along
 * (ax, az), aiming for `target` buildings. Returns null if the ground can't
 * hold `minimum` (default: the size class's). `plain` lays out the fallback
 * town (see Site.plain).
 */
export function layoutSettlement(
  g: SiteGround,
  kind: SettlementKind,
  x: number,
  z: number,
  ax: number,
  az: number,
  target: number,
  rng: Rng,
  opts: { plain?: boolean; minimum?: number } = {},
): Site | null {
  const plain = opts.plain ?? false;
  const spec = plain ? PLAIN_TOWN : SETTLEMENTS[kind];
  const L = new Layout(g, kind, rng);
  const len = STREET_NODE * Math.round(rng.range(spec.main.length[0], spec.main.length[1]) / STREET_NODE);
  const raw = profileStreet(g, kind === 'hamlet' ? 'lane' : 'main', x, z, ax, az, len, spec.main.width, null);
  // The longest run of good intervals through the centre.
  const kc = Math.floor(raw.ha / STREET_NODE);
  if (!intervalOk(g, raw, kc, L.mask)) return null;
  let k0 = kc;
  let k1 = kc + 1;
  while (k0 > 0 && intervalOk(g, raw, k0 - 1, L.mask)) k0--;
  while (k1 < raw.heights.length - 1 && intervalOk(g, raw, k1, L.mask)) k1++;
  if ((k1 - k0) * STREET_NODE < spec.main.min) return null;
  const main = trimStreet(raw, k0, k1);
  L.streets.push(main);
  /** Main-street coordinate of the site centre. */
  const ac = localA(main, x, z);
  const mainPriority = (a: number): number => Math.abs(a - ac);

  let squareA = ac;
  let hasSquare = false;
  if (kind === 'town') {
    const square = layoutSquare(L, main, ac);
    if (square) {
      hasSquare = true;
      squareA = localA(main, square.x, square.z);
    } else if (plain) placeCivic(L, main, ac);
    else return null;
  }

  // Side streets: perpendicular, one-sided, starting at the main street's edge.
  const sideCount = spec.sides.count[0] + rng.int(spec.sides.count[1] - spec.sides.count[0] + 1);
  const junctions: number[] = [];
  const keepOff = hasSquare ? (SQUARES[0]?.width ?? 0) / 2 + 30 : 0;
  const candidates: number[] = [];
  for (let a = -main.ha + 32; a <= main.ha - 32; a += STREET_NODE) {
    if (Math.abs(a - squareA) < keepOff) continue;
    if (!plain && Math.abs(a - ac) > 90) continue;
    candidates.push(a);
  }
  for (let tries = 0; junctions.length < sideCount && tries < 12 && candidates.length > 0; tries++) {
    const a = candidates[rng.int(candidates.length)] ?? 0;
    if (junctions.some((j) => Math.abs(j - a) < 60)) continue;
    const side = rng.next() < 0.5 ? -1 : 1;
    const sl = STREET_NODE * Math.round(rng.range(spec.sides.spec.length[0], spec.sides.spec.length[1]) / STREET_NODE);
    // b of main is (−az, ax); the side street runs along side · b from the main street's edge.
    const dx = -side * main.az;
    const dz = side * main.ax;
    const ex = worldX(main, a, side * main.hb);
    const ez = worldZ(main, a, side * main.hb);
    const rawSide = profileStreet(
      g,
      'side',
      ex + dx * (sl / 2),
      ez + dz * (sl / 2),
      dx,
      dz,
      sl,
      spec.sides.spec.width,
      streetHeightAt(main, a),
    );
    let e = 0;
    while (e < rawSide.heights.length - 1 && intervalOk(g, rawSide, e, L.mask)) e++;
    if (e * STREET_NODE < spec.sides.spec.min) continue;
    const st = trimStreet(rawSide, 0, e);
    if (!L.free(st, LAYOUT.streetGap, -1e-6)) continue;
    junctions.push(a);
    L.streets.push(st);
  }

  // Lots along the main street, then the side streets.
  const shopNear = kind === 'town' ? 80 : kind === 'village' ? 40 : 0;
  for (const side of [-1, 1]) L.fillSide(0, side, -main.ha, main.ha, spec, mainPriority, shopNear);
  for (let si = 0; si < L.streets.length; si++) {
    const st = L.streets[si];
    if (!st || st.kind !== 'side') continue;
    const ja = Math.abs(localA(main, worldX(st, -st.ha, 0), worldZ(st, -st.ha, 0)) - ac);
    const sidePriority = (a: number): number => ja + (a + st.ha);
    for (const side of [-1, 1]) L.fillSide(si, side, -st.ha + LAYOUT.streetGap, st.ha, spec, sidePriority, 0);
  }

  return finishSettlement(L, kind, x, z, ax, az, target, plain, opts.minimum ?? spec.buildings[0]);
}

/**
 * The fallback town without a square: the church, store, school, gas
 * station and water tower go along the main street nearest the centre,
 * wherever each fits (each is optional).
 */
function placeCivic(L: Layout, main: Street, ac: number): void {
  const rng = L.rng;
  const first = rng.next() < 0.5 ? -1 : 1;
  const offsets: number[] = [0];
  for (let d = STREET_NODE; d <= 2 * main.ha; d += STREET_NODE) offsets.push(d, -d);
  const along = (fn: (a: number, side: number) => boolean): void => {
    for (const d of offsets) {
      const a = ac + d;
      if (a < -main.ha + 4 || a > main.ha - 4) continue;
      for (const side of [first, -first]) if (fn(a, side)) return;
    }
  };
  for (const kind of ['church', 'store', 'school'] as const) {
    const shape = rollBuildingShape(kind, rng);
    along((a, side) => L.lot(0, a, side, shape, -1) !== null);
  }
  along((a, side) => gasStation(L, main, a, side));
  const spots: [number, number][] = [];
  for (const d of offsets) for (const side of [first, -first]) spots.push([ac + d, side * (main.hb + 26)]);
  waterTower(
    L,
    main,
    Math.round(rng.range(18, 23)),
    spots.filter(([a]) => Math.abs(a) <= main.ha),
  );
}

/** The town square, its church, store and school, the gas station across the street, and the water tower. */
function layoutSquare(L: Layout, main: Street, ac: number): Street | null {
  const rng = L.rng;
  const first = rng.next() < 0.5 ? -1 : 1;
  for (const size of SQUARES) {
    const W = size.width;
    const D = Math.round(rng.range(size.depth[0], size.depth[1]));
    for (const shift of [0, -24, 24, -48, 48]) {
      for (const side of [first, -first]) {
        // Square nodes line up with the main street's, so along it the square follows the main street's profile.
        const a0 = STREET_NODE * Math.round((ac + shift - W / 2 + main.ha) / STREET_NODE) - main.ha;
        const a1 = a0 + W;
        if (a0 < -main.ha + 16 || a1 > main.ha - 16) continue;
        const sq = subRect(main, a0, a1, side > 0 ? main.hb : -main.hb - D, side > 0 ? main.hb + D : -main.hb);
        if (!L.g.clear(sq, 1, L.mask)) continue;
        // Across, it tilts with the ground (within squareCross), meeting the main street at its edge, b = −side · hb.
        const along = (x: number, z: number): number => streetHeightAt(main, localA(main, x, z));
        const edge = -side * sq.hb;
        const fit = L.g.slopeAcross(sq, along, edge);
        const cross = Math.round(Math.max(-LAYOUT.squareCross, Math.min(LAYOUT.squareCross, fit)) * 1000) / 1000;
        const heights: number[] = [];
        for (let a = a0; a <= a1 + 1e-9; a += STREET_NODE) heights.push(streetHeightAt(main, a) - cross * edge);
        const square: Street = { kind: 'square', ...sq, heights, cross };
        if (L.g.deviation(square, 0, (x, z) => streetSurfaceAt(square, x, z)) > LAYOUT.maxCutFill) continue;
        const nb = L.buildings.length;
        const ns = L.structures.length;
        const np = L.paths.length;
        L.streets.push(square);
        const si = L.streets.length - 1;
        const ok =
          L.lot(si, 0, side, rollBuildingShape('church', rng), -1) !== null &&
          L.endLot(si, -1, rollBuildingShape('store', rng), -1) !== null &&
          L.endLot(si, 1, rollBuildingShape('school', rng), -1) !== null &&
          gasStation(L, main, (a0 + a1) / 2, -side) &&
          squareTower(L, square, side);
        if (ok) return square;
        L.streets.length = si;
        L.buildings.length = nb;
        L.priority.length = nb;
        L.structures.length = ns;
        L.paths.length = np;
      }
    }
  }
  return null;
}

/** Gas station: a kiosk set back on side `side` of the main street, with a canopy over two pumps on its forecourt. */
function gasStation(L: Layout, main: Street, a: number, side: number): boolean {
  const shape = rollBuildingShape('gas', L.rng);
  // The canopy goes first, so the kiosk's door path is checked against its pillars and pumps.
  const t0 = main.hb + 2;
  const t1 = main.hb + shape.setback - LAYOUT.buildingGap - 0.1;
  const canopy = subRect(main, a - 5.5, a + 5.5, side > 0 ? t0 : -t1, side > 0 ? t1 : -t0);
  // In the canopy's frame (axis a along the street): pillars at the corners, pumps either side of the door path.
  const hb = canopy.hb;
  const parts: [PartKind, number, number, number, number, number][] = [
    ['pillar', -5.3, -4.9, -hb + 0.2, -hb + 0.6, 4.6],
    ['pillar', 4.9, 5.3, -hb + 0.2, -hb + 0.6, 4.6],
    ['pillar', -5.3, -4.9, hb - 0.6, hb - 0.2, 4.6],
    ['pillar', 4.9, 5.3, hb - 0.6, hb - 0.2, 4.6],
    ['pump', -3.15, -2.45, -0.2, 0.2, 1.6],
    ['pump', 2.45, 3.15, -0.2, 0.2, 1.6],
  ];
  if (!L.tryStructure('canopy', canopy, 4.6, parts)) return false;
  if (L.lot(0, a, side, shape, -1)) return true;
  // No kiosk, no canopy.
  L.structures.pop();
  return false;
}

/** The water tower: behind the school, the store or the church, wherever it fits first. */
function squareTower(L: Layout, square: Street, side: number): boolean {
  const height = Math.round(L.rng.range(18, 23));
  const spots: [number, number][] = [
    [square.ha + 30, 0],
    [-square.ha - 30, 0],
    [square.ha + 8, side * (square.hb + 18)],
    [-square.ha - 8, side * (square.hb + 18)],
    [0, side * (square.hb + 40)],
  ];
  const start = L.rng.int(spots.length);
  return waterTower(L, square, height, [...spots.slice(start), ...spots.slice(0, start)]);
}

/** A water tower `height` m tall at the first of `spots` (local to `frame`) where it fits. */
function waterTower(L: Layout, frame: Rect, height: number, spots: readonly (readonly [number, number])[]): boolean {
  const legs: [PartKind, number, number, number, number, number][] = [
    ['leg', -2.9, -2.4, -2.9, -2.4, height],
    ['leg', 2.4, 2.9, -2.9, -2.4, height],
    ['leg', -2.9, -2.4, 2.4, 2.9, height],
    ['leg', 2.4, 2.9, 2.4, 2.9, height],
  ];
  for (const [a, b] of spots) {
    const r: Rect = { x: worldX(frame, a, b), z: worldZ(frame, a, b), ax: frame.ax, az: frame.az, ha: 3, hb: 3 };
    if (L.tryStructure('waterTower', r, height, legs)) return true;
  }
  return false;
}

/**
 * Keeps the `target` buildings nearest the centre along the streets (the
 * square's always), trims the streets to them, and drops empty side
 * streets. Null if fewer than the size class's minimum remain.
 */
function finishSettlement(
  L: Layout,
  kind: SettlementKind,
  x: number,
  z: number,
  ax: number,
  az: number,
  target: number,
  plain: boolean,
  minimum: number,
): Site | null {
  const spec = plain ? PLAIN_TOWN : SETTLEMENTS[kind];
  const order = L.buildings.map((_, i) => i).sort((i, j) => (L.priority[i] ?? 0) - (L.priority[j] ?? 0) || i - j);
  const keep = new Set(order.slice(0, Math.min(target, spec.buildings[1])));
  if (keep.size < minimum) return null;
  const kept = L.buildings.filter((_, i) => keep.has(i));

  // Trim each street to the doors that face it (and, for the main street, to the square and the side-street junctions).
  const reach: [number, number][] = L.streets.map(() => [Infinity, -Infinity]);
  const extend = (si: number, a: number): void => {
    const r = reach[si];
    if (r) {
      r[0] = Math.min(r[0], a);
      r[1] = Math.max(r[1], a);
    }
  };
  for (const b of kept) {
    const s = L.streets[b.street];
    if (!s) continue;
    const [dx, dz] = doorPoint(b);
    extend(b.street, localA(s, dx, dz));
  }
  const main = L.streets[0];
  if (!main) return null;
  const keepStreet = L.streets.map(
    (s, si) => si === 0 || s.kind === 'square' || (reach[si]?.[0] ?? Infinity) <= (reach[si]?.[1] ?? -Infinity),
  );
  const cover = (r: Rect): void => {
    const c = corners(r);
    for (let k = 0; k < 8; k += 2) extend(0, localA(main, c[k] ?? 0, c[k + 1] ?? 0));
  };
  L.streets.forEach((s, si) => {
    if (si !== 0 && keepStreet[si]) cover(s);
  });
  for (const st of L.structures) cover(st);
  const remap: number[] = [];
  const streets: Street[] = [];
  L.streets.forEach((s, si) => {
    if (!keepStreet[si]) return;
    const r = reach[si] ?? [Infinity, -Infinity];
    let out = s;
    if (s.kind !== 'square' && r[0] <= r[1]) {
      const n = s.heights.length - 1;
      // Side streets keep their start at the main street.
      const k0 = s.kind === 'side' ? 0 : Math.max(0, Math.floor((r[0] - 8 + s.ha) / STREET_NODE));
      const k1 = Math.min(n, Math.ceil((r[1] + 8 + s.ha) / STREET_NODE));
      if (k1 - k0 >= 1) out = trimStreet(s, k0, k1);
    }
    remap[si] = streets.length;
    streets.push(out);
  });
  // A full town keeps at least one side street (it plans 1–3).
  if (kind === 'town' && !plain && !streets.some((s) => s.kind === 'side')) return null;
  for (const b of kept) b.street = remap[b.street] ?? -1;
  // Trimming must not leave a door facing nothing, nor bring a street over a building.
  for (const b of kept) {
    const s = streets[b.street];
    if (!s) return null;
    const [dx, dz] = doorPoint(b);
    const d = pointRectDistance(s, dx, dz);
    if (!insideRect(s, dx + b.ax * (d + 0.05), dz + b.az * (d + 0.05), 1e-6)) return null;
  }
  const site: Site = { id: 0, kind, x, z, ax, az, radius: 0, plain, biome: 0, streets, buildings: kept, structures: L.structures, props: [] };
  site.radius = siteRadius(site);
  return site;
}

/** Odds of each lone building kind per region biome (grassland … rainforest). */
const LONE_ODDS: readonly (readonly [number, number, number])[] = [
  // farmhouse, barn, cabin
  [0.45, 0.45, 0.1], // grassland
  [0.3, 0.2, 0.5], // deciduous
  [0.1, 0.1, 0.8], // taiga
  [0.05, 0.15, 0.8], // tundra
  [0.5, 0.3, 0.2], // desert
  [0.4, 0.3, 0.3], // mesa
  [0.3, 0.3, 0.4], // marsh (never used: no site in marsh)
  [0.4, 0.1, 0.5], // rainforest
];

/** A seeded lone building kind for a region biome. */
export function loneKind(biome: number, rng: Rng): BuildingKind {
  const o = LONE_ODDS[biome] ?? [1 / 3, 1 / 3, 1 / 3];
  const r = rng.next();
  return r < o[0] ? 'farmhouse' : r < o[0] + o[1] ? 'barn' : 'cabin';
}

/**
 * A lone building at (x, z), front facing one of `facings` (tried in order)
 * across a yard of open ground. Null if none fits.
 */
export function layoutLone(
  g: SiteGround,
  kind: BuildingKind,
  x: number,
  z: number,
  facings: readonly (readonly [number, number])[],
  rng: Rng,
): Site | null {
  const shape = rollBuildingShape(kind, rng);
  for (const [fx, fz] of facings) {
    const L = new Layout(g, 'lone', rng);
    const b = L.tryBuilding(shape, x, z, fx, fz, -1, 0);
    if (!b) continue;
    const site: Site = {
      id: 0,
      kind: 'lone',
      x,
      z,
      ax: fx,
      az: fz,
      radius: 0,
      plain: false,
      biome: 0,
      streets: [],
      buildings: [b],
      structures: [],
      props: [],
    };
    site.radius = siteRadius(site);
    return site;
  }
  return null;
}

/** Largest distance from a site's centre to a corner of any of its footprints, streets or structures. */
export function siteRadius(site: Site): number {
  let r = 0;
  const rects: Rect[] = [...site.streets, ...site.structures, ...site.buildings.map(buildingFootprint)];
  for (const q of rects) {
    const c = corners(q);
    for (let k = 0; k < 8; k += 2) {
      const dx = (c[k] ?? 0) - site.x;
      const dz = (c[k + 1] ?? 0) - site.z;
      r = Math.max(r, Math.sqrt(dx * dx + dz * dz));
    }
  }
  return Math.ceil(r);
}

/** Everything solid at a site that other sites keep their distance from: footprints, streets and structures. */
export function siteRects(site: Site): Rect[] {
  return [...site.buildings.map(buildingFootprint), ...site.streets, ...site.structures];
}

/** Smallest distance between anything at two sites. */
export function siteDistance(p: Site, q: Site): number {
  let best = Infinity;
  const qr = siteRects(q);
  for (const r of siteRects(p)) for (const s of qr) best = Math.min(best, rectDistance(r, s));
  return best;
}
