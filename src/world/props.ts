/**
 * Props in and around the island's sites (stage D4): parked and abandoned
 * cars along the streets, utility poles with wires along main streets,
 * fences around house yards, and rubble heaps beside ruined buildings.
 * Placed once per site after the roads, from a seed derived from the site's
 * position, so they are a pure function of the plan.
 *
 * Heights: cars, poles and rubble stand on surfaces the plan knows exactly
 * (street surfaces, a building's apron), so `base` is their ground. Fences
 * cross the yard's sloping skirt, so their `base` is NaN: the mesh samples
 * the chunk's ground, and walking collision measures them from the ground
 * under the player.
 *
 * Geometry is merged into each chunk's town mesh (towns/buildingMesh.ts),
 * as stage G's prop system plans.
 *
 * Pure module (no three).
 */
import { hash3, Rng } from '../core/rng.ts';
import { decayLevel } from './decay.ts';
import { grow, type Rect, rectsOverlap, subRect, worldX, worldZ } from './geometry.ts';
import type { Road } from './roads.ts';
import { buildingFootprint, doorPath, type Site, type Street, streetSurfaceAt } from './towns.ts';

export type PropKind = 'car' | 'pole' | 'fence' | 'rubble';

export interface Prop extends Rect {
  kind: PropKind;
  /** Ground under the prop's centre, m; NaN for fences (see the module comment). */
  base: number;
  /** Top above the ground, m (what blocks walking). */
  height: number;
  /** Ground rise per m along a and along b (cars on sloping streets). */
  tiltA: number;
  tiltB: number;
  /** Seeded bits for its look. */
  seed: number;
  /**
   * Cars: how rusted (0..1). Fences: lean from upright, m of lean per m of
   * height, signed (0: upright). Rubble: the wall colour's building index.
   */
  wear: number;
  /** Fences: 0 pickets, 1 post and rail. Poles: index of the next pole the wires run to (−1: none). */
  style: number;
}

export const PROPS = {
  car: { ha: 2.2, hb: 0.9, height: 1.5, spacing: [9, 22] as const, chance: 0.5, endClear: 12 },
  pole: { size: 0.13, height: 8.5, spacing: 30 },
  fence: { height: 1.0, chance: 0.55, out: 1.5, side: 1.2, segment: 6, gate: 0.7 },
  rubble: { count: [2, 4] as const },
} as const;

const SALT = 0x7a3b;

/** Everything props keep out of in a site. */
interface Keepout {
  footprints: Rect[];
  paths: Rect[];
  structures: Rect[];
  streets: Street[];
  roads: Road[];
  props: Prop[];
}

function segDistance(px: number, pz: number, x0: number, z0: number, x1: number, z1: number): number {
  const dx = x1 - x0;
  const dz = z1 - z0;
  const l2 = dx * dx + dz * dz;
  let t = l2 > 0 ? ((px - x0) * dx + (pz - z0) * dz) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (x0 + t * dx), pz - (z0 + t * dz));
}

function nearRoad(r: Rect, roads: readonly Road[], clear: number): boolean {
  const reach = Math.hypot(r.ha, r.hb) + clear;
  for (const road of roads) {
    const p = road.points;
    for (let k = 0; k + 3 < p.length; k += 2) {
      if (segDistance(r.x, r.z, p[k] ?? 0, p[k + 1] ?? 0, p[k + 2] ?? 0, p[k + 3] ?? 0) < reach + road.width / 2) return true;
    }
  }
  return false;
}

/** Roads that come near the site (the rest are skipped in every check). */
function roadsNear(site: Site, roads: readonly Road[]): Road[] {
  return roads.filter((road) => {
    const p = road.points;
    for (let k = 0; k + 1 < p.length; k += 2) {
      if (Math.hypot((p[k] ?? 0) - site.x, (p[k + 1] ?? 0) - site.z) < site.radius + 40) return true;
    }
    return false;
  });
}

/**
 * True if r comes too close to anything kept clear. `streets`: keep off every
 * street (else only off the ones other than `own`); `skip`: the index of the
 * building whose own footprint and door path don't count.
 */
