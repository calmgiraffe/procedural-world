/**
 * Buildings as data: kinds, sizes, doors, ground-floor furniture and loot
 * spots. Stage D2 builds geometry from this and D3 collision; nothing here
 * draws.
 *
 * Local coordinates of a building: a runs out of the front wall (the front
 * wall is at a = +ha, the back wall at a = −ha), b runs across the front
 * (b = (−az, ax) in world space). The door is on the front wall.
 *
 * Only the ground floor can be entered (upper floors are sealed), so all
 * furniture and loot sit on it.
 *
 * Pure module (no three).
 */
import type { Rng } from '../core/rng.ts';
import { type Rect, worldX, worldZ } from './geometry.ts';
import type { LootKind } from './loot.ts';

export const BUILDING_KINDS = ['house', 'cottage', 'shop', 'church', 'store', 'school', 'gas', 'farmhouse', 'barn', 'cabin'] as const;
export type BuildingKind = (typeof BUILDING_KINDS)[number];

export type RoofKind = 'gable' | 'hip' | 'flat' | 'gambrel';

export type FurnitureKind =
  'counter' | 'shelf' | 'table' | 'cupboard' | 'bed' | 'sofa' | 'pew' | 'altar' | 'desk' | 'bookcase' | 'hay' | 'workbench' | 'bin';

/** Wall thickness, m. */
export const WALL = 0.25;
/** Walking radius of the player (matches PLAYER_RADIUS in walkController.ts). */
export const PLAYER_RADIUS = 0.35;
/** Loot on furniture must be within this horizontal distance of a spot the player can stand on, m. */
export const LOOT_REACH = 1.1;
/** Floor loot keeps this far from furniture, m. */
export const FLOOR_LOOT_CLEARANCE = 0.45;
/** Floor loot lies this far from the inside face of a wall, m. */
const FLOOR_LOOT_INSET = 0.55;
/** In front of the door, inside, this deep stays free of furniture, m. */
const DOOR_CLEAR_DEPTH = 1.8;
const DOOR_CLEAR_SIDE = 0.6;
/** Resolution of the walkable-floor grid inside a building, m. */
const FLOOR_CELL = 0.2;

export interface BuildingSpec {
  /** Across the front (2·hb), m. */
  width: readonly [number, number];
  /** Front to back (2·ha), m. */
  depth: readonly [number, number];
  storeys: readonly [number, number];
  storeyHeight: number;
  roofs: readonly RoofKind[];
  /** Roof rise per horizontal run. */
  pitch: readonly [number, number];
  /** Chance of a front porch. */
  porch: number;
  /** Distance from the street edge to the front of the building (porch included), m. */
  setback: readonly [number, number];
  doorWidth: number;
  /** Door centred on the front (else offset by a seeded amount). */
  centredDoor: boolean;
}

