import type { ChunkData } from './chunkTypes.ts';

/** Messages from the main thread to a generation worker. */
export type WorkerRequest = {
  type: 'chunk';
  jobId: number;
  seed: number;
  cx: number;
  cz: number;
  erosion: boolean;
  /** Island size in m, 0 for the infinite world. */
  island: number;
};

/** Messages from a generation worker back to the main thread. */
export type WorkerResponse =
  | { type: 'chunk'; jobId: number; data: ChunkData }
  | { type: 'error'; jobId: number; message: string };
