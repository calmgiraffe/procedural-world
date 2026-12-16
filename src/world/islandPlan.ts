/**
 * The island plan: the large town(s), villages, hamlets and lone buildings
 * of one (seed, island size), with their streets, buildings and loot spots.
 *
 * Layer 1 of the determinism model (docs/PLAN.md), with the island as its
 * single region: the plan reads only Layer 0 (pre-erosion heights, region
 * biomes, climate) and is computed in one fixed sequence, so every thread
 * that computes it gets the same result. Stage D2 computes it once in a
 * worker and broadcasts it.
 *
 * Sites are scored on a 16 m planning grid by slope and by how much of the
 * ground around them is unusable; the best-scoring sites are laid out in
 * turn, the next candidate taking over whenever a layout can't reach its
 * size class's minimum. Order: towns, one village or hamlet by the coast,
 * the other villages and hamlets, then lone buildings.
 *
 * Pure module (no three).
 */
import { BIOME_MARSH, BIOME_TUNDRA, REGION_BIOME_COUNT, dominantBiome } from '../biomes/biomes.ts';
import { CELL_SIZE } from '../config.ts';
import { Rng, deriveSeed, hash3, toUnit } from '../core/rng.ts';
import { COARSE, type TerrainShape } from '../terrain/heightfield.ts';
import { ISLAND } from '../terrain/island.ts';
import { HALF_TURN_DIRECTIONS } from './geometry.ts';
import { placeProps } from './props.ts';
import { type Road, planRoads, trackReach } from './roads.ts';
import {
  STREET_NODE,
  SETTLEMENTS,
  PLAIN_TOWN,
  type SettlementKind,
  type Site,
  SiteGround,
  GroundCache,
  alpineGround,
  groundInvalid,
  layoutLone,
  layoutSettlement,
  loneKind,
  siteDistance,
} from './towns.ts';

export interface IslandPlan {
  seed: number;
  /** Island size (edge of its square), m. */
  size: number;
  sites: Site[];
  /** Roads between the settlements and tracks to farmhouses and barns (stage R). */
  roads: Road[];
}

export const PLAN = {
  /** Planning grid spacing: the terrain's coarse node spacing, m. */
  step: COARSE * CELL_SIZE,
  /** Site counts are given for this island size and scale with its area. */
  referenceSize: 2000,
  counts: { town: 1, settlements: [3, 5], lone: [10, 20] },
  /** A town's building minimum on the smallest island (see townMinimum). */
  smallTown: 15,
  /** Towns, villages and hamlets: centres at least this far apart, m. */
  settlementSpacing: 400,
  /** ...and nothing of two settlements closer than this, m. */
  settlementGap: 40,
  /** Lone buildings: at least this far from anything at any other site, m. */
  loneSpacing: 120,
  /** One village or hamlet has a building within this distance of the sea (the agreed check allows 100 m), m. */
  coastal: 88,
  /** Coastal candidates have the sea within this distance of their centre, m. */
  coastalCentre: { town: 0, village: 110, hamlet: 72 },
  /** Half-size of the scoring window per site kind, m. */
  window: { town: 160, village: 112, hamlet: 64, lone: 16 },
  /** Settlement candidates may have at most this share of unusable ground in their window. */
  maxInvalid: 0.35,
  /**
   * Candidates whose straight runs (on the planning grid) all climb faster
   * than this somewhere within the main street's minimum length are skipped
   * before any layout: looser than the streets' own limit, which applies
   * after smoothing.
   */
  roughGrade: 0.22,
  /** Layouts tried per site before giving up on it. */
  attempts: { town: 60, village: 40, hamlet: 120, lone: 600, plainTown: 2000 },
} as const;

/**
 * Buildings a town needs on an island of this size: the size class's 25 from
 * 2 km up, falling linearly to 15 at the 1 km minimum, where there may be no
 * room for more (decided 2026-12-15).
 */
export function townMinimum(size: number): number {
  const full = SETTLEMENTS.town.buildings[0];
  const t = (size - ISLAND.minSize) / (PLAN.referenceSize - ISLAND.minSize);
  return Math.round(PLAN.smallTown + (full - PLAN.smallTown) * (t < 0 ? 0 : t > 1 ? 1 : t));
}

export interface CountRange {
  min: number;
  max: number;
}

