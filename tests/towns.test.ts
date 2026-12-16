/**
 * D1: the island site plan, layouts and loot spots (pure). Checks agreed
 * in docs/PLAN.md, stage D. Geometry is re-derived here from the plan's
 * numbers (own local frames, sampling and overlap tests), not taken from
 * the planner's helpers.
 */
import { Worker } from 'node:worker_threads';
import {
  BIOME_ALPINE,
  BIOME_COUNT,
  BIOME_MARSH,
  BIOME_OCEAN,
  BIOME_TUNDRA,
  REGION_BIOME_COUNT,
  composeBiomeWeights,
  dominantBiome,
} from '../src/biomes/biomes.ts';
import { CELL_SIZE } from '../src/config.ts';
import { hash3, toUnit } from '../src/core/rng.ts';
import { TerrainShape } from '../src/terrain/heightfield.ts';
import { type Building, PLAYER_RADIUS, WALL } from '../src/world/buildings.ts';
import type { Rect } from '../src/world/geometry.ts';
import { type IslandPlan, planIsland, siteCounts, townMinimum } from '../src/world/islandPlan.ts';
import { LOOT, LOOT_TIERS } from '../src/world/loot.ts';
import { type Site, type Street, STREET_NODE } from '../src/world/towns.ts';
import { assert, test } from './harness.ts';

const SEEDS = [12345, 777, 31337];
const SIZES = [2000, 3000];
/**
 * Islands too rugged for the full town layout, so the fallback town runs
 * through every check too: 1161 (2 km) keeps its square, 1 (1 km) has none.
 */
const RUGGED: readonly (readonly [number, number])[] = [
  [1161, 2000],
  [1, 1000],
];
/** The agreed limits. */
const MAX_CUT_FILL = 3;
const SETTLEMENT_SPACING = 400;
const LONE_SPACING = 120;
const COASTAL = 100;
/** Not agreed, but kept: town streets climb at most 15% (stage C roads: 12%). */
const MAX_STREET_GRADE = 0.15;
const SIZE_CLASS: Record<string, [number, number]> = { town: [25, 40], village: [10, 20], hamlet: [4, 6], lone: [1, 1] };
/** Towns on islands under 2 km need fewer buildings: 15 at 1 km, rising linearly to 25 at 2 km (decided 2026-12-15). */
const TOWN_MINIMUM: Record<number, number> = { 1000: 15, 1500: 20, 2000: 25, 3000: 25 };

interface Planned {
  shape: TerrainShape;
  plan: IslandPlan;
}

const cache = new Map<string, Planned>();

function planned(seed: number, size: number): Planned {
  const key = `${seed}/${size}`;
  let p = cache.get(key);
  if (!p) {
    const shape = new TerrainShape(seed, { island: size });
    const plan = planIsland(shape);
    assert(plan !== null, `seed ${seed} size ${size}: a plan`);
    cache.set(key, (p = { shape, plan }));
  }
  return p;
}

function* allPlans(): Generator<Planned & { seed: number; size: number }> {
  for (const size of SIZES) for (const seed of SEEDS) yield { seed, size, ...planned(seed, size) };
  for (const [seed, size] of RUGGED) yield { seed, size, ...planned(seed, size) };
}

function label(seed: number, size: number, site?: Site, b?: number): string {
  return `seed ${seed} size ${size}${site ? ` site ${site.id} (${site.kind} at ${site.x}, ${site.z})` : ''}${b !== undefined ? ` building ${b}` : ''}`;
}

// --- Own geometry -----------------------------------------------------------

function la(r: Rect, x: number, z: number): number {
  return (x - r.x) * r.ax + (z - r.z) * r.az;
}

function lb(r: Rect, x: number, z: number): number {
  return (z - r.z) * r.ax - (x - r.x) * r.az;
}

function inside(r: Rect, x: number, z: number, pad = 0): boolean {
  return Math.abs(la(r, x, z)) <= r.ha + pad && Math.abs(lb(r, x, z)) <= r.hb + pad;
}

function at(r: Rect, a: number, b: number): [number, number] {
  return [r.x + a * r.ax - b * r.az, r.z + a * r.az + b * r.ax];
}

