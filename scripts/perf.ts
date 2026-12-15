/**
 * Frame-time benchmark: 2560x1440 at device pixel ratio 1, a short hover and
 * then a fast terrain-following flight that crosses many chunk boundaries
 * (so chunk loading, uploads and LOD changes all happen while measuring).
 *
 *   npm run perf [-- --seconds=20 --speed=300 --size=2560x1440 --headed --preview --seed=N --unthrottled]
 *
 * --query=shadows=0&reflections=0 passes extra URL parameters (feature toggles).
 * --unthrottled disables vsync and the frame-rate limit, so frame times show
 * the actual cost (headroom) instead of the 16.7 ms display interval.
 *
 * Reports p50/p95/p99/max frame times, slow-frame counts and long tasks.
 */
import { launchBrowser, startServer, waitFrames, waitReady, waitSettled, watchConsole, withWorld, worldQuery } from './browser.ts';
import type { FrameSample } from '../src/core/debugTypes.ts';

/** --gate: worst-1% frame time allowed per phase (vsync at 60 Hz is 16.7 ms). */
const GATE_P99_MS = 18;

function arg(name: string, fallback: string): string {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

interface Summary {
  frames: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  over20: number;
  over25: number;
  over33: number;
  cpuP50: number;
  cpuP99: number;
  cpuMax: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))] ?? 0;
}

function summarize(samples: FrameSample[]): Summary {
  const dt = samples.map((s) => s.dt).sort((a, b) => a - b);
  const cpu = samples.map((s) => s.cpu).sort((a, b) => a - b);
  return {
    frames: samples.length,
    p50: percentile(dt, 0.5),
    p95: percentile(dt, 0.95),
    p99: percentile(dt, 0.99),
    max: dt[dt.length - 1] ?? 0,
    over20: dt.filter((v) => v > 20).length,
    over25: dt.filter((v) => v > 25).length,
    over33: dt.filter((v) => v > 33.4).length,
    cpuP50: percentile(cpu, 0.5),
    cpuP99: percentile(cpu, 0.99),
    cpuMax: cpu[cpu.length - 1] ?? 0,
  };
}

function print(label: string, s: Summary): void {
  const f = (v: number): string => v.toFixed(1).padStart(5);
  console.log(
    `[perf] ${label.padEnd(8)} frames=${String(s.frames).padStart(5)}  frame ms p50 ${f(s.p50)}  p95 ${f(s.p95)}  p99 ${f(s.p99)}  max ${f(s.max)}` +
      `  | >20ms ${s.over20}  >25ms ${s.over25}  >33ms ${s.over33}  | cpu p50 ${f(s.cpuP50)} p99 ${f(s.cpuP99)} max ${f(s.cpuMax)}`,
  );
}