/** Site counts for an island of this size: the 2 km counts scaled by area. */
export function siteCounts(size: number): { town: CountRange; settlements: CountRange; lone: CountRange } {
  const r = size / PLAN.referenceSize;
  const f = r * r;
  const scale = (lo: number, hi: number): CountRange => {
    const min = Math.max(1, Math.ceil(lo * f - 1e-9));
    return { min, max: Math.max(min, Math.floor(hi * f + 1e-9)) };
  };
  const towns = Math.max(1, Math.round(PLAN.counts.town * f));
  return {
    town: { min: towns, max: towns },
    settlements: scale(PLAN.counts.settlements[0], PLAN.counts.settlements[1]),
    lone: scale(PLAN.counts.lone[0], PLAN.counts.lone[1]),
  };
}

const KIND_INDEX: Record<SettlementKind | 'lone', number> = { town: 0, village: 1, hamlet: 2, lone: 3 };

/** Layer 0 sampled every 16 m over the island's square plus a margin. */
export class PlanGrid {
  readonly m: number;
  readonly n: number;
  readonly h: Float64Array;
  readonly slope: Float64Array;
  readonly invalid: Uint8Array;
  readonly tundra: Uint8Array;
  readonly biome: Uint8Array;
  /** 1 where the node is marsh (any marsh weight). */
  readonly marsh: Uint8Array;
  /** 1 where the node is at or near alpine snow. */
  readonly alpine: Uint8Array;
  private readonly sums: { slope: Float64Array; invalid: Float64Array; tundra: Float64Array };

  constructor(shape: TerrainShape, size: number) {
    const S = PLAN.step;
    this.m = Math.ceil(size / 2 / S) + 2;
    const n = (this.n = 2 * this.m + 1);
    this.h = new Float64Array(n * n);
    this.slope = new Float64Array(n * n);
    this.invalid = new Uint8Array(n * n);
    this.tundra = new Uint8Array(n * n);
    this.biome = new Uint8Array(n * n);
    this.marsh = new Uint8Array(n * n);
    this.alpine = new Uint8Array(n * n);
    const w = new Float64Array(REGION_BIOME_COUNT);
    const regions = shape.regions;
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const k = j * n + i;
        const x = this.x(k);
        const z = this.z(k);
        const h = shape.heightAtNode(i - this.m, j - this.m);
        this.h[k] = h;
        regions.regionWeightsAt(x, z, w);
        const b = dominantBiome(w, REGION_BIOME_COUNT);
        this.biome[k] = b;
        const t0 = regions.temperature.at(x, z);
        this.invalid[k] = groundInvalid(h, w[BIOME_MARSH] ?? 0, t0) ? 1 : 0;
        this.marsh[k] = (w[BIOME_MARSH] ?? 0) > 0 ? 1 : 0;
        this.alpine[k] = alpineGround(h, t0) ? 1 : 0;
        this.tundra[k] = b === BIOME_TUNDRA ? 1 : 0;
      }
    }
    for (let j = 0; j < n; j++) {
      for (let i = 0; i < n; i++) {
        const hx = (this.h[j * n + Math.min(n - 1, i + 1)] ?? 0) - (this.h[j * n + Math.max(0, i - 1)] ?? 0);
        const hz = (this.h[Math.min(n - 1, j + 1) * n + i] ?? 0) - (this.h[Math.max(0, j - 1) * n + i] ?? 0);
        this.slope[j * n + i] = Math.sqrt(hx * hx + hz * hz) / (2 * S);
      }
    }
    this.sums = { slope: summed(this.slope, n), invalid: summed(this.invalid, n), tundra: summed(this.tundra, n) };
  }

  x(k: number): number {
    return ((k % this.n) - this.m) * PLAN.step;
  }

  z(k: number): number {
    return (Math.floor(k / this.n) - this.m) * PLAN.step;
  }

  /** True if the node nearest (x, z) is unusable ground. */
  invalidAt(x: number, z: number): boolean {
    const i = Math.round(x / PLAN.step) + this.m;
    const j = Math.round(z / PLAN.step) + this.m;
    if (i < 0 || j < 0 || i >= this.n || j >= this.n) return true;
    return (this.invalid[j * this.n + i] ?? 1) === 1;
  }

  /** Bilinear Layer 0 height between nodes. */
  heightAt(x: number, z: number): number {
    const n = this.n;
    let u = x / PLAN.step + this.m;
    let v = z / PLAN.step + this.m;
    u = u < 0 ? 0 : u > n - 1 ? n - 1 : u;
    v = v < 0 ? 0 : v > n - 1 ? n - 1 : v;
    const i = Math.min(n - 2, Math.floor(u));
    const j = Math.min(n - 2, Math.floor(v));
    const fx = u - i;
    const fz = v - j;
    const a = this.h[j * n + i] ?? 0;
    const b = this.h[j * n + i + 1] ?? 0;
    const c = this.h[(j + 1) * n + i] ?? 0;
    const d = this.h[(j + 1) * n + i + 1] ?? 0;
    const top = a + (b - a) * fx;
    return top + (c + (d - c) * fx - top) * fz;
  }

  /** Means of slope, unusable share and tundra share over the window of half-size r nodes around node k. */
  window(k: number, r: number): { slope: number; invalid: number; tundra: number } {
    const n = this.n;
    const i = k % n;
    const j = Math.floor(k / n);
    const i0 = Math.max(0, i - r);
    const i1 = Math.min(n - 1, i + r) + 1;
    const j0 = Math.max(0, j - r);
    const j1 = Math.min(n - 1, j + r) + 1;
    const count = (i1 - i0) * (j1 - j0);
    const box = (s: Float64Array): number =>
      ((s[j1 * (n + 1) + i1] ?? 0) - (s[j0 * (n + 1) + i1] ?? 0) - (s[j1 * (n + 1) + i0] ?? 0) + (s[j0 * (n + 1) + i0] ?? 0)) / count;
    return { slope: box(this.sums.slope), invalid: box(this.sums.invalid), tundra: box(this.sums.tundra) };
  }

  /** True if a node below sea level lies within `d` m of (x, z). */
  seaWithin(x: number, z: number, d: number): boolean {
    const n = this.n;
    const S = PLAN.step;
    const r = Math.ceil(d / S);
    const ci = Math.round(x / S) + this.m;
    const cj = Math.round(z / S) + this.m;
    for (let j = cj - r; j <= cj + r; j++) {
      for (let i = ci - r; i <= ci + r; i++) {
        if (i < 0 || j < 0 || i >= n || j >= n) continue;
        const dx = (i - this.m) * S - x;
        const dz = (j - this.m) * S - z;
        if ((this.h[j * n + i] ?? 0) < 0 && dx * dx + dz * dz <= d * d) return true;
      }
    }
    return false;
  }
}

