/**
 * R1: the island road network (pure). Checks agreed in docs/PLAN.md, stage R,
 * on seeds 12345, 777 and 31337 at island sizes of 1, 2 and 3 km. Geometry is
 * re-derived here from the plan's numbers (own sampling, distances and
 * attachment tests), not taken from the planner's helpers.
 */
import { CELL_SIZE, CHUNK_SIZE } from '../src/config.ts';
import { chunkByteAt } from '../src/terrain/sampling.ts';
import { VEG_STRIDE } from '../src/vegetation/species.ts';
import { decodeSurface, grassAllowed } from '../src/world/pads.ts';
import { TerrainShape } from '../src/terrain/heightfield.ts';
import type { Rect } from '../src/world/geometry.ts';
import { type PlanTiming, planIsland } from '../src/world/islandPlan.ts';
import type { Road } from '../src/world/roads.ts';
import { type Site, STREET_NODE } from '../src/world/towns.ts';
import { assert, test } from './harness.ts';
import { type Planned, planned } from './plans.ts';
import { type World, borderDiff, centrelineDistance, drawnHeight, generatedWorlds, hashBytes, key, label as worldLabel, runAll as runChunkJobs } from './chunks.ts';
import type { PadsJob } from './padsWorker.ts';

const SEEDS = [12345, 777, 31337];
const SIZES = [1000, 2000, 3000];
/** The agreed limits. */
const GRADE = { road: 0.12, track: 0.16 };
const RADIUS = { road: 25, track: 12 };
const CLEARANCE = 2;
const SEA = 15;
const JOIN = 0.01;
const DETOUR = 2;
const PLAN_MS = 150;
/** A track ends in front of its building's door: its last vertex within this of the footprint, m. */
const YARD = 6;

function* allPlans(): Generator<Planned & { seed: number; size: number }> {
  for (const size of SIZES) for (const seed of SEEDS) yield { seed, size, ...planned(seed, size) };
}

function label(seed: number, size: number, r?: number, road?: Road): string {
  return `seed ${seed} size ${size}${r !== undefined ? ` ${road?.kind ?? 'road'} ${r}` : ''}`;
}

// --- Own geometry -----------------------------------------------------------

function la(r: Rect, x: number, z: number): number {
  return (x - r.x) * r.ax + (z - r.z) * r.az;
}

function lb(r: Rect, x: number, z: number): number {
  return (z - r.z) * r.ax - (x - r.x) * r.az;
}

function at(r: Rect, a: number, b: number): [number, number] {
  return [r.x + a * r.ax - b * r.az, r.z + a * r.az + b * r.ax];
}

/** Distance from a point to a rectangle (0 inside). */
function rectDistance(r: Rect, x: number, z: number): number {
  const a = Math.max(0, Math.abs(la(r, x, z)) - r.ha);
  const b = Math.max(0, Math.abs(lb(r, x, z)) - r.hb);
  return Math.sqrt(a * a + b * b);
}

/** Distance from a point to a rectangle's boundary. */
function edgeDistance(r: Rect, x: number, z: number): number {
  const a = Math.abs(la(r, x, z)) - r.ha;
  const b = Math.abs(lb(r, x, z)) - r.hb;
  if (a <= 0 && b <= 0) return -Math.max(a, b);
  return Math.sqrt(Math.max(0, a) ** 2 + Math.max(0, b) ** 2);
}

function footprint(site: Site, i: number): Rect {
  const b = site.buildings[i];
  if (!b) throw new Error('no building');
  const a0 = -b.ha;
  const a1 = b.ha + b.porch;
  const [x, z] = at(b, (a0 + a1) / 2, 0);
  return { x, z, ax: b.ax, az: b.az, ha: (a1 - a0) / 2, hb: b.hb };
}

function vertex(road: Road, k: number): [number, number] {
  return [road.points[2 * k] ?? 0, road.points[2 * k + 1] ?? 0];
}

function vertexCount(road: Road): number {
  return road.points.length / 2;
}

/** Arc length at each vertex. */
function arcs(road: Road): number[] {
  const out = [0];
  for (let k = 1; k < vertexCount(road); k++) {
    const [x0, z0] = vertex(road, k - 1);
    const [x1, z1] = vertex(road, k);
    out.push((out[k - 1] ?? 0) + Math.hypot(x1 - x0, z1 - z0));
  }
  return out;
}