/** The part a ∈ [a0, a1], b ∈ [b0, b1] of a frame. */
function part(r: Rect, a0: number, a1: number, b0: number, b1: number): Rect {
  const [x, z] = at(r, (a0 + a1) / 2, (b0 + b1) / 2);
  return { x, z, ax: r.ax, az: r.az, ha: (a1 - a0) / 2, hb: (b1 - b0) / 2 };
}

function footprint(b: Building): Rect {
  return part(b, -b.ha, b.ha + b.porch, -b.hb, b.hb);
}

function cornersOf(r: Rect): [number, number][] {
  return [at(r, -r.ha, -r.hb), at(r, r.ha, -r.hb), at(r, r.ha, r.hb), at(r, -r.ha, r.hb)];
}

/** Separating-axis overlap test of two rectangles (touching is not overlap). */
function overlap(p: Rect, q: Rect): boolean {
  for (const r of [p, q]) {
    for (const [ux, uz] of [
      [r.ax, r.az],
      [-r.az, r.ax],
    ] as const) {
      const proj = (s: Rect): [number, number] => {
        const v = cornersOf(s).map(([x, z]) => x * ux + z * uz);
        return [Math.min(...v), Math.max(...v)];
      };
      const [p0, p1] = proj(p);
      const [q0, q1] = proj(q);
      if (p1 <= q0 + 1e-9 || q1 <= p0 + 1e-9) return false;
    }
  }
  return true;
}

/** World-aligned points every `step` m inside a rectangle grown by `pad`, plus (unless `lattice`) its corners. */
function samples(r: Rect, step: number, pad = 0, lattice = false): [number, number][] {
  const out: [number, number][] = lattice ? [] : cornersOf({ ...r, ha: r.ha + pad, hb: r.hb + pad });
  const e = Math.abs(r.ax) * (r.ha + pad) + Math.abs(r.az) * (r.hb + pad);
  const f = Math.abs(r.az) * (r.ha + pad) + Math.abs(r.ax) * (r.hb + pad);
  for (let z = Math.ceil((r.z - f) / step) * step; z <= r.z + f; z += step) {
    for (let x = Math.ceil((r.x - e) / step) * step; x <= r.x + e; x += step) if (inside(r, x, z, pad)) out.push([x, z]);
  }
  return out;
}

/** Points every 0.5 m around a rectangle's edge. */
function perimeter(r: Rect): [number, number][] {
  const out: [number, number][] = [];
  const c = cornersOf(r);
  for (let k = 0; k < 4; k++) {
    const [x0, z0] = c[k] ?? [0, 0];
    const [x1, z1] = c[(k + 1) % 4] ?? [0, 0];
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / 0.5));
    for (let i = 0; i < n; i++) out.push([x0 + ((x1 - x0) * i) / n, z0 + ((z1 - z0) * i) / n]);
  }
  return out;
}

/** Distance between two rectangles, from their perimeters (0 if they overlap). */
function distance(p: Rect, q: Rect): number {
  if (overlap(p, q)) return 0;
  let best = Infinity;
  for (const [x, z] of perimeter(p)) for (const [u, v] of perimeter(q)) best = Math.min(best, Math.hypot(x - u, z - v));
  return best;
}

/** A street's surface height at (x, z): its profile along it, plus its tilt across (the square's). */
function streetHeight(s: Street, x: number, z: number): number {
  const t = Math.min(s.heights.length - 1, Math.max(0, (la(s, x, z) + s.ha) / STREET_NODE));
  const k = Math.min(s.heights.length - 2, Math.floor(t));
  const h0 = s.heights[k] ?? 0;
  const b = Math.min(s.hb, Math.max(-s.hb, lb(s, x, z)));
  return h0 + ((s.heights[k + 1] ?? h0) - h0) * (t - k) + s.cross * b;
}

function siteRects(site: Site): Rect[] {
  return [...site.buildings.map(footprint), ...site.streets, ...site.structures];
}

// --- Tests --------------------------------------------------------------------

