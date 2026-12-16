import { runAll } from './harness.ts';
import './rng.test.ts';
import './biomes.test.ts';
import './terrain.test.ts';
import './vegetation.test.ts';
import './island.test.ts';
import './towns.test.ts';
import './pads.test.ts';
import './roads.test.ts';

const failures = await runAll();
process.exitCode = failures === 0 ? 0 : 1;
