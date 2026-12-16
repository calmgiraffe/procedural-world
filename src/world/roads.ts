/**
 * Island roads (stage R): roads between the towns, villages and hamlets, and
 * tracks out to farmhouses and barns. Planned with the island plan from
 * Layer 0 only, in one fixed sequence, so every thread gets the same roads.
 *
 * Network:
 *  - Settlements join in the order of a minimum spanning tree over their
 *    centres, grown from the first town (Prim). Each new settlement's road
 *    leaves an end of its main street and runs to the cheapest point of the
 *    network so far, where riding the existing roads on to its tree partner
 *    costs `ride` per meter. So roads merge into trunks at T-junctions
 *    instead of running side by side, and they never cross.
 *  - Then up to `loops` more roads, each where it cuts the trip between two
 *    settlements by at least `loopCut`.
 *  - Then a track from each farmhouse's and barn's yard to the nearest road,
 *    track or street. Cabins get none.
 *
 * Routing: A* over (planning-grid node, heading, last corner) states with
 * the 16 neighbour moves. A corner turns at most one heading step on roads
 * (two on tracks), or one step more where both fillets of the move between
 * two corners still fit on it. Cost = length × (1 + k·max(0, grade − 4%)²),
 * more in marsh, with a hard grade limit; the sea and its clearance, alpine
 * snow, lots, structures, streets and other roads' bands are forbidden.
 * Because corners are bounded, every corner of the grid path takes a fillet
 * (a quadratic Bézier whose tightest radius is the kind's radius), and the
 * curve stays within a meter of the grid path. Only + − × ÷ and sqrt are
 * used, so every engine gets the same plan.
 *
 * Profile: Layer 0 across the road at vertices about 8 m apart, smoothed,
 * then clamped to the grade limit with the ends pinned to what they join.
 * A route whose profile needs too much cut or fill, or that comes too near
 * a building or the sea once smoothed, is blocked there and routed again.
 *
 * Pure module (no three).
 */
import { CELL_SIZE, SEA_LEVEL } from '../config.ts';
import type { TerrainShape } from '../terrain/heightfield.ts';
import { type Rect, bounds, grow, localA, localB, pointRectDistance, subRect, worldX, worldZ } from './geometry.ts';
import type { PlanGrid } from './islandPlan.ts';
import { type Site, buildingFootprint, streetHeightAt, streetSurfaceAt } from './towns.ts';

export type RoadKind = 'road' | 'track';

/** What one end of a road joins. */
export type RoadEnd =
  /** End `end` (±1, at a = end × ha) of a settlement's main street (its streets[0]). */
  | { kind: 'end'; site: number; end: number }
  /** A point of another road, `s` m along it from its first vertex. */
  | { kind: 'road'; road: number; s: number }
  /** The long edge of a settlement's street (tracks). */
  | { kind: 'side'; site: number; street: number }
  /** A lone building's yard, in front of its door (tracks). */
  | { kind: 'yard'; site: number };

export interface Road {
  kind: RoadKind;
  /** Surface width, m. */
  width: number;
  /** Centreline vertices x0, z0, x1, z1, …, evenly spaced along the curve, at most ROADS.node m apart. */
  points: number[];
  /** Surface height at each vertex (level across), m. */
  heights: number[];
  /** What the first and the last vertex join. */
  from: RoadEnd;
  to: RoadEnd;
  /** The two settlements (site ids) this road was built to join; null for tracks. */
  link: [number, number] | null;
}

interface KindSpec {
  width: number;
  /** Tightest radius of a fillet, m (agreed minimum: 25 m on roads, 12 m on tracks). */
  fillet: number;
  /** Steepest move on the planning grid (Layer 0 at its nodes). */
  gridGrade: number;
  /** Steepest profile (agreed limit: 12% on roads, 16% on tracks). */
  grade: number;
  /** Heading steps a corner may turn (one more where its fillets fit, see search()). */
  turn: number;
  /** Lead-out from a street end or yard: distance to its first grid node, m. */
  lead: readonly [number, number];
  /** ...and its largest angle off the street's (yard's) axis, as a cosine (tracks may leave a yard sideways). */
  leadCos: number;
}

const ROAD_SPEC: KindSpec = { width: 7, fillet: 26, gridGrade: 0.13, grade: 0.118, turn: 1, lead: [24, 60], leadCos: 0.94 };
const TRACK_SPEC: KindSpec = { width: 3.5, fillet: 13, gridGrade: 0.18, grade: 0.158, turn: 2, lead: [10, 48], leadCos: 0.05 };

export const ROADS = {
  road: ROAD_SPEC,
  track: TRACK_SPEC,
  /** Road surfaces keep this far from footprints and structures, m (agreed). */
  clearance: 2,
  /** ...and this far from the sea, m (agreed). */
  sea: 15,
  /** Vertex spacing along a road, at most, m. */
  node: 8,
  /** Grade below which climbing costs nothing extra, and the cost factor k above it. */
  gradeFree: 0.04,
  gradeCost: 150,
  marshCost: 1.6,
  /** Cost per meter of riding the existing network to a road's tree partner. */
  ride: 0.6,
  /** Loop roads: at most this many, each cutting a trip by at least this share. */
  loops: 2,
  loopCut: 0.4,
  /** Level shoulder beside the surface (the road pad's core, pads.ts), m: wide enough that the 2 m terrain mesh is level across the surface. */
  shoulder: 2.5,
  /** Largest change of grade at a vertex (vertical curves, see verticalCurves). */
  gradeChange: 0.03,
  /** Most cut or fill against Layer 0 under a profile and its shoulders (the agreed check allows 4 m after erosion), m. */
  maxCutFill: 3.5,
  /** A branch leaves an existing road from a grid node this far from it, m. */
  junction: [16, 32] as const,
  /** A yard this near the network gets a straight track to it, m. */
  direct: 40,
  /** Routing attempts per road (each blocks where the last one failed). */
  attempts: 5,
} as const;

/** The 16 neighbour moves on the planning grid, in order of angle. */
const MOVES: readonly (readonly [number, number])[] = [
  [1, 0],
  [2, 1],
  [1, 1],
  [1, 2],
  [0, 1],
  [-1, 2],
  [-1, 1],
  [-2, 1],
  [-1, 0],
  [-2, -1],
  [-1, -1],
  [-1, -2],
  [0, -1],
  [1, -2],
  [1, -1],
  [2, -1],
];
const DIRS = MOVES.length;
const MOVE_LEN = MOVES.map(([a, b]) => Math.sqrt(a * a + b * b));
const UNIT_X = MOVES.map(([a], k) => a / (MOVE_LEN[k] ?? 1));
const UNIT_Z = MOVES.map(([, b], k) => b / (MOVE_LEN[k] ?? 1));

/** States per (node, heading): the turn class of the last corner (0 none, 1 normal, 2 big), and 3 for sources. */
const CLASSES = 4;

/** Cosine of the sharpest corner in a turn class (0 straight, 1 normal, 2 big). */
function classCos(kind: RoadKind, c: number): number {
  const steps = c === 0 ? 0 : c === 1 ? ROADS[kind].turn : ROADS[kind].turn + 1;
  // Smallest cosine between headings `steps` apart.
  let worst = 1;
  for (let d = 0; d < DIRS; d++) {
    const e = (d + steps) % DIRS;
    worst = Math.min(worst, (UNIT_X[d] ?? 0) * (UNIT_X[e] ?? 0) + (UNIT_Z[d] ?? 0) * (UNIT_Z[e] ?? 0));
  }
  return worst;
}

/** Leg length of a fillet of the kind's radius turning by the angle whose cosine is `cos` (see curve()). */
function filletLeg(kind: RoadKind, cos: number): number {
  return (ROADS[kind].fillet * Math.sqrt(Math.max(0, (1 - cos) / 2))) / ((1 + cos) / 2);
}

/** Longest fillet leg per turn class (index 3, sources, as class 1). */
const FILLETS: Record<RoadKind, number[]> = {
  road: [0, 1, 2, 1].map((c) => filletLeg('road', classCos('road', c))),
  track: [0, 1, 2, 1].map((c) => filletLeg('track', classCos('track', c))),
};

/** Static checks along a move are sampled this far apart, m. */
const SAMPLE = 4;
/** Cells of the road-band raster, m. */
const RASTER = 4;
/** Half the raster cell's diagonal: the most a sample is from its cell's centre, m. */
const RASTER_SLACK = RASTER * Math.SQRT1_2;
/** Extra clearance kept by routing beyond the agreed one (sampling and fillets), m. */
const LOT_MARGIN = 1.3;
const STREET_GAP = 2;
/** Routing keeps this far beyond the sea clearance on the coarse coast distance, m. */
const SEA_MARGIN = 6;
/** Planning-grid nodes below this height count as sea for the coarse coast distance, m. */
const WET = 1;
/** Coast distances are only tracked this far, m. */
const SEA_FAR = 80;

interface Src {
  node: number;
  /** Headings (bits) the first move may take. */
  mask: number;
  g: number;
  /** The control point before the node: a junction or a street end. */
  px: number;
  pz: number;
  ph: number;
  attach: RoadEnd;
  /** Network distance from the attachment to the trip's far end (loops). */
  nd: number;
}

