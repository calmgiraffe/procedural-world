/**
 * Island chunks for the pad and road tests: every chunk any pad (building,
 * structure, street, road) reaches, generated once per world in worker
 * threads, with the heights from before the pads kept for comparison.
 */
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { CHUNK_SAMPLES, CHUNK_SIZE } from '../src/config.ts';
import { chunkHeightAt } from '../src/terrain/sampling.ts';
import { PAD_ROAD, type Pad, type RectPad, type RoadPad, buildPads } from '../src/world/pads.ts';
import { planned } from './plans.ts';
import type { PadsChunk, PadsJob } from './padsWorker.ts';

export interface World {
  seed: number;
  size: number;
  /** Building, structure and street pads. */
  pads: RectPad[];
  /** Road and track pads. */
  roads: RoadPad[];
  things: number;
  keys: [number, number][];
  chunks: Map<string, PadsChunk>;
}

export const key = (cx: number, cz: number): string => `${cx},${cz}`;

function runJob(job: PadsJob): Promise<PadsChunk[]> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./padsWorker.ts', import.meta.url), { workerData: job });
    w.once('message', (m: PadsChunk[]) => {
      resolve(m);
      void w.terminate();
    });
    w.once('error', reject);
  });
}

/** Runs jobs on a few worker threads at a time. */
export async function runAll(jobs: PadsJob[]): Promise<PadsChunk[][]> {
  const out: PadsChunk[][] = new Array<PadsChunk[]>(jobs.length);
  let next = 0;
  const lanes = Math.max(2, Math.min(8, availableParallelism() - 1));
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      while (next < jobs.length) {
        const k = next++;
        const job = jobs[k];
        if (job) out[k] = await runJob(job);
      }
    }),
  );
  return out;
}

const cache = new Map<string, Promise<World[]>>();

/** Every pad-touched chunk of each (seed, size) world. */
export function generatedWorlds(seeds: readonly number[], sizes: readonly number[]): Promise<World[]> {
  const id = `${seeds.join(',')}/${sizes.join(',')}`;
  let p = cache.get(id);
  if (p) return p;
  p = (async () => {
    const list: World[] = [];
    for (const seed of seeds) {
      for (const size of sizes) {
        const { plan } = planned(seed, size);
        const all: Pad[] = buildPads(plan);
        const set = new Map<string, [number, number]>();
        for (const q of all) {
          for (let cz = Math.floor(q.z0 / CHUNK_SIZE); cz <= Math.floor(q.z1 / CHUNK_SIZE); cz++) {
            for (let cx = Math.floor(q.x0 / CHUNK_SIZE); cx <= Math.floor(q.x1 / CHUNK_SIZE); cx++) set.set(key(cx, cz), [cx, cz]);
          }
        }
        // Props own the chunk holding their centre, like buildings.
        for (const site of plan.sites) {
          for (const r of site.props) set.set(key(Math.floor(r.x / CHUNK_SIZE), Math.floor(r.z / CHUNK_SIZE)), [Math.floor(r.x / CHUNK_SIZE), Math.floor(r.z / CHUNK_SIZE)]);
        }
        const things = plan.sites.reduce((n, s) => n + s.buildings.length + s.structures.length + s.props.length, 0);
        const pads = all.filter((q): q is RectPad => q.kind !== PAD_ROAD);
        const roads = all.filter((q): q is RoadPad => q.kind === PAD_ROAD);
        list.push({ seed, size, pads, roads, things, keys: [...set.values()], chunks: new Map() });
      }
    }
    const jobs: PadsJob[] = [];
    const owners: World[] = [];
    const slice = 12;
    for (const w of list) {
      for (let k = 0; k < w.keys.length; k += slice) {
        jobs.push({ seed: w.seed, size: w.size, chunks: w.keys.slice(k, k + slice), extraMargin: 0 });
        owners.push(w);
      }
    }
    const t0 = performance.now();
    const results = await runAll(jobs);
    let n = 0;
    results.forEach((chunks, k) => {
      const w = owners[k];
      if (!w) return;
      for (const c of chunks) w.chunks.set(key(c.cx, c.cz), c);
      n += chunks.length;
    });
    console.log(`        ${n} chunks generated in ${((performance.now() - t0) / 1000).toFixed(1)} s (worker threads)`);
    return list;
  })();
  cache.set(id, p);
  return p;
}

export function label(w: World): string {
  return `seed ${w.seed} size ${w.size}`;
}

/** FNV-1a over the bytes of some arrays. */
export function hashBytes(views: ArrayBufferView[]): number {
  let h = 0x811c9dc5;
  for (const v of views) {
    const bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    for (let i = 0; i < bytes.length; i++) {
      h ^= bytes[i] ?? 0;
      h = Math.imul(h, 0x01000193);
    }
  }
  return h >>> 0;
}

/** Distance from a point to a polyline x0, z0, x1, z1, .... */
export function centrelineDistance(pts: readonly number[], x: number, z: number): number {
  let best = Infinity;
  for (let k = 0; k + 3 < pts.length; k += 2) {
    const ax = pts[k] ?? 0;
    const az = pts[k + 1] ?? 0;
    const dx = (pts[k + 2] ?? 0) - ax;
    const dz = (pts[k + 3] ?? 0) - az;
    const L2 = dx * dx + dz * dz;
    const t = L2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / L2)) : 0;
    best = Math.min(best, Math.hypot(x - ax - t * dx, z - az - t * dz));
  }
  return best;
}

const S = CHUNK_SAMPLES;

function sampleDiff(a: PadsChunk, ka: number, b: PadsChunk, kb: number): string | null {
  if (a.heights[ka] !== b.heights[kb]) return `height ${a.heights[ka]} vs ${b.heights[kb]}`;
  for (let c = 0; c < 4; c++) {
    if (a.normals[ka * 4 + c] !== b.normals[kb * 4 + c]) return `normal/flow byte ${c}`;
    if (a.climate[ka * 4 + c] !== b.climate[kb * 4 + c]) return `climate byte ${c}`;
    if (a.surface[ka * 4 + c] !== b.surface[kb * 4 + c]) return `surface byte ${c}: ${a.surface[ka * 4 + c]} vs ${b.surface[kb * 4 + c]}`;
  }
  return null;
}

/** East (a west of b) or south (a north of b) border: the first sample that differs, or null. */
export function borderDiff(a: PadsChunk, b: PadsChunk, east: boolean): string | null {
  for (let k = 0; k < S; k++) {
    const d = east ? sampleDiff(a, k * S + S - 1, b, k * S) : sampleDiff(a, (S - 1) * S + k, b, k);
    if (d !== null) return `${east ? 'row' : 'column'} ${k}: ${d}`;
  }
  return null;
}

/** The drawn (L0) height at a world position, from the generated chunk holding it. */
export function drawnHeight(w: World, x: number, z: number, bare = false): number {
  const cx = Math.floor(x / CHUNK_SIZE);
  const cz = Math.floor(z / CHUNK_SIZE);
  const c = w.chunks.get(key(cx, cz));
  if (!c) throw new Error(`${label(w)}: chunk ${cx},${cz} not generated`);
  return chunkHeightAt(bare ? c.bare : c.heights, x - cx * CHUNK_SIZE, z - cz * CHUNK_SIZE);
}
