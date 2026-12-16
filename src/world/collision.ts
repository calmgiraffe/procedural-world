/**
 * What blocks walking in the island's sites, as oriented boxes with a
 * height range: wall runs (with gaps at doorways), ground-floor window panes,
 * furniture, porch posts, and the pillars, pumps and legs of structures.
 *
 * Windows are boxes of their own, so one can break: a broken window keeps
 * only its sill (up to the bottom of the opening), which blocks walking but
 * not a jump. Windows that decay left missing (world/decay.ts) start broken;
 * `setBroken` is the hook for breaking more.
 *
 * Props (world/props.ts) block too: cars, poles and rubble from their known
 * base; fences, which cross sloping ground, from the ground under the player
 * (`query`'s `ground`).
 *
 * Upper floors are sealed by construction: walking stands only on terrain,
 * so the player is never above the ground floor except mid-jump.
 *
 * Pure module (no three).
 */
import { type Building, WALL } from './buildings.ts';
import { localA, localB, type Rect, worldX, worldZ } from './geometry.ts';
import { WINDOW_INTACT, WINDOW_MISSING, windowState } from './decay.ts';
import { BACK, FRONT, openings, porchPosts, sides } from './openings.ts';
import type { Site } from './towns.ts';

/**
 * Floats per stored box: x, z, ax, az, ha, hb, y0, y1, sill (y1 once broken;
 * NaN: can't break). y0 NaN: measured from the ground, y1 its height.
 */
const STRIDE = 9;
/** Floats per box written by `query`: x, z, ax, az, ha, hb, y0, y1. */
export const BOX_STRIDE = 8;
/** Side of the index grid's cells, m. */
const CELL = 16;
/** How far below a floor or base collision boxes reach, m (covers pad skirts and slopes). */
const BELOW = 1;

/** One window on the island: site id, building index in the site, window id in the building. */
export function windowKey(site: number, building: number, window: number): number {
  return (site * 1024 + building) * 1024 + window;
}

export class SiteColliders {
  private readonly data: Float64Array;
  private readonly broken: Uint8Array;
  /** Window key → box index. */
  private readonly windows = new Map<number, number>();
  private readonly cells = new Map<number, Int32Array>();
  private readonly stamp: Uint32Array;
  private query_ = 0;

