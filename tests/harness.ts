/** Minimal zero-dependency test harness for `npm test`. */

export interface TestCase {
  name: string;
  run(): void | Promise<void>;
}

const cases: TestCase[] = [];

export function test(name: string, run: () => void | Promise<void>): void {
  cases.push({ name, run });
}

export class AssertionError extends Error {}

export function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new AssertionError(message);
}

export async function runAll(): Promise<number> {
  let failures = 0;
  for (const c of cases) {
    const t0 = performance.now();
    try {
      await c.run();
      console.log(`  ok    ${c.name}  (${(performance.now() - t0).toFixed(0)} ms)`);
    } catch (err) {
      failures++;
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`  FAIL  ${c.name}\n        ${msg}`);
    }
  }
  console.log(failures === 0 ? `\n${cases.length} tests passed` : `\n${failures} of ${cases.length} tests failed`);
  return failures;
}