interface Goal {
  node: number;
  /** Headings (bits) the last move may arrive with. */
  mask: number;
  cost: number;
  px: number;
  pz: number;
  /** Pinned height there, or null (a yard). */
  ph: number | null;
  attach: RoadEnd;
}

interface Found {
  src: Src;
  goal: Goal;
  nodes: number[];
}

/** Network distances from a set of settlements: to each main-street end, and to each stop along each road. */
interface Distances {
  end: Float64Array;
  stop: number[][];
}

/** Min-heap of (f, g, state). */
class Heap {
  private f = new Float64Array(1024);
  private g = new Float64Array(1024);
  private s = new Int32Array(1024);
  size = 0;

  clear(): void {
    this.size = 0;
  }

  push(f: number, g: number, s: number): void {
    if (this.size === this.f.length) {
      const f2 = new Float64Array(this.f.length * 2);
      const g2 = new Float64Array(this.f.length * 2);
      const s2 = new Int32Array(this.f.length * 2);
      f2.set(this.f);
      g2.set(this.g);
      s2.set(this.s);
      this.f = f2;
      this.g = g2;
      this.s = s2;
    }
    let i = this.size++;
    while (i > 0) {
      const p = (i - 1) >> 1;
      // Ties break on the state, so the order never depends on insertion history.
      if (this.f[p] < f || (this.f[p] === f && this.s[p] <= s)) break;
      this.f[i] = this.f[p];
      this.g[i] = this.g[p];
      this.s[i] = this.s[p];
      i = p;
    }
    this.f[i] = f;
    this.g[i] = g;
    this.s[i] = s;
  }

  /** Pops the smallest entry into `out` ([f, g, state]). */
  pop(out: [number, number, number]): void {
    out[0] = this.f[0];
    out[1] = this.g[0];
    out[2] = this.s[0];
    const n = --this.size;
    const f = this.f[n];
    const g = this.g[n];
    const s = this.s[n];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= n) break;
      if (c + 1 < n && (this.f[c + 1] < this.f[c] || (this.f[c + 1] === this.f[c] && this.s[c + 1] < this.s[c]))) c++;
      if (this.f[c] > f || (this.f[c] === f && this.s[c] >= s)) break;
      this.f[i] = this.f[c];
      this.g[i] = this.g[c];
      this.s[i] = this.s[c];
      i = c;
    }
    this.f[i] = f;
    this.g[i] = g;
    this.s[i] = s;
  }
}

/** Distance from (x, z) to segment (x0, z0)–(x1, z1), and the segment parameter of the nearest point. */
function segmentPoint(x: number, z: number, x0: number, z0: number, x1: number, z1: number, out: [number, number]): void {
  const dx = x1 - x0;
  const dz = z1 - z0;
  const l2 = dx * dx + dz * dz;
  let t = l2 > 0 ? ((x - x0) * dx + (z - z0) * dz) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const ex = x0 + t * dx - x;
  const ez = z0 + t * dz - z;
  out[0] = Math.sqrt(ex * ex + ez * ez);
  out[1] = t;
}

const tmp: [number, number] = [0, 0];

/** Length of (dx, dz) with sqrt only (correctly rounded on every engine, unlike Math.hypot). */
function dist2(dx: number, dz: number): number {
  return Math.sqrt(dx * dx + dz * dz);
}

/** Distance between a segment and a rectangle (0 if they touch). */
export function segmentRectDistance(r: Rect, x0: number, z0: number, x1: number, z1: number): number {
  // Clip the segment to the rectangle in its local frame (Liang–Barsky): any overlap is distance 0.
  const a0 = localA(r, x0, z0);
  const b0 = localB(r, x0, z0);
  const da = localA(r, x1, z1) - a0;
  const db = localB(r, x1, z1) - b0;
  let t0 = 0;
  let t1 = 1;
  let hit = true;
  for (const [p, q] of [
    [-da, a0 + r.ha],
    [da, r.ha - a0],
    [-db, b0 + r.hb],
    [db, r.hb - b0],
  ] as const) {
    if (p === 0) {
      if (q < 0) hit = false;
    } else {
      const t = q / p;
      if (p < 0) t0 = t > t0 ? t : t0;
      else t1 = t < t1 ? t : t1;
    }
  }
  if (hit && t0 <= t1) return 0;
  // Disjoint convex shapes: the closest pair includes a vertex of one of them.
  let best = Math.min(pointRectDistance(r, x0, z0), pointRectDistance(r, x1, z1));
  for (const [sa, sb] of [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ] as const) {
    segmentPoint(worldX(r, sa * r.ha, sb * r.hb), worldZ(r, sa * r.ha, sb * r.hb), x0, z0, x1, z1, tmp);
    if (tmp[0] < best) best = tmp[0];
  }
  return best;
}

/** Total chord length of a polyline given as x0, z0, x1, z1, …. */
export function polylineLength(points: readonly number[]): number {
  let L = 0;
  for (let k = 2; k < points.length; k += 2) L += dist2(points[k] - points[k - 2], points[k + 1] - points[k - 1]);
  return L;
}

/** Something routing keeps away from: `gap` m beyond the road's half width. `exact`: checked again on the smoothed curve. */
interface Obstacle {
  rect: Rect;
  gap: number;
  exact: boolean;
}

/**
 * Planning-grid nodes a track could reach from the node nearest (x, z):
 * a flood over the 16 neighbour moves no steeper than a track's grid grade,
 * on dry ground off the alpine snow. A farmhouse or barn off it (on a mesa
 * terrace ringed by cliffs, say) could never get its track, so the planner
 * makes it a cabin.
 */
export function trackReach(grid: PlanGrid, x: number, z: number): Uint8Array {
  const { n, m, h } = grid;
  const S = grid.x(1) - grid.x(0);
  const seen = new Uint8Array(n * n);
  const i0 = Math.round(x / S) + m;
  const j0 = Math.round(z / S) + m;
  if (i0 < 0 || j0 < 0 || i0 >= n || j0 >= n) return seen;
  const stack = [j0 * n + i0];
  seen[j0 * n + i0] = 1;
  while (stack.length > 0) {
    const k = stack.pop() ?? 0;
    const i = k % n;
    const j = Math.floor(k / n);
    for (let d = 0; d < DIRS; d++) {
      const [di, dj] = MOVES[d] ?? [1, 0];
      const i2 = i + di;
      const j2 = j + dj;
      if (i2 < 0 || j2 < 0 || i2 >= n || j2 >= n) continue;
      const k2 = j2 * n + i2;
      if (seen[k2] || h[k2] < WET || grid.alpine[k2]) continue;
      if (Math.abs(h[k2] - h[k]) > TRACK_SPEC.gridGrade * (MOVE_LEN[d] ?? 1) * S) continue;
      seen[k2] = 1;
      stack.push(k2);
    }
  }
  return seen;
}

/** Plans the roads and tracks of an island's sites (see the module comment). */
export function planRoads(shape: TerrainShape, grid: PlanGrid, sites: readonly Site[]): Road[] {
  const p = new RoadPlanner(shape, grid, sites);
  p.connectSettlements();
  p.addLoops();
  p.addTracks();
  return p.roads;
}

class RoadPlanner {
  readonly roads: Road[] = [];
  private readonly shape: TerrainShape;
  private readonly grid: PlanGrid;
  private readonly sites: readonly Site[];
  private readonly n: number;
  private readonly m: number;
  private readonly S: number;
  /** Coarse distance from each node to the nearest wet node, m (capped at SEA_FAR). */
  private readonly seaDist: Float32Array;
  /** Nodes blocked after a failed route: bit 0 for roads, bit 1 for tracks. */
  private readonly blocked: Uint8Array;
  /** Move costs per (node, heading), NaN until computed, for roads and tracks. */
  private readonly costs: Record<RoadKind, Float32Array>;
  /** Obstacles by 32 m bucket. */
  private readonly buckets = new Map<number, Obstacle[]>();
  /** 1 in raster cells near an existing road or track. */
  private readonly band: Uint8Array;
  private readonly rn: number;
  private readonly r0: number;
  /** Per node: the nearest point of the network (roads, then streets for tracks) to branch from. */
  private readonly jDist: Float64Array;
  private readonly jRef: Int32Array;
  private readonly jS: Float64Array;
  private readonly jX: Float64Array;
  private readonly jZ: Float64Array;
  private readonly jH: Float64Array;
  /** Street refs (site, street) for jRef < 0 (−1 − index). */
  private readonly streetRefs: [number, number][] = [];
  /** Arc length of each vertex of each road. */
  private readonly cum: number[][] = [];
  /** Arc lengths where each road has something attached (its ends included), sorted. */
  private readonly stops: number[][] = [];
  /** Main-street ends that already have a road: 2 × site + (end > 0 ? 1 : 0). */
  private readonly usedEnds = new Set<number>();
  private readonly connected: number[] = [];
  /** Tree edges [child, parent]. */
  private readonly tree: [number, number][] = [];
  // A* buffers.
  private readonly gBest: Float64Array;
  private readonly parent: Int32Array;
  private readonly stamp: Uint32Array;
  private epoch = 0;
  private readonly heap = new Heap();