/** Points every `step` m along a road: [x, z, height, arc length]. */
function along(road: Road, step: number): [number, number, number, number][] {
  const cum = arcs(road);
  const L = cum[cum.length - 1] ?? 0;
  const out: [number, number, number, number][] = [];
  let k = 0;
  for (let s = 0; ; s += step) {
    const t = Math.min(s, L);
    while (k < cum.length - 2 && (cum[k + 1] ?? 0) < t) k++;
    const s0 = cum[k] ?? 0;
    const s1 = cum[k + 1] ?? s0;
    const f = s1 > s0 ? (t - s0) / (s1 - s0) : 0;
    const [x0, z0] = vertex(road, k);
    const [x1, z1] = vertex(road, Math.min(k + 1, vertexCount(road) - 1));
    const h0 = road.heights[k] ?? 0;
    const h1 = road.heights[k + 1] ?? h0;
    out.push([x0 + f * (x1 - x0), z0 + f * (z1 - z0), h0 + f * (h1 - h0), t]);
    if (t >= L) break;
  }
  return out;
}

/** Distance from a point to a road's centreline, and the arc length of the nearest point. */
function toRoad(road: Road, cum: number[], x: number, z: number): [number, number] {
  let best = Infinity;
  let bestS = 0;
  for (let k = 1; k < vertexCount(road); k++) {
    const [x0, z0] = vertex(road, k - 1);
    const [x1, z1] = vertex(road, k);
    const dx = x1 - x0;
    const dz = z1 - z0;
    const l2 = dx * dx + dz * dz;
    const t = l2 > 0 ? Math.min(1, Math.max(0, ((x - x0) * dx + (z - z0) * dz) / l2)) : 0;
    const d = Math.hypot(x0 + t * dx - x, z0 + t * dz - z);
    if (d < best) {
      best = d;
      bestS = (cum[k - 1] ?? 0) + t * ((cum[k] ?? 0) - (cum[k - 1] ?? 0));
    }
  }
  return [best, bestS];
}

/** World position and height of end e (±1) of a settlement's main street. */
function streetEnd(site: Site, e: number): [number, number, number] {
  const s = site.streets[0];
  if (!s) return [0, 0, 0];
  const [x, z] = at(s, e * s.ha, 0);
  return [x, z, e < 0 ? (s.heights[0] ?? 0) : (s.heights[s.heights.length - 1] ?? 0)];
}

function settlements(sites: readonly Site[]): Site[] {
  return sites.filter((s) => s.kind !== 'lone');
}

/** What a road endpoint meets: a main-street end, another road, a street's edge, or a yard. */
type Meets = { end: [number, number] } | { road: number; s: number } | { side: number } | { yard: number } | null;

function meets(sites: readonly Site[], roads: readonly Road[], cums: number[][], self: number, x: number, z: number): Meets {
  for (const site of settlements(sites)) {
    for (const e of [-1, 1]) {
      const [ex, ez] = streetEnd(site, e);
      if (Math.hypot(ex - x, ez - z) <= JOIN) return { end: [site.id, e] };
    }
  }
  for (let r = 0; r < roads.length; r++) {
    const road = roads[r];
    if (r === self || !road) continue;
    const [d, s] = toRoad(road, cums[r] ?? [], x, z);
    if (d <= JOIN) return { road: r, s };
  }
  for (const site of settlements(sites)) {
    for (const st of site.streets) if (Math.abs(edgeDistance(st, x, z)) <= JOIN) return { side: site.id };
  }
  for (const site of sites) {
    if (site.kind === 'lone' && rectDistance(footprint(site, 0), x, z) <= YARD) return { yard: site.id };
  }
  return null;
}

interface Network {
  /** Per road, what its first and last vertices meet. */
  ends: [Meets, Meets][];
  /** Shortest trips from main-street end nodes: trip(a, ea, b, eb). */
  trip(a: number, ea: number, b: number, eb: number): number;
  /** Connected-component label of a site (by union of everything joined). */
  component(site: number): number;
  componentOfRoad(r: number): number;
}

