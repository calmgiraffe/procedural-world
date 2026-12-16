/**
 * D3: building collision. A flood fill through the same boxes walking
 * collides with, from the street side of each door to every loot spot.
 */
import { LOOT_REACH, PLAYER_RADIUS } from '../src/world/buildings.ts';
import { BOX_STRIDE, boxDistance, buildingProbe, SiteColliders, windowKey } from '../src/world/collision.ts';
import { localA, localB, type Rect, worldX, worldZ } from '../src/world/geometry.ts';
import { windowsOf } from '../src/world/openings.ts';
import { assert, test } from './harness.ts';
import { planned } from './plans.ts';

const STEP = 0.15;

test('D3: doors let you in, walls and windows block, and every loot spot of a 2 km town is reachable from the street', () => {
  const { plan } = planned(12345, 2000);
  const town = plan.sites.find((s) => s.kind === 'town');
  assert(town !== undefined, 'a town');
  const colliders = new SiteColliders(plan.sites);
  const raw: number[] = [];
  let spots = 0;
  town.buildings.forEach((b, bi) => {
    const n = colliders.query(b.x, b.z, Math.hypot(b.ha + b.porch, b.hb) + 4, raw);
    const boxes: Rect[] = [];
    for (let i = 0; i < n; i++) {
      const k = i * BOX_STRIDE;
      // Boxes the body hits standing on the floor.
      if ((raw[k + 7] ?? 0) <= b.floor || (raw[k + 6] ?? 0) >= b.floor + 1.8) continue;
      boxes.push({ x: raw[k] ?? 0, z: raw[k + 1] ?? 0, ax: raw[k + 2] ?? 1, az: raw[k + 3] ?? 0, ha: raw[k + 4] ?? 0, hb: raw[k + 5] ?? 0 });
    }
    const free = (x: number, z: number): boolean => boxes.every((r) => boxDistance(x, z, r) >= PLAYER_RADIUS);
    const name = `${b.kind} ${bi}`;

    // Flood fill on a grid in the building's frame, from the door probe.
    const probe = buildingProbe(b);
    const a0 = -b.ha - 3;
    const b0 = -b.hb - 3;
    const na = Math.ceil((2 * b.ha + b.porch + 6) / STEP);
    const nb = Math.ceil((2 * b.hb + 6) / STEP);
    const reached = new Uint8Array(na * nb);
    const si = Math.round((localA(b, probe.door.x, probe.door.z) - a0) / STEP);
    const sj = Math.round((localB(b, probe.door.x, probe.door.z) - b0) / STEP);
    const at = (i: number, j: number): [number, number] => [worldX(b, a0 + i * STEP, b0 + j * STEP), worldZ(b, a0 + i * STEP, b0 + j * STEP)];
    assert(free(...at(si, sj)), `${name}: the spot before the door is clear`);
    const stack = [si * nb + sj];
    reached[si * nb + sj] = 1;
    while (stack.length > 0) {
      const c = stack.pop() ?? 0;
      const i = Math.floor(c / nb);
      const j = c - i * nb;
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        const ii = i + di;
        const jj = j + dj;
        if (ii < 0 || jj < 0 || ii >= na || jj >= nb || reached[ii * nb + jj]) continue;
        if (!free(...at(ii, jj))) continue;
        reached[ii * nb + jj] = 1;
        stack.push(ii * nb + jj);
      }
    }
    const nearest = (a: number, c: number): number => {
      let best = Infinity;
      for (let i = 0; i < na; i++) {
        for (let j = 0; j < nb; j++) {
          if (reached[i * nb + j]) best = Math.min(best, Math.hypot(a0 + i * STEP - a, b0 + j * STEP - c));
        }
      }
      return best;
    };
    // Inside: a reached cell well within the walls.
    assert(nearest(b.ha - 1.5, b.door.offset) < 0.3, `${name}: the doorway leads inside`);
    for (const s of b.loot) {
      const d = nearest(s.a, s.b);
      assert(d <= (s.on >= 0 ? LOOT_REACH : 0.3), `${name}: loot spot at (${s.a}, ${s.b}) is ${d.toFixed(2)} m from where you can walk`);
      spots++;
    }
    // Walls and windows: the probe's wall and window points are blocked straight ahead.
    if (probe.wall) {
      const [ix, iz] = [probe.wall.x - Math.sin((probe.wall.yaw * Math.PI) / 180) * 1.5, probe.wall.z - Math.cos((probe.wall.yaw * Math.PI) / 180) * 1.5];
      assert(!free(ix, iz), `${name}: the back wall blocks`);
    }
    if (probe.window) {
      const w = probe.window;
      const [ix, iz] = [w.x - Math.sin((w.yaw * Math.PI) / 180) * 1.2, w.z - Math.cos((w.yaw * Math.PI) / 180) * 1.2];
      assert(!free(ix, iz), `${name}: window ${w.id} blocks`);
    }
  });
  assert(spots >= town.buildings.length, `${spots} loot spots checked`);

  // A broken window keeps only its sill; mending restores it. Ids name every window once.
  const b = town.buildings.find((o) => buildingProbe(o).window !== null);
  assert(b !== undefined, 'a building with a ground-floor window');
  const bi = town.buildings.indexOf(b);
  const ids = windowsOf(b).map((o) => o.window);
  assert(ids.every((id, k) => id === k), `window ids are 0..${ids.length - 1} in order`);
  // The box at the middle of the window's opening: its top is the glass head, or the sill once broken.
  const probe = buildingProbe(b);
  const pw = probe.window;
  assert(pw !== null, 'a probe window');
  const cx = pw.x - Math.sin((pw.yaw * Math.PI) / 180) * 1.3;
  const cz = pw.z - Math.cos((pw.yaw * Math.PI) / 180) * 1.3;
  const top = (): number => {
    const n = colliders.query(cx, cz, 0.5, raw);
    let best = -Infinity;
    for (let i = 0; i < n; i++) {
      const k = i * BOX_STRIDE;
      const r: Rect = { x: raw[k] ?? 0, z: raw[k + 1] ?? 0, ax: raw[k + 2] ?? 1, az: raw[k + 3] ?? 0, ha: raw[k + 4] ?? 0, hb: raw[k + 5] ?? 0 };
      if (boxDistance(cx, cz, r) < 0) best = Math.max(best, raw[k + 7] ?? 0);
    }
    return best;
  };
  const wid = pw.id;
  const win = windowsOf(b)[wid];
  assert(win !== undefined, 'the probe window is in windowsOf');
  assert(Math.abs(top() - win.y1) < 1e-9, `the whole window blocks up to its head (${top()} vs ${win.y1})`);
  assert(colliders.setBroken(windowKey(town.id, bi, wid), true), 'the window can be broken');
  assert(Math.abs(top() - win.y0) < 1e-9, 'a broken window keeps its sill');
  colliders.setBroken(windowKey(town.id, bi, wid), false);
  assert(Math.abs(top() - win.y1) < 1e-9, 'mending restores the pane');
});
