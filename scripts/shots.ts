/**
 * Screenshot capture from fixed camera presets.
 *
 *   npm run shots -- <stage> [--only=a,b] [--preview] [--seed=N] [--size=1600x900]
 *                            [--query=erosion=0&time=8]   (extra URL parameters)
 *                            [--reflections=1]             (planar water mirror; off by default)
 *
 * Writes screenshots/<stage>/<preset>.png and exits non-zero if the page
 * logged errors (shader compile failures, exceptions, ...).
 */
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { PlayerMode } from '../src/core/debugTypes.ts';
import {
  ROOT,
  launchBrowser,
  startServer,
  waitFrames,
  waitReady,
  waitSettled,
  watchConsole,
  withWorld,
  worldQuery,
} from './browser.ts';

interface Preset {
  name: string;
  /** Fixed horizontal position (relative to the spawn point if `fromSpawn`)... */
  fromSpawn?: boolean;
  x?: number;
  z?: number;
  /** ...or a location found by searching for a biome of the biome set... */
  biome?: string;
  /** ...or a meadow by a wood (`findMeadow`). */
  meadow?: boolean;
  /**
   * ...or for a spot in the new biome set (Stage A): groups `a` and `b`
   * (names joined by '|') each with weight >= minEach, or `a` alone.
   */
  border?: { a: string; b: string | null; minEach?: number };
  /**
   * ...or a site of the island plan (`findTown`, island mode): its centre,
   * or (`street`) a spot on its main street looking along it.
   */
  town?: { kind: string; street?: boolean };
  /** ...or a spot on a road or track (`findRoad`, island mode), looking along it (yaw is added). */
  road?: { kind: 'road' | 'track'; where: 'mid' | 'town' | 'yard' | 'straight' };
  /** ...or in front of the `nth` building of a kind (`findBuilding`), looking at it (yaw is added). */
  building?: { kind: string; nth?: number };
  /** Camera height above the ground (or absolute `y`). */
  aboveGround?: number;
  y?: number;
  /** Degrees; 'uphill' faces uphill at a `border` search hit, 'wood' faces the wood at a meadow. */
  yaw: number | 'uphill' | 'wood';
  pitch: number;
  /** Moves the camera this far back from the target along the view direction. */
  back?: number;
  time: number;
  wireframe?: boolean;
  mode?: PlayerMode;
}

const OTHER_LAND = (biome: string): string =>
  ['grassland', 'deciduous', 'taiga', 'tundra', 'desert', 'mesa', 'marsh', 'rainforest'].filter((b) => b !== biome).join('|');