function network(sites: readonly Site[], roads: readonly Road[]): Network {
  const cums = roads.map(arcs);
  const ends = roads.map((road, r): [Meets, Meets] => {
    const [x0, z0] = vertex(road, 0);
    const [x1, z1] = vertex(road, vertexCount(road) - 1);
    return [meets(sites, roads, cums, r, x0, z0), meets(sites, roads, cums, r, x1, z1)];
  });
  // Union-find over sites (0..) and roads (sites.length + r).
  const parent = Array.from({ length: sites.length + roads.length }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i] ?? i] ?? i;
    return i;
  };
  const union = (a: number, b: number): void => {
    parent[find(a)] = find(b);
  };
  ends.forEach((pair, r) => {
    for (const m of pair) {
      if (!m) continue;
      if ('end' in m) union(sites.length + r, m.end[0]);
      else if ('road' in m) union(sites.length + r, sites.length + m.road);
      else if ('side' in m) union(sites.length + r, m.side);
      else union(sites.length + r, m.yard);
    }
  });
  // Trip graph: main-street ends (2 per site), and stops along each road (its ends and the points others join it).
  const stops: number[][] = roads.map((_, r) => [0, cums[r]?.[cums[r].length - 1] ?? 0]);
  ends.forEach((pair) => {
    for (const m of pair) if (m && 'road' in m) stops[m.road]?.push(m.s);
  });
  for (const st of stops) st.sort((a, b) => a - b);
  const base: number[] = [];
  let count = 2 * sites.length;
  for (const st of stops) {
    base.push(count);
    count += st.length;
  }
  const adj: [number, number][][] = Array.from({ length: count }, () => []);
  const link = (a: number, b: number, w: number): void => {
    adj[a]?.push([b, w]);
    adj[b]?.push([a, w]);
  };
  for (const site of settlements(sites)) {
    const s = site.streets[0];
    if (s) link(2 * site.id, 2 * site.id + 1, 2 * s.ha);
  }
  const nearestStop = (r: number, s: number): number => {
    const st = stops[r] ?? [];
    let k = 0;
    for (let i = 1; i < st.length; i++) if (Math.abs((st[i] ?? 0) - s) < Math.abs((st[k] ?? 0) - s)) k = i;
    return (base[r] ?? 0) + k;
  };
  stops.forEach((st, r) => {
    for (let k = 1; k < st.length; k++) link((base[r] ?? 0) + k - 1, (base[r] ?? 0) + k, (st[k] ?? 0) - (st[k - 1] ?? 0));
  });
  ends.forEach((pair, r) => {
    pair.forEach((m, i) => {
      if (!m) return;
      const me = (base[r] ?? 0) + (i === 0 ? 0 : (stops[r]?.length ?? 1) - 1);
      if ('end' in m) link(me, 2 * m.end[0] + (m.end[1] > 0 ? 1 : 0), 0);
      else if ('road' in m) link(me, nearestStop(m.road, m.s), 0);
    });
  });
  const cache = new Map<number, Float64Array>();
  const fromNode = (src: number): Float64Array => {
    const hit = cache.get(src);
    if (hit) return hit;
    const dist = new Float64Array(count).fill(Infinity);
    const done = new Uint8Array(count);
    dist[src] = 0;
    for (;;) {
      let u = -1;
      for (let k = 0; k < count; k++) if (!done[k] && dist[k] < Infinity && (u < 0 || dist[k] < (dist[u] ?? 0))) u = k;
      if (u < 0) break;
      done[u] = 1;
      for (const [v, w] of adj[u] ?? []) if ((dist[u] ?? 0) + w < (dist[v] ?? 0)) dist[v] = (dist[u] ?? 0) + w;
    }
    cache.set(src, dist);
    return dist;
  };
  return {
    ends,
    trip: (a, ea, b, eb) => fromNode(2 * a + (ea > 0 ? 1 : 0))[2 * b + (eb > 0 ? 1 : 0)] ?? Infinity,
    component: (site) => find(site),
    componentOfRoad: (r) => find(sites.length + r),
  };
}

/** Layer 0 heights at 2 m cells, in 64 m tiles computed on demand. */
class Heights {
  private readonly tiles = new Map<string, Float32Array>();
  private readonly shape: TerrainShape;

  constructor(shape: TerrainShape) {
    this.shape = shape;
  }

  at(ci: number, cj: number): number {
    const ti = Math.floor(ci / 32);
    const tj = Math.floor(cj / 32);
    const key = `${ti}/${tj}`;
    let t = this.tiles.get(key);
    if (!t) {
      t = new Float32Array(32 * 32);
      this.shape.fillHeights(ti * 32, tj * 32, 32, 32, t);
      this.tiles.set(key, t);
    }
    return t[(cj - tj * 32) * 32 + (ci - ti * 32)] ?? 0;
  }
}

// --- Tests --------------------------------------------------------------------