  constructor(shape: TerrainShape, grid: PlanGrid, sites: readonly Site[]) {
    this.shape = shape;
    this.grid = grid;
    this.sites = sites;
    this.n = grid.n;
    this.m = grid.m;
    this.S = grid.x(1) - grid.x(0);
    const N = this.n * this.n;
    this.seaDist = this.coastDistances();
    this.blocked = new Uint8Array(N);
    this.costs = { road: new Float32Array(N * DIRS).fill(Number.NaN), track: new Float32Array(N * DIRS).fill(Number.NaN) };
    this.r0 = -this.m * this.S - 8;
    this.rn = Math.ceil((2 * this.m * this.S + 16) / RASTER) + 1;
    this.band = new Uint8Array(this.rn * this.rn);
    this.jDist = new Float64Array(N).fill(Infinity);
    this.jRef = new Int32Array(N);
    this.jS = new Float64Array(N);
    this.jX = new Float64Array(N);
    this.jZ = new Float64Array(N);
    this.jH = new Float64Array(N);
    this.gBest = new Float64Array(N * DIRS * CLASSES);
    this.parent = new Int32Array(N * DIRS * CLASSES);
    this.stamp = new Uint32Array(N * DIRS * CLASSES);
    for (const site of sites) {
      for (const b of site.buildings) {
        // The lot: the footprint and the yard in front of it.
        this.addObstacle({ rect: subRect(b, -b.ha, b.ha + b.porch + 4, -b.hb, b.hb), gap: ROADS.clearance + LOT_MARGIN, exact: false });
        this.addObstacle({ rect: buildingFootprint(b), gap: ROADS.clearance, exact: true });
      }
      for (const s of site.structures) this.addObstacle({ rect: s, gap: ROADS.clearance, exact: true });
      for (const s of site.streets) this.addObstacle({ rect: s, gap: STREET_GAP, exact: false });
    }
  }

  // --- Grid -------------------------------------------------------------------

  private nodeX(k: number): number {
    return ((k % this.n) - this.m) * this.S;
  }

  private nodeZ(k: number): number {
    return (Math.floor(k / this.n) - this.m) * this.S;
  }

  /** The node nearest (x, z), or −1 off the grid. */
  private nodeAt(x: number, z: number): number {
    const i = Math.round(x / this.S) + this.m;
    const j = Math.round(z / this.S) + this.m;
    if (i < 0 || j < 0 || i >= this.n || j >= this.n) return -1;
    return j * this.n + i;
  }

