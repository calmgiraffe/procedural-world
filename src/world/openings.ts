/**
 * Where a building's door and windows are: shared by its geometry
 * (towns/buildingMesh.ts) and its collision (world/collision.ts), so what is
 * drawn and what blocks walking always agree.
 *
 * Every window has an id within its building: its index in `windowsOf(b)`
 * (faces in order front, back, right, left; storeys bottom up; along u).
 * Together with the site id and the building's index in its site it names
 * one window on the island, for breaking glass later.
 *
 * Pure module (no three).
 */
import type { Building, BuildingKind } from './buildings.ts';

/** An opening in a wall face: u along the face, y absolute. */
export interface Opening {
  u0: number;
  u1: number;
  y0: number;
  y1: number;
  door: boolean;
  /** On the ground floor (seen from inside too). */
  ground: boolean;
  /** Glazing: panes across and up. */
  cols: number;
  rows: number;
  /** Index of the window in `windowsOf(b)` (its id within the building), or −1 for the door. */
  window: number;
}

interface WindowSpec {
  width: number;
  sill: number;
  head: number;
  spacing: number;
  /** Panes across and up. */
  cols?: number;
  rows?: number;
}

const WINDOWS: Record<BuildingKind, WindowSpec> = {
  house: { width: 0.9, sill: 0.9, head: 2.2, spacing: 2.8 },
  cottage: { width: 0.8, sill: 0.9, head: 2.1, spacing: 2.6 },
  farmhouse: { width: 0.9, sill: 0.9, head: 2.2, spacing: 2.8 },
  cabin: { width: 0.7, sill: 1.0, head: 2.0, spacing: 2.6 },
  shop: { width: 1.0, sill: 0.9, head: 2.4, spacing: 2.6 },
  church: { width: 1.1, sill: 1.6, head: 5.0, spacing: 3.6, cols: 1, rows: 4 },
  store: { width: 2.4, sill: 0.6, head: 3.0, spacing: 3.4, cols: 2, rows: 1 },
  school: { width: 1.6, sill: 0.9, head: 2.7, spacing: 2.6, cols: 3, rows: 2 },
  gas: { width: 2.0, sill: 0.6, head: 2.5, spacing: 3.0, cols: 2, rows: 1 },
  barn: { width: 0.8, sill: 3.4, head: 4.2, spacing: 4.5 },
};

/** Faces of the walls: 0 front (a = +ha), 1 back, 2 right (b = +hb), 3 left. */
export const FRONT = 0;
export const BACK = 1;

export interface Side {
  /** Point at u = 0 on the outer face, the direction of u, the outward normal. */
  pa: number;
  pb: number;
  ta: number;
  tb: number;
  na: number;
  nb: number;
  /** u range of the outer face. */
  u0: number;
  u1: number;
}

export function sides(b: Building): Side[] {
  const { ha, hb } = b;
  return [
    { pa: ha, pb: 0, ta: 0, tb: 1, na: 1, nb: 0, u0: -hb, u1: hb },
    { pa: -ha, pb: 0, ta: 0, tb: 1, na: -1, nb: 0, u0: -hb, u1: hb },
    { pa: 0, pb: hb, ta: 1, tb: 0, na: 0, nb: 1, u0: -ha, u1: ha },
    { pa: 0, pb: -hb, ta: 1, tb: 0, na: 0, nb: -1, u0: -ha, u1: ha },
  ];
}

/** Window centres along a face of length `length` (u from −length/2), clear of the corners. */
function windowCentres(length: number, spec: WindowSpec): number[] {
  const usable = length - 1.8;
  if (usable < spec.width) return [];
  const n = Math.floor((usable - spec.width) / spec.spacing) + 1;
  const out: number[] = [];
  for (let k = 0; k < n; k++) out.push((k - (n - 1) / 2) * spec.spacing);
  return out;
}

/** Door and windows of one face, in a fixed order (windows numbered from `first`). */
export function openings(b: Building, side: number, s: Side, first = windowBase(b, side)): Opening[] {
  const F = b.floor;
  const sh = b.storeyHeight;
  const out: Opening[] = [];
  const spec = WINDOWS[b.kind];
  const d = b.door;
  const length = s.u1 - s.u0;
  if (side === FRONT) out.push({ u0: d.offset - d.width / 2, u1: d.offset + d.width / 2, y0: F, y1: F + d.height, door: true, ground: true, cols: 1, rows: 1, window: -1 });
  for (let st = 0; st < b.storeys; st++) {
    const base = F + st * sh;
    let spec2 = spec;
    // Display windows, under the sign band.
    if (b.kind === 'shop' && side === FRONT && st === 0) spec2 = { width: 2.2, sill: 0.5, head: 2.45, spacing: 3.2, cols: 2, rows: 1 };
    // The church has no windows at the back; the store and the gas kiosk big ones at the front only; the barn none at the back.
    if (b.kind === 'church' && side === BACK) continue;
    if ((b.kind === 'store' || b.kind === 'gas') && side !== FRONT && st === 0 && length > 6) spec2 = { width: 1.0, sill: 1.2, head: 2.4, spacing: 5, cols: 2, rows: 1 };
    if (b.kind === 'barn' && side === BACK) continue;
    for (const c of windowCentres(length, spec2)) {
      const w = spec2.width;
      if (side === FRONT && st === 0 && Math.abs(c - d.offset) < w / 2 + d.width / 2 + 0.35) continue;
      out.push({
        u0: c - w / 2,
        u1: c + w / 2,
        y0: base + spec2.sill,
        y1: base + Math.min(spec2.head, sh - 0.35),
        door: false,
        ground: st === 0,
        cols: spec2.cols ?? 2,
        rows: spec2.rows ?? 2,
        window: first++,
      });
    }
  }
  return out;
}

/** Number of windows on the faces before `side`. */
function windowBase(b: Building, side: number): number {
  const all = sides(b);
  let n = 0;
  for (let k = 0; k < side; k++) n += openings(b, k, all[k] as Side, 0).filter((h) => !h.door).length;
  return n;
}

/** A window with the face it is on. */
export interface WindowOpening extends Opening {
  side: number;
}

/** All windows of a building, numbered as their `window` field says. */
export function windowsOf(b: Building): WindowOpening[] {
  const out: WindowOpening[] = [];
  const all = sides(b);
  let n = 0;
  all.forEach((s, k) => {
    for (const h of openings(b, k, s, n)) if (!h.door) out.push({ ...h, side: k });
    n = out.length;
  });
  return out;
}

/** Porch post size and inset from the porch's front edge and ends, m. */
export const POST = 0.14;
const POST_INSET = 0.12;

/** Porch posts as local boxes [a0, a1, b0, b1] (none without a porch). */
export function porchPosts(b: Building): [number, number, number, number][] {
  if (b.porch <= 0) return [];
  const a1 = b.ha + b.porch;
  const hb = b.hb;
  const posts = [-hb + POST_INSET, hb - POST_INSET - POST];
  if (hb > 4) posts.push(-POST / 2);
  return posts.map((pb) => [a1 - POST_INSET - POST, a1 - POST_INSET, pb, pb + POST]);
}