function sq(v: number): number {
  return v * v;
}

/** Summed-area table ((n + 1)² entries) of an n × n grid. */
function summed(v: ArrayLike<number>, n: number): Float64Array {
  const s = new Float64Array((n + 1) * (n + 1));
  for (let j = 0; j < n; j++) {
    let row = 0;
    for (let i = 0; i < n; i++) {
      row += v[j * n + i] ?? 0;
      s[(j + 1) * (n + 1) + i + 1] = (s[j * (n + 1) + i + 1] ?? 0) + row;
    }
  }
  return s;
}

/** Candidate nodes for a site kind inside the island's square, best score first. */
function candidates(grid: PlanGrid, kind: SettlementKind | 'lone', size: number, jitterSeed: number): number[] {
  const r = Math.round(PLAN.window[kind] / PLAN.step);
  const half = size / 2;
  const scored: [number, number][] = [];
  for (let k = 0; k < grid.n * grid.n; k++) {
    if (grid.invalid[k]) continue;
    if (Math.abs(grid.x(k)) > half || Math.abs(grid.z(k)) > half) continue;
    const w = grid.window(k, r);
    if (kind === 'lone' ? w.invalid > 0 : w.invalid > PLAN.maxInvalid) continue;
    const cold = kind === 'town' || kind === 'village';
    if (cold && grid.tundra[k]) continue;
    const jitter = 0.02 * toUnit(hash3(jitterSeed, k, KIND_INDEX[kind], 0));
    scored.push([w.slope + 1.5 * w.invalid + (cold ? 1.5 * w.tundra : 0) + jitter, k]);
  }
  scored.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  return scored.map((s) => s[1]);
}

