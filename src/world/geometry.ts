/**
 * Oriented rectangles in the x–z plane, for site layouts.
 *
 * Pure module (no three): runs in workers and in Node tests.
 */

export interface Rect {
  /** Centre, m. */
  x: number;
  z: number;
  /**
   * Unit axis a. For a building it points out of the front wall, towards
   * the street; for a street it runs along the street.
   */
  ax: number;
  az: number;
  /** Half extent along a. */
  ha: number;
  /** Half extent along b = (−az, ax). */
  hb: number;
}

/** Coordinate along a of a world point, relative to the rectangle's centre. */
export function localA(r: Rect, x: number, z: number): number {
  return (x - r.x) * r.ax + (z - r.z) * r.az;
}

/** Coordinate along b of a world point, relative to the rectangle's centre. */
export function localB(r: Rect, x: number, z: number): number {
  return -(x - r.x) * r.az + (z - r.z) * r.ax;
}

/** World x of local point (a, b). */
export function worldX(r: Rect, a: number, b: number): number {
  return r.x + a * r.ax - b * r.az;
}

/** World z of local point (a, b). */
export function worldZ(r: Rect, a: number, b: number): number {
  return r.z + a * r.az + b * r.ax;
}

/** True if (x, z) lies inside the rectangle grown by `pad` on every side. */
export function insideRect(r: Rect, x: number, z: number, pad = 0): boolean {
  const a = localA(r, x, z);
  const b = localB(r, x, z);
  return a >= -r.ha - pad && a <= r.ha + pad && b >= -r.hb - pad && b <= r.hb + pad;
}

/** The sub-rectangle a ∈ [a0, a1], b ∈ [b0, b1] of a frame, in world space. */
export function subRect(frame: Rect, a0: number, a1: number, b0: number, b1: number): Rect {
  const a = (a0 + a1) / 2;
  const b = (b0 + b1) / 2;
  return { x: worldX(frame, a, b), z: worldZ(frame, a, b), ax: frame.ax, az: frame.az, ha: (a1 - a0) / 2, hb: (b1 - b0) / 2 };
}

/** The rectangle grown by `pad` on every side. */
export function grow(r: Rect, pad: number): Rect {
  return { x: r.x, z: r.z, ax: r.ax, az: r.az, ha: r.ha + pad, hb: r.hb + pad };
}

/** Corners as [x0, z0, x1, z1, ...], counter-clockwise in (a, b). */
export function corners(r: Rect): number[] {
  const out: number[] = [];
  for (const [sa, sb] of [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ] as const) {
    out.push(worldX(r, sa * r.ha, sb * r.hb), worldZ(r, sa * r.ha, sb * r.hb));
  }
  return out;
}

/** World-space bounding box [minX, minZ, maxX, maxZ]. */
export function bounds(r: Rect): [number, number, number, number] {
  const ex = Math.abs(r.ax) * r.ha + Math.abs(r.az) * r.hb;
  const ez = Math.abs(r.az) * r.ha + Math.abs(r.ax) * r.hb;
  return [r.x - ex, r.z - ez, r.x + ex, r.z + ez];
}

/** Half the rectangle's extent when projected onto unit axis (ux, uz). */
function radiusOn(r: Rect, ux: number, uz: number): number {
  return r.ha * Math.abs(r.ax * ux + r.az * uz) + r.hb * Math.abs(-r.az * ux + r.ax * uz);
}

/**
 * True if the two rectangles overlap once the first is grown by `gap`
 * (separating-axis test on the four edge normals). Touching is not overlap.
 */
export function rectsOverlap(r1: Rect, r2: Rect, gap = 0): boolean {
  const dx = r2.x - r1.x;
  const dz = r2.z - r1.z;
  const g = grow(r1, gap);
  for (const [ux, uz] of [
    [r1.ax, r1.az],
    [-r1.az, r1.ax],
    [r2.ax, r2.az],
    [-r2.az, r2.ax],
  ] as const) {
    const d = Math.abs(dx * ux + dz * uz);
    if (d >= radiusOn(g, ux, uz) + radiusOn(r2, ux, uz)) return false;
  }
  return true;
}

/** Distance from a point to a rectangle (0 inside). */
export function pointRectDistance(r: Rect, x: number, z: number): number {
  const a = Math.abs(localA(r, x, z)) - r.ha;
  const b = Math.abs(localB(r, x, z)) - r.hb;
  const ea = a > 0 ? a : 0;
  const eb = b > 0 ? b : 0;
  return Math.sqrt(ea * ea + eb * eb);
}

/** Distance between two rectangles (0 if they overlap); exact for convex polygons. */
export function rectDistance(r1: Rect, r2: Rect): number {
  if (rectsOverlap(r1, r2)) return 0;
  // Between two disjoint convex polygons the closest pair always includes a vertex of one of them.
  let best = Infinity;
  const c1 = corners(r1);
  const c2 = corners(r2);
  for (let k = 0; k < 8; k += 2) {
    best = Math.min(best, pointRectDistance(r2, c1[k] ?? 0, c1[k + 1] ?? 0), pointRectDistance(r1, c2[k] ?? 0, c2[k + 1] ?? 0));
  }
  return best;
}

/**
 * Unit directions over a half-turn from integer vectors, normalised with
 * sqrt only (correctly rounded everywhere, unlike sin and cos).
 */
export const HALF_TURN_DIRECTIONS: readonly (readonly [number, number])[] = (() => {
  const out: [number, number][] = [];
  const raw: [number, number][] = [];
  for (let k = 0; k < 8; k++) raw.push([8 - k, k]);
  for (let k = 0; k < 8; k++) raw.push([-k, 8 - k]);
  for (const [x, z] of raw) {
    const l = Math.sqrt(x * x + z * z);
    out.push([x / l, z / l]);
  }
  return out;
})();