const PRESETS: Preset[] = [
  { name: 'overview', fromSpawn: true, aboveGround: 220, yaw: 35, pitch: -14, time: 10.5 },
  { name: 'horizon', fromSpawn: true, aboveGround: 30, yaw: 125, pitch: -2, time: 15 },
  { name: 'wireframe', fromSpawn: true, aboveGround: 260, yaw: 120, pitch: -24, time: 12, wireframe: true },
  { name: 'lod-seams', fromSpawn: true, aboveGround: 260, yaw: 120, pitch: -24, time: 12 },
  { name: 'erosion-hills', biome: 'grassland', aboveGround: 70, yaw: 30, pitch: -12, back: 350, time: 10 },
  { name: 'mountains', biome: 'alpine', aboveGround: 160, yaw: 200, pitch: -9, back: 900, time: 11 },
  { name: 'coast', biome: 'coast', aboveGround: 22, yaw: 140, pitch: -7, back: 140, time: 16 },
  { name: 'forest', biome: 'deciduous', aboveGround: 3, yaw: 60, pitch: -2, time: 13 },
  { name: 'grassland', biome: 'grassland', aboveGround: 2.5, yaw: 300, pitch: -3, time: 9.5 },
  { name: 'forest-aerial', biome: 'deciduous', aboveGround: 60, yaw: 60, pitch: -10, back: 300, time: 15 },
  { name: 'meadow', meadow: true, aboveGround: 1.7, yaw: 'wood', pitch: -4, time: 11 },
  { name: 'meadow-backlit', meadow: true, aboveGround: 1.7, yaw: 200, pitch: -4, time: 11 },
  { name: 'desert', biome: 'desert', aboveGround: 35, yaw: 30, pitch: -8, back: 180, time: 14 },
  { name: 'tundra', biome: 'tundra', aboveGround: 35, yaw: 80, pitch: -8, back: 180, time: 12 },
  { name: 'sunset', biome: 'coast', aboveGround: 45, yaw: 95, pitch: -2, back: 350, time: 17.8 },
  { name: 'dusk', biome: 'coast', aboveGround: 45, yaw: 95, pitch: 2, back: 350, time: 18.25 },
  { name: 'ocean', biome: 'ocean', aboveGround: 25, yaw: 250, pitch: -6, time: 9 },
  { name: 'underwater', biome: 'ocean', y: -3, yaw: 250, pitch: 14, time: 11 },
  { name: 'night-sea', fromSpawn: true, aboveGround: 120, yaw: 35, pitch: -10, time: 22.5 },
  { name: 'night', fromSpawn: true, aboveGround: 70, yaw: 180, pitch: 12, time: 23.5 },
  { name: 'walk', meadow: true, yaw: 'wood', pitch: -2, time: 10, mode: 'walk' },
  { name: 'walk-forest', biome: 'deciduous', yaw: 60, pitch: 4, time: 13, mode: 'walk' },
  { name: 'walk-beach', biome: 'coast', yaw: 140, pitch: -2, time: 16, mode: 'walk' },
  // Stage A: biome borders from the air, and eye level in the new biomes.
  { name: 'mesa-close', border: { a: 'mesa', b: null, minEach: 0.95 }, aboveGround: 25, yaw: 40, pitch: -8, back: 160, time: 15.5 },
  { name: 'border-desert-mesa', border: { a: 'desert', b: 'mesa' }, aboveGround: 260, yaw: 30, pitch: -24, back: 600, time: 14 },
  { name: 'alpine-treeline', border: { a: 'alpine', b: 'taiga|deciduous', minEach: 0.4 }, aboveGround: 120, yaw: 'uphill', pitch: -6, back: 900, time: 11 },
  { name: 'border-taiga-tundra', border: { a: 'taiga', b: 'tundra' }, aboveGround: 220, yaw: 50, pitch: -22, back: 500, time: 11.5 },
  { name: 'border-grassland-deciduous', border: { a: 'grassland', b: 'deciduous' }, aboveGround: 220, yaw: 140, pitch: -22, back: 500, time: 10.5 },
  { name: 'border-marsh', biome: 'marsh', aboveGround: 160, yaw: 70, pitch: -24, back: 380, time: 9.5 },
  { name: 'border-rainforest', border: { a: 'rainforest', b: OTHER_LAND('rainforest') }, aboveGround: 220, yaw: 20, pitch: -20, back: 500, time: 13 },
  { name: 'walk-rainforest', border: { a: 'rainforest', b: null, minEach: 0.95 }, yaw: 30, pitch: 2, time: 12, mode: 'walk' },
  { name: 'walk-marsh', biome: 'marsh', yaw: 70, pitch: -3, time: 9.5, mode: 'walk' },
  // Island mode (run with --query=island=2000): the whole island from above, and a low pass along its coast.
  { name: 'island-aerial', fromSpawn: true, aboveGround: 1500, yaw: 0, pitch: -50, back: 1250, time: 11 },
  { name: 'island-low', fromSpawn: true, aboveGround: 350, yaw: 135, pitch: -14, back: 900, time: 15.5 },
  // Stage D (run with --query=island=2000): the large town from the air and at street level.
  { name: 'town-aerial', town: { kind: 'town' }, aboveGround: 75, yaw: 35, pitch: -24, back: 150, time: 10.5 },
  { name: 'town-street', town: { kind: 'town', street: true }, aboveGround: 1.7, yaw: 0, pitch: -2, time: 15.5 },
  // D4: a holed roof (a hamlet house of seed 12345 on the 2 km island).
  { name: 'roof-hole', x: -79, z: -1, aboveGround: 14, yaw: 30, pitch: -40, back: 14, time: 13 },
  // Stage R (run with --query=island=2000): roads and tracks.
  { name: 'road-aerial', road: { kind: 'road', where: 'mid' }, aboveGround: 45, yaw: 25, pitch: -30, back: 70, time: 10.5 },
  { name: 'road-ground', road: { kind: 'road', where: 'mid' }, aboveGround: 1.7, yaw: 0, pitch: -3, time: 15.5 },
  { name: 'road-town', road: { kind: 'road', where: 'town' }, aboveGround: 8, yaw: 0, pitch: -8, back: 12, time: 10.5 },
  { name: 'road-track', road: { kind: 'track', where: 'yard' }, aboveGround: 1.7, yaw: 0, pitch: -3, time: 15.5 },
  { name: 'house-close', building: { kind: 'house', nth: 1 }, aboveGround: 2.2, yaw: 18, pitch: 6, back: 14, time: 15.5 },
  { name: 'shop-close', building: { kind: 'shop' }, aboveGround: 1.8, yaw: -20, pitch: 8, back: 12, time: 10.5 },
  { name: 'house-inside', building: { kind: 'house', nth: 1 }, aboveGround: 1.7, yaw: 0, pitch: -12, back: -2.5, time: 15.5 },
  { name: 'house-inside-turned', building: { kind: 'house', nth: 1 }, aboveGround: 1.7, yaw: -35, pitch: -8, back: -3, time: 15.5 },
  { name: 'church-close', building: { kind: 'church' }, aboveGround: 2, yaw: 25, pitch: 14, back: 30, time: 16.5 },
  { name: 'walk-taiga', border: { a: 'taiga', b: null, minEach: 0.95 }, yaw: 120, pitch: 0, time: 11, mode: 'walk' },
];