function clashes(r: Rect, K: Keepout, opts: { streets: boolean; own?: Street; gap: number; skip?: number }): boolean {
  if (K.footprints.some((f, i) => i !== opts.skip && rectsOverlap(r, f, opts.gap))) return true;
  if (K.paths.some((p, i) => i !== opts.skip && rectsOverlap(r, p, opts.gap))) return true;
  if (K.structures.some((s) => rectsOverlap(r, s, opts.gap + 0.5))) return true;
  if (K.props.some((p) => rectsOverlap(r, p, 0.3))) return true;
  for (const s of K.streets) {
    if (s !== opts.own && rectsOverlap(r, s, opts.streets ? 0.3 : 1)) return true;
  }
  return nearRoad(r, K.roads, opts.streets ? 0.5 : 1.5);
}

/** A unit direction turned from (ax, az) by about t radians (sqrt only, for determinism). */
function turned(ax: number, az: number, t: number): [number, number] {
  const l = Math.sqrt(1 + t * t);
  return [(ax - t * az) / l, (az + t * ax) / l];
}

function cars(site: Site, K: Keepout, rng: Rng, decay: number): void {
  const C = PROPS.car;
  for (const s of site.streets) {
    if (s.kind !== 'main' && s.kind !== 'side') continue;
    if (s.hb < 2.8) continue;
    for (const side of [-1, 1]) {
      let a = -s.ha + C.endClear + rng.range(0, C.spacing[0]);
      while (a < s.ha - C.endClear) {
        if (rng.next() < C.chance) {
          // Parked along the edge; abandoned ones askew.
          const askew = rng.next() < 0.25 ? rng.range(-0.45, 0.45) : rng.range(-0.06, 0.06);
          const flip = rng.next() < 0.5 ? 1 : -1;
          const b = side * (s.hb - C.hb - 0.25 - Math.abs(askew) * 1.6);
          const [ax, az] = turned(s.ax * flip, s.az * flip, askew);
          const r: Rect = { x: worldX(s, a, b), z: worldZ(s, a, b), ax, az, ha: C.ha, hb: C.hb };
          if (!clashes(r, K, { streets: false, own: s, gap: 0.6 })) {
            const at = (pa: number, pb: number): number => streetSurfaceAt(s, worldX(r, pa, pb), worldZ(r, pa, pb));
            const base = at(0, 0);
            K.props.push({
              ...r,
              kind: 'car',
              base,
              height: C.height,
              tiltA: (at(1.5, 0) - at(-1.5, 0)) / 3,
              tiltB: (at(0, 0.8) - at(0, -0.8)) / 1.6,
              seed: rng.nextU32(),
              wear: Math.min(1, 0.35 + decay * 0.2 + rng.range(0, 0.4)),
              style: 0,
            });
          }
        }
        a += rng.range(C.spacing[0], C.spacing[1]);
      }
    }
  }
}

function poles(site: Site, K: Keepout, rng: Rng): void {
  const P = PROPS.pole;
  for (const s of site.streets) {
    if (s.kind !== 'main') continue;
    const side = rng.next() < 0.5 ? -1 : 1;
    const b = side * (s.hb - 0.35);
    let last = -1;
    for (let a = -s.ha + 6; a <= s.ha - 6; a += P.spacing) {
      const r: Rect = { x: worldX(s, a, b), z: worldZ(s, a, b), ax: s.ax, az: s.az, ha: P.size, hb: P.size };
      if (clashes(r, K, { streets: false, own: s, gap: 0.8 })) {
        last = -1;
        continue;
      }
      const i = K.props.length;
      K.props.push({ ...r, kind: 'pole', base: streetSurfaceAt(s, r.x, r.z), height: P.height, tiltA: 0, tiltB: 0, seed: rng.nextU32(), wear: 0, style: -1 });
      const prev = K.props[last];
      if (prev) prev.style = i;
      last = i;
    }
  }
}