test('heightAtNode is exactly the height at a 16 m node', () => {
  const shape = new TerrainShape(12345, { island: 2000 });
  const out = new Float32Array(1);
  for (let k = 0; k < 40; k++) {
    const gx = (hash3(9, k, 0, 0) % 120) - 60;
    const gz = (hash3(9, k, 1, 0) % 120) - 60;
    const h = shape.heightAtNode(gx, gz);
    shape.fillHeights(gx * 8, gz * 8, 1, 1, out);
    assert(
      h === shape.heightAt(gx * 16, gz * 16) && Math.fround(h) === out[0],
      `node (${gx}, ${gz}): ${h} vs ${shape.heightAt(gx * 16, gz * 16)} / ${out[0]}`,
    );
  }
});

test('site counts are in the loot table ranges, scaled by island area', () => {
  // The loot table's counts for a 2 km island, and the same scaled by area: ×2.25 for 3 km, ×0.25 for 1 km (at least 1 of each).
  const expected: Record<number, { town: [number, number]; settlements: [number, number]; lone: [number, number] }> = {
    1000: { town: [1, 1], settlements: [1, 1], lone: [3, 5] },
    2000: { town: [1, 1], settlements: [3, 5], lone: [10, 20] },
    3000: { town: [2, 2], settlements: [7, 11], lone: [23, 45] },
  };
  for (const { seed, size, plan } of allPlans()) {
    const e = expected[size];
    assert(e !== undefined, `expected counts for ${size}`);
    const c = siteCounts(size);
    assert(
      c.town.min === e.town[0] &&
        c.settlements.min === e.settlements[0] &&
        c.settlements.max === e.settlements[1] &&
        c.lone.min === e.lone[0] &&
        c.lone.max === e.lone[1],
      `siteCounts(${size}) = ${JSON.stringify(c)}`,
    );
    const n = (kinds: string[]): number => plan.sites.filter((s) => kinds.includes(s.kind)).length;
    const got = { town: n(['town']), settlements: n(['village', 'hamlet']), lone: n(['lone']) };
    for (const k of ['town', 'settlements', 'lone'] as const) {
      assert(got[k] >= e[k][0] && got[k] <= e[k][1], `${label(seed, size)}: ${got[k]} ${k}, expected ${e[k][0]}–${e[k][1]}`);
    }
  }
});

test('towns and villages are 400 m apart; lone buildings 120 m from everything', () => {
  for (const { seed, size, plan } of allPlans()) {
    const settlements = plan.sites.filter((s) => s.kind !== 'lone');
    for (let i = 0; i < settlements.length; i++) {
      for (let j = i + 1; j < settlements.length; j++) {
        const p = settlements[i] as Site;
        const q = settlements[j] as Site;
        const d = Math.hypot(p.x - q.x, p.z - q.z);
        assert(d >= SETTLEMENT_SPACING, `${label(seed, size, p)} and site ${q.id} (${q.kind}): ${d.toFixed(0)} m apart`);
      }
    }
    for (const lone of plan.sites.filter((s) => s.kind === 'lone')) {
      const fp = footprint(lone.buildings[0] as Building);
      for (const other of plan.sites) {
        if (other === lone) continue;
        // Cheap reject first: everything at a site lies within its radius.
        if (Math.hypot(other.x - lone.x, other.z - lone.z) > other.radius + lone.radius + LONE_SPACING + 1) continue;
        for (const r of siteRects(other)) {
          const d = distance(fp, r);
          assert(d >= LONE_SPACING, `${label(seed, size, lone)}: ${d.toFixed(1)} m from site ${other.id} (${other.kind})`);
        }
      }
    }
  }
});