test('roads and tracks join the network; steep places may be left off; cabins have no track', () => {
  // Decided 2026-12-16: a settlement or farm the router can't reach (too steep) is left without a road.
  let skipped = 0;
  let total = 0;
  for (const { seed, size, plan } of allPlans()) {
    const net = network(plan.sites, plan.roads);
    plan.roads.forEach((road, r) => {
      const [a, b] = net.ends[r] ?? [null, null];
      assert(a !== null && b !== null, `${label(seed, size, r, road)}: an end joins nothing (${JSON.stringify(net.ends[r])})`);
    });
    const town = plan.sites[0];
    assert(town?.kind === 'town', `${label(seed, size)}: site 0 is a town`);
    const main = net.component(town.id);
    // Every road and track is part of the town's network.
    plan.roads.forEach((road, r) => assert(net.componentOfRoad(r) === main, `${label(seed, size, r, road)}: not on the town's network`));
    for (const site of plan.sites) {
      const b = site.buildings[0];
      if (site.kind !== 'lone') {
        if (site.id !== town.id) total++;
        if (site.id !== town.id && net.component(site.id) !== main) skipped++;
        continue;
      }
      const tracks = plan.roads.filter((_, r) => net.ends[r]?.some((m) => m && 'yard' in m && m.yard === site.id));
      if (b?.kind === 'cabin') {
        assert(tracks.length === 0, `${label(seed, size)}: cabin ${site.id} has a track`);
        continue;
      }
      total++;
      assert(tracks.length <= 1, `${label(seed, size)}: ${b?.kind} ${site.id} has ${tracks.length} tracks`);
      if (tracks.length === 0) skipped++;
      else assert(tracks[0]?.kind === 'track', `${label(seed, size)}: ${b?.kind} ${site.id} is reached by a road, not a track`);
    }
  }
  console.log(`        ${skipped} of ${total} settlements and farms left off the network (too steep)`);
});

test('roads climb at most 12% and tracks 16%, every 2 m along their profiles', () => {
  for (const { seed, size, plan } of allPlans()) {
    plan.roads.forEach((road, r) => {
      const g = GRADE[road.kind];
      const pts = along(road, 2);
      for (let k = 1; k < pts.length; k++) {
        const [, , h0, s0] = pts[k - 1] ?? [0, 0, 0, 0];
        const [x1, z1, h1, s1] = pts[k] ?? [0, 0, 0, 0];
        // Run along the road (its polyline), not straight across a bend.
        const run = s1 - s0;
        if (run < 1e-6) continue;
        const grade = Math.abs(h1 - h0) / run;
        assert(grade <= g, `${label(seed, size, r, road)}: grade ${(grade * 100).toFixed(2)}% at (${x1.toFixed(1)}, ${z1.toFixed(1)})`);
      }
    });
  }
});

test('curve radius is at least 25 m on roads and 12 m on tracks', () => {
  let tightest = { road: Infinity, track: Infinity };
  for (const { seed, size, plan } of allPlans()) {
    plan.roads.forEach((road, r) => {
      for (let k = 1; k + 1 < vertexCount(road); k++) {
        const [ax, az] = vertex(road, k - 1);
        const [bx, bz] = vertex(road, k);
        const [cx, cz] = vertex(road, k + 1);
        const a = Math.hypot(bx - cx, bz - cz);
        const b = Math.hypot(ax - cx, az - cz);
        const c = Math.hypot(ax - bx, az - bz);
        const cross = Math.abs((bx - ax) * (cz - az) - (bz - az) * (cx - ax));
        // Circumradius of the three vertices.
        const R = cross < 1e-12 ? Infinity : (a * b * c) / (2 * cross);
        tightest = { ...tightest, [road.kind]: Math.min(tightest[road.kind], R) };
        assert(R >= RADIUS[road.kind], `${label(seed, size, r, road)}: radius ${R.toFixed(1)} m at vertex ${k} (${bx.toFixed(1)}, ${bz.toFixed(1)})`);
      }
    });
  }
  assert(tightest.road < 40 && tightest.track < 20, `tightest radii ${JSON.stringify(tightest)}: curves should exist`);
});

