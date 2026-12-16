/**
 * D2: pads and building geometry. Checks agreed in docs/PLAN.md, stage D,
 * on seeds 12345, 777 and 31337 at island sizes of 2 and 3 km. Every chunk
 * any pad reaches is generated (in worker threads), keeping its heights
 * from before the pads for comparison.
 */
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { CELL_SIZE, CHUNK_CELLS, CHUNK_SAMPLES, CHUNK_SIZE } from '../src/config.ts';
import { chunkByteAt } from '../src/terrain/sampling.ts';
import type { Rect } from '../src/world/geometry.ts';
import { PADS, PAD_STREET, type Pad, buildPads, decodeSurface, grassAllowed } from '../src/world/pads.ts';
import { VEG_STRIDE } from '../src/vegetation/species.ts';
import { assert, test } from './harness.ts';
import { planned } from './plans.ts';
import type { PadsChunk, PadsJob } from './padsWorker.ts';

const SEEDS = [12345, 777, 31337];
const SIZES = [2000, 3000];
/** The agreed limit: terrain under a footprint varies by at most this after the pad, m. */
const FLAT = 0.05;
const S = CHUNK_SAMPLES;

// --- Own geometry -----------------------------------------------------------

function la(r: Rect, x: number, z: number): number {
  return (x - r.x) * r.ax + (z - r.z) * r.az;
}

function lb(r: Rect, x: number, z: number): number {
  return (z - r.z) * r.ax - (x - r.x) * r.az;
}

/** Distance from a point to a rectangle (0 inside). */
function distance(r: Rect, x: number, z: number): number {
  const a = Math.max(0, Math.abs(la(r, x, z)) - r.ha);
  const b = Math.max(0, Math.abs(lb(r, x, z)) - r.hb);
  return Math.sqrt(a * a + b * b);
}

function worldBox(r: Rect, pad: number): [number, number, number, number] {
  const ex = Math.abs(r.ax) * (r.ha + pad) + Math.abs(r.az) * (r.hb + pad);
  const ez = Math.abs(r.az) * (r.ha + pad) + Math.abs(r.ax) * (r.hb + pad);
  return [r.x - ex, r.z - ez, r.x + ex, r.z + ez];
}

// --- Generation -------------------------------------------------------------

interface World {
  seed: number;
  size: number;
  pads: Pad[];
  things: number;
  keys: [number, number][];
  chunks: Map<string, PadsChunk>;
}