  /** Coarse distance from every node to the nearest wet node. */
  private coastDistances(): Float32Array {
    const { n, h } = this.grid;
    const S = this.S;
    const d = new Float32Array(n * n).fill(SEA_FAR);
    const r = Math.ceil(SEA_FAR / S);
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const k = j * n + i;
        if (h[k] >= WET) continue;
        d[k] = 0;
        // Only wet nodes on the coast (with a dry neighbour) reach further.
        let coast = false;
        for (let q = 0; q < 4 && !coast; q++) {
          const ii = i + (q === 0 ? 1 : q === 1 ? -1 : 0);
          const jj = j + (q === 2 ? 1 : q === 3 ? -1 : 0);
          if (ii >= 0 && jj >= 0 && ii < n && jj < n && h[jj * n + ii] >= WET) coast = true;
        }
        if (!coast) continue;
        for (let jj = Math.max(0, j - r); jj <= Math.min(n - 1, j + r); jj++) {
          for (let ii = Math.max(0, i - r); ii <= Math.min(n - 1, i + r); ii++) {
            const e = Math.sqrt((ii - i) * (ii - i) + (jj - j) * (jj - j)) * S;
            if (e < d[jj * n + ii]) d[jj * n + ii] = e;
          }
        }
      }
    }
    return d;
  }

  /** Bilinear coarse coast distance at (x, z). */
  private seaDistAt(x: number, z: number): number {
    const n = this.n;
    const u = x / this.S + this.m;
    const v = z / this.S + this.m;
    if (u < 0 || v < 0 || u > n - 1 || v > n - 1) return 0;
    const i = Math.min(n - 2, Math.floor(u));
    const j = Math.min(n - 2, Math.floor(v));
    const fx = u - i;
    const fz = v - j;
    const d = this.seaDist;
    const a = d[j * n + i] + (d[j * n + i + 1] - d[j * n + i]) * fx;
    const b = d[(j + 1) * n + i] + (d[(j + 1) * n + i + 1] - d[(j + 1) * n + i]) * fx;
    return a + (b - a) * fz;
  }

  private bucketKey(bi: number, bj: number): number {
    return (bi + 1024) * 2048 + (bj + 1024);
  }

  private addObstacle(o: Obstacle): void {
    const [x0, z0, x1, z1] = bounds(grow(o.rect, o.gap + ROADS.road.width / 2 + LOT_MARGIN));
    for (let bj = Math.floor(z0 / 32); bj <= Math.floor(z1 / 32); bj++) {
      for (let bi = Math.floor(x0 / 32); bi <= Math.floor(x1 / 32); bi++) {
        const key = this.bucketKey(bi, bj);
        let list = this.buckets.get(key);
        if (!list) this.buckets.set(key, (list = []));
        list.push(o);
      }
    }
  }

  private obstaclesAt(x: number, z: number): Obstacle[] | undefined {
    return this.buckets.get(this.bucketKey(Math.floor(x / 32), Math.floor(z / 32)));
  }

  /**
   * True if routing may pass (x, z): on the grid, not alpine, clear of the
   * sea, of nodes blocked after a failed route and (unless `lead`) of lots,
   * structures and streets.
   */
  private pointOk(kind: RoadKind, x: number, z: number, lead: boolean): boolean {
    const k = this.nodeAt(x, z);
    if (k < 0 || this.grid.alpine[k] || this.blocked[k] & (kind === 'road' ? 1 : 2)) return false;
    const hw = ROADS[kind].width / 2;
    if (this.seaDistAt(x, z) < ROADS.sea + hw + SEA_MARGIN) return false;
    const list = lead ? undefined : this.obstaclesAt(x, z);
    if (list) {
      for (const o of list) {
        if (pointRectDistance(o.rect, x, z) < hw + o.gap + (o.exact ? LOT_MARGIN : 0)) return false;
      }
    }
    return true;
  }

  /**
   * Cost of the move from `node` along heading `d`, Infinity if it is not
   * allowed or crosses an existing road's band (memoised; a new road resets
   * the moves near it).
   */
  private moveCost(kind: RoadKind, node: number, d: number): number {
    const memo = this.costs[kind];
    const st = node * DIRS + d;
    const c = memo[st];
    if (!Number.isNaN(c)) return c;
    let v = this.computeMove(kind, node, d);
    if (v < Infinity) {
      const [di, dj] = MOVES[d] ?? [1, 0];
      const node2 = node + dj * this.n + di;
      if (!this.bandClear(this.nodeX(node), this.nodeZ(node), this.nodeX(node2), this.nodeZ(node2))) v = Infinity;
    }
    memo[st] = v;
    return v;
  }

  private computeMove(kind: RoadKind, node: number, d: number): number {
    const n = this.n;
    const [di, dj] = MOVES[d] ?? [1, 0];
    const i2 = (node % n) + di;
    const j2 = Math.floor(node / n) + dj;
    if (i2 < 0 || j2 < 0 || i2 >= n || j2 >= n) return Infinity;
    const node2 = j2 * n + i2;
    const len = (MOVE_LEN[d] ?? 1) * this.S;
    const grade = Math.abs(this.grid.h[node2] - this.grid.h[node]) / len;
    if (grade > ROADS[kind].gridGrade) return Infinity;
    const x0 = this.nodeX(node);
    const z0 = this.nodeZ(node);
    const x1 = this.nodeX(node2);
    const z1 = this.nodeZ(node2);
    const steps = Math.ceil(len / SAMPLE);
    for (let q = 0; q <= steps; q++) {
      if (!this.pointOk(kind, x0 + ((x1 - x0) * q) / steps, z0 + ((z1 - z0) * q) / steps, false)) return Infinity;
    }
    const over = grade > ROADS.gradeFree ? grade - ROADS.gradeFree : 0;
    const marsh = this.grid.marsh[node] || this.grid.marsh[node2] ? ROADS.marshCost : 1;
    return len * (1 + ROADS.gradeCost * over * over) * marsh;
  }

  private rasterIndex(x: number, z: number): number {
    const i = Math.floor((x - this.r0) / RASTER);
    const j = Math.floor((z - this.r0) / RASTER);
    if (i < 0 || j < 0 || i >= this.rn || j >= this.rn) return -1;
    return j * this.rn + i;
  }

  /** True if the segment stays out of every existing road's band (samples within `skip` m of its start are not checked). */
  private bandClear(x0: number, z0: number, x1: number, z1: number, skip = 0): boolean {
    const len = dist2(x1 - x0, z1 - z0);
    const steps = Math.max(1, Math.ceil(len / SAMPLE));
    for (let q = 0; q <= steps; q++) {
      if ((len * q) / steps < skip) continue;
      const r = this.rasterIndex(x0 + ((x1 - x0) * q) / steps, z0 + ((z1 - z0) * q) / steps);
      if (r < 0 || this.band[r]) return false;
    }
    return true;
  }

  /** True if no footprint or structure comes within the clearance of a segment (exact). */
  private segmentClear(kind: RoadKind, x0: number, z0: number, x1: number, z1: number): boolean {
    const need = ROADS[kind].width / 2 + ROADS.clearance + 0.25;
    const seen = new Set<Obstacle>();
    const bx0 = Math.floor((Math.min(x0, x1) - need) / 32);
    const bx1 = Math.floor((Math.max(x0, x1) + need) / 32);
    const bz0 = Math.floor((Math.min(z0, z1) - need) / 32);
    const bz1 = Math.floor((Math.max(z0, z1) + need) / 32);
    for (let bj = bz0; bj <= bz1; bj++) {
      for (let bi = bx0; bi <= bx1; bi++) {
        const list = this.buckets.get(this.bucketKey(bi, bj));
        if (!list) continue;
        for (const o of list) {
          if (!o.exact || seen.has(o)) continue;
          seen.add(o);
          if (segmentRectDistance(o.rect, x0, z0, x1, z1) < need) return false;
        }
      }
    }
    return true;
  }

  /**
   * True if a straight lead (from a street end, yard or junction at P to
   * grid node G) may be built: gentle, clear of footprints and structures,
   * and (beyond `skip` m from P) of the sea, existing roads and blocked nodes.
   */
  private leadOk(kind: RoadKind, px: number, pz: number, ph: number, g: number, skip: number): boolean {
    const gx = this.nodeX(g);
    const gz = this.nodeZ(g);
    const len = dist2(gx - px, gz - pz);
    if (Math.abs(this.grid.h[g] - ph) / len > ROADS[kind].gridGrade) return false;
    if (!this.pointOk(kind, gx, gz, false)) return false;
    const steps = Math.ceil(len / SAMPLE);
    for (let q = 0; q < steps; q++) {
      if ((len * q) / steps < skip) continue;
      if (!this.pointOk(kind, px + ((gx - px) * q) / steps, pz + ((gz - pz) * q) / steps, true)) return false;
    }
    return this.segmentClear(kind, px, pz, gx, gz) && this.bandClear(px, pz, gx, gz, skip);
  }

  /** Headings (bits) within the kind's turn of unit direction (ux, uz). */
  private headings(kind: RoadKind, ux: number, uz: number): number {
    // At most a normal corner (class 1).
    const cos = classCos(kind, 1) - 1e-9;
    let mask = 0;
    for (let d = 0; d < DIRS; d++) if ((UNIT_X[d] ?? 0) * ux + (UNIT_Z[d] ?? 0) * uz >= cos) mask |= 1 << d;
    return mask;
  }

  /**
   * Lead-outs from P (a street end or a yard) along its axis (ux, uz):
   * grid nodes ahead within the kind's lead distance and angle, nearest the
   * middle distance first. `arrive`: the masks are for arriving (goals).
   */
  private leadOuts(
    kind: RoadKind,
    px: number,
    pz: number,
    ux: number,
    uz: number,
    ph: number,
    arrive: boolean,
  ): { node: number; mask: number; len: number }[] {
    const spec = ROADS[kind];
    const [d0, d1] = spec.lead;
    const out: { node: number; mask: number; len: number; key: number }[] = [];
    const r = Math.ceil(d1 / this.S);
    const c = this.nodeAt(px, pz);
    if (c < 0) return [];
    const ci = c % this.n;
    const cj = Math.floor(c / this.n);
    for (let j = Math.max(0, cj - r); j <= Math.min(this.n - 1, cj + r); j++) {
      for (let i = Math.max(0, ci - r); i <= Math.min(this.n - 1, ci + r); i++) {
        const g = j * this.n + i;
        const dx = this.nodeX(g) - px;
        const dz = this.nodeZ(g) - pz;
        const len = Math.sqrt(dx * dx + dz * dz);
        if (len < d0 || len > d1 || (dx * ux + dz * uz) / len < spec.leadCos) continue;
        const mid = (d0 + d1) / 2;
        out.push({ node: g, mask: 0, len, key: Math.abs(len - mid) + 40 * (1 - (dx * ux + dz * uz) / len) });
      }
    }
    out.sort((a, b) => a.key - b.key || a.node - b.node);
    const res: { node: number; mask: number; len: number }[] = [];
    for (const o of out) {
      if (res.length >= 6) break;
      if (!this.leadOk(kind, px, pz, ph, o.node, 0)) continue;
      const dx = (this.nodeX(o.node) - px) / o.len;
      const dz = (this.nodeZ(o.node) - pz) / o.len;
      const mask = arrive ? this.headings(kind, -dx, -dz) : this.headings(kind, dx, dz);
      if (mask) res.push({ node: o.node, mask, len: o.len });
    }
    return res;
  }

  // --- Network ----------------------------------------------------------------

  private isSettlement(si: number): boolean {
    return (this.sites[si]?.kind ?? 'lone') !== 'lone';
  }

  /** World position, outward axis and height of end `e` (±1) of a settlement's main street. */
  private streetEnd(si: number, e: number): { x: number; z: number; ux: number; uz: number; h: number } {
    const main = this.sites[si]?.streets[0];
    if (!main) return { x: 0, z: 0, ux: 1, uz: 0, h: 0 };
    const a = e * main.ha;
    return { x: worldX(main, a, 0), z: worldZ(main, a, 0), ux: e * main.ax, uz: e * main.az, h: streetHeightAt(main, a) };
  }

  /** Network distances from the main-street ends of `from` (Dijkstra over ends, junctions and road ends). */
  private distances(from: readonly number[]): Distances {
    const ends = 2 * this.sites.length;
    const offset: number[] = [];
    let count = ends;
    for (const st of this.stops) {
      offset.push(count);
      count += st.length;
    }
    const adj: [number, number][][] = Array.from({ length: count }, () => []);
    const link = (a: number, b: number, len: number): void => {
      adj[a]?.push([b, len]);
      adj[b]?.push([a, len]);
    };
    this.sites.forEach((s, si) => {
      const main = s.streets[0];
      if (this.isSettlement(si) && main) link(2 * si, 2 * si + 1, 2 * main.ha);
    });
    const stopNode = (r: number, s: number): number => {
      const st = this.stops[r] ?? [];
      let k = 0;
      while (k < st.length - 1 && (st[k] ?? 0) < s) k++;
      return (offset[r] ?? 0) + k;
    };
    this.roads.forEach((road, r) => {
      const st = this.stops[r] ?? [];
      for (let k = 1; k < st.length; k++) link((offset[r] ?? 0) + k - 1, (offset[r] ?? 0) + k, (st[k] ?? 0) - (st[k - 1] ?? 0));
      const L = st[st.length - 1] ?? 0;
      for (const [end, s] of [
        [road.from, 0],
        [road.to, L],
      ] as const) {
        const me = stopNode(r, s);
        if (end.kind === 'end') link(me, 2 * end.site + (end.end > 0 ? 1 : 0), 0);
        else if (end.kind === 'road') link(me, stopNode(end.road, end.s), 0);
      }
    });
    const dist = new Float64Array(count).fill(Infinity);
    const done = new Uint8Array(count);
    for (const si of from) {
      dist[2 * si] = 0;
      dist[2 * si + 1] = 0;
    }
    for (;;) {
      let u = -1;
      for (let k = 0; k < count; k++) if (!done[k] && dist[k] < Infinity && (u < 0 || dist[k] < dist[u])) u = k;
      if (u < 0) break;
      done[u] = 1;
      for (const [v, len] of adj[u] ?? []) if (dist[u] + len < dist[v]) dist[v] = dist[u] + len;
    }
    return {
      end: dist.slice(0, ends),
      stop: this.stops.map((st, r) => st.map((_, k) => dist[(offset[r] ?? 0) + k] ?? Infinity)),
    };
  }

  /** Network distance of point `s` m along road `r`. */
  private distAt(D: Distances, r: number, s: number): number {
    const st = this.stops[r] ?? [];
    const ds = D.stop[r] ?? [];
    let best = Infinity;
    for (let k = 0; k < st.length; k++) best = Math.min(best, (ds[k] ?? Infinity) + Math.abs(s - (st[k] ?? 0)));
    return best;
  }

  /** Shortest trip between two settlements' main streets along the network. */
  private trip(a: number, b: number): number {
    const D = this.distances([a]);
    return Math.min(D.end[2 * b] ?? Infinity, D.end[2 * b + 1] ?? Infinity);
  }

  /** Arc length of each vertex of a polyline. */
  private static arcs(points: readonly number[]): number[] {
    const cum = [0];
    for (let k = 2; k < points.length; k += 2) cum.push((cum[cum.length - 1] ?? 0) + dist2(points[k] - points[k - 2], points[k + 1] - points[k - 1]));
    return cum;
  }

  /** Records a road: its stops, attachments, band raster and the junction points it offers. */
  private add(road: Road): number {
    const r = this.roads.length;
    this.roads.push(road);
    const cum = RoadPlanner.arcs(road.points);
    this.cum.push(cum);
    this.stops.push([0, cum[cum.length - 1] ?? 0]);
    for (const end of [road.from, road.to]) {
      if (end.kind === 'end') this.usedEnds.add(2 * end.site + (end.end > 0 ? 1 : 0));
      if (end.kind === 'road') {
        const st = this.stops[end.road];
        if (st && !st.includes(end.s)) {
          st.push(end.s);
          st.sort((a, b) => a - b);
        }
      }
    }
    const pts = road.points;
    const hw = road.width / 2;
    // Cells whose centre is this near the road stop later routes (sampled every SAMPLE m) from overlapping it.
    const rr = hw + ROADS.road.width / 2 + 1 + SAMPLE / 2 + RASTER_SLACK;
    const L = cum[cum.length - 1] ?? 0;
    const [j0, j1] = ROADS.junction;
    for (let k = 2; k < pts.length; k += 2) {
      const x0 = pts[k - 2];
      const z0 = pts[k - 1];
      const x1 = pts[k];
      const z1 = pts[k + 1];
      const ci0 = Math.floor((Math.min(x0, x1) - rr - this.r0) / RASTER);
      const ci1 = Math.floor((Math.max(x0, x1) + rr - this.r0) / RASTER);
      const cj0 = Math.floor((Math.min(z0, z1) - rr - this.r0) / RASTER);
      const cj1 = Math.floor((Math.max(z0, z1) + rr - this.r0) / RASTER);
      for (let cj = Math.max(0, cj0); cj <= Math.min(this.rn - 1, cj1); cj++) {
        for (let ci = Math.max(0, ci0); ci <= Math.min(this.rn - 1, ci1); ci++) {
          segmentPoint(this.r0 + (ci + 0.5) * RASTER, this.r0 + (cj + 0.5) * RASTER, x0, z0, x1, z1, tmp);
          if (tmp[0] < rr) this.band[cj * this.rn + ci] = 1;
        }
      }
      // Moves near the segment may now cross its band: forget their costs.
      const reach = rr + 2.5 * this.S;
      for (let nj = Math.max(0, Math.floor((Math.min(z0, z1) - reach) / this.S) + this.m); nj <= Math.min(this.n - 1, Math.ceil((Math.max(z0, z1) + reach) / this.S) + this.m); nj++) {
        for (let ni = Math.max(0, Math.floor((Math.min(x0, x1) - reach) / this.S) + this.m); ni <= Math.min(this.n - 1, Math.ceil((Math.max(x0, x1) + reach) / this.S) + this.m); ni++) {
          const o = (nj * this.n + ni) * DIRS;
          this.costs.road.fill(Number.NaN, o, o + DIRS);
          this.costs.track.fill(Number.NaN, o, o + DIRS);
        }
      }
      // Junction points: nodes near the road, away from its ends.
      const s0 = cum[k / 2 - 1] ?? 0;
      const seg = (cum[k / 2] ?? 0) - s0;
      const h0 = road.heights[k / 2 - 1] ?? 0;
      const h1 = road.heights[k / 2] ?? 0;
      const ni0 = Math.max(0, Math.floor((Math.min(x0, x1) - j1) / this.S) + this.m);
      const ni1 = Math.min(this.n - 1, Math.ceil((Math.max(x0, x1) + j1) / this.S) + this.m);
      const nj0 = Math.max(0, Math.floor((Math.min(z0, z1) - j1) / this.S) + this.m);
      const nj1 = Math.min(this.n - 1, Math.ceil((Math.max(z0, z1) + j1) / this.S) + this.m);
      for (let nj = nj0; nj <= nj1; nj++) {
        for (let ni = ni0; ni <= ni1; ni++) {
          const node = nj * this.n + ni;
          segmentPoint(this.nodeX(node), this.nodeZ(node), x0, z0, x1, z1, tmp);
          const d = tmp[0];
          const s = s0 + tmp[1] * seg;
          if (d >= this.jDist[node] || d > j1) continue;
          this.jDist[node] = d;
          // Too near the road's ends (or the road too short): no branch here, but still the nearest.
          this.jRef[node] = s < j0 || s > L - j0 ? -1_000_000 : r;
          this.jS[node] = s;
          this.jX[node] = x0 + tmp[1] * (x1 - x0);
          this.jZ[node] = z0 + tmp[1] * (z1 - z0);
          this.jH[node] = h0 + tmp[1] * (h1 - h0);
        }
      }
    }
    return r;
  }

  /** Offers the long edges of every settlement street as junction points (for tracks). */
  private addStreetSides(): void {
    const [, j1] = ROADS.junction;
    this.sites.forEach((site, si) => {
      site.streets.forEach((s, k) => {
        const ref = this.streetRefs.length;
        this.streetRefs.push([si, k]);
        const [x0, z0, x1, z1] = bounds(grow(s, j1));
        for (let nj = Math.max(0, Math.floor(z0 / this.S) + this.m); nj <= Math.min(this.n - 1, Math.ceil(z1 / this.S) + this.m); nj++) {
          for (let ni = Math.max(0, Math.floor(x0 / this.S) + this.m); ni <= Math.min(this.n - 1, Math.ceil(x1 / this.S) + this.m); ni++) {
            const node = nj * this.n + ni;
            const x = this.nodeX(node);
            const z = this.nodeZ(node);
            const b = localB(s, x, z);
            if (Math.abs(b) <= s.hb) continue;
            let a = localA(s, x, z);
            const lim = s.ha - 2;
            if (lim <= 0) continue;
            a = a < -lim ? -lim : a > lim ? lim : a;
            const jx = worldX(s, a, b > 0 ? s.hb : -s.hb);
            const jz = worldZ(s, a, b > 0 ? s.hb : -s.hb);
            const d = dist2(x - jx, z - jz);
            if (d >= this.jDist[node] || d > j1) continue;
            this.jDist[node] = d;
            this.jRef[node] = -1 - ref;
            this.jS[node] = 0;
            this.jX[node] = jx;
            this.jZ[node] = jz;
            this.jH[node] = streetSurfaceAt(s, jx, jz);
          }
        }
      });
    });
  }

  /**
   * Branch sources: grid nodes ROADS.junction m from the network, leaving
   * it roughly square. `cost` gives each junction's starting cost (null to
   * skip it); street sides are offered only to tracks.
   */
  private junctionSources(kind: RoadKind, cost: (ref: number, s: number) => { g: number; nd: number } | null): Src[] {
    const out: Src[] = [];
    const [j0, j1] = ROADS.junction;
    for (let node = 0; node < this.n * this.n; node++) {
      const d = this.jDist[node];
      if (d < j0 || d > j1) continue;
      const ref = this.jRef[node];
      if (ref === -1_000_000 || (ref < 0 && kind === 'road')) continue;
      const c = cost(ref, this.jS[node]);
      if (!c) continue;
      const px = this.jX[node];
      const pz = this.jZ[node];
      const ph = this.jH[node];
      if (!this.leadOk(kind, px, pz, ph, node, j0 - 1)) continue;
      const mask = this.headings(kind, (this.nodeX(node) - px) / d, (this.nodeZ(node) - pz) / d);
      if (!mask) continue;
      const attach: RoadEnd = ref >= 0 ? { kind: 'road', road: ref, s: this.jS[node] } : { kind: 'side', site: this.streetRefs[-1 - ref]?.[0] ?? 0, street: this.streetRefs[-1 - ref]?.[1] ?? 0 };
      out.push({ node, mask, g: c.g + d, px, pz, ph, attach, nd: c.nd });
    }
    return out;
  }

  /** Lead-out sources from the free main-street ends of connected settlements; `cost` as for junctions. */
  private endSources(kind: RoadKind, cost: (si: number, e: number) => { g: number; nd: number } | null): Src[] {
    const out: Src[] = [];
    for (const si of this.connected) {
      for (const e of [-1, 1]) {
        if (this.usedEnds.has(2 * si + (e > 0 ? 1 : 0))) continue;
        const c = cost(si, e);
        if (!c) continue;
        const E = this.streetEnd(si, e);
        for (const l of this.leadOuts(kind, E.x, E.z, E.ux, E.uz, E.h, false)) {
          out.push({ node: l.node, mask: l.mask, g: c.g + l.len, px: E.x, pz: E.z, ph: E.h, attach: { kind: 'end', site: si, end: e }, nd: c.nd });
        }
      }
    }
    return out;
  }

  /** Goals at the free main-street ends of settlement `si`. */
  private endGoals(kind: RoadKind, si: number): Goal[] {
    const out: Goal[] = [];
    for (const e of [-1, 1]) {
      if (this.usedEnds.has(2 * si + (e > 0 ? 1 : 0))) continue;
      const E = this.streetEnd(si, e);
      for (const l of this.leadOuts(kind, E.x, E.z, E.ux, E.uz, E.h, true)) {
        out.push({ node: l.node, mask: l.mask, cost: l.len, px: E.x, pz: E.z, ph: E.h, attach: { kind: 'end', site: si, end: e } });
      }
    }
    return out;
  }

  // --- Search -------------------------------------------------------------------

  /**
   * A* over states (node, arrival heading, turn class of the corner the
   * arrival move started from). A corner may turn up to `turn` heading steps
   * (class 1), or one step more (class 2) where both fillets of the move
   * still fit on it. Sources leave their node straight along an allowed
   * heading; the lead corner before them counts as class 1, as does the
   * corner at a goal.
   */
  private search(kind: RoadKind, sources: readonly Src[], goals: readonly Goal[]): Found | null {
    if (sources.length === 0 || goals.length === 0) return null;
    const spec = ROADS[kind];
    const fil = FILLETS[kind];
    const big = spec.turn + 1;
    this.epoch++;
    const { gBest, parent, stamp, heap } = this;
    const epoch = this.epoch;
    heap.clear();
    const gx = goals.map((g) => this.nodeX(g.node));
    const gz = goals.map((g) => this.nodeZ(g.node));
    const goalAt = new Map<number, number[]>();
    goals.forEach((g, i) => {
      const list = goalAt.get(g.node);
      if (list) list.push(i);
      else goalAt.set(g.node, [i]);
    });
    const h = (node: number): number => {
      const x = this.nodeX(node);
      const z = this.nodeZ(node);
      let best = Infinity;
      for (let i = 0; i < gx.length; i++) {
        const dx = (gx[i] ?? 0) - x;
        const dz = (gz[i] ?? 0) - z;
        const d = dx * dx + dz * dz;
        if (d < best) best = d;
      }
      return Math.sqrt(best);
    };
    // Source states use class 3: "about to leave along d".
    sources.forEach((src, si) => {
      for (let d = 0; d < DIRS; d++) {
        if (!(src.mask & (1 << d))) continue;
        const st = (src.node * DIRS + d) * CLASSES + 3;
        if (stamp[st] === epoch && gBest[st] <= src.g) continue;
        stamp[st] = epoch;
        gBest[st] = src.g;
        parent[st] = -1 - si;
        heap.push(src.g + h(src.node), src.g, st);
      }
    });
    let best = Infinity;
    let bestState = -1;
    let bestGoal = -1;
    const top: [number, number, number] = [0, 0, 0];
    const n = this.n;
    const S = this.S;
    while (heap.size > 0) {
      heap.pop(top);
      const [f, g, st] = top;
      if (f >= best) break;
      if (stamp[st] !== epoch || g > gBest[st]) continue;
      const c = st % CLASSES;
      const nd = Math.floor(st / CLASSES);
      const node = Math.floor(nd / DIRS);
      const d = nd % DIRS;
      const fromSource = c === 3;
      const arrived = (MOVE_LEN[d] ?? 1) * S;
      if (!fromSource) {
        const list = goalAt.get(node);
        if (list && (fil[c] ?? 0) + (fil[1] ?? 0) <= arrived + 1e-9) {
          for (const gi of list) {
            const goal = goals[gi];
            if (!goal || !(goal.mask & (1 << d))) continue;
            const total = g + goal.cost;
            if (total < best) {
              best = total;
              bestState = st;
              bestGoal = gi;
            }
          }
        }
      }
      for (let t = -big; t <= big; t++) {
        if (fromSource && t !== 0) continue;
        const steps = t < 0 ? -t : t;
        const c2 = fromSource ? 1 : steps === 0 ? 0 : steps <= spec.turn ? 1 : 2;
        // The corner here and the one the arrival move started from must both fit on that move.
        if (!fromSource && steps > 0 && c > 0 && (fil[c] ?? 0) + (fil[c2] ?? 0) > arrived + 1e-9) continue;
        const d2 = (d + t + DIRS) % DIRS;
        const cost = this.moveCost(kind, node, d2);
        if (cost === Infinity) continue;
        const [di, dj] = MOVES[d2] ?? [1, 0];
        const node2 = node + dj * n + di;
        const st2 = (node2 * DIRS + d2) * CLASSES + c2;
        const g2 = g + cost;
        if (stamp[st2] === epoch && gBest[st2] <= g2) continue;
        stamp[st2] = epoch;
        gBest[st2] = g2;
        parent[st2] = st;
        heap.push(g2 + h(node2), g2, st2);
      }
    }
    if (bestState < 0) return null;
    const nodes: number[] = [];
    let st = bestState;
    while (st >= 0) {
      nodes.push(Math.floor(st / CLASSES / DIRS));
      const p = parent[st];
      if (p < 0) {
        const src = sources[-1 - p];
        const goal = goals[bestGoal];
        if (!src || !goal) return null;
        nodes.reverse();
        return { src, goal, nodes };
      }
      st = p;
    }
    return null;
  }

  // --- Shape --------------------------------------------------------------------

  /**
   * The smoothed centreline through control points (x, z pairs): each corner
   * filleted with a quadratic Bézier whose tightest radius is the kind's,
   * resampled evenly at most ROADS.node m apart. Null if a corner is too
   * sharp or its fillet doesn't fit.
   */
  private curve(kind: RoadKind, ctrl: number[]): number[] | null {
    // Drop repeated and collinear points.
    const c: number[] = [ctrl[0] ?? 0, ctrl[1] ?? 0];
    for (let k = 2; k < ctrl.length; k += 2) {
      const x = ctrl[k] ?? 0;
      const z = ctrl[k + 1] ?? 0;
      const L = c.length;
      if (dist2(x - (c[L - 2] ?? 0), z - (c[L - 1] ?? 0)) < 1e-6) continue;
      if (L >= 4) {
        const ax = (c[L - 2] ?? 0) - (c[L - 4] ?? 0);
        const az = (c[L - 1] ?? 0) - (c[L - 3] ?? 0);
        const bx = x - (c[L - 2] ?? 0);
        const bz = z - (c[L - 1] ?? 0);
        if (Math.abs(ax * bz - az * bx) < 1e-9 * dist2(ax, az) * dist2(bx, bz) && ax * bx + az * bz > 0) {
          c[L - 2] = x;
          c[L - 1] = z;
          continue;
        }
      }
      c.push(x, z);
    }
    const P = c.length / 2;
    if (P < 2) return null;
    const R = ROADS[kind].fillet;
    const cosLimit = classCos(kind, 2);
    const seg: number[] = [];
    for (let k = 0; k + 1 < P; k++) seg.push(dist2((c[2 * k + 2] ?? 0) - (c[2 * k] ?? 0), (c[2 * k + 3] ?? 0) - (c[2 * k + 1] ?? 0)));
    const t: number[] = [0];
    const ux: number[] = [];
    const uz: number[] = [];
    for (let k = 0; k + 1 < P; k++) {
      ux.push(((c[2 * k + 2] ?? 0) - (c[2 * k] ?? 0)) / (seg[k] ?? 1));
      uz.push(((c[2 * k + 3] ?? 0) - (c[2 * k + 1] ?? 0)) / (seg[k] ?? 1));
    }
    for (let k = 1; k + 1 < P; k++) {
      const cos = (ux[k - 1] ?? 0) * (ux[k] ?? 0) + (uz[k - 1] ?? 0) * (uz[k] ?? 0);
      if (cos < cosLimit - 1e-9) return null;
      // Tightest radius of a symmetric quadratic fillet with legs t and turn θ: t·cos²(θ/2)/sin(θ/2).
      const sinHalf = Math.sqrt(Math.max(0, (1 - cos) / 2));
      t.push((R * sinHalf) / ((1 + cos) / 2));
    }
    t.push(0);
    for (let k = 0; k + 1 < P; k++) if ((t[k] ?? 0) + (t[k + 1] ?? 0) > (seg[k] ?? 0) + 1e-9) return null;
    // Dense curve: straight runs as their ends, fillets in 16 pieces.
    const dense: number[] = [c[0] ?? 0, c[1] ?? 0];
    for (let k = 1; k + 1 < P; k++) {
      const tk = t[k] ?? 0;
      const vx = c[2 * k] ?? 0;
      const vz = c[2 * k + 1] ?? 0;
      if (tk <= 0) {
        dense.push(vx, vz);
        continue;
      }
      const ax = vx - tk * (ux[k - 1] ?? 0);
      const az = vz - tk * (uz[k - 1] ?? 0);
      const bx = vx + tk * (ux[k] ?? 0);
      const bz = vz + tk * (uz[k] ?? 0);
      dense.push(ax, az);
      for (let q = 1; q < 16; q++) {
        const u = q / 16;
        const w0 = (1 - u) * (1 - u);
        const w1 = 2 * u * (1 - u);
        const w2 = u * u;
        dense.push(w0 * ax + w1 * vx + w2 * bx, w0 * az + w1 * vz + w2 * bz);
      }
      dense.push(bx, bz);
    }
    dense.push(c[2 * P - 2] ?? 0, c[2 * P - 1] ?? 0);
    const cum = RoadPlanner.arcs(dense);
    const L = cum[cum.length - 1] ?? 0;
    const N = Math.max(1, Math.ceil(L / ROADS.node - 1e-9));
    const out: number[] = [];
    let j = 0;
    for (let k = 0; k <= N; k++) {
      if (k === N) {
        out.push(dense[dense.length - 2] ?? 0, dense[dense.length - 1] ?? 0);
        break;
      }
      const s = (k * L) / N;
      while (j < cum.length - 2 && (cum[j + 1] ?? 0) < s) j++;
      const s0 = cum[j] ?? 0;
      const s1 = cum[j + 1] ?? s0;
      const f = s1 > s0 ? (s - s0) / (s1 - s0) : 0;
      out.push((dense[2 * j] ?? 0) + f * ((dense[2 * j + 2] ?? 0) - (dense[2 * j] ?? 0)), (dense[2 * j + 1] ?? 0) + f * ((dense[2 * j + 3] ?? 0) - (dense[2 * j + 1] ?? 0)));
    }
    return out;
  }

  /**
   * The height profile at a curve's vertices: Layer 0 across the road,
   * smoothed, then clamped to the grade limit with the pinned ends kept.
   * Returns the heights, or the vertices where cut or fill is too deep.
   */
  private profile(kind: RoadKind, pts: readonly number[], h0: number | null, h1: number | null): { heights: number[] } | { bad: number[] } {
    const spec = ROADS[kind];
    const hw = spec.width / 2;
    const N = pts.length / 2;
    const edge = hw + ROADS.shoulder;
    const centre: number[] = [];
    const left: number[] = [];
    const right: number[] = [];
    // Layer 0 at the edges of the levelled shoulders (pads.ts), for the cut and fill check.
    const outer: number[] = [];
    for (let k = 0; k < N; k++) {
      const a = Math.max(0, k - 1);
      const b = Math.min(N - 1, k + 1);
      let dx = (pts[2 * b] ?? 0) - (pts[2 * a] ?? 0);
      let dz = (pts[2 * b + 1] ?? 0) - (pts[2 * a + 1] ?? 0);
      const l = Math.sqrt(dx * dx + dz * dz) || 1;
      dx /= l;
      dz /= l;
      const x = pts[2 * k] ?? 0;
      const z = pts[2 * k + 1] ?? 0;
      centre.push(this.shape.heightAt(x, z));
      left.push(this.shape.heightAt(x - dz * hw, z + dx * hw));
      right.push(this.shape.heightAt(x + dz * hw, z - dx * hw));
      const ol = this.shape.heightAt(x - dz * edge, z + dx * edge);
      const or = this.shape.heightAt(x + dz * edge, z - dx * edge);
      outer.push(ol, or);
    }
    let p = centre.map((c, k) => (c + (left[k] ?? c) + (right[k] ?? c)) / 3);
    const pin = (): void => {
      if (h0 !== null) p[0] = h0;
      if (h1 !== null) p[N - 1] = h1;
    };
    for (let pass = 0; pass < 3; pass++) {
      pin();
      p = p.map((v, k) => ((p[k - 1] ?? v) + 2 * v + (p[k + 1] ?? v)) / 4);
    }
    pin();
    const ds: number[] = [0];
    for (let k = 1; k < N; k++) ds.push(dist2((pts[2 * k] ?? 0) - (pts[2 * k - 2] ?? 0), (pts[2 * k + 1] ?? 0) - (pts[2 * k - 1] ?? 0)));
    const g = spec.grade;
    if (h0 !== null && h1 !== null) {
      const L = ds.reduce((s, v) => s + v, 0);
      if (Math.abs(h1 - h0) > g * L) return { bad: [0, N - 1] };
    }
    for (let it = 0; it < 400; it++) {
      let change = 0;
      for (let k = 1; k < N; k++) {
        if (k === N - 1 && h1 !== null) continue;
        const lim = g * (ds[k] ?? 0);
        const lo = (p[k - 1] ?? 0) - lim;
        const hi = (p[k - 1] ?? 0) + lim;
        const v = p[k] ?? 0;
        const w = v < lo ? lo : v > hi ? hi : v;
        change = Math.max(change, Math.abs(w - v));
        p[k] = w;
      }
      for (let k = N - 2; k >= 0; k--) {
        if (k === 0 && h0 !== null) continue;
        const lim = g * (ds[k + 1] ?? 0);
        const lo = (p[k + 1] ?? 0) - lim;
        const hi = (p[k + 1] ?? 0) + lim;
        const v = p[k] ?? 0;
        const w = v < lo ? lo : v > hi ? hi : v;
        change = Math.max(change, Math.abs(w - v));
        p[k] = w;
      }
      if (change === 0) break;
    }
    this.verticalCurves(p, ds);
    const bad: number[] = [];
    for (let k = 1; k < N; k++) if (Math.abs((p[k] ?? 0) - (p[k - 1] ?? 0)) > g * (ds[k] ?? 0) + 1e-9) bad.push(k);
    for (let k = 0; k < N; k++) {
      const v = p[k] ?? 0;
      const worst = Math.max(
        Math.abs(v - (centre[k] ?? v)),
        Math.abs(v - (left[k] ?? v)),
        Math.abs(v - (right[k] ?? v)),
        Math.abs(v - (outer[2 * k] ?? v)),
        Math.abs(v - (outer[2 * k + 1] ?? v)),
      );
      if (worst > ROADS.maxCutFill) bad.push(k);
    }
    return bad.length > 0 ? { bad } : { heights: p };
  }

  /**
   * Vertical curves: limits the change of grade at each vertex to
   * ROADS.gradeChange, so crests and dips are rounded over several vertices
   * (the 2 m terrain mesh can't draw a sharp kink exactly). Each step clamps
   * a vertex towards the chord of its neighbours, which never steepens a
   * grade; the end vertices (pinned or not) don't move.
   */
  private verticalCurves(p: number[], ds: readonly number[]): void {
    const N = p.length;
    const c = ROADS.gradeChange;
    for (let it = 0; it < 4000; it++) {
      let change = 0;
      for (let k = 1; k < N - 1; k++) {
        const d1 = ds[k] ?? 1;
        const d2 = ds[k + 1] ?? 1;
        const w = 1 / d1 + 1 / d2;
        const mid = ((p[k - 1] ?? 0) / d1 + (p[k + 1] ?? 0) / d2) / w;
        const lo = mid - c / w;
        const hi = mid + c / w;
        const v = p[k] ?? 0;
        const nv = v < lo ? lo : v > hi ? hi : v;
        if (nv !== v) {
          change = Math.max(change, Math.abs(nv - v));
          p[k] = nv;
        }
      }
      if (change < 1e-6) break;
    }
  }

  /** Vertices of a curve too near a footprint, a structure or (on Layer 0 every 2 m) the sea. */
  private clearanceFailures(kind: RoadKind, pts: readonly number[]): number[] {
    const hw = ROADS[kind].width / 2;
    const need = ROADS.sea + hw;
    const N = pts.length / 2;
    const bad: number[] = [];
    const buf = new Float32Array(32 * 32);
    for (let k = 0; k < N; k++) {
      const x = pts[2 * k] ?? 0;
      const z = pts[2 * k + 1] ?? 0;
      if (k > 0 && !this.segmentClear(kind, pts[2 * k - 2] ?? 0, pts[2 * k - 1] ?? 0, x, z)) {
        bad.push(k);
        continue;
      }
      if (this.seaDistAt(x, z) > need + 30) continue;
      // Fine Layer 0 samples near this vertex's two half-segments.
      const r = need + ROADS.node / 2 + 0.5;
      const i0 = Math.floor((x - r) / CELL_SIZE);
      const j0 = Math.floor((z - r) / CELL_SIZE);
      const w = Math.ceil((2 * r) / CELL_SIZE) + 1;
      const H = w * w <= buf.length ? buf : new Float32Array(w * w);
      this.shape.fillHeights(i0, j0, w, w, H);
      let wet = false;
      for (let j = 0; j < w && !wet; j++) {
        for (let i = 0; i < w && !wet; i++) {
          if (H[j * w + i] >= SEA_LEVEL) continue;
          const sx = (i0 + i) * CELL_SIZE;
          const sz = (j0 + j) * CELL_SIZE;
          for (const q of [k - 1, k]) {
            if (q < 0 || q + 1 >= N) continue;
            segmentPoint(sx, sz, pts[2 * q] ?? 0, pts[2 * q + 1] ?? 0, pts[2 * q + 2] ?? 0, pts[2 * q + 3] ?? 0, tmp);
            if (tmp[0] < need) wet = true;
          }
          if (N === 1 && dist2(sx - x, sz - z) < need) wet = true;
        }
      }
      if (wet) bad.push(k);
    }
    return bad;
  }

  /** Blocks the nodes around failed vertices for this kind, so the next route goes elsewhere. */
  private blockAround(kind: RoadKind, pts: readonly number[], bad: readonly number[]): void {
    const bit = kind === 'road' ? 1 : 2;
    for (const k of bad) {
      const x = pts[2 * k] ?? 0;
      const z = pts[2 * k + 1] ?? 0;
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          const node = this.nodeAt(x + di * this.S, z + dj * this.S);
          if (node >= 0) this.blocked[node] |= bit;
        }
      }
    }
    this.costs[kind].fill(Number.NaN);
  }

  /**
   * Routes a road or track from the best source to the best goal, retrying
   * around whatever the smoothed result fails. Sources are rebuilt on each
   * try (blocked nodes change them). Null if nothing fits.
   */
  private route(kind: RoadKind, makeSources: () => Src[], makeGoals: () => Goal[], link: [number, number] | null): { road: Road; src: Src } | null {
    for (let attempt = 0; attempt < ROADS.attempts; attempt++) {
      const found = this.search(kind, makeSources(), makeGoals());
      if (!found) return null;
      const { src, goal, nodes } = found;
      const ctrl: number[] = [src.px, src.pz];
      for (const node of nodes) ctrl.push(this.nodeX(node), this.nodeZ(node));
      ctrl.push(goal.px, goal.pz);
      const pts = this.curve(kind, ctrl);
      if (!pts) {
        // Shouldn't happen (turns are bounded); block the path's middle so the next try differs.
        this.blockAround(kind, ctrl, [Math.floor(ctrl.length / 4)]);
        continue;
      }
      const near = this.clearanceFailures(kind, pts);
      if (near.length > 0) {
        this.blockAround(kind, pts, near);
        continue;
      }
      const prof = this.profile(kind, pts, src.ph, goal.ph);
      if ('bad' in prof) {
        this.blockAround(kind, pts, prof.bad);
        continue;
      }
      const road: Road = { kind, width: ROADS[kind].width, points: pts, heights: prof.heights, from: src.attach, to: goal.attach, link };
      return { road, src };
    }
    return null;
  }

  // --- Phases -------------------------------------------------------------------

  /** Joins every settlement in minimum-spanning-tree order, from the first town. */
  connectSettlements(): void {
    const ids = this.sites.map((_, i) => i).filter((i) => this.isSettlement(i));
    const root = ids[0];
    if (root === undefined) return;
    this.connected.push(root);
    const inTree = new Set([root]);
    const dist = (a: number, b: number): number => {
      const p = this.sites[a];
      const q = this.sites[b];
      return p && q ? dist2(p.x - q.x, p.z - q.z) : Infinity;
    };
    while (inTree.size < ids.length) {
      let best = Infinity;
      let child = -1;
      let partner = -1;
      for (const a of ids) {
        if (inTree.has(a)) continue;
        for (const b of ids) {
          if (!inTree.has(b)) continue;
          const d = dist(a, b);
          if (d < best) {
            best = d;
            child = a;
            partner = b;
          }
        }
      }
      inTree.add(child);
      if (this.connect(child, partner)) this.tree.push([child, partner]);
    }
  }

  /** Routes a road from settlement `a` to the network, priced as a trip to `b`; then without the trip if that fails. */
  private connect(a: number, b: number): boolean {
    for (const priced of [true, false]) {
      const D = this.distances([b]);
      const ride = priced ? ROADS.ride : 0;
      const sources = (): Src[] => [
        ...this.endSources('road', (si, e) => {
          const nd = D.end[2 * si + (e > 0 ? 1 : 0)] ?? Infinity;
          return priced && nd === Infinity ? null : { g: ride * (priced ? nd : 0), nd };
        }),
        ...this.junctionSources('road', (ref, s) => {
          const nd = this.distAt(D, ref, s);
          return priced && nd === Infinity ? null : { g: ride * (priced ? nd : 0), nd };
        }),
      ];
      const res = this.route('road', sources, () => this.endGoals('road', a), [b, a]);
      if (res) {
        this.add(res.road);
        this.connected.push(a);
        return true;
      }
    }
    return false;
  }

  /** Up to ROADS.loops extra roads, each where it cuts a trip by at least ROADS.loopCut. */
  addLoops(): void {
    const ids = [...this.connected].sort((p, q) => p - q);
    const linked = new Set(this.tree.map(([c, p]) => `${Math.min(c, p)}/${Math.max(c, p)}`));
    const cands: { a: number; b: number; trip: number; ratio: number }[] = [];
    for (const a of ids) {
      for (const b of ids) {
        if (b <= a || linked.has(`${a}/${b}`)) continue;
        const p = this.sites[a];
        const q = this.sites[b];
        if (!p || !q) continue;
        const straight = dist2(p.x - q.x, p.z - q.z);
        const trip = this.trip(a, b);
        if (trip === Infinity || trip < 1.6 * straight) continue;
        cands.push({ a, b, trip, ratio: trip / straight });
      }
    }
    cands.sort((p, q) => q.ratio - p.ratio || p.a - q.a || p.b - q.b);
    let added = 0;
    for (const { a, b } of cands.slice(0, 4)) {
      if (added >= ROADS.loops) break;
      // Old trip again: an earlier loop may have shortened it.
      const trip = this.trip(a, b);
      for (const [goal, other] of [
        [a, b],
        [b, a],
      ] as const) {
        if (this.endGoals('road', goal).length === 0) continue;
        const Do = this.distances([other]);
        const Dg = this.distances([goal]);
        const sources = (): Src[] => [
          ...this.endSources('road', (si, e) => {
            if (si === goal) return null;
            const k = 2 * si + (e > 0 ? 1 : 0);
            const nd = Do.end[k] ?? Infinity;
            return nd < (Dg.end[k] ?? Infinity) ? { g: ROADS.ride * nd, nd } : null;
          }),
          ...this.junctionSources('road', (ref, s) => {
            const nd = this.distAt(Do, ref, s);
            return nd < this.distAt(Dg, ref, s) ? { g: ROADS.ride * nd, nd } : null;
          }),
        ];
        const res = this.route('road', sources, () => this.endGoals('road', goal), [other, goal]);
        if (!res) continue;
        const newTrip = polylineLength(res.road.points) + res.src.nd;
        if (newTrip <= (1 - ROADS.loopCut) * trip) {
          this.add(res.road);
          added++;
        }
        break;
      }
    }
  }

  /** A track from each farmhouse's and barn's yard to the nearest road, track or street. */
  addTracks(): void {
    this.addStreetSides();
    this.sites.forEach((site, si) => {
      const b = site.buildings[0];
      if (site.kind !== 'lone' || !b || (b.kind !== 'farmhouse' && b.kind !== 'barn')) return;
      const kind: RoadKind = 'track';
      const a = b.ha + b.porch + ROADS.track.width / 2 + ROADS.clearance + 0.3;
      const yx = worldX(b, a, b.door.offset);
      const yz = worldZ(b, a, b.door.offset);
      const yh = this.shape.heightAt(yx, yz);
      const goals = (): Goal[] =>
        this.leadOuts(kind, yx, yz, b.ax, b.az, yh, true).map((l) => ({
          node: l.node,
          mask: l.mask,
          cost: l.len,
          px: yx,
          pz: yz,
          ph: null,
          attach: { kind: 'yard', site: si },
        }));
      const direct = this.directTrack(si, yx, yz);
      if (direct) {
        this.add(direct);
        return;
      }
      const res = this.route(kind, () => this.junctionSources(kind, () => ({ g: 0, nd: 0 })), goals, null);
      if (res) this.add(res.road);
    });
  }

  /**
   * A straight track from a yard to the nearest point of the network, if
   * that is within ROADS.direct m and the track is gentle and clear (a yard
   * that close to a road is inside the road's band, where routing can't start).
   */
  private directTrack(si: number, yx: number, yz: number): Road | null {
    let best: { x: number; z: number; h: number; attach: RoadEnd; d: number } | null = null;
    this.roads.forEach((road, r) => {
      const pts = road.points;
      const cum = this.cum[r] ?? [];
      const L = cum[cum.length - 1] ?? 0;
      for (let k = 2; k < pts.length; k += 2) {
        segmentPoint(yx, yz, pts[k - 2], pts[k - 1], pts[k], pts[k + 1], tmp);
        const s0 = cum[k / 2 - 1] ?? 0;
        const sAt = s0 + tmp[1] * ((cum[k / 2] ?? 0) - s0);
        if (sAt < 4 || sAt > L - 4 || (best && tmp[0] >= best.d)) continue;
        const t = tmp[1];
        best = {
          x: pts[k - 2] + t * (pts[k] - pts[k - 2]),
          z: pts[k - 1] + t * (pts[k + 1] - pts[k - 1]),
          h: (road.heights[k / 2 - 1] ?? 0) + t * ((road.heights[k / 2] ?? 0) - (road.heights[k / 2 - 1] ?? 0)),
          attach: { kind: 'road', road: r, s: sAt },
          d: tmp[0],
        };
      }
    });
    this.sites.forEach((site, sj) => {
      if (site.kind === 'lone') return;
      site.streets.forEach((st, k) => {
        const b = localB(st, yx, yz);
        const lim = st.ha - 2;
        if (Math.abs(b) <= st.hb || lim <= 0) return;
        let a = localA(st, yx, yz);
        a = a < -lim ? -lim : a > lim ? lim : a;
        const jx = worldX(st, a, b > 0 ? st.hb : -st.hb);
        const jz = worldZ(st, a, b > 0 ? st.hb : -st.hb);
        const d = dist2(yx - jx, yz - jz);
        if (best && d >= best.d) return;
        best = { x: jx, z: jz, h: streetSurfaceAt(st, jx, jz), attach: { kind: 'side', site: sj, street: k }, d };
      });
    });
    if (!best) return null;
    const j: { x: number; z: number; h: number; attach: RoadEnd; d: number } = best;
    if (j.d > ROADS.direct || j.d < 1 || !this.segmentClear('track', j.x, j.z, yx, yz)) return null;
    const pts = this.curve('track', [j.x, j.z, yx, yz]);
    if (!pts || this.clearanceFailures('track', pts).length > 0) return null;
    const prof = this.profile('track', pts, j.h, null);
    if ('bad' in prof) return null;
    return { kind: 'track', width: ROADS.track.width, points: pts, heights: prof.heights, from: j.attach, to: { kind: 'yard', site: si }, link: null };
  }
}