test('no site in alpine, marsh or ocean; tundra has only hamlets and lone buildings', () => {
  const region = new Float64Array(REGION_BIOME_COUNT);
  const full = new Float64Array(BIOME_COUNT);
  for (const { seed, size, plan, shape } of allPlans()) {
    const regions = shape.regions;
    for (const site of plan.sites) {
      const check = (x: number, z: number, what: string): void => {
        const h = shape.heightAt(x, z);
        regions.regionWeightsAt(x, z, region);
        composeBiomeWeights(region, regions.temperature.at(x, z), h, 0, full);
        assert(h > 0 && full[BIOME_OCEAN] === 0, `${label(seed, size, site)}: ${what} at (${x}, ${z}) is in the sea (h ${h.toFixed(2)})`);
        assert(region[BIOME_MARSH] === 0, `${label(seed, size, site)}: ${what} at (${x}, ${z}) is in marsh (${region[BIOME_MARSH]})`);
        assert(full[BIOME_ALPINE] === 0, `${label(seed, size, site)}: ${what} at (${x}, ${z}) is alpine (${full[BIOME_ALPINE]})`);
      };
      site.buildings.forEach((b, i) => {
        for (const [x, z] of samples(footprint(b), 4)) check(x, z, `building ${i}`);
        if (site.kind === 'town' || site.kind === 'village') {
          for (const [x, z] of [[b.x, b.z] as [number, number], ...cornersOf(b)]) {
            regions.regionWeightsAt(x, z, region);
            assert(
              dominantBiome(region, REGION_BIOME_COUNT) !== BIOME_TUNDRA,
              `${label(seed, size, site, i)}: a ${site.kind} building in tundra at (${x}, ${z})`,
            );
          }
        }
      });
      site.streets.forEach((s, i) => {
        for (const [x, z] of samples(s, 8)) check(x, z, `street ${i}`);
      });
      site.structures.forEach((s, i) => {
        for (const [x, z] of samples(s, 4)) check(x, z, `structure ${i}`);
      });
    }
  }
});

test('at least one village or hamlet lies near the coast', () => {
  for (const { seed, size, plan, shape } of allPlans()) {
    const near = plan.sites.some(
      (site) =>
        (site.kind === 'village' || site.kind === 'hamlet') &&
        site.buildings.some((b) => {
          // World-aligned 8 m points within COASTAL m of the building's centre.
          for (let z = Math.ceil((b.z - COASTAL) / 8) * 8; z <= b.z + COASTAL; z += 8) {
            for (let x = Math.ceil((b.x - COASTAL) / 8) * 8; x <= b.x + COASTAL; x += 8) {
              if (Math.hypot(x - b.x, z - b.z) <= COASTAL && shape.heightAt(x, z) < 0) return true;
            }
          }
          return false;
        }),
    );
    assert(near, `${label(seed, size)}: no village or hamlet has a building within ${COASTAL} m of the sea`);
  }
});

test('building counts match each size class', () => {
  for (const [size, min] of Object.entries(TOWN_MINIMUM))
    assert(townMinimum(Number(size)) === min, `townMinimum(${size}) = ${townMinimum(Number(size))}`);
  for (const { seed, size, plan } of allPlans()) {
    for (const site of plan.sites) {
      const [lo, hi] = site.kind === 'town' ? [TOWN_MINIMUM[size] ?? 25, 40] : (SIZE_CLASS[site.kind] ?? [0, 0]);
      assert(
        site.buildings.length >= lo && site.buildings.length <= hi,
        `${label(seed, size, site)}: ${site.buildings.length} buildings, expected ${lo}–${hi}`,
      );
    }
    const town = plan.sites.find((s) => s.kind === 'town');
    assert(town !== undefined, `${label(seed, size)}: a town`);
    for (const t of plan.sites) {
      const kiosks = t.buildings.filter((b) => b.kind === 'gas').length;
      const canopies = t.structures.filter((s) => s.kind === 'canopy').length;
      assert(kiosks === canopies && kiosks <= 1, `${label(seed, size, t)}: ${kiosks} gas kiosks, ${canopies} canopies`);
    }
    const rugged = RUGGED.some(([s, z]) => s === seed && z === size);
    assert(town.plain === rugged, `${label(seed, size, town)}: ${town.plain ? 'the fallback town' : 'the full town'}`);
    if (rugged) {
      if (size === 1000)
        assert(!town.streets.some((s) => s.kind === 'square'), `${label(seed, size, town)}: the fallback without a square`);
      continue;
    }
    for (const kind of ['church', 'store', 'school', 'gas'] as const) {
      assert(
        town.buildings.some((b) => b.kind === kind),
        `${label(seed, size, town)}: the square has a ${kind}`,
      );
    }
    assert(
      town.streets.some((s) => s.kind === 'square') && town.streets.some((s) => s.kind === 'side'),
      `${label(seed, size, town)}: a square and a side street`,
    );
    assert(
      town.structures.some((s) => s.kind === 'waterTower') && town.structures.some((s) => s.kind === 'canopy'),
      `${label(seed, size, town)}: a water tower and a gas canopy`,
    );
  }
});