const key = (cx: number, cz: number): string => `${cx},${cz}`;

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
async function runAll(jobs: PadsJob[]): Promise<PadsChunk[][]> {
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

let worlds: Promise<World[]> | null = null;

/** Every pad-touched chunk of every test world, with pads and without. */
function allWorlds(): Promise<World[]> {
  worlds ??= (async () => {
    const list: World[] = [];
    for (const seed of SEEDS) {
      for (const size of SIZES) {
        const { plan } = planned(seed, size);
        const pads = buildPads(plan);
        const set = new Map<string, [number, number]>();
        for (const p of pads) {
          for (let cz = Math.floor(p.z0 / CHUNK_SIZE); cz <= Math.floor(p.z1 / CHUNK_SIZE); cz++) {
            for (let cx = Math.floor(p.x0 / CHUNK_SIZE); cx <= Math.floor(p.x1 / CHUNK_SIZE); cx++) set.set(key(cx, cz), [cx, cz]);
          }
        }
        const things = plan.sites.reduce((n, s) => n + s.buildings.length + s.structures.length, 0);
        list.push({ seed, size, pads, things, keys: [...set.values()], chunks: new Map() });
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
  return worlds;
}

function label(w: World): string {
  return `seed ${w.seed} size ${w.size}`;
}

/** Visits every sample of the generated chunks inside a rectangle grown by `pad`. */
function samplesIn(w: World, r: Rect, pad: number, fn: (h: number, bare: number, x: number, z: number) => void): void {
  const [x0, z0, x1, z1] = worldBox(r, pad);
  for (let cz = Math.floor(z0 / CHUNK_SIZE); cz <= Math.floor(z1 / CHUNK_SIZE); cz++) {
    for (let cx = Math.floor(x0 / CHUNK_SIZE); cx <= Math.floor(x1 / CHUNK_SIZE); cx++) {
      const c = w.chunks.get(key(cx, cz));
      assert(c !== undefined, `${label(w)}: chunk ${cx},${cz} not generated`);
      for (let j = 0; j < S; j++) {
        for (let i = 0; i < S; i++) {
          const x = cx * CHUNK_SIZE + i * CELL_SIZE;
          const z = cz * CHUNK_SIZE + j * CELL_SIZE;
          if (x < x0 || x > x1 || z < z0 || z > z1 || distance(r, x, z) > pad) continue;
          fn(c.heights[j * S + i] ?? 0, c.bare[j * S + i] ?? 0, x, z);
        }
      }
    }
  }
}

// --- Seams --------------------------------------------------------------------

function sampleDiff(a: PadsChunk, ka: number, b: PadsChunk, kb: number): string | null {
  if (a.heights[ka] !== b.heights[kb]) return `height ${a.heights[ka]} vs ${b.heights[kb]}`;
  for (let c = 0; c < 4; c++) {
    if (a.normals[ka * 4 + c] !== b.normals[kb * 4 + c]) return `normal/flow byte ${c}`;
    if (a.climate[ka * 4 + c] !== b.climate[kb * 4 + c]) return `climate byte ${c}`;
    if (a.surface[ka * 4 + c] !== b.surface[kb * 4 + c]) return `surface byte ${c}: ${a.surface[ka * 4 + c]} vs ${b.surface[kb * 4 + c]}`;
  }
  return null;
}

/** East (a west of b) or south (a north of b) border. */
function borderDiff(a: PadsChunk, b: PadsChunk, east: boolean): string | null {
  for (let k = 0; k < S; k++) {
    const d = east ? sampleDiff(a, k * S + S - 1, b, k * S) : sampleDiff(a, (S - 1) * S + k, b, k);
    if (d !== null) return `${east ? 'row' : 'column'} ${k}: ${d}`;
  }
  return null;
}

function hashBytes(views: ArrayBufferView[]): number {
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

/** The first chunk border crossed by the shape of a pad of the wanted kind: [cx, cz, east]. */
function splitBy(pads: readonly Pad[], street: boolean): [number, number, boolean] | null {
  for (const p of pads) {
    if ((p.kind === PAD_STREET) !== street) continue;
    const [x0, z0, x1, z1] = worldBox(p.shape, 0);
    const kx = Math.floor(x1 / CHUNK_SIZE);
    if (Math.floor(x0 / CHUNK_SIZE) !== kx) return [kx - 1, Math.floor(p.shape.z / CHUNK_SIZE), true];
    const kz = Math.floor(z1 / CHUNK_SIZE);
    if (Math.floor(z0 / CHUNK_SIZE) !== kz) return [Math.floor(p.shape.x / CHUNK_SIZE), kz - 1, false];
  }
  return null;
}

test('D2 seams: chunk pairs split by a pad are bit-identical, and a wider erosion margin changes nothing', async () => {
  const list = await allWorlds();
  let buildingSplits = 0;
  const wideJobs: PadsJob[] = [];
  const wideOf: World[] = [];
  for (const w of list) {
    const pairs = [splitBy(w.pads, false), splitBy(w.pads, true)].filter((p): p is [number, number, boolean] => p !== null);
    assert(pairs.length > 0, `${label(w)}: no pad crosses a chunk border`);
    if (splitBy(w.pads, false)) buildingSplits++;
    const chunks: [number, number][] = [];
    for (const [cx, cz, east] of pairs) {
      const a = w.chunks.get(key(cx, cz));
      const b = w.chunks.get(east ? key(cx + 1, cz) : key(cx, cz + 1));
      assert(a !== undefined && b !== undefined, `${label(w)}: pair at ${cx},${cz} not generated`);
      const d = borderDiff(a, b, east);
      assert(d === null, `${label(w)}: chunk ${cx},${cz} ${east ? 'east' : 'south'} border: ${d ?? ''}`);
      chunks.push([cx, cz], east ? [cx + 1, cz] : [cx, cz + 1]);
    }
    wideJobs.push({ seed: w.seed, size: w.size, chunks, extraMargin: 14 });
    wideOf.push(w);
  }
  assert(buildingSplits >= 3, `only ${buildingSplits} worlds have a building split by a chunk border`);
  const wide = await runAll(wideJobs);
  wide.forEach((chunks, k) => {
    const w = wideOf[k];
    if (!w) return;
    for (const c of chunks) {
      const n = w.chunks.get(key(c.cx, c.cz));
      assert(n !== undefined, 'chunk missing');
      assert(hashBytes([n.heights, n.normals, n.surface]) === hashBytes([c.heights, c.normals, c.surface]), `${label(w)}: chunk ${c.cx},${c.cz} differs with a wider margin`);
      // Generated by another worker, in another order.
      assert(n.townHash === c.townHash && n.count === c.count, `${label(w)}: chunk ${c.cx},${c.cz}: buildings or plants differ with a wider margin`);
    }
  });
});

// --- Flat pads, bounded ---------------------------------------------------------

test('terrain under each footprint is flat after the pad (spread <= 0.05 m), and pads change terrain only inside their bounds', async () => {
  const list = await allWorlds();
  let worstSpread = 0;
  let worstCut = 0;
  let changed = 0;
  for (const w of list) {
    for (const p of w.pads) {
      if (p.kind === PAD_STREET) continue;
      let lo = Infinity;
      let hi = -Infinity;
      let n = 0;
      samplesIn(w, p.shape, 0, (h, bare) => {
        lo = Math.min(lo, h);
        hi = Math.max(hi, h);
        worstCut = Math.max(worstCut, Math.abs(h - bare));
        n++;
      });
      assert(n > 0, `${label(w)}: no sample under the footprint at ${p.shape.x.toFixed(0)}, ${p.shape.z.toFixed(0)}`);
      assert(hi - lo <= FLAT, `${label(w)}: footprint at ${p.shape.x.toFixed(0)}, ${p.shape.z.toFixed(0)} spans ${(hi - lo).toFixed(3)} m`);
      worstSpread = Math.max(worstSpread, hi - lo);
    }
    // Bounds: each pad's core grown by the longest skirt.
    const reach = PADS.skirtMax;
    for (const [cx, cz] of w.keys) {
      const c = w.chunks.get(key(cx, cz));
      assert(c !== undefined, 'chunk missing');
      for (let j = 0; j < S; j++) {
        for (let i = 0; i < S; i++) {
          const k = j * S + i;
          if (c.heights[k] === c.bare[k]) continue;
          const x = (cx * CHUNK_CELLS + i) * CELL_SIZE;
          const z = (cz * CHUNK_CELLS + j) * CELL_SIZE;
          const near = w.pads.some((p) => distance(p.core, x, z) < reach);
          assert(near, `${label(w)}: sample ${x}, ${z} changed outside every pad (${c.bare[k]} -> ${c.heights[k]})`);
          changed++;
        }
      }
    }
  }
  console.log(`        footprint spread ${worstSpread.toFixed(3)} m at worst; cut or fill of the eroded ground ${worstCut.toFixed(2)} m at worst; ${changed} samples changed`);
});

// --- Vegetation -----------------------------------------------------------------

test('no plant or grass blade inside a footprint or on a street', async () => {
  const list = await allWorlds();
  let plants = 0;
  let nearest = Infinity;
  let blades = 0;
  for (const w of list) {
    for (const c of w.chunks.values()) {
      for (let k = 0; k < c.count; k++) {
        const x = c.cx * CHUNK_SIZE + (c.instances[k * VEG_STRIDE] ?? 0);
        const z = c.cz * CHUNK_SIZE + (c.instances[k * VEG_STRIDE + 2] ?? 0);
        for (const p of w.pads) {
          const d = distance(p.shape, x, z);
          nearest = Math.min(nearest, d);
          assert(d > 0, `${label(w)}: a plant at ${x.toFixed(1)}, ${z.toFixed(1)} stands ${p.kind === PAD_STREET ? 'on a street' : 'in a footprint'}`);
        }
        plants++;
      }
    }
    // Grass: every 0.4 m inside every footprint, structure and street, decided as the grass shader does.
    for (const p of w.pads) {
      const r = p.shape;
      for (let a = -r.ha; a <= r.ha + 1e-9; a += 0.4) {
        for (let b = -r.hb; b <= r.hb + 1e-9; b += 0.4) {
          const x = r.x + a * r.ax - b * r.az;
          const z = r.z + a * r.az + b * r.ax;
          const cx = Math.floor(x / CHUNK_SIZE);
          const cz = Math.floor(z / CHUNK_SIZE);
          const c = w.chunks.get(key(cx, cz));
          assert(c !== undefined, 'chunk missing');
          const lx = x - cx * CHUNK_SIZE;
          const lz = z - cz * CHUNK_SIZE;
          const streetD = decodeSurface(chunkByteAt(c.surface, lx, lz, 0) * 255);
          const builtD = decodeSurface(chunkByteAt(c.surface, lx, lz, 1) * 255);
          assert(!grassAllowed(streetD, builtD), `${label(w)}: grass allowed at ${x.toFixed(2)}, ${z.toFixed(2)} (mask ${streetD.toFixed(2)}, ${builtD.toFixed(2)} m)`);
          blades++;
        }
      }
    }
  }
  console.log(`        ${plants} plants, nearest ${nearest.toFixed(2)} m from town ground; ${blades} blade spots checked`);
});

// --- Building meshes --------------------------------------------------------------

test('every building and structure is in exactly one chunk mesh (one draw call per chunk)', async () => {
  const list = await allWorlds();
  let most = 0;
  let sum = 0;
  let count = 0;
  for (const w of list) {
    let total = 0;
    for (const c of w.chunks.values()) {
      total += c.townCount;
      most = Math.max(most, c.townTris);
      sum += c.townTris;
    }
    count += total;
    assert(total === w.things, `${label(w)}: ${total} buildings and structures in meshes, the plan has ${w.things}`);
  }
  console.log(`        triangles: ${most} in the busiest chunk, ${(sum / Math.max(1, count)).toFixed(0)} per building or structure`);
});