export const BUILDINGS: Record<BuildingKind, BuildingSpec> = {
  house: {
    width: [8, 11],
    depth: [7, 10],
    storeys: [1, 2],
    storeyHeight: 3,
    roofs: ['gable', 'hip'],
    pitch: [0.45, 0.8],
    porch: 0.6,
    setback: [3, 5],
    doorWidth: 1.1,
    centredDoor: false,
  },
  cottage: {
    width: [6.5, 8],
    depth: [6, 7.5],
    storeys: [1, 1],
    storeyHeight: 2.9,
    roofs: ['gable'],
    pitch: [0.6, 0.9],
    porch: 0.4,
    setback: [3, 5],
    doorWidth: 1.1,
    centredDoor: false,
  },
  shop: {
    width: [7, 10],
    depth: [10, 14],
    storeys: [1, 2],
    storeyHeight: 3.4,
    roofs: ['flat'],
    pitch: [0, 0],
    porch: 0,
    setback: [1.5, 2.5],
    doorWidth: 1.3,
    centredDoor: false,
  },
  church: {
    width: [10, 12],
    depth: [18, 22],
    storeys: [1, 1],
    storeyHeight: 6.5,
    roofs: ['gable'],
    pitch: [0.9, 1.1],
    porch: 0,
    setback: [3, 4],
    doorWidth: 1.8,
    centredDoor: true,
  },
  store: {
    width: [14, 18],
    depth: [12, 15],
    storeys: [1, 1],
    storeyHeight: 4.2,
    roofs: ['flat'],
    pitch: [0, 0],
    porch: 0,
    setback: [2.5, 3.5],
    doorWidth: 1.8,
    centredDoor: true,
  },
  school: {
    width: [20, 24],
    depth: [11, 13],
    storeys: [1, 2],
    storeyHeight: 3.6,
    roofs: ['hip'],
    pitch: [0.35, 0.5],
    porch: 0,
    setback: [4, 5],
    doorWidth: 1.6,
    centredDoor: true,
  },
  gas: {
    width: [8, 10],
    depth: [6, 7],
    storeys: [1, 1],
    storeyHeight: 3.4,
    roofs: ['flat'],
    pitch: [0, 0],
    porch: 0,
    setback: [13, 14],
    doorWidth: 1.2,
    centredDoor: true,
  },
  farmhouse: {
    width: [10, 13],
    depth: [8, 11],
    storeys: [2, 2],
    storeyHeight: 3,
    roofs: ['gable', 'hip'],
    pitch: [0.5, 0.8],
    porch: 0.7,
    setback: [0, 0],
    doorWidth: 1.1,
    centredDoor: false,
  },
  barn: {
    width: [10, 14],
    depth: [16, 22],
    storeys: [1, 1],
    storeyHeight: 5.5,
    roofs: ['gambrel'],
    pitch: [0.8, 1],
    porch: 0,
    setback: [3, 5],
    doorWidth: 3.2,
    centredDoor: true,
  },
  cabin: {
    width: [6, 8],
    depth: [5, 7],
    storeys: [1, 1],
    storeyHeight: 2.8,
    roofs: ['gable'],
    pitch: [0.7, 1],
    porch: 0.5,
    setback: [0, 0],
    doorWidth: 1.1,
    centredDoor: false,
  },
};

export interface Door {
  /** Centre of the opening along b, m. */
  offset: number;
  width: number;
  height: number;
}

/** A box on the ground floor, in the building's local coordinates. */
export interface Furniture {
  kind: FurnitureKind;
  a0: number;
  a1: number;
  b0: number;
  b1: number;
  height: number;
  /** Loot can sit on top. */
  surface: boolean;
}

export interface LootSpot {
  /** World position: on the floor, or on top of a piece of furniture. */
  x: number;
  y: number;
  z: number;
  /** Local position (see the module comment). */
  a: number;
  b: number;
  /** Index into the building's furniture, or −1 on the floor. */
  on: number;
  /** The loot profile it rolls from (the site's kind; see loot.ts). */
  loot: LootKind;
}

/**
 * A building: its wall rectangle (axis a out of the front wall, see
 * geometry.ts) plus everything stage D2 needs to build it.
 */
export interface Building extends Rect {
  kind: BuildingKind;
  /** Ground-floor height (the top of its pad), m. */
  floor: number;
  storeys: number;
  storeyHeight: number;
  roof: RoofKind;
  roofPitch: number;
  /** Depth of the front porch beyond the front wall (0: none), m. */
  porch: number;
  door: Door;
  furniture: Furniture[];
  loot: LootSpot[];
  /** Index of the street (in its site) it faces, or −1 for a lone building. */
  street: number;
  /** Seeded bits for colours and other variation in stage D2. */
  variant: number;
}

/** Size and shape of a new building, before it is placed. */
export interface BuildingShape {
  kind: BuildingKind;
  width: number;
  depth: number;
  porch: number;
  setback: number;
  storeys: number;
  roof: RoofKind;
  roofPitch: number;
  door: Door;
  variant: number;
}

