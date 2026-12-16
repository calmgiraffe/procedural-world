/**
 * Spots on the island's roads for the debug API (screenshots, walktest).
 * Pure module (no three).
 */
import { CHUNK_SIZE } from '../config.ts';
import type { IslandPlan } from './islandPlan.ts';
import type { Road, RoadKind } from './roads.ts';

/**
 * Where to look:
 *  - 'mid': the middle of the longest road (or track);
 *  - 'town': on a road 35 m out from a town's main street, looking towards the town;
 *  - 'yard': on a track 25 m before the yard it ends in, looking towards the yard;
 *  - 'straight': the start of a 60 m stretch that stays within 1 m of a
 *    straight line and crosses a chunk border at least 15 m from either end,
 *    looking along it.
 */
export type RoadSpotKind = 'mid' | 'town' | 'yard' | 'straight';

export interface RoadSpot {
  x: number;
  z: number;
  /** Degrees; 0 looks towards −Z (as CameraPose). */
  yaw: number;
}

function cumulative(r: Road): number[] {
  const out = [0];
  for (let k = 1; k < r.points.length / 2; k++) {
    const dx = (r.points[2 * k] ?? 0) - (r.points[2 * k - 2] ?? 0);
    const dz = (r.points[2 * k + 1] ?? 0) - (r.points[2 * k - 1] ?? 0);
    out.push((out[k - 1] ?? 0) + Math.sqrt(dx * dx + dz * dz));
  }
  return out;
}

/** Position and unit direction `s` m along a road. */
function at(r: Road, cum: readonly number[], s: number): [number, number, number, number] {
  const n = cum.length;
  let k = 0;
  while (k < n - 2 && (cum[k + 1] ?? 0) < s) k++;
  const ax = r.points[2 * k] ?? 0;
  const az = r.points[2 * k + 1] ?? 0;
  const bx = r.points[2 * k + 2] ?? ax;
  const bz = r.points[2 * k + 3] ?? az;
  const L = (cum[k + 1] ?? 0) - (cum[k] ?? 0) || 1;
  const t = Math.max(0, Math.min(1, (s - (cum[k] ?? 0)) / L));
  return [ax + t * (bx - ax), az + t * (bz - az), (bx - ax) / L, (bz - az) / L];
}

function spot(x: number, z: number, dx: number, dz: number): RoadSpot {
  return { x, z, yaw: (Math.atan2(-dx, -dz) * 180) / Math.PI };
}

export function findRoadSpot(plan: IslandPlan, kind: RoadKind, where: RoadSpotKind): RoadSpot | null {
  const roads = plan.roads.filter((r) => r.kind === kind && r.points.length >= 4);
  if (where === 'mid') {
    let best: Road | null = null;
    let bestLen = 0;
    for (const r of roads) {
      const len = cumulative(r).at(-1) ?? 0;
      if (len > bestLen) [best, bestLen] = [r, len];
    }
    if (!best) return null;
    const [x, z, dx, dz] = at(best, cumulative(best), bestLen / 2);
    return spot(x, z, dx, dz);
  }
  if (where === 'town' || where === 'yard') {
    for (const r of roads) {
      const cum = cumulative(r);
      const len = cum.at(-1) ?? 0;
      const back = where === 'town' ? 35 : 25;
      if (len < back + 5) continue;
      for (const [end, s] of [
        [r.from, back],
        [r.to, len - back],
      ] as const) {
        const ok = where === 'town' ? end.kind === 'end' && plan.sites[end.site]?.kind === 'town' : end.kind === 'yard';
        if (!ok) continue;
        const [x, z, dx, dz] = at(r, cum, s);
        // Look towards the end.
        return end === r.from ? spot(x, z, -dx, -dz) : spot(x, z, dx, dz);
      }
    }
    return null;
  }
  // 'straight'
  const span = 60;
  for (const r of roads) {
    const cum = cumulative(r);
    const len = cum.at(-1) ?? 0;
    for (let s0 = 10; s0 + span <= len - 10; s0 += 2) {
      const [x0, z0] = at(r, cum, s0);
      const [x1, z1] = at(r, cum, s0 + span);
      const cx = x1 - x0;
      const cz = z1 - z0;
      const cl = Math.sqrt(cx * cx + cz * cz);
      let straight = true;
      for (let s = s0; s <= s0 + span && straight; s += 2) {
        const [x, z] = at(r, cum, s);
        if (Math.abs((cx * (z - z0) - cz * (x - x0)) / cl) > 1) straight = false;
      }
      if (!straight) continue;
      // A chunk border crossed between 15 m and 45 m along.
      const [ax, az] = at(r, cum, s0 + 15);
      const [bx, bz] = at(r, cum, s0 + 45);
      const crosses = Math.floor(ax / CHUNK_SIZE) !== Math.floor(bx / CHUNK_SIZE) || Math.floor(az / CHUNK_SIZE) !== Math.floor(bz / CHUNK_SIZE);
      if (crosses) return spot(x0, z0, cx / cl, cz / cl);
    }
  }
  return null;
}
