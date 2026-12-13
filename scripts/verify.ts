/**
 * The gate every step must pass before it is committed:
 *
 *   npm run verify            all checks
 *   npm run verify -- --quick skip the browser checks (build + unit tests only)
 *
 * 1. typecheck + production build   (npm run build)
 * 2. unit tests                     (npm test: chunk seams, determinism, placement, ...)
 * 3. walking checks in the app      (npm run walktest)
 * 4. performance gate at 2560x1440  (npm run perf -- --gate: p99 frame time, no
 *    frames over 25 ms, no long tasks, no shader compiles mid-game, no console errors)
 *
 * Stops at the first failure and exits non-zero. Stage-specific tests are added
 * to tests/ (unit) or scripts/walktest.ts (in-app) as stages land.
 */
import { spawnSync } from 'node:child_process';

interface Check {
  name: string;
  args: string[];
  browser: boolean;
}

const CHECKS: Check[] = [
  { name: 'typecheck + build', args: ['run', 'build'], browser: false },
  { name: 'unit tests', args: ['test'], browser: false },
  { name: 'walking checks', args: ['run', 'walktest'], browser: true },
  { name: 'performance gate', args: ['run', 'perf', '--', '--gate', '--seconds=10'], browser: true },
];

const quick = process.argv.includes('--quick');
const results: { name: string; ok: boolean; seconds: number }[] = [];
let failed = false;

for (const check of CHECKS) {
  if (quick && check.browser) continue;
  console.log(`\n=== ${check.name} ===`);
  const t0 = performance.now();
  const r = spawnSync('npm', check.args, { stdio: 'inherit' });
  const ok = r.status === 0;
  results.push({ name: check.name, ok, seconds: (performance.now() - t0) / 1000 });
  if (!ok) {
    failed = true;
    break;
  }
}

console.log('\n=== verify summary ===');
for (const r of results) console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(20)} ${r.seconds.toFixed(0)} s`);
if (quick) console.log('  (quick: browser checks skipped)');
console.log(failed ? '\nverify FAILED' : '\nverify passed');
process.exitCode = failed ? 1 : 0;
