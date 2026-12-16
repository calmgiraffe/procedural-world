/**
 * How worn a building is (stage D4): a level per building and, from it,
 * which windows are missing or boarded and where the roof has holes. Every
 * answer is a pure function of the building (its seeded `variant`), so the
 * drawn mesh (towns/buildingMesh.ts) and the collision (world/collision.ts)
 * agree without storing anything new in the plan.
 *
 * A missing window has no glass: on the ground floor its collision keeps
 * only the sill (as a broken window does). A boarded one still blocks.
 *
 * Pure module (no three).
 */
import { hash2, toUnit } from '../core/rng.ts';
import type { Building } from './buildings.ts';

/** 0 kept up, 1 worn, 2 damaged, 3 ruined. */
export type DecayLevel = 0 | 1 | 2 | 3;

export const DECAY = {
  /** Share of buildings at each level (cumulative bounds of a uniform roll). */
  levels: [0.3, 0.65, 0.88] as const,
  /** Chance per window, by level: missing, boarded. */
  missing: [0, 0.12, 0.3, 0.55] as const,
  boarded: [0, 0.05, 0.14, 0.22] as const,
  /** Roof holes per sloped roof face, by level (big enough to drop through). */
  holes: [0, 1, 1, 1] as const,
} as const;

const SALT_LEVEL = 0x6c1d;
const SALT_WINDOW = 0x2f83;
const SALT_ROOF = 0x41b7;

export function decayLevel(b: Building): DecayLevel {
  const r = toUnit(hash2(b.variant | 0, SALT_LEVEL, 0));
  const [l1, l2, l3] = DECAY.levels;
  return r < l1 ? 0 : r < l2 ? 1 : r < l3 ? 2 : 3;
}

export const WINDOW_INTACT = 0;
export const WINDOW_MISSING = 1;
export const WINDOW_BOARDED = 2;
export type WindowState = typeof WINDOW_INTACT | typeof WINDOW_MISSING | typeof WINDOW_BOARDED;

/** State of window `w` (its id, see world/openings.ts) of building `b`. */
export function windowState(b: Building, w: number): WindowState {
  const level = decayLevel(b);
  if (level === 0 || w < 0) return WINDOW_INTACT;
  const r = toUnit(hash2(b.variant | 0, SALT_WINDOW, w));
  if (r < DECAY.missing[level]) return WINDOW_MISSING;
  if (r < DECAY.missing[level] + DECAY.boarded[level]) return WINDOW_BOARDED;
  return WINDOW_INTACT;
}

/** A hole in a sloped roof face: p along the ridge and t up the slope, both as fractions 0..1. */
export interface RoofHole {
  p0: number;
  p1: number;
  t0: number;
  t1: number;
}

/**
 * Holes in roof face `face` (0 or 1, the two long slopes), big enough for a
 * player to drop through into the room below. Only one-storey buildings get
 * them (above a second storey there is no room to fall into); ruined roofs
 * get bigger ones.
 */
export function roofHoles(b: Building, face: number): RoofHole[] {
  const level = decayLevel(b);
  const n = b.storeys === 1 ? DECAY.holes[level] : 0;
  const out: RoofHole[] = [];
  for (let k = 0; k < n; k++) {
    const h = (salt: number): number => toUnit(hash2(b.variant | 0, SALT_ROOF + face * 16 + k, salt));
    const width = level === 3 ? 0.32 + 0.16 * h(1) : level === 2 ? 0.22 + 0.12 * h(1) : 0.16 + 0.08 * h(1);
    const height = level === 3 ? 0.55 + 0.2 * h(2) : level === 2 ? 0.42 + 0.2 * h(2) : 0.35 + 0.15 * h(2);
    const p0 = 0.06 + (0.88 - width) * h(3);
    const t0 = 0.1 + (0.85 - height) * h(4);
    out.push({ p0, p1: p0 + width, t0, t1: t0 + height });
  }
  return out;
}