function arg(name: string): string | null {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : null;
}

async function main(): Promise<void> {
  const stage = process.argv.slice(2).find((a) => !a.startsWith('--')) ?? 'latest';
  const only = arg('only')?.split(',') ?? null;
  const seed = Number(arg('seed') ?? '12345');
  const [width, height] = (arg('size') ?? '1600x900').split('x').map(Number);
  const usePreview = process.argv.includes('--preview');
  const extraQuery = arg('query');
  const reflections = arg('reflections') === '1';
  const outDir = path.join(ROOT, 'screenshots', stage);
  await mkdir(outDir, { recursive: true });

  const server = await startServer(usePreview ? 'preview' : 'dev');
  const browser = await launchBrowser(true);
  let failed = false;
  try {
    const page = await browser.newPage({ viewport: { width: width ?? 1600, height: height ?? 900 } });
    const log = watchConsole(page);
    await page.goto(`${server.url}?seed=${seed}&debug=1${worldQuery(extraQuery)}`);
    await waitReady(page);
    const renderer = await withWorld(page, (api) => api.stats().renderer, null);
    console.log(`[shots] ${server.url}  seed=${seed}  WebGL: ${renderer}`);

    for (const preset of PRESETS) {
      if (only && !only.includes(preset.name)) continue;
      let yaw = typeof preset.yaw === 'number' ? preset.yaw : 0;
      let x = preset.x ?? 0;
      let z = preset.z ?? 0;
      if (preset.fromSpawn) {
        const sp = await withWorld(page, (api) => api.spawnPoint(), null);
        x += sp.x;
        z += sp.z;
      }
      if (preset.biome) {
        const loc = await withWorld(page, (api, b) => api.findBiome(b), preset.biome);
        if (!loc) {
          console.log(`[shots] skip ${preset.name}: no ${preset.biome} location (not implemented yet?)`);
          continue;
        }
        x = loc.x;
        z = loc.z;
      }
      if (preset.meadow) {
        const loc = await withWorld(page, (api) => api.findMeadow(), null);
        if (!loc) {
          console.log(`[shots] skip ${preset.name}: no meadow found`);
          continue;
        }
        x = loc.x;
        z = loc.z;
        if (preset.yaw === 'wood') yaw = loc.yaw;
      }
      if (preset.border) {
        const loc = await withWorld(page, (api, q) => api.findBiomeBorder(q.a, q.b, q.minEach), preset.border);
        if (!loc) {
          console.log(`[shots] skip ${preset.name}: no ${preset.border.a} / ${preset.border.b ?? '-'} location`);
          continue;
        }
        x = loc.x;
        z = loc.z;
        if (preset.yaw === 'uphill') yaw = loc.uphillYaw ?? 0;
      }
      if (preset.town) {
        // The plan arrives from a worker shortly after start-up.
        const kind = preset.town.kind;
        const handle = await page
          .waitForFunction((k) => window.__world?.findTown(k) ?? null, kind, { timeout: 30_000 })
          .catch(() => null);
        const loc = handle ? await withWorld(page, (api, k) => api.findTown(k), kind) : null;
        if (!loc) {
          console.log(`[shots] skip ${preset.name}: no ${kind} (island mode only)`);
          continue;
        }
        if (preset.town.street) {
          x = loc.streetX;
          z = loc.streetZ;
          yaw = loc.streetYaw + yaw;
        } else {
          x = loc.x;
          z = loc.z;
        }
      }
      if (preset.road) {
        const q = preset.road;
        const handle = await page
          .waitForFunction((k) => window.__world?.findRoad(k.kind, k.where) ?? null, q, { timeout: 30_000 })
          .catch(() => null);
        const loc = handle ? await withWorld(page, (api, k) => api.findRoad(k.kind, k.where), q) : null;
        if (!loc) {
          console.log(`[shots] skip ${preset.name}: no ${q.kind} (${q.where}) (island mode only)`);
          continue;
        }
        x = loc.x;
        z = loc.z;
        yaw = loc.yaw + yaw;
      }
      if (preset.building) {
        const q = preset.building;
        const handle = await page
          .waitForFunction((k) => window.__world?.findBuilding(k.kind, k.nth) ?? null, q, { timeout: 30_000 })
          .catch(() => null);
        const loc = handle ? await withWorld(page, (api, k) => api.findBuilding(k.kind, k.nth), q) : null;
        if (!loc) {
          console.log(`[shots] skip ${preset.name}: no ${q.kind} (island mode only)`);
          continue;
        }
        x = loc.x;
        z = loc.z;
        yaw = loc.yaw + yaw;
      }
      if (preset.back) {
        const rad = (yaw * Math.PI) / 180;
        x += Math.sin(rad) * preset.back;
        z += Math.cos(rad) * preset.back;
      }
      const started = Date.now();
      await withWorld(
        page,
        (api, p) => {
          api.setMode('fly');
          api.setWireframe(p.wireframe);
          api.setReflections(p.reflections);
          api.setTime(p.time, 0);
          api.setCamera(
            p.y === undefined
              ? { x: p.x, z: p.z, aboveGround: p.aboveGround, yaw: p.yaw, pitch: p.pitch }
              : { x: p.x, z: p.z, y: p.y, yaw: p.yaw, pitch: p.pitch },
          );
          if (p.mode === 'walk') api.setMode('walk');
        },
        {
          x,
          z,
          y: preset.y,
          aboveGround: preset.aboveGround ?? 2,
          yaw,
          pitch: preset.pitch,
          time: preset.time,
          wireframe: preset.wireframe ?? false,
          mode: preset.mode ?? 'fly',
          reflections,
        },
      );
      await waitFrames(page, 3);
      await waitSettled(page);
      await waitFrames(page, 12);
      const file = path.join(outDir, `${preset.name}.png`);
      await page.screenshot({ path: file });
      const s = await withWorld(page, (api) => api.stats(), null);
      console.log(
        `[shots] ${preset.name.padEnd(14)} ${((Date.now() - started) / 1000).toFixed(1)}s  ` +
          `pos=(${s.position.map((v) => v.toFixed(0)).join(', ')}) biome=${s.biome} ` +
          `calls=${s.drawCalls} tris=${s.triangles} chunks=${s.chunksLoaded}`,
      );
    }

    if (log.warnings.length) console.log(`[shots] ${log.warnings.length} console warnings:\n  ${log.warnings.slice(0, 15).join('\n  ')}`);
    if (log.errors.length) {
      failed = true;
      console.error(`[shots] ${log.errors.length} console errors:\n  ${log.errors.slice(0, 25).join('\n  ')}`);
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
