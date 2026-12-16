/**
 * Chunk generation worker: (seed, cx, cz) -> ChunkData, posted back with every
 * typed array in the transfer list (zero-copy). On request it also computes
 * an island plan; the main thread then broadcasts that plan to every worker
 * before it asks for the island's chunks.
 */
import { ChunkGenerator } from './chunkGen.ts';
import { chunkTransferables } from './chunkTypes.ts';
import type { WorkerRequest, WorkerResponse } from './workerProtocol.ts';
import { TerrainShape } from './heightfield.ts';
import { type IslandPlan, planIsland } from '../world/islandPlan.ts';

let generator: ChunkGenerator | null = null;
/** The broadcast plan, for chunks of (seed, island). */
let plan: { seed: number; island: number; plan: IslandPlan | null } | null = null;

function reply(msg: WorkerResponse, transfer: Transferable[] = []): void {
  self.postMessage(msg, { transfer });
}

self.onmessage = (event: MessageEvent<WorkerRequest>): void => {
  const req = event.data;
  if (req.type === 'setPlan') {
    plan = { seed: req.seed, island: req.island, plan: req.plan };
    return;
  }
  try {
    if (req.type === 'plan') {
      const t0 = performance.now();
      const p = planIsland(new TerrainShape(req.seed, { island: req.island }));
      reply({ type: 'plan', jobId: req.jobId, plan: p, ms: performance.now() - t0 });
      return;
    }
    if (!generator || generator.seed !== req.seed || generator.erosion !== req.erosion || generator.island !== req.island) {
      const known = plan && plan.seed === req.seed && plan.island === req.island ? plan.plan : undefined;
      generator = new ChunkGenerator(req.seed, { erosion: req.erosion, island: req.island, plan: known });
    }
    const data = generator.generate(req.cx, req.cz);
    reply({ type: 'chunk', jobId: req.jobId, data }, chunkTransferables(data));
  } catch (err) {
    reply({ type: 'error', jobId: req.jobId, message: err instanceof Error ? err.message : String(err) });
  }
};