test('no pad needs more than 3 m of cut or fill', () => {
  // Pads change the terrain's 2 m samples, and the drawn ground is flat between them, so the samples are what can be cut or filled.
  for (const { seed, size, plan, shape } of allPlans()) {
    let worst = 0;
    for (const site of plan.sites) {
      site.buildings.forEach((b, i) => {
        // The pad: footprint and porch, plus a 1 m level apron.
        for (const [x, z] of samples(footprint(b), CELL_SIZE, 1, true)) {
          const d = Math.abs(shape.heightAt(x, z) - b.floor);
          worst = Math.max(worst, d);
          assert(d <= MAX_CUT_FILL, `${label(seed, size, site, i)}: ${d.toFixed(2)} m of cut or fill at (${x}, ${z})`);
        }
      });
      site.streets.forEach((s, i) => {
        for (const [x, z] of samples(s, CELL_SIZE, 0, true)) {
          const d = Math.abs(shape.heightAt(x, z) - streetHeight(s, x, z));
          worst = Math.max(worst, d);
          assert(d <= MAX_CUT_FILL, `${label(seed, size, site)} street ${i} (${s.kind}): ${d.toFixed(2)} m of cut or fill at (${x}, ${z})`);
        }
        for (let k = 0; k + 1 < s.heights.length; k++) {
          const g = Math.abs((s.heights[k + 1] ?? 0) - (s.heights[k] ?? 0)) / STREET_NODE;
          assert(
            g <= MAX_STREET_GRADE + 1e-9 || s.kind === 'square',
            `${label(seed, size, site)} street ${i}: grade ${(g * 100).toFixed(1)}%`,
          );
        }
        // Streets are level across; the square may tilt, but meets the main street at its height along their edge.
        assert(
          s.kind === 'square' ? Math.abs(s.cross) <= 0.1 + 1e-9 : s.cross === 0,
          `${label(seed, size, site)} street ${i}: cross slope ${s.cross}`,
        );
        const main = site.streets.find((m) => m.kind === 'main');
        if (s.kind === 'square' && main) {
          let shared = 0;
          for (const [x, z] of perimeter(s)) {
            if (!inside(main, x, z, 0.01)) continue;
            shared++;
            const d = Math.abs(streetHeight(s, x, z) - streetHeight(main, x, z));
            assert(
              d < 0.02,
              `${label(seed, size, site)}: the square meets the main street ${d.toFixed(3)} m off at (${x.toFixed(1)}, ${z.toFixed(1)})`,
            );
          }
          assert(shared > 10, `${label(seed, size, site)}: the square borders the main street`);
        }
      });
      site.structures.forEach((st, i) => {
        for (const [x, z] of samples(st, CELL_SIZE, 1, true)) {
          const d = Math.abs(shape.heightAt(x, z) - st.base);
          worst = Math.max(worst, d);
          assert(d <= MAX_CUT_FILL, `${label(seed, size, site)} structure ${i} (${st.kind}): ${d.toFixed(2)} m of cut or fill`);
        }
      });
    }
    assert(worst > 0, 'pads were sampled');
  }
});

