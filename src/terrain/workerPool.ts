import type { ChunkData } from './chunkTypes.ts';
import type { ChunkSource } from './chunkSource.ts';
import type { WorkerRequest, WorkerResponse } from './workerProtocol.ts';

interface Slot {
  worker: Worker;
  busy: number;
}

interface Job {
  slot: Slot;
  req: WorkerRequest;
  attempts: number;
}

/** Number of generation workers: leave two cores for the main thread and the GPU process. */
export function defaultWorkerCount(): number {
  const cores = navigator.hardwareConcurrency || 4;
  return Math.max(1, Math.min(8, cores - 2));
}

/**
 * Generates chunks on a pool of module workers. Up to two jobs are queued per
 * worker so a worker never idles while its next result travels back.
 */
export class WorkerChunkSource implements ChunkSource {
  readonly capacity: number;
  private readonly slots: Slot[] = [];
  private readonly done: ChunkData[] = [];
  private readonly jobs = new Map<number, Job>();
  private nextJob = 1;
  private failures = 0;

  constructor(count = defaultWorkerCount()) {
    for (let i = 0; i < count; i++) {
      const worker = new Worker(new URL('./chunk.worker.ts', import.meta.url), { type: 'module', name: `chunk-gen-${i}` });
      const slot: Slot = { worker, busy: 0 };
      worker.onmessage = (e: MessageEvent<WorkerResponse>) => this.onMessage(e.data);
      worker.onerror = (e: ErrorEvent) => {
        this.failures++;
        console.error(`chunk worker ${i} failed: ${e.message}`);
      };
      this.slots.push(slot);
    }
    this.capacity = count * 2;
  }

  get workerCount(): number {
    return this.slots.length;
  }

  get inFlight(): number {
    return this.jobs.size;
  }

  /** True once a worker has failed to load or crashed. */
  get broken(): boolean {
    return this.failures > 0;
  }

  request(seed: number, cx: number, cz: number, erosion: boolean, island: number): void {
    this.send({ type: 'chunk', jobId: this.nextJob++, seed, cx, cz, erosion, island }, 1);
  }

  private send(req: WorkerRequest, attempts: number): void {
    let slot = this.slots[0];
    for (const s of this.slots) if (s.busy < slot.busy) slot = s;
    slot.busy++;
    this.jobs.set(req.jobId, { slot, req, attempts });
    slot.worker.postMessage(req);
  }

  private onMessage(msg: WorkerResponse): void {
    const job = this.jobs.get(msg.jobId);
    if (!job) return;
    job.slot.busy--;
    this.jobs.delete(msg.jobId);
    if (msg.type === 'chunk') {
      this.done.push(msg.data);
      return;
    }
    console.error(`chunk job ${msg.jobId} (${job.req.cx}, ${job.req.cz}) failed: ${msg.message}`);
    // Retry elsewhere; the manager still counts the chunk as pending.
    if (job.attempts < 3) this.send({ ...job.req, jobId: this.nextJob++ }, job.attempts + 1);
  }

  poll(out: ChunkData[]): void {
    for (const d of this.done) out.push(d);
    this.done.length = 0;
  }

  dispose(): void {
    for (const s of this.slots) s.worker.terminate();
    this.slots.length = 0;
    this.jobs.clear();
    this.done.length = 0;
  }
}
