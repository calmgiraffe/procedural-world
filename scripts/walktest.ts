/**
 * Walking-mode checks in the running app (headless Chrome, simulated keys):
 *
 *   npm run walktest [-- --seed=12345 --preview]
 *
 * Ground contact and eye height, walking and sprinting speed, the jump arc,
 * sliding off slopes too steep to stand on, tree trunks blocking the way,
 * floating and diving in deep water, the biome the HUD reports in a marsh,
 * the G toggle, and (on a 2 km island) a house: in through its doorway, no
 * way up, and a wall and a window that block. Exits non-zero if any check fails or the page logs
 * errors.
 */
import type { Page } from 'playwright';
import { launchBrowser, startServer, waitFrames, waitReady, waitSettled, watchConsole, withWorld, worldQuery } from './browser.ts';

const EYE = 1.7;
const GRAVITY = 22;
const JUMP_SPEED = 7;

interface Sample {
  t: number;
  x: number;
  y: number;
  z: number;
  ground: number;
  grounded: boolean;
  swimming: boolean;
  speedXZ: number;
}

let failures = 0;
function check(ok: boolean, label: string, detail: string): void {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${label}  (${detail})`);
  if (!ok) failures++;
}

function arg(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

/** Records the player every frame for `ms` milliseconds, starting with `keys` held. */
async function record(page: Page, ms: number, keys: string[] = [], tapMs = 0): Promise<Sample[]> {
  return page.evaluate(
    ({ ms, keys, tapMs }) =>
      new Promise<Sample[]>((resolve) => {
        const api = window.__world;
        if (!api) throw new Error('no debug api');
        for (const k of keys) api.setKey(k, true);
        const out: Sample[] = [];
        const t0 = performance.now();
        // tapMs > 0: release the keys after that long; 0: hold them throughout.
        let released = keys.length === 0;
        const step = (): void => {
          const t = performance.now() - t0;
          if (!released && tapMs > 0 && t >= tapMs) {
            for (const k of keys) api.setKey(k, false);
            released = true;
          }
          const s = api.stats();
          const [x, y, z] = s.position;
          out.push({
            t,
            x,
            y,
            z,
            ground: api.groundHeight(x, z) ?? Number.NaN,
            grounded: s.grounded,
            swimming: s.swimming,
            speedXZ: Math.hypot(s.velocity[0], s.velocity[2]),
          });
          if (t < ms) requestAnimationFrame(step);
          else {
            if (!released) for (const k of keys) api.setKey(k, false);
            resolve(out);
          }
        };
        requestAnimationFrame(step);
      }),
    { ms, keys, tapMs },
  );
}

/** Least-squares fit of y = a t^2 + b t + c. */
function fitParabola(t: number[], y: number[]): { a: number; b: number; c: number } {
  // Normal equations, solved by Cramer's rule (t is centred for conditioning).
  const n = t.length;
  const tm = t.reduce((a, v) => a + v, 0) / n;
  let s1 = 0, s2 = 0, s3 = 0, s4 = 0, sy = 0, sty = 0, st2y = 0;
  for (let i = 0; i < n; i++) {
    const u = t[i] - tm;
    s1 += u;
    s2 += u * u;
    s3 += u * u * u;
    s4 += u * u * u * u;
    sy += y[i];
    sty += u * y[i];
    st2y += u * u * y[i];
  }
  const det = (m: number[]): number =>
    m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
  const M = [s4, s3, s2, s3, s2, s1, s2, s1, n];
  const D = det(M);
  const A = det([st2y, s3, s2, sty, s2, s1, sy, s1, n]) / D;
  const B = det([s4, st2y, s2, s3, sty, s1, s2, sy, n]) / D;
  const C = det([s4, s3, st2y, s3, s2, sty, s2, s1, sy]) / D;
  // Undo the centring: y = A (t - tm)^2 + B (t - tm) + C.
  return { a: A, b: B - 2 * A * tm, c: A * tm * tm - B * tm + C };
}

async function place(page: Page, x: number, z: number, yaw: number, y?: number): Promise<void> {
  await withWorld(
    page,
    (api, p) => {
      api.setMode('fly');
      api.setCamera(p.y === undefined ? { x: p.x, z: p.z, aboveGround: 1.7, yaw: p.yaw, pitch: 0 } : { x: p.x, z: p.z, y: p.y, yaw: p.yaw, pitch: 0 });
    },
    { x, z, yaw, y },
  );
  // Let a few frames run first: right after a teleport the old position still looks settled.
  await waitFrames(page, 3);
  await waitSettled(page);
  await withWorld(page, (api) => api.setMode('walk'), null);
  await waitFrames(page, 60);
}

/**
 * A spot in one of the biomes whose slope is between minDeg and maxDeg, both
 * over 1 m and at the controller's 0.4 m central differences,
 * and holding for 6 m uphill. Flies there
 * first so the ground is loaded.
 */
async function findSlope(page: Page, biomes: string[], minDeg: number, maxDeg: number): Promise<{ x: number; z: number; uphill: number; deg: number } | null> {
  for (const biome of biomes) {
    const c = await withWorld(page, (api, b) => api.findBiome(b), biome);
    if (!c) continue;
    await withWorld(page, (api, p) => {
      api.setMode('fly');
      api.setCamera({ x: p.x, z: p.z, aboveGround: 80, yaw: 0, pitch: -20 });
    }, c);
    await waitFrames(page, 3);
    await waitSettled(page);
    const spot = await withWorld(page, (api, p) => {
      const lo = Math.tan((p.minDeg * Math.PI) / 180);
      const hi = Math.tan((p.maxDeg * Math.PI) / 180);
      const grad = (x: number, z: number, e: number): [number, number] | null => {
        const a = api.groundHeight(x + e, z);
        const b = api.groundHeight(x - e, z);
        const cc = api.groundHeight(x, z + e);
        const d = api.groundHeight(x, z - e);
        if (a === null || b === null || cc === null || d === null) return null;
        return [(a - b) / (2 * e), (cc - d) / (2 * e)];
      };
      for (let r = 0; r < 600; r += 3) {
        for (let k = 0; k < 48; k++) {
          const x = p.x + r * Math.cos((k / 48) * Math.PI * 2);
          const z = p.z + r * Math.sin((k / 48) * Math.PI * 2);
          const g1 = grad(x, z, 1);
          const g4 = grad(x, z, 0.4);
          if (!g1 || !g4) continue;
          const m1 = Math.hypot(g1[0], g1[1]);
          const m4 = Math.hypot(g4[0], g4[1]);
          if (!(m1 > lo && m1 < hi && m4 > lo && m4 < hi)) continue;
          // The slope must hold for 6 m uphill, not be a small lip.
          const ux = g4[0] / m4;
          const uz = g4[1] / m4;
          let steady = true;
          let prev = api.groundHeight(x, z);
          for (let i = 1; i <= 6 && steady; i++) {
            const h = api.groundHeight(x + ux * i, z + uz * i);
            if (h === null || prev === null || !(h - prev > lo && h - prev < hi)) steady = false;
            prev = h;
          }
          if (steady) return { x, z, uphill: Math.atan2(-ux, -uz), deg: (Math.atan(m4) * 180) / Math.PI };
        }
      }
      return null;
    }, { x: c.x, z: c.z, minDeg, maxDeg });
    if (spot) return spot;
  }
  return null;
}

async function main(): Promise<void> {
  const seed = Number(arg('seed', '12345'));
  const server = await startServer(process.argv.includes('--preview') ? 'preview' : 'dev');
  const browser = await launchBrowser(true);
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const log = watchConsole(page);
    await page.goto(`${server.url}?seed=${seed}&debug=1&time=10${worldQuery(null)}`);
    await waitReady(page);
    console.log(`[walk] seed ${seed}`);

    // A flat meadow by a wood (found by search); walks go away from the wood, over open ground.
    const meadow = await withWorld(page, (api) => api.findMeadow(), null);
    if (!meadow) throw new Error('no meadow found');
    const MEADOW = { x: meadow.x, z: meadow.z };
    const openYaw = meadow.yaw + 180;
    console.log(`[walk] meadow at (${meadow.x}, ${meadow.z}), wood toward yaw ${meadow.yaw}`);

    // --- standing on flat ground ---
    await place(page, MEADOW.x, MEADOW.z, openYaw);
    const idle = await record(page, 400);
    const last = idle[idle.length - 1];
    check(idle.every((s) => s.grounded), 'stands on the ground', `grounded in ${idle.filter((s) => s.grounded).length}/${idle.length} frames`);
    const eye = last.y - last.ground;
    check(Math.abs(eye - EYE) < 0.02, 'eye height', `${eye.toFixed(3)} m above the drawn terrain`);

    // --- walking and sprinting ---
    const walk = await record(page, 1500, ['KeyW']);
    const walkSteady = walk.filter((s) => s.t > 700);
    const walkSpeed = walkSteady.reduce((a, s) => a + s.speedXZ, 0) / walkSteady.length;
    check(Math.abs(walkSpeed - 4.5) < 0.3, 'walking speed', `${walkSpeed.toFixed(2)} m/s`);
    const walkEye = walk.map((s) => s.y - s.ground);
    check(walk.every((s) => s.grounded) && Math.max(...walkEye) - Math.min(...walkEye) < 0.06, 'follows the ground while walking', `eye ${Math.min(...walkEye).toFixed(3)}..${Math.max(...walkEye).toFixed(3)} m`);
    await record(page, 500);
    const sprint = await record(page, 1500, ['ControlLeft', 'KeyW']);
    const sprintSteady = sprint.filter((s) => s.t > 800);
    const sprintSpeed = sprintSteady.reduce((a, s) => a + s.speedXZ, 0) / sprintSteady.length;
    check(Math.abs(sprintSpeed - 9.5) < 0.6, 'sprinting speed (Ctrl)', `${sprintSpeed.toFixed(2)} m/s`);

    // --- jump arc ---
    // The first sample can already be a frame into the jump, so heights are
    // measured from the standing eye height, and the arc is fitted.
    await place(page, MEADOW.x, MEADOW.z, openYaw);
    const jump = await record(page, 1300, ['Space'], 60);
    const stand = jump[0].ground + EYE;
    const air = jump.filter((s) => !s.grounded && s.y > stand + 1e-3);
    const fit = fitParabola(air.map((s) => s.t / 1000), air.map((s) => s.y));
    const g = -2 * fit.a;
    const tApex = -fit.b / (2 * fit.a);
    const apexHeight = fit.c - (fit.b * fit.b) / (4 * fit.a) - stand;
    // Times where the fitted arc crosses the standing height: take-off and landing.
    const disc = Math.sqrt(fit.b * fit.b - 4 * fit.a * (fit.c - stand));
    const airTime = Math.abs(disc / fit.a);
    const expectedApex = (JUMP_SPEED * JUMP_SPEED) / (2 * GRAVITY);
    const expectedAir = (2 * JUMP_SPEED) / GRAVITY;
    check(Math.abs(g - GRAVITY) < 1.5, 'gravity along the arc', `${g.toFixed(1)} m/s², expected ${GRAVITY}`);
    check(Math.abs(apexHeight - expectedApex) < 0.08, 'jump height', `${apexHeight.toFixed(2)} m, expected ${expectedApex.toFixed(2)}`);
    check(Math.abs(airTime - expectedAir) < 0.06, 'air time', `${(airTime * 1000).toFixed(0)} ms, expected ${(expectedAir * 1000).toFixed(0)}`);
    const residual = Math.max(...air.map((s) => Math.abs(fit.a * (s.t / 1000) ** 2 + fit.b * (s.t / 1000) + fit.c - s.y)));
    check(air.length > 20 && residual < 0.02, 'arc is a parabola', `${air.length} airborne frames, worst deviation ${(residual * 100).toFixed(1)} cm, apex at ${(tApex * 1000).toFixed(0)} ms`);
    const landing = jump.find((s) => s.t / 1000 > tApex && s.grounded) ?? jump[jump.length - 1];
    check(landing.grounded && Math.abs(landing.y - landing.ground - EYE) < 0.03, 'lands on the ground', `eye ${(landing.y - landing.ground).toFixed(3)} m`);

    // --- tree trunks block the way ---
    const trunk = await withWorld(page, (api, p) => {
      const list = api.obstacles(p.x, p.z, 120).filter((o) => o.r < 0.6);
      list.sort((a, b) => Math.hypot(a.x - p.x, a.z - p.z) - Math.hypot(b.x - p.x, b.z - p.z));
      return list[0] ?? null;
    }, MEADOW);
    if (trunk) {
      // Stand 3 m south of the trunk, facing it (yaw 0 looks toward -z).
      await place(page, trunk.x, trunk.z + 3, 0);
      const bump = await record(page, 1500, ['KeyW']);
      const closest = Math.min(...bump.map((s) => Math.hypot(s.x - trunk.x, s.z - trunk.z)));
      check(closest > trunk.r + 0.3, 'tree trunk blocks walking', `closest ${closest.toFixed(2)} m to a trunk of radius ${trunk.r.toFixed(2)}`);
    } else {
      check(false, 'tree trunk blocks walking', 'no tree found near the meadow');
    }

    // --- steep ground: 40–70° is a slow scramble, steeper slides you off ---
    const scrambleSpot = await findSlope(page, ['alpine', 'mesa'], 47, 53);
    if (scrambleSpot) {
      const yawUp = (scrambleSpot.uphill * 180) / Math.PI;
      await place(page, scrambleSpot.x, scrambleSpot.z, yawUp);
      const still = await record(page, 1000);
      const sag = still[0].y - still[still.length - 1].y;
      check(sag < 0.1, 'stands still on a 50° slope', `moved ${sag.toFixed(2)} m down in 1 s (slope ${scrambleSpot.deg.toFixed(0)}°)`);
      await place(page, scrambleSpot.x, scrambleSpot.z, yawUp);
      const climb = await record(page, 1500, ['KeyW']);
      const gain = climb[climb.length - 1].y - climb[0].y;
      const steady = climb.filter((s) => s.t > 500);
      const climbSpeed = steady.reduce((a, s) => a + s.speedXZ, 0) / steady.length;
      check(gain > 1 && climbSpeed < 0.85 * 4.5, 'walks up a 50° slope, slowly', `rose ${gain.toFixed(1)} m in 1.5 s at ${climbSpeed.toFixed(2)} m/s`);
    } else {
      check(false, 'walks up a 50° slope, slowly', 'no 50° slope found');
    }
    const cliff = await findSlope(page, ['alpine', 'mesa'], 74, 82);
    if (cliff) {
      // Yaw that faces uphill: forward is (-sin yaw, -cos yaw).
      const yawUp = (cliff.uphill * 180) / Math.PI;
      await place(page, cliff.x, cliff.z, yawUp);
      const slide = await record(page, 1500);
      const drop = slide[0].y - slide[slide.length - 1].y;
      check(drop > 1, 'slides off ground steeper than 70°', `dropped ${drop.toFixed(1)} m in 1.5 s (slope ${cliff.deg.toFixed(0)}°)`);
      await place(page, cliff.x, cliff.z, yawUp);
      const up = await record(page, 1500, ['KeyW']);
      const gain = Math.max(...up.map((s) => s.y)) - up[0].y;
      check(gain < 0.5, 'cannot walk up it', `highest point ${gain.toFixed(2)} m above the start`);
    } else {
      check(false, 'slides off ground steeper than 70°', 'no slope over 70° found');
    }

    // --- deep water: float, dive, come back up ---
    const ocean = await withWorld(page, (api) => api.findBiome('ocean'), null);
    if (ocean) {
      // Fly there first so the sea floor around it is loaded.
      await withWorld(page, (api, p) => {
        api.setMode('fly');
        api.setCamera({ x: p.x, z: p.z, y: 60, yaw: 0, pitch: -20 });
      }, ocean);
      await waitFrames(page, 3);
      await waitSettled(page);
    }
    const sea = await withWorld(page, (api) => {
      const c = api.findBiome('ocean');
      if (!c) return null;
      for (let r = 0; r < 1500; r += 25) {
        for (let a = 0; a < 16; a++) {
          const x = c.x + r * Math.cos((a / 16) * Math.PI * 2);
          const z = c.z + r * Math.sin((a / 16) * Math.PI * 2);
          const h = api.groundHeight(x, z);
          if (h !== null && h < -12) return { x, z };
        }
      }
      return null;
    }, null);
    if (sea) {
      await place(page, sea.x, sea.z, 0, 4);
      await record(page, 2500);
      const float = await record(page, 500);
      const fy = float.reduce((a, s) => a + s.y, 0) / float.length;
      check(float.every((s) => s.swimming) && Math.abs(fy - 0.3) < 0.15, 'floats at the surface', `eye ${fy.toFixed(2)} m, swimming ${float[float.length - 1].swimming}`);
      const dive = await record(page, 1200, ['ShiftLeft']);
      const deepest = Math.min(...dive.map((s) => s.y));
      check(deepest < -2, 'dives (Shift)', `down to ${deepest.toFixed(1)} m`);
      const rise = await record(page, 3500);
      check(Math.abs(rise[rise.length - 1].y - 0.3) < 0.2, 'comes back up', `eye ${rise[rise.length - 1].y.toFixed(2)} m`);
    } else {
      check(false, 'floats at the surface', 'no deep water found');
    }

    // --- the HUD and biomeWeightsAt use the biome set: a marsh ---
    const marsh = await withWorld(page, (api) => api.findBiome('marsh'), null);
    if (marsh) {
      await place(page, marsh.x, marsh.z, 0);
      await waitFrames(page, 30);
      const label = await withWorld(page, (api, p) => {
        const w = api.biomeWeightsAt(p.x, p.z);
        const top = Object.entries(w).sort((a, b) => b[1] - a[1])[0];
        return { hud: api.stats().biome, top: top[0], weight: top[1], keys: Object.keys(w).join(',') };
      }, marsh);
      check(label.hud === 'Marsh', 'HUD names the biome (marsh)', `HUD "${label.hud}" at (${marsh.x}, ${marsh.z})`);
      check(label.top === 'marsh' && label.weight > 0.5, 'biomeWeightsAt reports the biome set (marsh)', `top ${label.top} ${label.weight.toFixed(2)}; keys ${label.keys}`);
    } else {
      check(false, 'HUD names the biome (marsh)', 'no marsh found');
    }

    // --- G toggles fly / walk ---
    const before = await withWorld(page, (api) => api.stats().mode, null);
    await withWorld(page, (api) => api.setKey('KeyG', true), null);
    await waitFrames(page, 2);
    await withWorld(page, (api) => api.setKey('KeyG', false), null);
    const afterG = await withWorld(page, (api) => api.stats().mode, null);
    await withWorld(page, (api) => api.setKey('KeyG', true), null);
    await waitFrames(page, 2);
    await withWorld(page, (api) => api.setKey('KeyG', false), null);
    const afterG2 = await withWorld(page, (api) => api.stats().mode, null);
    check(afterG !== before && afterG2 === before, 'G toggles fly / walk', `${before} -> ${afterG} -> ${afterG2}`);

    // --- D3 buildings (2 km island): doorways, walls, windows, no way up ---
    // (The road walk along a chunk border is off while town and road generation is redone.)
    await page.goto(`${server.url}?seed=${seed}&debug=1&time=10${worldQuery('island=2000')}`);
    await waitReady(page);
    await page.waitForFunction(() => window.__world?.buildingProbe('house') ?? null, null, { timeout: 30_000 }).catch(() => null);
    const probe = await withWorld(page, (api) => api.buildingProbe('house'), null);
    if (probe) {
      const local = (x: number, z: number): [number, number] => [(x - probe.x) * probe.ax + (z - probe.z) * probe.az, -(x - probe.x) * probe.az + (z - probe.z) * probe.ax];
      const inside = (x: number, z: number): boolean => {
        const [a, b] = local(x, z);
        return Math.abs(a) < probe.ha - 0.25 && Math.abs(b) < probe.hb - 0.25;
      };
      // Through the doorway.
      await place(page, probe.door.x, probe.door.z, probe.door.yaw);
      const enter = await record(page, 2500, ['KeyW']);
      const e = enter[enter.length - 1];
      check(inside(e.x, e.z), 'walks through a doorway into a house', `ended at local (${local(e.x, e.z).map((v) => v.toFixed(2)).join(', ')}), half size ${probe.ha} × ${probe.hb}`);
      // No way up: jump around inside; the feet never rise more than a jump above the floor.
      const hop = await record(page, 2500, ['KeyW', 'Space']);
      const highest = Math.max(...hop.map((s) => s.y - EYE)) - probe.floor;
      check(highest < 1.3 && hop.every((s) => inside(s.x, s.z)), 'upper floors are sealed (no way up from inside)', `feet at most ${highest.toFixed(2)} m above the floor, stayed inside: ${hop.every((s) => inside(s.x, s.z))}`);
      // A solid wall and a window stop you at the outer face.
      for (const [label, spot] of [['a wall', probe.wall], ['a window', probe.window]] as const) {
        if (!spot) {
          check(false, `${label} blocks walking`, 'no such spot on the house');
          continue;
        }
        await place(page, spot.x, spot.z, spot.yaw);
        const push = await record(page, 1500, ['ControlLeft', 'KeyW']);
        const p = push[push.length - 1];
        const travelled = Math.hypot(p.x - spot.x, p.z - spot.z);
        // Started 1.2–1.5 m out; the body (0.35 m) stops at the face.
        check(!inside(p.x, p.z) && travelled < 1.5 - 0.3 && push.slice(-10).every((s) => s.speedXZ < 0.5), `${label} blocks walking`, `moved ${travelled.toFixed(2)} m, final speed ${p.speedXZ.toFixed(2)} m/s`);
      }
    } else {
      check(false, 'walks through a doorway into a house', 'no house on the island');
    }

    if (log.errors.length) {
      failures++;
      console.error(`[walk] console errors:\n  ${log.errors.slice(0, 10).join('\n  ')}`);
    }
  } finally {
    await browser.close();
    await server.close();
  }
  console.log(failures === 0 ? '\n[walk] all checks passed' : `\n[walk] ${failures} check(s) failed`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