test('road surfaces stay 2 m from footprints and structures and 15 m from the sea', () => {
  for (const { seed, size, plan, shape } of allPlans()) {
    const heights = new Heights(shape);
    plan.roads.forEach((road, r) => {
      const hw = road.width / 2;
      const pts = along(road, 0.25);
      for (const site of plan.sites) {
        const rects: [Rect, string][] = [
          ...site.buildings.map((_, i): [Rect, string] => [footprint(site, i), `building ${i}`]),
          ...site.structures.map((s, i): [Rect, string] => [s, `structure ${i}`]),
        ];
        for (const [rect, what] of rects) {
          const reach = Math.hypot(rect.ha, rect.hb) + hw + CLEARANCE;
          for (const [x, z] of pts) {
            if (Math.abs(x - rect.x) > reach || Math.abs(z - rect.z) > reach) continue;
            const d = rectDistance(rect, x, z) - hw;
            assert(d >= CLEARANCE, `${label(seed, size, r, road)}: ${d.toFixed(2)} m from site ${site.id} ${what} at (${x.toFixed(1)}, ${z.toFixed(1)})`);
          }
        }
      }
      // Every 2 m cell within 15 m of the surface is above the sea.
      const cum = arcs(road);
      const reach = hw + SEA;
      const seen = new Set<string>();
      for (const [x, z] of along(road, 4)) {
        for (let cj = Math.floor((z - reach) / CELL_SIZE); cj <= Math.ceil((z + reach) / CELL_SIZE); cj++) {
          for (let ci = Math.floor((x - reach) / CELL_SIZE); ci <= Math.ceil((x + reach) / CELL_SIZE); ci++) {
            const key = `${ci}/${cj}`;
            if (seen.has(key)) continue;
            const sx = ci * CELL_SIZE;
            const sz = cj * CELL_SIZE;
            if (Math.hypot(sx - x, sz - z) > reach + 2) continue;
            seen.add(key);
            if (heights.at(ci, cj) >= 0) continue;
            const [d] = toRoad(road, cum, sx, sz);
            assert(d - hw >= SEA, `${label(seed, size, r, road)}: the sea at (${sx}, ${sz}) is ${(d - hw).toFixed(1)} m from the surface`);
          }
        }
      }
    });
  }
});

test("each road meets its settlement's main street at an end, at the street's height", () => {
  for (const { seed, size, plan } of allPlans()) {
    const joined = new Set<number>();
    plan.roads.forEach((road, r) => {
      if (road.kind !== 'road') return;
      let ok = false;
      for (const k of [0, vertexCount(road) - 1]) {
        const [x, z] = vertex(road, k);
        for (const site of settlements(plan.sites)) {
          for (const e of [-1, 1]) {
            const [ex, ez, eh] = streetEnd(site, e);
            if (Math.hypot(ex - x, ez - z) > JOIN) continue;
            const h = road.heights[k] ?? 0;
            assert(Math.abs(h - eh) <= JOIN, `${label(seed, size, r, road)}: ${Math.abs(h - eh).toFixed(3)} m off site ${site.id}'s street height`);
            joined.add(site.id);
            ok = true;
          }
        }
      }
      assert(ok, `${label(seed, size, r, road)}: meets no main-street end`);
    });
    // Branches start on the road they join, at its height there.
    const cums = plan.roads.map(arcs);
    plan.roads.forEach((road, r) => {
      for (const k of [0, vertexCount(road) - 1]) {
        const [x, z] = vertex(road, k);
        plan.roads.forEach((other, q) => {
          if (q === r) return;
          const [d, s] = toRoad(other, cums[q] ?? [], x, z);
          if (d > JOIN) return;
          // Height of `other` at arc length s.
          const cum = cums[q] ?? [];
          let i = 0;
          while (i < cum.length - 2 && (cum[i + 1] ?? 0) < s) i++;
          const f = (s - (cum[i] ?? 0)) / ((cum[i + 1] ?? 0) - (cum[i] ?? 0) || 1);
          const h = (other.heights[i] ?? 0) + f * ((other.heights[i + 1] ?? 0) - (other.heights[i] ?? 0));
          assert(Math.abs(h - (road.heights[k] ?? 0)) <= JOIN, `${label(seed, size, r, road)}: ${Math.abs(h - (road.heights[k] ?? 0)).toFixed(3)} m off road ${q} where it joins`);
        });
      }
    });
  }
});

