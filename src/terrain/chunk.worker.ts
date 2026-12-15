/**
 * Chunk generation worker: (seed, cx, cz) -> ChunkData, posted back with every
 * typed array in the transfer list (zero-copy).
 */
import { ChunkGenerator } from './chunkGen.ts';
import { chunkTransferables } from './chunkTypes.ts';
import type { WorkerRequest, WorkerResponse } from './workerProtocol.ts';

let generator: ChunkGenerator | null = null;

function reply(msg: WorkerResponse, transfer: Transferable[] = []): void {
  self.postMessage(msg, { transfer });
}

self.onmessage = (event: MessageEvent<WorkerRequest>): void => {
  const req = event.data;
  if (req.type !== 'chunk') return;
  try {
    if (!generator || generator.seed !== req.seed || generator.erosion !== req.erosion || generator.island !== req.island) {
      generator = new ChunkGenerator(req.seed, { erosion: req.erosion, island: req.island });
    }
    const data = generator.generate(req.cx, req.cz);
    reply({ type: 'chunk', jobId: req.jobId, data }, chunkTransferables(data));
  } catch (err) {
    reply({ type: 'error', jobId: req.jobId, message: err instanceof Error ? err.message : String(err) });
  }
};
