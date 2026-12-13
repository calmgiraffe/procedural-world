import { hash2, hashString, Rng, toUnit } from '../src/core/rng.ts';
import { parseSeed } from '../src/core/params.ts';
import { assert, test } from './harness.ts';

test('hash2 is deterministic and well distributed', () => {
  assert(hash2(1, 2, 3) === hash2(1, 2, 3), 'same input must give same hash');
  assert(hash2(1, 2, 3) !== hash2(2, 2, 3), 'seed must change the hash');
  const buckets = new Array<number>(16).fill(0);
  for (let i = 0; i < 16000; i++) {
    const b = Math.floor(toUnit(hash2(7, i, -i * 3)) * 16);
    buckets[b] = (buckets[b] ?? 0) + 1;
  }
  for (const n of buckets) assert(n > 850 && n < 1150, `bucket count ${n} outside 1000±150`);
});

test('Rng sequences repeat for equal seeds', () => {
  const a = new Rng(42);
  const b = new Rng(42);
  for (let i = 0; i < 100; i++) assert(a.next() === b.next(), 'sequences diverged');
});

test('seed parsing accepts numbers and text', () => {
  assert(parseSeed('12345') === 12345, 'numeric seed');
  assert(parseSeed('hello') === hashString('hello') % 1_000_000_000, 'text seed is hashed');
  assert(parseSeed(' 77 ') === 77, 'whitespace is ignored');
});