  constructor(sites: readonly Site[]) {
    const boxes: number[] = [];
    const keys: number[] = [];
    const missing: number[] = [];
    const add = (r: Rect, y0: number, y1: number, sill = Number.NaN, key = -1): void => {
      boxes.push(r.x, r.z, r.ax, r.az, r.ha, r.hb, y0, y1, sill);
      keys.push(key);
    };
    for (const site of sites) {
      site.buildings.forEach((b, bi) =>
        buildingBoxes(b, (r, y0, y1, sill, w) => {
          if (w >= 0 && windowState(b, w) === WINDOW_MISSING) missing.push(keys.length);
          add(r, y0, y1, sill, w < 0 ? -1 : windowKey(site.id, bi, w));
        }),
      );
      for (const s of site.structures) {
        const top = s.base + s.height;
        for (const p of s.solids) add(p, s.base - BELOW, p.kind === 'pillar' || p.kind === 'leg' ? top : s.base + p.height);
      }
      for (const p of site.props) {
        if (Number.isNaN(p.base)) add(p, Number.NaN, p.height);
        else add(p, p.base - BELOW, p.base + p.height + Math.abs(p.tiltA) * p.ha + Math.abs(p.tiltB) * p.hb);
      }
    }
    const n = keys.length;
    this.data = Float64Array.from(boxes);
    this.broken = new Uint8Array(n);
    for (const i of missing) this.broken[i] = 1;
    this.stamp = new Uint32Array(n);
    keys.forEach((k, i) => {
      if (k >= 0) this.windows.set(k, i);
    });
    const lists = new Map<number, number[]>();
    for (let i = 0; i < n; i++) {
      const [x0, z0, x1, z1] = this.aabb(i);
      for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx++) {
        for (let cz = Math.floor(z0 / CELL); cz <= Math.floor(z1 / CELL); cz++) {
          const k = cellKey(cx, cz);
          let l = lists.get(k);
          if (!l) lists.set(k, (l = []));
          l.push(i);
        }
      }
    }
    for (const [k, l] of lists) this.cells.set(k, Int32Array.from(l));
  }

  get count(): number {
    return this.broken.length;
  }

  /** Breaks or mends a window (see `windowKey`); false if there is no such window. */
  setBroken(key: number, broken: boolean): boolean {
    const i = this.windows.get(key);
    if (i === undefined) return false;
    this.broken[i] = broken ? 1 : 0;
    return true;
  }

  /**
   * Writes the boxes whose footprint comes within `range` of (x, z) to `out`
   * (BOX_STRIDE floats each, broken windows cut down to their sills) and
   * returns how many. Boxes measured from the ground (fences) stand on
   * `ground(x, z)`; without it, or where it is null, they block at every
   * height. Allocates nothing once `out` has grown.
   */
  query(x: number, z: number, range: number, out: number[], ground?: (x: number, z: number) => number | null): number {
    const q = ++this.query_;
    let n = 0;
    let g = Number.NaN;
    let looked = false;
    const d = this.data;
    for (let cx = Math.floor((x - range) / CELL); cx <= Math.floor((x + range) / CELL); cx++) {
      for (let cz = Math.floor((z - range) / CELL); cz <= Math.floor((z + range) / CELL); cz++) {
        const list = this.cells.get(cellKey(cx, cz));
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const i = list[k] ?? 0;
          if (this.stamp[i] === q) continue;
          this.stamp[i] = q;
          const o = i * STRIDE;
          const ax = d[o + 2] ?? 1;
          const az = d[o + 3] ?? 0;
          const ha = d[o + 4] ?? 0;
          const hb = d[o + 5] ?? 0;
          const ex = Math.abs(ax) * ha + Math.abs(az) * hb + range;
          const ez = Math.abs(az) * ha + Math.abs(ax) * hb + range;
          if (Math.abs(x - (d[o] ?? 0)) > ex || Math.abs(z - (d[o + 1] ?? 0)) > ez) continue;
          const w = n * BOX_STRIDE;
          for (let j = 0; j < 7; j++) out[w + j] = d[o + j] ?? 0;
          out[w + 7] = this.broken[i] ? (d[o + 8] ?? 0) : (d[o + 7] ?? 0);
          if (Number.isNaN(d[o + 6] ?? 0)) {
            if (!looked) {
              g = ground?.(x, z) ?? Number.NaN;
              looked = true;
            }
            out[w + 6] = Number.isNaN(g) ? -1e9 : g - BELOW;
            out[w + 7] = Number.isNaN(g) ? 1e9 : g + (d[o + 7] ?? 0);
          }
          n++;
        }
      }
    }
    return n;
  }

  private aabb(i: number): [number, number, number, number] {
    const d = this.data;
    const o = i * STRIDE;
    const ax = d[o + 2] ?? 1;
    const az = d[o + 3] ?? 0;
    const ha = d[o + 4] ?? 0;
    const hb = d[o + 5] ?? 0;
    const ex = Math.abs(ax) * ha + Math.abs(az) * hb;
    const ez = Math.abs(az) * ha + Math.abs(ax) * hb;
    return [(d[o] ?? 0) - ex, (d[o + 1] ?? 0) - ez, (d[o] ?? 0) + ex, (d[o + 1] ?? 0) + ez];
  }
}

function cellKey(cx: number, cz: number): number {
  return (cx + 4096) * 8192 + (cz + 4096);
}

/** A box in a building's local frame, as a world rectangle. */
function localBox(b: Rect, a0: number, a1: number, b0: number, b1: number): Rect {
  const a = (a0 + a1) / 2;
  const c = (b0 + b1) / 2;
  return { x: worldX(b, a, c), z: worldZ(b, a, c), ax: b.ax, az: b.az, ha: (a1 - a0) / 2, hb: (b1 - b0) / 2 };
}

/**
 * The collision boxes of one building, passed to `emit` with their height
 * range, sill height (NaN unless a window) and window id (−1 unless a window).
 */