test('buildings face their street, with a door on the street side and a clear path in', () => {
  for (const { seed, size, plan, shape } of allPlans()) {
    for (const site of plan.sites) {
      const solids = site.structures.flatMap((s) => s.solids);
      site.buildings.forEach((b, i) => {
        const what = label(seed, size, site, i);
        assert(Math.abs(Math.hypot(b.ax, b.az) - 1) < 1e-9, `${what}: unit facing`);
        assert(Math.abs(b.door.offset) + b.door.width / 2 <= b.hb - WALL + 1e-9, `${what}: door within the front wall`);
        assert(b.door.width >= 2 * PLAYER_RADIUS + 0.3, `${what}: door ${b.door.width} m wide`);
        const [dx, dz] = at(b, b.ha, b.door.offset);
        let run: number;
        let rise: number;
        if (site.kind === 'lone') {
          assert(b.street === -1, `${what}: a lone building faces no street`);
          run = b.porch + 4;
          const [yx, yz] = at(b, b.ha + run, b.door.offset);
          rise = Math.abs(b.floor - shape.heightAt(yx, yz));
          run -= b.porch;
        } else {
          const s = site.streets[b.street];
          assert(s !== undefined, `${what}: faces street ${b.street}`);
          // Straight out of the door, the street starts within the setback, and the centre is farther from it than the door.
          let d = 0;
          while (d < 20 && !inside(s, dx + b.ax * d, dz + b.az * d)) d += 0.05;
          assert(d < 20, `${what}: the street isn't straight out of the door`);
          const [cx, cz] = [b.x, b.z];
          let dc = 0;
          while (dc < 60 && !inside(s, cx + b.ax * dc, cz + b.az * dc)) dc += 0.05;
          assert(dc > d, `${what}: the door is on the street side`);
          run = d;
          rise = Math.abs(b.floor - streetHeight(s, dx + b.ax * d, dz + b.az * d));
          run -= b.porch;
        }
        // The yard up to the porch is walkable (walking allows 45°).
        assert(rise <= Math.max(0.3, 0.5 * run) + 0.011, `${what}: yard rises ${rise.toFixed(2)} m over ${run.toFixed(1)} m`);
        // A player-wide strip from the door to the street (or across the yard) is clear of other buildings and of solid parts.
        const path = part(
          b,
          b.ha,
          b.ha + b.porch + Math.max(run, 0) + 0.2,
          b.door.offset - b.door.width / 2 - PLAYER_RADIUS,
          b.door.offset + b.door.width / 2 + PLAYER_RADIUS,
        );
        site.buildings.forEach((o, j) => {
          if (j !== i) assert(!overlap(path, footprint(o)), `${what}: path to the door blocked by building ${j}`);
        });
        for (const p of solids) assert(!overlap(path, p), `${what}: path to the door blocked by a ${p.kind}`);
      });
    }
  }
});

test('footprints overlap neither each other nor the streets', () => {
  for (const { seed, size, plan } of allPlans()) {
    for (const site of plan.sites) {
      const fps = site.buildings.map(footprint);
      for (let i = 0; i < fps.length; i++) {
        const p = fps[i] as Rect;
        for (let j = i + 1; j < fps.length; j++)
          assert(!overlap(p, fps[j] as Rect), `${label(seed, size, site, i)} overlaps building ${j}`);
        site.streets.forEach((s, k) => assert(!overlap(p, s), `${label(seed, size, site, i)} overlaps street ${k} (${s.kind})`));
        site.structures.forEach((s, k) => assert(!overlap(p, s), `${label(seed, size, site, i)} overlaps structure ${k} (${s.kind})`));
      }
      site.structures.forEach((st, k) => {
        site.streets.forEach((s, m) => assert(!overlap(st, s), `${label(seed, size, site)}: structure ${k} overlaps street ${m}`));
      });
    }
    // Sites never overlap each other.
    for (let i = 0; i < plan.sites.length; i++) {
      for (let j = i + 1; j < plan.sites.length; j++) {
        const p = plan.sites[i] as Site;
        const q = plan.sites[j] as Site;
        assert(
          Math.hypot(p.x - q.x, p.z - q.z) > p.radius + q.radius || siteRects(p).every((r) => siteRects(q).every((s) => !overlap(r, s))),
          `${label(seed, size, p)} overlaps site ${q.id}`,
        );
      }
    }
  }
});