test('between settlements joined directly, the road is at most twice the straight distance', () => {
  let links = 0;
  let worst = 0;
  for (const { seed, size, plan } of allPlans()) {
    const net = network(plan.sites, plan.roads);
    for (const road of plan.roads) {
      if (!road.link) continue;
      const [a, b] = road.link;
      const p = plan.sites[a];
      const q = plan.sites[b];
      assert(p !== undefined && q !== undefined && p.kind !== 'lone' && q.kind !== 'lone', `${label(seed, size)}: link ${a}–${b} joins settlements`);
      // The shortest trip between their main streets, against the straight distance between the ends it runs from and to.
      let best = Infinity;
      let ratio = Infinity;
      for (const ea of [-1, 1]) {
        for (const eb of [-1, 1]) {
          const t = net.trip(a, ea, b, eb);
          if (t >= best) continue;
          const [ax, az] = streetEnd(p, ea);
          const [bx, bz] = streetEnd(q, eb);
          best = t;
          ratio = t / Math.hypot(ax - bx, az - bz);
        }
      }
      links++;
      worst = Math.max(worst, ratio);
      assert(ratio <= DETOUR, `${label(seed, size)}: the trip between sites ${a} and ${b} is ${ratio.toFixed(2)}× the straight distance`);
    }
  }
  assert(links > 0, 'some links');
  console.log(`        ${links} links, worst detour ${worst.toFixed(2)}×`);
});

test('plans with roads are the same on every build; road planning adds at most 150 ms at 2 km', () => {
  for (const seed of SEEDS) {
    const timing: PlanTiming = { sites: 0, roads: 0 };
    const plan = planIsland(new TerrainShape(seed, { island: 2000 }), timing);
    assert(JSON.stringify(plan) === JSON.stringify(planned(seed, 2000).plan), `seed ${seed}: two builds differ`);
    assert(timing.roads <= PLAN_MS, `seed ${seed}: road planning took ${timing.roads.toFixed(0)} ms`);
    console.log(`        seed ${seed}: sites ${timing.sites.toFixed(0)} ms, roads ${timing.roads.toFixed(0)} ms`);
  }
  // Every vertex spacing is at most the street node spacing (8 m), so the profile is as fine as a street's.
  for (const { seed, size, plan } of allPlans()) {
    plan.roads.forEach((road, r) => {
      const cum = arcs(road);
      for (let k = 1; k < cum.length; k++) {
        assert((cum[k] ?? 0) - (cum[k - 1] ?? 0) <= STREET_NODE + 1e-9, `${label(seed, size, r, road)}: vertices ${k - 1}–${k} too far apart`);
      }
    });
  }
});

// --- R2: grading overlay, surface and clearance ---------------------------------

const R2_SIZES = [1000, 2000, 3000];
/** The agreed limits. */
const ON_PROFILE = 0.05;
const LEVEL = 0.02;
const CUT_FILL = 4;
/** The smallest street clearance of any plant layer (TOWN_CLEARANCE), m. */
const PLANT_CLEARANCE = 0.6;
/** Grass may not root this near a road surface (the shader stops at GRASS_CLEARANCE; the rest covers bilinear error), m. */
const GRASS_NEAR = 0.5;
/** A point this near an earlier pad's core is that pad's ground: a 2 m mesh triangle around it may reach the core (a cell diagonal is 2.83 m), m. */
const CONTESTED = 3.5;

let r2: Promise<World[]> | null = null;
function r2Worlds(): Promise<World[]> {
  r2 ??= generatedWorlds(SEEDS, R2_SIZES);
  return r2;
}

/** Unit direction of segment k of a road. */
function segDir(road: Road, k: number): [number, number] {
  const [ax, az] = vertex(road, k);
  const [bx, bz] = vertex(road, k + 1);
  const L = Math.hypot(bx - ax, bz - az);
  return [(bx - ax) / L, (bz - az) / L];
}

/**
 * Points every `step` m along a road's centreline: position, profile height,
 * and the unit tangent of the curve the polyline follows (the corner
 * bisectors at vertices, blended in between), so "across" is square to the curve.
 */
function centreline(road: Road, step: number, fn: (x: number, z: number, h: number, dx: number, dz: number) => void): void {
  const n = vertexCount(road);
  for (let k = 0; k + 1 < n; k++) {
    const [ax, az] = vertex(road, k);
    const [bx, bz] = vertex(road, k + 1);
    const L = Math.hypot(bx - ax, bz - az);
    if (L === 0) continue;
    const [dx, dz] = segDir(road, k);
    const [px, pz] = k > 0 ? segDir(road, k - 1) : [dx, dz];
    const [nx, nz] = k + 2 < n ? segDir(road, k + 1) : [dx, dz];
    const mA = [px + dx, pz + dz];
    const mB = [dx + nx, dz + nz];
    const lA = Math.hypot(mA[0] ?? 0, mA[1] ?? 0);
    const lB = Math.hypot(mB[0] ?? 0, mB[1] ?? 0);
    const h0 = road.heights[k] ?? 0;
    const h1 = road.heights[k + 1] ?? 0;
    const m = Math.max(1, Math.ceil(L / step));
    for (let i = k === 0 ? 0 : 1; i <= m; i++) {
      const t = i / m;
      const tx = (1 - t) * (mA[0] ?? 0) / lA + t * (mB[0] ?? 0) / lB;
      const tz = (1 - t) * (mA[1] ?? 0) / lA + t * (mB[1] ?? 0) / lB;
      const tl = Math.hypot(tx, tz);
      fn(ax + t * (bx - ax), az + t * (bz - az), h0 + t * (h1 - h0), tx / tl, tz / tl);
    }
  }
}

