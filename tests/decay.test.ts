/**
 * D4: decay and props, on the 2 km island (seed 12345). Kept to one test.
 */
import { BOX_STRIDE, boxDistance, SiteColliders, windowKey } from '../src/world/collision.ts';
import { decayLevel, WINDOW_MISSING, windowState } from '../src/world/decay.ts';
import { pointRectDistance, type Rect, rectsOverlap } from '../src/world/geometry.ts';
import { windowsOf } from '../src/world/openings.ts';
import { buildingFootprint, doorPath } from '../src/world/towns.ts';
import { assert, test } from './harness.ts';
import { planned } from './plans.ts';

test('D4: every decay level occurs; missing windows start broken; props keep off buildings, door paths and each other', () => {
  const { plan } = planned(12345, 2000);
  const levels = [0, 0, 0, 0];
  for (const s of plan.sites) for (const b of s.buildings) levels[decayLevel(b)] = (levels[decayLevel(b)] ?? 0) + 1;
  assert(levels.every((n) => n > 0), `buildings per decay level: ${levels.join(', ')}`);

  // Missing ground-floor windows exist as window boxes (SiteColliders starts them broken, cut to the sill).
  const colliders = new SiteColliders(plan.sites);
  const raw: number[] = [];
  let missing = 0;
  for (const s of plan.sites) {
    s.buildings.forEach((b, bi) => {
      for (const w of windowsOf(b)) {
        if (!w.ground || windowState(b, w.window) !== WINDOW_MISSING) continue;
        missing++;
        assert(colliders.setBroken(windowKey(s.id, bi, w.window), true), 'a missing window has a box');
      }
    });
  }
  assert(missing > 0, 'some ground-floor windows are missing');

  let counts = { car: 0, pole: 0, fence: 0, rubble: 0 };
  for (const s of plan.sites) {
    const props = s.props;
    props.forEach((p, i) => {
      counts = { ...counts, [p.kind]: counts[p.kind] + 1 };
      const name = `site ${s.id} ${p.kind} ${i}`;
      s.buildings.forEach((b, bi) => {
        // Rubble leans on its own building's wall; nothing else touches a footprint.
        if (!(p.kind === 'rubble' && p.wear === bi)) assert(!rectsOverlap(p, buildingFootprint(b), 0.2), `${name} is clear of building ${bi}`);
        assert(!rectsOverlap(p, doorPath(b, 3), 0), `${name} is clear of the door path of building ${bi}`);
      });
      for (const st of s.structures) assert(!rectsOverlap(p, st, 0.2), `${name} is clear of a structure`);
      for (let j = i + 1; j < props.length; j++) {
        const q = props[j];
        if (q) assert(!rectsOverlap(p, q, 0), `${name} is clear of ${q.kind} ${j}`);
      }
      if (p.kind === 'fence') for (const st of s.streets) assert(!rectsOverlap(p, st, 0), `${name} is off the streets`);
      if (p.kind === 'pole' && p.style >= 0) assert(props[p.style]?.kind === 'pole', `${name} wires run to a pole`);
      if (p.kind === 'car' || p.kind === 'pole') assert(Number.isFinite(p.base), `${name} has a base`);
    });
  }
  assert(counts.car > 10 && counts.pole > 5 && counts.fence > 10 && counts.rubble > 0, `props: ${JSON.stringify(counts)}`);
  console.log(`        decay levels ${levels.join('/')}; ${missing} missing ground-floor windows; props ${JSON.stringify(counts)}`);

  // Props block walking: a car's centre is inside a box; fences stand on the ground given.
  const car = plan.sites.flatMap((s) => s.props).find((p) => p.kind === 'car');
  const fence = plan.sites.flatMap((s) => s.props).find((p) => p.kind === 'fence');
  assert(car !== undefined && fence !== undefined, 'a car and a fence');
  const inside = (x: number, z: number, ground?: (x: number, z: number) => number): { y0: number; y1: number } | null => {
    const n = colliders.query(x, z, 0.5, raw, ground);
    for (let i = 0; i < n; i++) {
      const k = i * BOX_STRIDE;
      const r: Rect = { x: raw[k] ?? 0, z: raw[k + 1] ?? 0, ax: raw[k + 2] ?? 1, az: raw[k + 3] ?? 0, ha: raw[k + 4] ?? 0, hb: raw[k + 5] ?? 0 };
      if (boxDistance(x, z, r) < 0 && pointRectDistance(r, x, z) === 0) return { y0: raw[k + 6] ?? 0, y1: raw[k + 7] ?? 0 };
    }
    return null;
  };
  const c = inside(car.x, car.z);
  assert(c !== null && c.y0 < car.base && c.y1 > car.base + 1.2, 'a car blocks');
  const f = inside(fence.x, fence.z, () => 10);
  assert(f !== null && Math.abs(f.y1 - (10 + fence.height)) < 1e-9, `a fence stands ${fence.height} m above the ground under the player`);
});