export function rollBuildingShape(kind: BuildingKind, rng: Rng): BuildingShape {
  const s = BUILDINGS[kind];
  const width = round1(rng.range(s.width[0], s.width[1]));
  const depth = round1(rng.range(s.depth[0], s.depth[1]));
  const porch = rng.next() < s.porch ? round1(rng.range(1.8, 2.4)) : 0;
  const setback = round1(rng.range(s.setback[0], s.setback[1]));
  const storeys = s.storeys[0] + rng.int(s.storeys[1] - s.storeys[0] + 1);
  const roof = s.roofs[rng.int(s.roofs.length)] ?? 'gable';
  const roofPitch = round1(rng.range(s.pitch[0], s.pitch[1]) * 10) / 10;
  const dw = s.doorWidth;
  const free = width / 2 - WALL - dw / 2 - 0.9;
  const offset = s.centredDoor || free <= 0 ? 0 : round1(rng.range(-free, free));
  const door: Door = { offset, width: dw, height: kind === 'barn' ? 3.6 : kind === 'church' || kind === 'store' ? 2.6 : 2.1 };
  return { kind, width, depth, porch, setback, storeys, roof, roofPitch, door, variant: rng.nextU32() };
}

/** Rounds to 0.1 m, so plans print compactly. */
function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/** Interior bounds: inside faces of the walls. */
interface Bounds {
  a0: number;
  a1: number;
  b0: number;
  b1: number;
}

function boxGap(p: Bounds, q: Bounds): number {
  const da = Math.max(p.a0 - q.a1, q.a0 - p.a1, 0);
  const db = Math.max(p.b0 - q.b1, q.b0 - p.b1, 0);
  return Math.sqrt(da * da + db * db);
}

function boxesOverlap(p: Bounds, q: Bounds): boolean {
  return p.a0 < q.a1 && q.a0 < p.a1 && p.b0 < q.b1 && q.b0 < p.b1;
}

/** Distance from a point to a box (0 inside). */
function pointBoxDistance(box: Bounds, a: number, b: number): number {
  const da = Math.max(box.a0 - a, a - box.a1, 0);
  const db = Math.max(box.b0 - b, b - box.b1, 0);
  return Math.sqrt(da * da + db * db);
}

type Wall = 'back' | 'front' | 'left' | 'right';

/** Lays out one ground floor. */
class Interior {
  readonly inner: Bounds;
  readonly doorZone: Bounds;
  readonly items: Furniture[] = [];
  private readonly rng: Rng;

  constructor(ha: number, hb: number, door: Door, rng: Rng) {
    this.rng = rng;
    this.inner = { a0: -ha + WALL, a1: ha - WALL, b0: -hb + WALL, b1: hb - WALL };
    const half = door.width / 2 + DOOR_CLEAR_SIDE;
    this.doorZone = { a0: ha - WALL - DOOR_CLEAR_DEPTH, a1: ha, b0: door.offset - half, b1: door.offset + half };
  }

  /** Adds a box if it fits inside, clear of the door and of other furniture. */
  add(kind: FurnitureKind, box: Bounds, height: number, surface: boolean): boolean {
    const n = this.inner;
    const e = 1e-9;
    if (box.a0 < n.a0 - e || box.a1 > n.a1 + e || box.b0 < n.b0 - e || box.b1 > n.b1 + e) return false;
    if (boxesOverlap(box, this.doorZone)) return false;
    // Against a wall or a walkable gap from it; and touching or a walkable gap from other furniture.
    for (const g of [box.a0 - n.a0, n.a1 - box.a1, box.b0 - n.b0, n.b1 - box.b1]) if (sliver(g)) return false;
    for (const it of this.items) if (boxesOverlap(box, it) || sliver(boxGap(box, it))) return false;
    this.items.push({ kind, ...roundBox(box), height, surface });
    return true;
  }

