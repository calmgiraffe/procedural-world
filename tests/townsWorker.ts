/** Computes an island plan in a worker thread, for the determinism test in towns.test.ts. */
import { parentPort, workerData } from 'node:worker_threads';
import { TerrainShape } from '../src/terrain/heightfield.ts';
import { planIsland } from '../src/world/islandPlan.ts';

const { seed, size } = workerData as { seed: number; size: number };
parentPort?.postMessage(JSON.stringify(planIsland(new TerrainShape(seed, { island: size }))));
