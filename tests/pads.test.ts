/**
 * D2: pads and building geometry. Checks agreed in docs/PLAN.md, stage D,
 * on seeds 12345, 777 and 31337 at island sizes of 2 and 3 km. Every chunk
 * any pad reaches is generated (in worker threads), keeping its heights
 * from before the pads for comparison.
 */
import { CELL_SIZE, CHUNK_CELLS, CHUNK_SAMPLES, CHUNK_SIZE } from '../src/config.ts';
import { chunkByteAt } from '../src/terrain/sampling.ts';
import type { Rect } from '../src/world/geometry.ts';
import { PADS, PAD_STREET, type RectPad, decodeSurface, grassAllowed } from '../src/world/pads.ts';
import { VEG_STRIDE } from '../src/vegetation/species.ts';
import { assert, test } from './harness.ts';
import { type World, borderDiff, centrelineDistance, generatedWorlds, hashBytes, key, label, runAll } from './chunks.ts';
import type { PadsJob } from './padsWorker.ts';

const SEEDS = [12345, 777, 31337];
const SIZES = [2000, 3000];
/** The agreed limit: terrain under a footprint varies by at most this after the pad, m. */
const FLAT = 0.05;
const S = CHUNK_SAMPLES;
/** How far past its round outline a road's mitred corner may reach. */
const MITER = 1.1;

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

let worlds: Promise<World[]> | null = null;

function allWorlds(): Promise<World[]> {
  worlds ??= generatedWorlds(SEEDS, SIZES);
  return worlds;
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

/** The first chunk border crossed by the shape of a pad of the wanted kind: [cx, cz, east]. */
function splitBy(pads: readonly RectPad[], street: boolean): [number, number, boolean] | null {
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
          // Roads meet at mitred corners, which reach out by 1 / cos(half the turn) on the outside of a bend (at most 1.1 here).
          const near = w.pads.some((p) => distance(p.core, x, z) < reach) || w.roads.some((r) => centrelineDistance(r.road.points, x, z) < (r.coreHalf + reach) * MITER);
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

test('every building, structure and prop is in exactly one chunk mesh (one draw call per chunk)', async () => {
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
    assert(total === w.things, `${label(w)}: ${total} buildings, structures and props in meshes, the plan has ${w.things}`);
  }
  console.log(`        triangles: ${most} in the busiest chunk, ${(sum / Math.max(1, count)).toFixed(0)} per building, structure or prop`);
});