  /** Puts a box against a wall at a seeded position along it; tries a few times. */
  againstWall(
    kind: FurnitureKind,
    walls: readonly Wall[],
    len: number,
    dep: number,
    height: number,
    surface: boolean,
    tries = 10,
  ): boolean {
    const n = this.inner;
    for (let t = 0; t < tries; t++) {
      const wall = walls[this.rng.int(walls.length)] ?? 'back';
      const along = wall === 'back' || wall === 'front' ? n.b1 - n.b0 : n.a1 - n.a0;
      if (len > along) continue;
      const lo = wall === 'back' || wall === 'front' ? n.b0 : n.a0;
      const p = lo + this.rng.range(0, along - len);
      let box: Bounds;
      if (wall === 'back') box = { a0: n.a0, a1: n.a0 + dep, b0: p, b1: p + len };
      else if (wall === 'front') box = { a0: n.a1 - dep, a1: n.a1, b0: p, b1: p + len };
      else if (wall === 'left') box = { a0: p, a1: p + len, b0: n.b0, b1: n.b0 + dep };
      else box = { a0: p, a1: p + len, b0: n.b1 - dep, b1: n.b1 };
      if (this.add(kind, box, height, surface)) return true;
    }
    return false;
  }

  /**
   * Cells of the floor a player's centre can reach from the door, at
   * FLOOR_CELL resolution: clear of walls and furniture by PLAYER_RADIUS.
   */
  reachable(doorOffset: number): FloorGrid {
    return floorGrid(this.inner, this.items, doorOffset);
  }
}

/** Gaps narrower than this between furniture, or furniture and a wall, are not allowed (unless touching), m. */
const MIN_GAP = 0.95;

/** A gap too narrow to walk through but not closed: a player could get stuck, and floor cells would be cut off. */
function sliver(g: number): boolean {
  return g > 0.02 && g < MIN_GAP;
}

function roundBox(b: Bounds): Bounds {
  const r = (v: number): number => Math.round(v * 100) / 100;
  return { a0: r(b.a0), a1: r(b.a1), b0: r(b.b0), b1: r(b.b1) };
}

export interface FloorGrid {
  a0: number;
  b0: number;
  na: number;
  nb: number;
  /** 1 where a player's centre can stand and is connected to the door. */
  reached: Uint8Array;
}

/**
 * Flood fill of the walkable floor from just inside the door. Shared by the
 * layout (which only puts loot where it can be reached) and the tests.
 */
export function floorGrid(inner: Bounds, items: readonly Bounds[], doorOffset: number): FloorGrid {
  const na = Math.max(1, Math.floor((inner.a1 - inner.a0) / FLOOR_CELL));
  const nb = Math.max(1, Math.floor((inner.b1 - inner.b0) / FLOOR_CELL));
  const free = new Uint8Array(na * nb);
  const R = PLAYER_RADIUS;
  for (let i = 0; i < na; i++) {
    const a = inner.a0 + (i + 0.5) * FLOOR_CELL;
    for (let j = 0; j < nb; j++) {
      const b = inner.b0 + (j + 0.5) * FLOOR_CELL;
      if (a - inner.a0 < R || inner.a1 - a < R || b - inner.b0 < R || inner.b1 - b < R) continue;
      let ok = true;
      for (const it of items) {
        if (pointBoxDistance(it, a, b) < R) {
          ok = false;
          break;
        }
      }
      if (ok) free[i * nb + j] = 1;
    }
  }
  const reached = new Uint8Array(na * nb);
  // Start in the doorway: the last row of cells before the front wall, at the door's centre.
  const si = na - 1 - Math.ceil(R / FLOOR_CELL);
  const sj = Math.min(nb - 1, Math.max(0, Math.floor((doorOffset - inner.b0) / FLOOR_CELL)));
  const stack: number[] = [];
  if (si >= 0 && free[si * nb + sj]) {
    reached[si * nb + sj] = 1;
    stack.push(si * nb + sj);
  }
  while (stack.length > 0) {
    const c = stack.pop() ?? 0;
    const i = Math.floor(c / nb);
    const j = c - i * nb;
    const next = [i > 0 ? c - nb : -1, i < na - 1 ? c + nb : -1, j > 0 ? c - 1 : -1, j < nb - 1 ? c + 1 : -1];
    for (const d of next) {
      if (d >= 0 && free[d] && !reached[d]) {
        reached[d] = 1;
        stack.push(d);
      }
    }
  }
  return { a0: inner.a0, b0: inner.b0, na, nb, reached };
}

