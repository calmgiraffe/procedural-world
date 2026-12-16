import type { ChunkData } from './chunkTypes.ts';
import type { IslandPlan } from '../world/islandPlan.ts';

/** Messages from the main thread to a generation worker. */
export type WorkerRequest =
  | {
      type: 'chunk';
      jobId: number;
      seed: number;
      cx: number;
      cz: number;
      erosion: boolean;
      /** Island size in m, 0 for the infinite world. */
      island: number;
    }
  /** Computes the island plan of (seed, island) and sends it back. */
  | { type: 'plan'; jobId: number; seed: number; island: number }
  /** The plan every later chunk request of (seed, island) is generated with (broadcast to every worker). */
  | { type: 'setPlan'; seed: number; island: number; plan: IslandPlan | null };

/** Messages from a generation worker back to the main thread. */
export type WorkerResponse =
  | { type: 'chunk'; jobId: number; data: ChunkData }
  | { type: 'plan'; jobId: number; plan: IslandPlan | null; ms: number }
  | { type: 'error'; jobId: number; message: string };