export function buildingBoxes(b: Building, emit: (r: Rect, y0: number, y1: number, sill: number, window: number) => void): void {
  const F = b.floor;
  const y0 = F - BELOW;
  const top = F + b.storeys * b.storeyHeight + 1;
  const h = WALL / 2;
  sides(b).forEach((s, k) => {
    // Wall runs along the face's centre line, broken at the door and at ground-floor windows.
    const gaps = openings(b, k, s).filter((o) => o.ground);
    gaps.sort((p, q) => p.u0 - q.u0);
    const box = (u0: number, u1: number): Rect => {
      const along = (u0 + u1) / 2;
      // Front and back faces run along b; the side faces along a.
      const pa = s.pa + s.ta * along - s.na * h;
      const pb = s.pb + s.tb * along - s.nb * h;
      const half = (u1 - u0) / 2;
      return k === FRONT || k === BACK ? localBox(b, pa - h, pa + h, pb - half, pb + half) : localBox(b, pa - half, pa + half, pb - h, pb + h);
    };
    let u = s.u0;
    for (const g of gaps) {
      if (g.u0 > u) emit(box(u, g.u0), y0, top, Number.NaN, -1);
      if (!g.door) emit(box(g.u0, g.u1), y0, g.y1, g.y0, g.window);
      u = Math.max(u, g.u1);
    }
    if (s.u1 > u) emit(box(u, s.u1), y0, top, Number.NaN, -1);
  });
  for (const f of b.furniture) emit(localBox(b, f.a0, f.a1, f.b0, f.b1), y0, F + f.height, Number.NaN, -1);
  for (const [a0, a1, b0, b1] of porchPosts(b)) emit(localBox(b, a0, a1, b0, b1), y0, F + b.storeyHeight, Number.NaN, -1);
}

/**
 * Distance from a circle centre to a box's footprint, negative inside
 * (minus the depth to its nearest edge).
 */
export function boxDistance(x: number, z: number, r: Rect): number {
  const a = localA(r, x, z);
  const c = localB(r, x, z);
  const ea = Math.abs(a) - r.ha;
  const eb = Math.abs(c) - r.hb;
  if (ea <= 0 && eb <= 0) return Math.max(ea, eb);
  return Math.hypot(Math.max(ea, 0), Math.max(eb, 0));
}

/** A spot to stand and the yaw (degrees, as the camera takes it) that looks at the target. */
export interface Approach {
  x: number;
  z: number;
  yaw: number;
}

/** Where to stand to test a building: before its door, a solid stretch of wall, and a ground-floor window. */
export interface BuildingProbe {
  floor: number;
  /** Building rectangle (see geometry.ts). */
  x: number;
  z: number;
  ax: number;
  az: number;
  ha: number;
  hb: number;
  door: Approach;
  wall: Approach | null;
  window: (Approach & { id: number }) | null;
}

/** Yaw (degrees) that looks along world direction (dx, dz): forward is (−sin yaw, −cos yaw). */
function yawOf(dx: number, dz: number): number {
  return (Math.atan2(-dx, -dz) * 180) / Math.PI;
}

/** Stands `out` m outside face `k` at `u` along it, looking at it. */
function facing(b: Building, k: number, u: number, out: number): Approach {
  const s = sides(b)[k] ?? sides(b)[0];
  if (!s) throw new Error('no sides');
  const a = s.pa + s.ta * u + s.na * out;
  const c = s.pb + s.tb * u + s.nb * out;
  const nx = s.na * b.ax - s.nb * b.az;
  const nz = s.na * b.az + s.nb * b.ax;
  return { x: worldX(b, a, c), z: worldZ(b, a, c), yaw: yawOf(-nx, -nz) };
}

export function buildingProbe(b: Building): BuildingProbe {
  const door = facing(b, FRONT, b.door.offset, b.porch > 0 ? 0.6 : 1.5);
  // A spot on the back wall at least 0.8 m from its ends and 0.6 m from its ground-floor windows.
  const back = sides(b)[BACK];
  const holes = back ? openings(b, BACK, back).filter((o) => o.ground) : [];
  let wall: Approach | null = null;
  for (let u = 0; back && u <= back.u1 - 0.8 && !wall; u += 0.1) {
    for (const v of [u, -u]) {
      if (!wall && holes.every((o) => v < o.u0 - 0.6 || v > o.u1 + 0.6)) wall = facing(b, BACK, v, 1.5);
    }
  }
  // A ground-floor window, side faces first (the front may have a porch).
  let window: (Approach & { id: number }) | null = null;
  for (const k of [2, 3, BACK, FRONT]) {
    const s = sides(b)[k];
    const o = s ? openings(b, k, s).find((h) => h.ground && !h.door && windowState(b, h.window) === WINDOW_INTACT) : undefined;
    if (o) {
      window = { ...facing(b, k, (o.u0 + o.u1) / 2, 1.2), id: o.window };
      break;
    }
  }
  return { floor: b.floor, x: b.x, z: b.z, ax: b.ax, az: b.az, ha: b.ha, hb: b.hb, door, wall, window };
}
