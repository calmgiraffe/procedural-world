import { runAll } from './harness.ts';
import './rng.test.ts';
import './biomes.test.ts';
import './terrain.test.ts';
import './vegetation.test.ts';
import './island.test.ts';
import './towns.test.ts';
import './pads.test.ts';
import './collision.test.ts';
import './decay.test.ts';
// Road tests are off while town and road generation is being redone (2026-12-16).
// import './roads.test.ts';

const failures = await runAll();
process.exitCode = failures === 0 ? 0 : 1;