/** Flood fill of a building's floor from the door, at 0.1 m: the cells a player's centre can stand on. */
function reachable(b: Building): (a: number, bb: number, range: number) => boolean {
  const C = 0.1;
  const a0 = -b.ha + WALL;
  const b0 = -b.hb + WALL;
  const na = Math.floor((2 * b.ha - 2 * WALL) / C);
  const nb = Math.floor((2 * b.hb - 2 * WALL) / C);
  const free = new Uint8Array(na * nb);
  const R = PLAYER_RADIUS;
  for (let i = 0; i < na; i++) {
    for (let j = 0; j < nb; j++) {
      const a = a0 + (i + 0.5) * C;
      const bb = b0 + (j + 0.5) * C;
      if (a - a0 < R || -a0 - a < R || bb - b0 < R || -b0 - bb < R) continue;
      free[i * nb + j] = b.furniture.every((f) => Math.hypot(Math.max(f.a0 - a, a - f.a1, 0), Math.max(f.b0 - bb, bb - f.b1, 0)) >= R)
        ? 1
        : 0;
    }
  }
  const seen = new Uint8Array(na * nb);
  // The doorway: the player walks in through the opening, so start at the cells just inside it.
  const queue: number[] = [];
  for (let j = 0; j < nb; j++) {
    const bb = b0 + (j + 0.5) * C;
    const i = na - 1 - Math.ceil(R / C);
    if (Math.abs(bb - b.door.offset) <= b.door.width / 2 - R && free[i * nb + j]) {
      seen[i * nb + j] = 1;
      queue.push(i * nb + j);
    }
  }
  for (let q = 0; q < queue.length; q++) {
    const c = queue[q] ?? 0;
    const i = Math.floor(c / nb);
    const j = c % nb;
    for (const [di, dj] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ] as const) {
      const ii = i + di;
      const jj = j + dj;
      if (ii < 0 || jj < 0 || ii >= na || jj >= nb) continue;
      const d = ii * nb + jj;
      if (free[d] && !seen[d]) {
        seen[d] = 1;
        queue.push(d);
      }
    }
  }
  return (a, bb, range) => {
    for (let i = Math.max(0, Math.floor((a - range - a0) / C)); i <= Math.min(na - 1, Math.floor((a + range - a0) / C)); i++) {
      for (let j = Math.max(0, Math.floor((bb - range - b0) / C)); j <= Math.min(nb - 1, Math.floor((bb + range - b0) / C)); j++) {
        if (seen[i * nb + j] && Math.hypot(a0 + (i + 0.5) * C - a, b0 + (j + 0.5) * C - bb) <= range) return true;
      }
    }
    return false;
  };
}

