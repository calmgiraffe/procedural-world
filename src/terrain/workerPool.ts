import type { ChunkData } from './chunkTypes.ts';
import type { ChunkSource } from './chunkSource.ts';
import type { WorkerRequest, WorkerResponse } from './workerProtocol.ts';
import type { IslandPlan } from '../world/islandPlan.ts';

interface Slot {
  worker: Worker;
  busy: number;
}

/** Requests that are jobs (answered by one worker). */
type JobRequest = Exclude<WorkerRequest, { type: 'setPlan' }>;

interface Job {
  slot: Slot;
  req: JobRequest;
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
  /** Island plans by `seed/island` (null: the planner found none); requested ones are pending. */
  private readonly plans = new Map<string, IslandPlan | null>();
  private readonly planRequested = new Set<string>();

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

  plan(seed: number, island: number): IslandPlan | null | undefined {
    const key = `${seed}/${island}`;
    if (this.plans.has(key)) return this.plans.get(key) ?? null;
    if (!this.planRequested.has(key)) {
      this.planRequested.add(key);
      this.send({ type: 'plan', jobId: this.nextJob++, seed, island }, 1);
    }
    return undefined;
  }

  private send(req: JobRequest, attempts: number): void {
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
    const req = job.req;
    if (msg.type === 'chunk') {
      this.done.push(msg.data);
      return;
    }
    if (msg.type === 'plan' && req.type === 'plan') {
      this.setPlan(req.seed, req.island, msg.plan);
      console.info(`island plan (seed ${req.seed}, ${req.island} m): ${msg.plan?.sites.length ?? 0} sites in ${msg.ms.toFixed(0)} ms`);
      return;
    }
    if (msg.type !== 'error') return;
    const what = req.type === 'chunk' ? `chunk job ${msg.jobId} (${req.cx}, ${req.cz})` : `plan job ${msg.jobId}`;
    console.error(`${what} failed: ${msg.message}`);
    // Retry elsewhere; the manager still counts the chunk (or the plan) as pending.
    if (job.attempts < 3) this.send({ ...req, jobId: this.nextJob++ }, job.attempts + 1);
    else if (req.type === 'plan') this.setPlan(req.seed, req.island, null);
  }

  /** Keeps the plan and broadcasts it: every worker receives it before any later chunk request. */
  private setPlan(seed: number, island: number, plan: IslandPlan | null): void {
    // Only the last two worlds are kept (seed changes).
    while (this.plans.size >= 2) {
      const first = this.plans.keys().next().value;
      if (first === undefined) break;
      this.plans.delete(first);
      this.planRequested.delete(first);
    }
    this.plans.set(`${seed}/${island}`, plan);
    const msg: WorkerRequest = { type: 'setPlan', seed, island, plan };
    for (const s of this.slots) s.worker.postMessage(msg);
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
    this.plans.clear();
    this.planRequested.clear();
  }
}
