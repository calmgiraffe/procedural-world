/** Generates island chunks in a worker thread, for pads.test.ts. */
import { parentPort, workerData } from 'node:worker_threads';
import { ChunkGenerator } from '../src/terrain/chunkGen.ts';

export interface PadsJob {
  seed: number;
  size: number;
  chunks: [number, number][];
  /** Extra erosion margin (cells), for the margin check. */
  extraMargin: number;
}

export interface PadsChunk {
  cx: number;
  cz: number;
  heights: Float32Array;
  /** Heights before the pads. */
  bare: Float32Array;
  normals: Uint8Array;
  climate: Uint8Array;
  biome: Uint8Array;
  surface: Uint8Array;
  instances: Float32Array;
  count: number;
  /** Buildings and structures in the chunk's mesh, and a hash of its bytes. */
  townCount: number;
  townHash: number;
  townTris: number;
  genMs: number;
}

function hash(views: ArrayBufferView[]): number {
  let h = 0x811c9dc5;
  for (const v of views) {
    const b = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    for (let i = 0; i < b.length; i++) {
      h ^= b[i] ?? 0;
      h = Math.imul(h, 0x01000193);
    }
  }
  return h >>> 0;
}

const job = workerData as PadsJob;
const probe = new ChunkGenerator(job.seed, { island: job.size, plan: null });
const g = new ChunkGenerator(job.seed, { island: job.size, keepBare: true, marginOverride: probe.margin + job.extraMargin });
const out: PadsChunk[] = [];
for (const [cx, cz] of job.chunks) {
  const d = g.generate(cx, cz);
  const t = d.town;
  out.push({
    cx,
    cz,
    heights: d.heights,
    bare: g.bareHeights?.slice() ?? new Float32Array(0),
    normals: d.normals,
    climate: d.climate,
    biome: d.biome,
    surface: d.surface,
    instances: d.vegetation.instances,
    count: d.vegetation.count,
    townCount: t?.count ?? 0,
    townHash: t ? hash([t.positions, t.normals, t.colors, t.info, t.indices]) : 0,
    townTris: t ? t.indices.length / 3 : 0,
    genMs: d.genMs,
  });
}
parentPort?.postMessage(out);