function fences(site: Site, K: Keepout, rng: Rng): void {
  const F = PROPS.fence;
  site.buildings.forEach((b, bi) => {
    const yard = b.kind === 'house' || b.kind === 'cottage' || b.kind === 'farmhouse';
    if (!yard || rng.next() >= F.chance) return;
    const level = decayLevel(b);
    const style = b.kind === 'farmhouse' || rng.next() < 0.25 ? 1 : 0;
    const front = b.ha + b.porch + F.out;
    const back = -b.ha * 0.2;
    const w = b.hb + F.side;
    const g0 = b.door.offset - b.door.width / 2 - F.gate;
    const g1 = b.door.offset + b.door.width / 2 + F.gate;
    // Runs in the building's frame: [a0, b0, a1, b1].
    const runs: [number, number, number, number][] = [
      [front, -w, front, g0],
      [front, g1, front, w],
      [front, -w, back, -w],
      [front, w, back, w],
    ];
    for (const [a0, b0, a1, b1] of runs) {
      const len = Math.hypot(a1 - a0, b1 - b0);
      if (len < 0.8) continue;
      const n = Math.max(1, Math.ceil(len / F.segment));
      for (let k = 0; k < n; k++) {
        const t0 = k / n;
        const t1 = (k + 1) / n;
        const pa0 = a0 + (a1 - a0) * t0;
        const pb0 = b0 + (b1 - b0) * t0;
        const pa1 = a0 + (a1 - a0) * t1;
        const pb1 = b0 + (b1 - b0) * t1;
        // A segment: axis a along the fence.
        const da = pa1 - pa0;
        const db = pb1 - pb0;
        const l = Math.hypot(da, db);
        const ax = (da * b.ax - db * b.az) / l;
        const az = (da * b.az + db * b.ax) / l;
        const cx = worldX(b, (pa0 + pa1) / 2, (pb0 + pb1) / 2);
        const cz = worldZ(b, (pa0 + pa1) / 2, (pb0 + pb1) / 2);
        const r: Rect = { x: cx, z: cz, ax, az, ha: l / 2, hb: 0.06 };
        // Close beside its own house and door path; clear of everything else.
        if (rectsOverlap(r, buildingFootprint(b), 0.3) || rectsOverlap(r, doorPath(b, 8), 0.05)) continue;
        if (clashes(r, K, { streets: true, gap: 0.5, skip: bi })) continue;
        // Worn fences lean; ruined ones lose whole segments.
        if (level === 3 && rng.next() < 0.35) continue;
        const lean = level >= 2 && rng.next() < 0.5 ? (rng.next() < 0.5 ? -1 : 1) * rng.range(0.12, 0.4) : 0;
        K.props.push({ ...r, kind: 'fence', base: Number.NaN, height: F.height, tiltA: 0, tiltB: 0, seed: rng.nextU32(), wear: lean, style });
      }
    }
  });
}

function rubble(site: Site, K: Keepout, rng: Rng): void {
  site.buildings.forEach((b, bi) => {
    if (decayLevel(b) !== 3) return;
    const n = PROPS.rubble.count[0] + rng.int(PROPS.rubble.count[1] - PROPS.rubble.count[0] + 1);
    for (let k = 0; k < n; k++) {
      // Against a side or the back wall, inside the level apron.
      const face = 1 + rng.int(3);
      const len = rng.range(0.9, 1.6);
      const depth = rng.range(0.35, 0.5);
      let r: Rect;
      if (face === 1) {
        const c = rng.range(-b.hb + len, b.hb - len);
        r = subRect(b, -b.ha - depth * 2, -b.ha, c - len, c + len);
      } else {
        const s = face === 2 ? 1 : -1;
        const c = rng.range(-b.ha + len, b.ha - len);
        r = s > 0 ? subRect(b, c - len, c + len, b.hb, b.hb + depth * 2) : subRect(b, c - len, c + len, -b.hb - depth * 2, -b.hb);
      }
      if (clashes(r, K, { streets: true, gap: 0.5, skip: bi })) continue;
      K.props.push({ ...r, kind: 'rubble', base: b.floor, height: rng.range(0.5, 0.85), tiltA: 0, tiltB: 0, seed: rng.nextU32(), wear: bi, style: 0 });
    }
  });
}

/** The props of one site, given the plan's roads. */
export function placeProps(site: Site, roads: readonly Road[]): Prop[] {
  const rng = new Rng(hash3(SALT, Math.round(site.x), Math.round(site.z), site.id));
  const K: Keepout = {
    footprints: site.buildings.map((b) => buildingFootprint(b)),
    paths: site.buildings.map((b) => doorPath(b, 3)),
    structures: site.structures.map((s) => grow(s, 0)),
    streets: site.streets,
    roads: roadsNear(site, roads),
    props: [],
  };
  // Average decay of the site's buildings: rustier cars where the houses are worse.
  const decay = site.buildings.length > 0 ? site.buildings.reduce((t, b) => t + decayLevel(b), 0) / site.buildings.length : 0;
  rubble(site, K, rng);
  poles(site, K, rng);
  cars(site, K, rng, decay);
  fences(site, K, rng);
  return K.props;
}