/**
 * A cheap guess at how long a straight street through (x, z) along (dx, dz)
 * could be: the run, up to `half` m each way, before the planning grid gets
 * steeper than the rough grade or unusable. Also its mean grade.
 */
function roughRun(grid: PlanGrid, x: number, z: number, dx: number, dz: number, half: number): [number, number] {
  const S = STREET_NODE;
  const G = PLAN.roughGrade;
  let run = 0;
  let climb = 0;
  for (const sign of [1, -1]) {
    let prev = grid.heightAt(x, z);
    for (let s = S; s <= half; s += S) {
      const px = x + sign * s * dx;
      const pz = z + sign * s * dz;
      const h = grid.heightAt(px, pz);
      if (Math.abs(h - prev) > G * S || grid.invalidAt(px, pz)) break;
      climb += Math.abs(h - prev);
      prev = h;
      run += S;
    }
  }
  return [run, run > 0 ? climb / run : 0];
}

/**
 * Street directions to try through (x, z): the two with the longest rough
 * runs (at least 45° apart; flatter first on a tie), then each reversed (the
 * layout is seeded relative to its axis, so a reversed street is a different
 * town). Null if no direction has a rough run of `min` m.
 */
function streetDirections(grid: PlanGrid, x: number, z: number, length: number, min: number): [number, number][] | null {
  const runs = HALF_TURN_DIRECTIONS.map(([dx, dz], k): [number, number, number] => [...roughRun(grid, x, z, dx, dz, length / 2), k]);
  runs.sort((p, q) => q[0] - p[0] || p[1] - q[1] || p[2] - q[2]);
  if ((runs[0]?.[0] ?? 0) < min) return null;
  const first = runs[0]?.[2] ?? 0;
  const N = HALF_TURN_DIRECTIONS.length;
  const second = runs.find(([, , k]) => Math.min((k - first + N) % N, (first - k + N) % N) >= N / 4)?.[2] ?? (first + N / 2) % N;
  return [first, second, first + N, second + N]
    .map((k) => k % (2 * N))
    .map((k) => {
      const sign = k < N ? 1 : -1;
      const d = HALF_TURN_DIRECTIONS[k % N] ?? [1, 0];
      return [sign * d[0], sign * d[1]];
    });
}

/** Wall-clock time of each planning phase, ms (for the planning-time check). */
export interface PlanTiming {
  sites: number;
  roads: number;
}

/**
 * Plans the island of `shape` (null in the infinite world). `timing`, if
 * given, receives how long each phase took; it never changes the plan.
 */