test('every building has loot spots inside its walls on the ground floor, clear of furniture, tiers by site kind', () => {
  let spots = 0;
  for (const { seed, size, plan } of allPlans()) {
    for (const site of plan.sites) {
      site.buildings.forEach((b, i) => {
        const what = label(seed, size, site, i);
        assert(b.loot.length >= 1, `${what} (${b.kind}): no loot spot`);
        const ia = b.ha - WALL;
        const ib = b.hb - WALL;
        b.furniture.forEach((f, k) => {
          assert(
            f.a0 >= -ia - 1e-9 && f.a1 <= ia + 1e-9 && f.b0 >= -ib - 1e-9 && f.b1 <= ib + 1e-9,
            `${what}: furniture ${k} outside the walls`,
          );
          for (let m = k + 1; m < b.furniture.length; m++) {
            const g = b.furniture[m];
            if (g)
              assert(
                !(f.a0 < g.a1 - 1e-9 && g.a0 < f.a1 - 1e-9 && f.b0 < g.b1 - 1e-9 && g.b0 < f.b1 - 1e-9),
                `${what}: furniture ${k} and ${m} overlap`,
              );
          }
        });
        // Reachability is flood-filled for the 2 km plans only, to keep the test quick.
        const reach = size <= 2000 ? reachable(b) : null;
        for (const s of b.loot) {
          spots++;
          const a = la(b, s.x, s.z);
          const bb = lb(b, s.x, s.z);
          assert(Math.abs(a - s.a) < 1e-6 && Math.abs(bb - s.b) < 1e-6, `${what}: spot's local position matches its world position`);
          assert(Math.abs(a) <= ia && Math.abs(bb) <= ib, `${what}: spot (${a.toFixed(2)}, ${bb.toFixed(2)}) outside the walls`);
          assert(s.loot === site.kind, `${what}: spot rolls from ${s.loot}, not ${site.kind}`);
          if (s.on < 0) {
            assert(s.y === b.floor, `${what}: floor spot at y ${s.y}, floor ${b.floor}`);
            for (const f of b.furniture) {
              const d = Math.hypot(Math.max(f.a0 - a, a - f.a1, 0), Math.max(f.b0 - bb, bb - f.b1, 0));
              assert(d >= 0.4, `${what}: floor spot ${d.toFixed(2)} m from a ${f.kind}`);
            }
            if (reach) assert(reach(a, bb, 0.3), `${what}: floor spot (${a.toFixed(2)}, ${bb.toFixed(2)}) can't be reached from the door`);
          } else {
            const f = b.furniture[s.on];
            assert(f !== undefined && f.surface, `${what}: spot on furniture ${s.on}, which has no surface`);
            assert(
              a >= f.a0 && a <= f.a1 && bb >= f.b0 && bb <= f.b1 && Math.abs(s.y - (b.floor + f.height)) < 1e-9,
              `${what}: spot not on top of its ${f.kind}`,
            );
            if (reach) assert(reach(a, bb, 1.1), `${what}: loot on a ${f.kind} out of reach`);
          }
          // Ground floor: below the first storey's ceiling.
          assert(s.y >= b.floor && s.y < b.floor + b.storeyHeight, `${what}: spot above the ground floor`);
        }
      });
    }
  }
  // Tier odds per site kind: every kind can roll the top tier, the town best of all.
  const top = LOOT_TIERS.length - 1;
  for (const [kind, p] of Object.entries(LOOT)) {
    const sum = p.odds.reduce((s, o) => s + o, 0);
    assert(Math.abs(sum - 1) < 1e-9 && p.odds.length === LOOT_TIERS.length, `${kind}: odds sum to ${sum}`);
    assert((p.odds[top] ?? 0) > 0 && p.spawnChance > 0 && p.spawnChance <= 1, `${kind}: top tier possible`);
  }
  assert(
    LOOT.town.odds[top] > LOOT.village.odds[top] && LOOT.village.odds[top] > LOOT.lone.odds[top],
    'top-tier odds: town > village > lone',
  );
  assert(LOOT.village.odds[top] === LOOT.hamlet.odds[top], 'villages and hamlets share odds');
  assert(spots > 1000, `${spots} loot spots`);
});

function planInWorker(seed: number, size: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./townsWorker.ts', import.meta.url), { workerData: { seed, size } });
    w.once('message', (m: unknown) => {
      resolve(String(m));
      void w.terminate();
    });
    w.once('error', reject);
  });
}

test('plans are the same in any evaluation order and in a worker, and differ between seeds', async () => {
  for (const seed of SEEDS) {
    const reference = JSON.stringify(planned(seed, 2000).plan);
    // A fresh terrain whose caches were first filled in a scrambled order.
    const shape = new TerrainShape(seed, { island: 2000 });
    const w = new Float64Array(REGION_BIOME_COUNT);
    for (let k = 0; k < 3000; k++) {
      const x = (toUnit(hash3(5, k, 0, seed)) - 0.5) * 2400;
      const z = (toUnit(hash3(5, k, 1, seed)) - 0.5) * 2400;
      shape.heightAt(x, z);
      shape.regions.regionWeightsAt(z, x, w);
    }
    assert(JSON.stringify(planIsland(shape)) === reference, `seed ${seed}: plan changes with evaluation order`);
  }
  const fromWorker = await planInWorker(SEEDS[0] ?? 0, 2000);
  assert(fromWorker === JSON.stringify(planned(SEEDS[0] ?? 0, 2000).plan), 'plan computed in a worker thread differs');
  const texts = SEEDS.map((s) => JSON.stringify(planned(s, 2000).plan.sites));
  assert(new Set(texts).size === texts.length, 'different seeds give different plans');
  assert(planIsland(new TerrainShape(1, { island: 0 })) === null, 'the infinite world has no island plan');
});