/** Distance from (a, b) to the nearest reached cell centre (Infinity if none within `range`). */
export function distanceToReached(g: FloorGrid, a: number, b: number, range: number): number {
  const i0 = Math.max(0, Math.floor((a - range - g.a0) / FLOOR_CELL));
  const i1 = Math.min(g.na - 1, Math.floor((a + range - g.a0) / FLOOR_CELL));
  const j0 = Math.max(0, Math.floor((b - range - g.b0) / FLOOR_CELL));
  const j1 = Math.min(g.nb - 1, Math.floor((b + range - g.b0) / FLOOR_CELL));
  let best = Infinity;
  for (let i = i0; i <= i1; i++) {
    for (let j = j0; j <= j1; j++) {
      if (!g.reached[i * g.nb + j]) continue;
      const da = g.a0 + (i + 0.5) * FLOOR_CELL - a;
      const db = g.b0 + (j + 0.5) * FLOOR_CELL - b;
      const d = Math.sqrt(da * da + db * db);
      if (d < best) best = d;
    }
  }
  return best;
}

/** Interior bounds of a building (inside faces of its walls). */
export function interiorOf(b: Building): Bounds {
  return { a0: -b.ha + WALL, a1: b.ha - WALL, b0: -b.hb + WALL, b1: b.hb - WALL };
}