export function planIsland(shape: TerrainShape, timing?: PlanTiming): IslandPlan | null {
  const size = shape.islandSize;
  if (size <= 0) return null;
  const t0 = performance.now();
  const seed = shape.seed;
  const js = deriveSeed(seed, 70);
  const grid = new PlanGrid(shape, size);
  const ground = new GroundCache(shape);
  const counts = siteCounts(size);
  const pick = (r: CountRange, salt: number): number => r.min + (hash3(js, salt, 0, 1) % (r.max - r.min + 1));
  const settlementTarget = pick(counts.settlements, 1);
  const villageTarget = Math.floor(settlementTarget / 2) + (settlementTarget % 2 === 1 ? hash3(js, 2, 0, 1) & 1 : 0);
  const loneTarget = pick(counts.lone, 3);

  const sites: Site[] = [];
  const order = new Map<SettlementKind | 'lone', number[]>();
  const orderOf = (kind: SettlementKind | 'lone'): number[] => {
    let o = order.get(kind);
    if (!o) order.set(kind, (o = candidates(grid, kind, size, js)));
    return o;
  };

  /** The best site for a settlement; `plain` lays out the fallback town. */
  const placeSettlement = (kind: SettlementKind, coastal: boolean, plain = false): Site | null => {
    const spec = plain ? PLAIN_TOWN : SETTLEMENTS[kind];
    let attempts = 0;
    for (const k of orderOf(kind)) {
      if (attempts >= (plain ? PLAN.attempts.plainTown : PLAN.attempts[kind])) break;
      const x = grid.x(k);
      const z = grid.z(k);
      const D = PLAN.settlementSpacing;
      if (sites.some((s) => s.kind !== 'lone' && sq(s.x - x) + sq(s.z - z) < D * D)) continue;
      if (coastal && !grid.seaWithin(x, z, PLAN.coastalCentre[kind])) continue;
      const dirs = streetDirections(grid, x, z, spec.main.length[1], spec.main.min);
      if (!dirs) continue;
      attempts++;
      const g = new SiteGround(ground, x, z, spec.radius);
      for (let d = 0; d < dirs.length; d++) {
        const [ax, az] = dirs[d] ?? [1, 0];
        const rng = new Rng(hash3(js, k, KIND_INDEX[kind] + (plain ? 4 : 0), d + 1));
        const minimum = kind === 'town' ? townMinimum(size) : spec.buildings[0];
        const target = minimum + rng.int(spec.buildings[1] - minimum + 1);
        const site = layoutSettlement(g, kind, x, z, ax, az, target, rng, { plain, minimum });
        if (!site) continue;
        if (coastal && !site.buildings.some((b) => grid.seaWithin(b.x, b.z, PLAN.coastal))) continue;
        if (sites.some((s) => siteDistance(s, site) < PLAN.settlementGap)) continue;
        site.id = sites.length;
        site.biome = grid.biome[k] ?? 0;
        sites.push(site);
        return site;
      }
    }
    return null;
  };

  // Every island gets its towns: where the full layout fits nowhere, the fallback town (see Site.plain).
  for (let t = 0; t < counts.town.min; t++) placeSettlement('town', false) ?? placeSettlement('town', false, true);
  let villages = villageTarget;
  let placed = 0;
  // One village or hamlet by the coast, so drops vary.
  const coastal = (villages > 0 ? placeSettlement('village', true) : null) ?? placeSettlement('hamlet', true);
  if (coastal) {
    placed++;
    if (coastal.kind === 'village') villages--;
  }
  for (; placed < settlementTarget; placed++) {
    // A village that doesn't fit anywhere becomes a hamlet.
    const s = (villages > 0 ? placeSettlement('village', false) : null) ?? placeSettlement('hamlet', false);
    if (!s) break;
    if (s.kind === 'village') villages--;
  }

  let lone = 0;
  let attempts = 0;
  // Ground a farm track could reach from the first town (stage R).
  const first = sites[0];
  const reach = first ? trackReach(grid, first.x, first.z) : new Uint8Array(grid.n * grid.n);
  for (const k of orderOf('lone')) {
    if (lone >= loneTarget || attempts >= PLAN.attempts.lone) break;
    const x = grid.x(k);
    const z = grid.z(k);
    const far = (s: Site): boolean => {
      const d = s.radius + PLAN.loneSpacing - 10;
      return sq(s.x - x) + sq(s.z - z) >= d * d;
    };
    if (!sites.every(far)) continue;
    attempts++;
    const rng = new Rng(hash3(js, k, KIND_INDEX.lone, 1));
    const g = new SiteGround(shape, x, z, 30);
    // Front downhill (the view); on flat ground a seeded direction.
    const hx = grid.heightAt(x + 8, z) - grid.heightAt(x - 8, z);
    const hz = grid.heightAt(x, z + 8) - grid.heightAt(x, z - 8);
    const l = Math.sqrt(hx * hx + hz * hz);
    const seeded = HALF_TURN_DIRECTIONS[rng.int(HALF_TURN_DIRECTIONS.length)] ?? [1, 0];
    const [fx, fz] = l > 0.16 ? [-hx / l, -hz / l] : [seeded[0], seeded[1]];
    const facings: [number, number][] = [
      [fx, fz],
      [-fz, fx],
      [fz, -fx],
      [-fx, -fz],
    ];
    // A farmhouse or barn no track can reach is a cabin, which gets none.
    const rolled = loneKind(grid.biome[k] ?? 0, rng);
    const site = layoutLone(g, rolled !== 'cabin' && !reach[k] ? 'cabin' : rolled, x, z, facings, rng);
    if (!site || sites.some((s) => siteDistance(s, site) < PLAN.loneSpacing)) continue;
    site.id = sites.length;
    site.biome = grid.biome[k] ?? 0;
    sites.push(site);
    lone++;
  }
  const t1 = performance.now();
  const roads = planRoads(shape, grid, sites);
  for (const site of sites) site.props = placeProps(site, roads);
  if (timing) {
    timing.sites = t1 - t0;
    timing.roads = performance.now() - t1;
  }
  return { seed, size, sites, roads };
}