/** True where (x, z) is near the core of a pad before road r in pad order (rect pads, then earlier roads). */
function contested(w: World, r: number, x: number, z: number): boolean {
  for (const p of w.pads) if (rectDistance(p.core, x, z) <= CONTESTED) return true;
  for (let q = 0; q < r; q++) {
    const o = w.roads[q];
    if (o && centrelineDistance(o.road.points, x, z) <= o.coreHalf + CONTESTED) return true;
  }
  return false;
}

test('R2 seams: chunk pairs crossed by a road are bit-identical, and a wider margin changes nothing', async () => {
  const list = await r2Worlds();
  const wideJobs: PadsJob[] = [];
  const wideOf: World[] = [];
  let pairs = 0;
  for (const w of list) {
    const found: [number, number, boolean][] = [];
    for (const kind of ['road', 'track'] as const) {
      const pad = w.roads.find((p) => p.road.kind === kind);
      if (!pad) continue;
      const pts = pad.road.points;
      for (let k = 0; k + 3 < pts.length; k += 2) {
        const [ax, az, bx, bz] = [pts[k] ?? 0, pts[k + 1] ?? 0, pts[k + 2] ?? 0, pts[k + 3] ?? 0];
        const kx = Math.floor(Math.max(ax, bx) / CHUNK_SIZE);
        if (Math.floor(Math.min(ax, bx) / CHUNK_SIZE) !== kx) {
          found.push([kx - 1, Math.floor(az / CHUNK_SIZE), true]);
          break;
        }
        const kz = Math.floor(Math.max(az, bz) / CHUNK_SIZE);
        if (Math.floor(Math.min(az, bz) / CHUNK_SIZE) !== kz) {
          found.push([Math.floor(ax / CHUNK_SIZE), kz - 1, false]);
          break;
        }
      }
    }
    assert(found.length > 0, `${worldLabel(w)}: no road crosses a chunk border`);
    const chunks: [number, number][] = [];
    for (const [cx, cz, east] of found) {
      const a = w.chunks.get(key(cx, cz));
      const b = w.chunks.get(east ? key(cx + 1, cz) : key(cx, cz + 1));
      assert(a !== undefined && b !== undefined, `${worldLabel(w)}: pair at ${cx},${cz} not generated`);
      const d = borderDiff(a, b, east);
      assert(d === null, `${worldLabel(w)}: chunk ${cx},${cz} ${east ? 'east' : 'south'} border: ${d ?? ''}`);
      chunks.push([cx, cz], east ? [cx + 1, cz] : [cx, cz + 1]);
      pairs++;
    }
    wideJobs.push({ seed: w.seed, size: w.size, chunks, extraMargin: 14 });
    wideOf.push(w);
  }
  const wide = await runChunkJobs(wideJobs);
  wide.forEach((chunks, k) => {
    const w = wideOf[k];
    if (!w) return;
    for (const c of chunks) {
      const n = w.chunks.get(key(c.cx, c.cz));
      assert(n !== undefined, 'chunk missing');
      assert(hashBytes([n.heights, n.normals, n.surface]) === hashBytes([c.heights, c.normals, c.surface]), `${worldLabel(w)}: chunk ${c.cx},${c.cz} differs with a wider margin`);
      assert(n.count === c.count, `${worldLabel(w)}: chunk ${c.cx},${c.cz}: plants differ with a wider margin`);
    }
  });
  console.log(`        ${pairs} chunk pairs crossed by a road or track`);
});