async function main(): Promise<void> {
  const seconds = Number(arg('seconds', '20'));
  const speed = Number(arg('speed', '300'));
  const seed = Number(arg('seed', '12345'));
  const [width, height] = arg('size', '2560x1440').split('x').map(Number);
  const headed = process.argv.includes('--headed');
  const server = await startServer(process.argv.includes('--preview') ? 'preview' : 'dev');
  const browser = await launchBrowser(!headed, process.argv.includes('--unthrottled'));
  let failed = false;
  try {
    const page = await browser.newPage({ viewport: { width: width ?? 2560, height: height ?? 1440 }, deviceScaleFactor: 1 });
    const log = watchConsole(page);
    const extra = arg('query', '');
    await page.goto(`${server.url}?seed=${seed}&debug=1&dpr=1${worldQuery(extra)}`);
    await waitReady(page);
    const renderer = await withWorld(page, (api) => api.stats().renderer, null);
    console.log(`[perf] ${width}x${height} dpr 1, seed ${seed}, WebGL: ${renderer}`);

    // Start position: the spawn, looking along +x/-z.
    const start = await withWorld(page, (api) => api.spawnPoint(), null);
    const yawDeg = 120;
    await withWorld(page, (api, p) => api.setCamera({ x: p.x, z: p.z, aboveGround: 90, yaw: p.yaw, pitch: -8 }), { ...start, yaw: yawDeg });

    await waitFrames(page, 3);
    await waitSettled(page);
    await page.evaluate(() => {
      const w = window as unknown as { __longTasks: number[] };
      w.__longTasks = [];
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) w.__longTasks.push(e.duration);
      }).observe({ entryTypes: ['longtask'] });
    });

    // Phase 1: hover over land.
    await withWorld(page, (api) => api.frameSamples(true), null);
    await page.waitForTimeout(5000);
    const hover = await withWorld(page, (api) => api.frameSamples(true), null);
    print('hover', summarize(hover));

    // Phase 2: hover above the coast with the sea in view (water reflection pass).
    await withWorld(page, (api, p) => api.setCamera({ x: p.x, z: p.z, aboveGround: 220, yaw: 35, pitch: -14 }), start);

    await waitFrames(page, 3);
    await waitSettled(page);
    await withWorld(page, (api) => api.frameSamples(true), null);
    await page.waitForTimeout(4000);
    const coast = await withWorld(page, (api) => api.frameSamples(true), null);
    print('coast', summarize(coast));
    // Phase 3: eye level in a meadow by a wood (grass, full-detail trees), found by search.
    const meadow = await withWorld(page, (api) => api.findMeadow(), null);
    if (!meadow) throw new Error('no meadow found');
    await withWorld(page, (api, p) => api.setCamera({ x: p.x, z: p.z, aboveGround: 1.7, yaw: p.yaw, pitch: -4 }), meadow);

    await waitFrames(page, 3);
    await waitSettled(page);
    await withWorld(page, (api) => api.frameSamples(true), null);
    await page.waitForTimeout(4000);
    const ground = await withWorld(page, (api) => api.frameSamples(true), null);
    print('ground', summarize(ground));
    // Phase 4: eye level inside rainforest, where vegetation is densest.
    const jungleSpot = await withWorld(page, (api) => api.findBiomeBorder('rainforest', null, 0.95), null);
    if (!jungleSpot) throw new Error('no rainforest found');
    await withWorld(page, (api, p) => api.setCamera({ x: p.x, z: p.z, aboveGround: 1.7, yaw: 30, pitch: -2 }), jungleSpot);

    await waitFrames(page, 3);
    await waitSettled(page);
    await withWorld(page, (api) => api.frameSamples(true), null);
    await page.waitForTimeout(4000);
    const jungle = await withWorld(page, (api) => api.frameSamples(true), null);
    print('jungle', summarize(jungle));
    await withWorld(page, (api, p) => api.setCamera({ x: p.x, z: p.z, aboveGround: 90, yaw: p.yaw, pitch: -8 }), { ...start, yaw: yawDeg });

    await waitFrames(page, 3);
    await waitSettled(page);
    await withWorld(page, (api) => api.frameSamples(true), null);

    const programsBefore = await withWorld(page, (api) => api.stats().programs, null);
    // Phase 2: fast flight that follows the terrain at ~80 m.
    await page.evaluate(
      ({ x0, z0, yaw, speed, seconds }) => {
        const api = window.__world;
        if (!api) return;
        const dirX = -Math.sin((yaw * Math.PI) / 180);
        const dirZ = -Math.cos((yaw * Math.PI) / 180);
        let t0 = -1;
        let y = 120;
        const step = (now: number): void => {
          if (t0 < 0) t0 = now;
          const t = (now - t0) / 1000;
          if (t > seconds) return;
          const x = x0 + dirX * speed * t;
          const z = z0 + dirZ * speed * t;
          const g = api.groundHeight(x, z);
          if (g !== null) y = y + (Math.max(g, 0) + 80 - y) * 0.15;
          api.setCamera({ x, z, y, yaw, pitch: -8 });
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      },
      { x0: start.x, z0: start.z, yaw: yawDeg, speed, seconds },
    );
    await page.waitForTimeout(seconds * 1000 + 200);
    const flight = await withWorld(page, (api) => api.frameSamples(true), null);
    print('flight', summarize(flight));

    const stats = await withWorld(page, (api) => api.stats(), null);
    const longTasks = await page.evaluate(() => (window as unknown as { __longTasks: number[] }).__longTasks);
    console.log(
      `[perf] flew ${(speed * seconds / 1000).toFixed(1)} km; chunks loaded ${stats.chunksLoaded}, ` +
        `avg generation ${stats.avgChunkMs.toFixed(0)} ms/chunk (in workers); draw calls ${stats.drawCalls}, triangles ${stats.triangles}`,
    );
    console.log(`[perf] shader programs: ${programsBefore} before the flight, ${stats.programs} after`);
    console.log(`[perf] long tasks (>50 ms): ${longTasks.length}${longTasks.length ? `, max ${Math.max(...longTasks).toFixed(0)} ms` : ''}`);
    if (process.argv.includes('--gate')) {
      // Pass/fail limits for `npm run verify` (vsync run: frames should sit at 16.7 ms).
      const problems: string[] = [];
      const phases: [string, FrameSample[]][] = [['hover', hover], ['coast', coast], ['ground', ground], ['jungle', jungle], ['flight', flight]];
      for (const [name, samples] of phases) {
        const s = summarize(samples);
        if (s.p99 > GATE_P99_MS) problems.push(`${name}: p99 ${s.p99.toFixed(1)} ms > ${GATE_P99_MS}`);
        if (s.over25 > 0) problems.push(`${name}: ${s.over25} frames over 25 ms`);
      }
      if (longTasks.length > 0) problems.push(`${longTasks.length} long tasks`);
      if (stats.programs !== programsBefore) problems.push(`shaders compiled during flight (${programsBefore} -> ${stats.programs})`);
      if (problems.length) {
        failed = true;
        console.error(`[perf] GATE FAILED:\n  ${problems.join('\n  ')}`);
      } else {
        console.log('[perf] gate passed');
      }
    }
    if (log.errors.length) {
      failed = true;
      console.error(`[perf] console errors:\n  ${log.errors.slice(0, 20).join('\n  ')}`);
    }
  } finally {
    await browser.close();
    await server.close();
  }
  if (failed) process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