/** Furnishes the ground floor of a building of this kind. */
function furnish(kind: BuildingKind, f: Interior, rng: Rng): void {
  const n = f.inner;
  const W = n.b1 - n.b0;
  const D = n.a1 - n.a0;
  const sides = ['left', 'right'] as const;
  const anyWall = ['back', 'left', 'right', 'front'] as const;
  switch (kind) {
    case 'house':
    case 'farmhouse':
    case 'cottage':
    case 'cabin': {
      const small = kind === 'cottage' || kind === 'cabin';
      f.againstWall('counter', ['back'], rng.range(small ? 1.4 : 1.8, small ? 2 : 2.6), 0.6, 0.9, true);
      f.againstWall('bed', sides, 2, small ? 1.2 : 1.4, 0.55, false);
      f.againstWall('cupboard', anyWall, rng.range(0.9, 1.3), 0.5, 1.9, true);
      f.againstWall('table', anyWall, rng.range(1.2, 1.6), 0.85, 0.75, true);
      if (!small && rng.next() < 0.6) f.againstWall('sofa', anyWall, 2, 0.85, 0.8, false);
      if (kind === 'farmhouse') f.againstWall('shelf', anyWall, 1.6, 0.4, 1.8, true);
      break;
    }
    case 'shop':
    case 'gas': {
      // Counter in the front half on the side away from the door, shelves behind it and on the back wall.
      const door = (f.doorZone.b0 + f.doorZone.b1) / 2;
      const side = door > 0 ? 'left' : door < 0 ? 'right' : rng.next() < 0.5 ? 'left' : 'right';
      const len = Math.min(rng.range(2, 2.8), D * 0.4);
      const front = n.a1 - 1;
      const box =
        side === 'left'
          ? { a0: front - len, a1: front, b0: n.b0, b1: n.b0 + 0.7 }
          : { a0: front - len, a1: front, b0: n.b1 - 0.7, b1: n.b1 };
      f.add('counter', box, 1, true);
      f.againstWall('shelf', ['back'], Math.min(W - 1.2, rng.range(2.5, 3.5)), 0.5, 1.9, true);
      for (const s of sides) f.againstWall('shelf', [s], Math.min(D * 0.45, rng.range(2.5, 4)), 0.5, 1.9, true);
      break;
    }
    case 'store': {
      // Wall shelves on the back two thirds, a counter by the front, free-standing double-sided rows between.
      const wallLen = D - 3.6 - 1.2;
      f.add('shelf', { a0: n.a0, a1: n.a0 + wallLen, b0: n.b0, b1: n.b0 + 0.5 }, 1.9, true);
      f.add('shelf', { a0: n.a0, a1: n.a0 + wallLen, b0: n.b1 - 0.5, b1: n.b1 }, 1.9, true);
      const cside = rng.next() < 0.5;
      f.add(
        'counter',
        cside ? { a0: n.a1 - 3.6, a1: n.a1 - 1, b0: n.b0, b1: n.b0 + 0.7 } : { a0: n.a1 - 3.6, a1: n.a1 - 1, b0: n.b1 - 0.7, b1: n.b1 },
        1,
        true,
      );
      const unit = 1;
      const aisle = 1.6;
      const span = W - 1 - aisle;
      const k = Math.max(0, Math.floor(span / (unit + aisle)));
      const used = k * unit + (k + 1) * aisle;
      const r0 = n.a0 + 1.8;
      const r1 = n.a1 - 3.4;
      let b = n.b0 + 0.5 + (W - 1 - used) / 2 + aisle;
      for (let i = 0; i < k && r1 - r0 > 2; i++, b += unit + aisle) f.add('shelf', { a0: r0, a1: r1, b0: b, b1: b + unit }, 1.7, true);
      break;
    }
    case 'church': {
      f.add('altar', { a0: n.a0 + 1.2, a1: n.a0 + 2.2, b0: -1, b1: 1 }, 1, true);
      // Pews either side of a central aisle, with room to walk between rows.
      const aisle = 1;
      const centre = 0.9;
      for (let a = n.a1 - DOOR_CLEAR_DEPTH - 1.2; a - 0.5 >= n.a0 + 4; a -= 1.5) {
        f.add('pew', { a0: a - 0.5, a1: a, b0: n.b0 + aisle, b1: -centre }, 0.45, true);
        f.add('pew', { a0: a - 0.5, a1: a, b0: centre, b1: n.b1 - aisle }, 0.45, true);
      }
      break;
    }
    case 'school': {
      f.add('desk', { a0: n.a0 + 1, a1: n.a0 + 1.8, b0: -0.8, b1: 0.8 }, 0.75, true);
      for (const s of sides) f.againstWall('bookcase', [s], Math.min(D * 0.4, rng.range(2, 3)), 0.4, 1.9, true);
      const r0 = n.a0 + 2.8;
      const r1 = n.a1 - 2.4;
      for (let a = r1; a - 0.6 >= r0; a -= 1.6) {
        for (let b = n.b0 + 1.4; b + 1 <= n.b1 - 1.4; b += 2) f.add('desk', { a0: a - 0.6, a1: a, b0: b, b1: b + 1 }, 0.75, true);
      }
      break;
    }
    case 'barn': {
      const side = rng.next() < 0.5 ? 'left' : 'right';
      const stacks = 2 + rng.int(3);
      for (let i = 0; i < stacks; i++) f.againstWall('hay', [side], 1.6, 1.2, 1.1, true);
      f.againstWall('workbench', ['back'], 2.4, 0.8, 0.9, true);
      f.againstWall('bin', [side === 'left' ? 'right' : 'left'], 1, 0.8, 0.8, true);
      break;
    }
  }
}