test('R2 grading: centreline within 5 cm of the profile, level across within 2 cm, cut or fill at most 4 m', async () => {
  const list = await r2Worlds();
  let worstOn = 0;
  let worstLevel = 0;
  let worstCut = 0;
  let points = 0;
  for (const w of list) {
    w.roads.forEach((pad, r) => {
      const road = pad.road;
      const what = `${worldLabel(w)} ${road.kind} ${r}`;
      // Across: within the surface, half a meter in from each edge.
      const across = pad.half - 0.5;
      centreline(road, 2, (x, z, h, dx, dz) => {
        if (contested(w, r, x, z)) return;
        const c = drawnHeight(w, x, z);
        const on = Math.abs(c - h);
        worstOn = Math.max(worstOn, on);
        assert(on <= ON_PROFILE, `${what}: drawn surface at ${x.toFixed(1)}, ${z.toFixed(1)} is ${on.toFixed(3)} m off the profile`);
        for (const s of [-1, 1]) {
          const px = x - dz * across * s;
          const pz = z + dx * across * s;
          if (contested(w, r, px, pz)) continue;
          const lv = Math.abs(drawnHeight(w, px, pz) - c);
          worstLevel = Math.max(worstLevel, lv);
          assert(lv <= LEVEL, `${what}: at ${x.toFixed(1)}, ${z.toFixed(1)} the surface ${across.toFixed(1)} m across is ${lv.toFixed(3)} m off level`);
        }
        // Cut or fill over the whole core.
        for (let o = -pad.coreHalf; o <= pad.coreHalf + 1e-9; o += 1) {
          const px = x - dz * o;
          const pz = z + dx * o;
          if (o !== 0 && contested(w, r, px, pz)) continue;
          const cut = Math.abs(drawnHeight(w, px, pz) - drawnHeight(w, px, pz, true));
          worstCut = Math.max(worstCut, cut);
          assert(cut <= CUT_FILL, `${what}: cut or fill of ${cut.toFixed(2)} m at ${px.toFixed(1)}, ${pz.toFixed(1)}`);
        }
        points++;
      });
    });
  }
  console.log(`        ${points} centreline points; worst: ${(worstOn * 100).toFixed(1)} cm off the profile, ${(worstLevel * 100).toFixed(1)} cm off level, ${worstCut.toFixed(2)} m cut or fill`);
});

test('R2: no plant or grass blade on a road or within its clearance', async () => {
  const list = await r2Worlds();
  let plants = 0;
  let nearest = Infinity;
  let spots = 0;
  for (const w of list) {
    for (const c of w.chunks.values()) {
      for (let k = 0; k < c.count; k++) {
        const x = c.cx * CHUNK_SIZE + (c.instances[k * VEG_STRIDE] ?? 0);
        const z = c.cz * CHUNK_SIZE + (c.instances[k * VEG_STRIDE + 2] ?? 0);
        for (const p of w.roads) {
          if (x < p.x0 || x > p.x1 || z < p.z0 || z > p.z1) continue;
          const d = centrelineDistance(p.road.points, x, z) - p.half;
          nearest = Math.min(nearest, d);
          assert(d >= PLANT_CLEARANCE - 1e-6, `${worldLabel(w)}: a plant at ${x.toFixed(1)}, ${z.toFixed(1)} is ${d.toFixed(2)} m from a ${p.road.kind}`);
        }
        plants++;
      }
    }
    // Grass: every 0.5 m on each surface and 0.5 m beyond its edges, decided as the grass shader does.
    for (const p of w.roads) {
      const reach = p.half + GRASS_NEAR;
      centreline(p.road, 0.5, (x, z, _h, dx, dz) => {
        for (let o = -reach; o <= reach + 1e-9; o += 0.5) {
          const px = x - dz * o;
          const pz = z + dx * o;
          const cx = Math.floor(px / CHUNK_SIZE);
          const cz = Math.floor(pz / CHUNK_SIZE);
          const c = w.chunks.get(key(cx, cz));
          assert(c !== undefined, `${worldLabel(w)}: chunk ${cx},${cz} not generated`);
          const lx = px - cx * CHUNK_SIZE;
          const lz = pz - cz * CHUNK_SIZE;
          const streetD = decodeSurface(chunkByteAt(c.surface, lx, lz, 0) * 255);
          const builtD = decodeSurface(chunkByteAt(c.surface, lx, lz, 1) * 255);
          assert(!grassAllowed(streetD, builtD), `${worldLabel(w)}: grass allowed at ${px.toFixed(2)}, ${pz.toFixed(2)} by a ${p.road.kind} (mask ${streetD.toFixed(2)} m)`);
          spots++;
        }
      });
    }
  }
  console.log(`        ${plants} plants, nearest ${nearest.toFixed(2)} m from a road surface; ${spots} blade spots checked`);
});
