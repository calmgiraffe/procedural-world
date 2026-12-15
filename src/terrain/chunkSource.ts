import type { ChunkData } from './chunkTypes.ts';
import { ChunkGenerator } from './chunkGen.ts';

/**
 * Something that turns (seed, cx, cz) requests into ChunkData, asynchronously.
 * The worker pool is the normal implementation; `LocalChunkSource` runs the
 * same code on the main thread (fallback when module workers are missing).
 */
export interface ChunkSource {
  /** How many requests should be outstanding at once to keep it busy. */
  readonly capacity: number;
  readonly inFlight: number;
  request(seed: number, cx: number, cz: number, erosion: boolean, island: number): void;
  /** Moves finished chunks into `out`. Called once per frame. */
  poll(out: ChunkData[]): void;
  dispose(): void;
}

interface LocalJob {
  seed: number;
  cx: number;
  cz: number;
  erosion: boolean;
  island: number;
}

/** Generates on the main thread, at most `perPoll` chunks per frame. */
export class LocalChunkSource implements ChunkSource {
  readonly capacity = 2;
  private readonly queue: LocalJob[] = [];
  private generator: ChunkGenerator | null = null;
  private readonly perPoll: number;

  constructor(perPoll = 1) {
    this.perPoll = perPoll;
  }

  get inFlight(): number {
    return this.queue.length;
  }

  request(seed: number, cx: number, cz: number, erosion: boolean, island: number): void {
    this.queue.push({ seed, cx, cz, erosion, island });
  }

  poll(out: ChunkData[]): void {
    for (let k = 0; k < this.perPoll; k++) {
      const job = this.queue.shift();
      if (!job) return;
      const g = this.generator;
      if (!g || g.seed !== job.seed || g.erosion !== job.erosion || g.island !== job.island) {
        this.generator = new ChunkGenerator(job.seed, { erosion: job.erosion, island: job.island });
      }
      if (this.generator) out.push(this.generator.generate(job.cx, job.cz));
    }
  }

  dispose(): void {
    this.queue.length = 0;
    this.generator = null;
  }
}