/** Interior floor area per loot spot, m². */
const AREA_PER_SPOT = 22;
const MAX_SPOTS = 10;
/** Chosen spots keep at least this far apart, m. */
const SPOT_SPACING = 1.2;

/**
 * Furnishes a placed building and chooses its loot spots (on the floor by
 * the walls, or on shelves, counters and tables), all reachable from the door.
 */
export function fitOut(b: Building, loot: LootKind, rng: Rng): void {
  const f = new Interior(b.ha, b.hb, b.door, rng);
  furnish(b.kind, f, rng);
  b.furniture = f.items;
  const grid = f.reachable(b.door.offset);
  const n = f.inner;

  const floor: [number, number][] = [];
  const I = FLOOR_LOOT_INSET;
  const along = (lo: number, hi: number, fn: (t: number) => void): void => {
    for (let t = lo + I; t <= hi - I + 1e-9; t += 1) fn(t);
  };
  along(n.b0, n.b1, (t) => floor.push([n.a0 + I, t], [n.a1 - I, t]));
  along(n.a0, n.a1, (t) => floor.push([t, n.b0 + I], [t, n.b1 - I]));
  const floorOk = ([a, bb]: [number, number]): boolean => {
    if (a >= f.doorZone.a0 && bb >= f.doorZone.b0 && bb <= f.doorZone.b1) return false;
    for (const it of f.items) if (pointBoxDistance(it, a, bb) < FLOOR_LOOT_CLEARANCE) return false;
    return distanceToReached(grid, a, bb, 0.3) <= 0.3;
  };
  const surface: [number, number, number][] = [];
  f.items.forEach((it, k) => {
    if (!it.surface) return;
    const la = it.a1 - it.a0;
    const lb = it.b1 - it.b0;
    const ca = (it.a0 + it.a1) / 2;
    const cb = (it.b0 + it.b1) / 2;
    const pts: [number, number][] =
      la >= 2.6
        ? [
            [ca - la / 4, cb],
            [ca + la / 4, cb],
          ]
        : lb >= 2.6
          ? [
              [ca, cb - lb / 4],
              [ca, cb + lb / 4],
            ]
          : [[ca, cb]];
    for (const [a, bb] of pts) if (distanceToReached(grid, a, bb, LOOT_REACH) <= LOOT_REACH) surface.push([a, bb, k]);
  });
  const floorPts = floor.filter(floorOk);
  shuffle(floorPts, rng);
  shuffle(surface, rng);

  const area = (n.a1 - n.a0) * (n.b1 - n.b0);
  const want = Math.max(1, Math.min(MAX_SPOTS, Math.round(area / AREA_PER_SPOT)));
  const chosen: LootSpot[] = [];
  const far = (a: number, bb: number): boolean =>
    chosen.every((s) => (s.a - a) * (s.a - a) + (s.b - bb) * (s.b - bb) >= SPOT_SPACING * SPOT_SPACING);
  const add = (a: number, bb: number, on: number): void => {
    const y = b.floor + (on >= 0 ? (b.furniture[on]?.height ?? 0) : 0);
    chosen.push({ x: worldX(b, a, bb), y, z: worldZ(b, a, bb), a, b: bb, on, loot });
  };
  let fi = 0;
  let si = 0;
  // Alternate surface and floor spots while both last.
  while (chosen.length < want && (fi < floorPts.length || si < surface.length)) {
    const takeSurface = si < surface.length && (chosen.length % 2 === 0 || fi >= floorPts.length);
    if (takeSurface) {
      const [a, bb, k] = surface[si++] ?? [0, 0, -1];
      if (far(a, bb)) add(a, bb, k);
    } else {
      const [a, bb] = floorPts[fi++] ?? [0, 0];
      if (far(a, bb)) add(a, bb, -1);
    }
  }
  b.loot = chosen;
}

function shuffle<T>(arr: T[], rng: Rng): void {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    const t = arr[i] as T;
    arr[i] = arr[j] as T;
    arr[j] = t;
  }
}
