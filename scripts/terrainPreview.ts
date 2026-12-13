/**
 * Renders a top-down hillshade of N x N generated chunks to a PNG, to tune
 * the terrain shape/erosion and to eyeball chunk seams without a browser.
 *
 *   node --experimental-strip-types scripts/terrainPreview.ts --seed=12345 --cx=0 --cz=0 --n=6 [--erosion=0] [--name=x] [--step=1]
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { CHUNK_CELLS, CHUNK_SAMPLES, CELL_SIZE } from '../src/config.ts';
import { ChunkGenerator } from '../src/terrain/chunkGen.ts';
import { EROSION, type ErosionParams } from '../src/terrain/erosion.ts';
import { ROOT } from './paths.ts';
import { writePng } from './png.ts';

function arg(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const seed = Number(arg('seed', '12345'));
const cx0 = Number(arg('cx', '0'));
const cz0 = Number(arg('cz', '0'));
const n = Number(arg('n', '6'));
const erosion = arg('erosion', '1') !== '0';
const step = Number(arg('step', '1'));
const name = arg('name', `s${seed}_${cx0}_${cz0}_n${n}${erosion ? '' : '_noerosion'}`);

const overrides = JSON.parse(arg('params', '{}')) as Partial<ErosionParams>;
const gen = new ChunkGenerator(seed, { erosion, erosionParams: { ...EROSION, ...overrides } });
const W = n * CHUNK_CELLS + 1;
const heights = new Float32Array(W * W);
const flow = new Float32Array(W * W);
let total = 0;
let deltaSum = 0;
let deltaMax = 0;
for (let j = 0; j < n; j++) {
  for (let i = 0; i < n; i++) {
    const d = gen.generate(cx0 + i, cz0 + j);
    total += d.genMs;
    for (let z = 0; z < CHUNK_SAMPLES; z++) {
      for (let x = 0; x < CHUNK_SAMPLES; x++) {
        const gi = (j * CHUNK_CELLS + z) * W + (i * CHUNK_CELLS + x);
        heights[gi] = d.heights[z * CHUNK_SAMPLES + x];
        flow[gi] = (d.normals[(z * CHUNK_SAMPLES + x) * 4 + 2] ?? 0) / 255;
        const delta = Math.abs(((d.normals[(z * CHUNK_SAMPLES + x) * 4 + 3] ?? 128) / 255) * 2 - 1) * 4;
        deltaSum += delta;
        deltaMax = Math.max(deltaMax, delta);
      }
    }
  }
}
let lo = Infinity;
let hi = -Infinity;
for (const h of heights) {
  lo = Math.min(lo, h);
  hi = Math.max(hi, h);
}
console.log(`${n * n} chunks, ${(total / (n * n)).toFixed(1)} ms/chunk, margin ${gen.margin}, heights ${lo.toFixed(0)}..${hi.toFixed(0)} m, |erosion| mean ${(deltaSum / (n * n * CHUNK_SAMPLES * CHUNK_SAMPLES)).toFixed(2)} max ${deltaMax.toFixed(2)} (clamped at 4)`);

const out = Math.floor((W - 1) / step);
const rgb = new Uint8Array(out * out * 3);
const sun = [-0.55, 0.62, -0.55];
const sl = Math.hypot(sun[0]!, sun[1]!, sun[2]!);
for (let y = 0; y < out; y++) {
  for (let x = 0; x < out; x++) {
    const gx = Math.min(W - 2, Math.max(1, x * step));
    const gz = Math.min(W - 2, Math.max(1, y * step));
    const i = gz * W + gx;
    const h = heights[i]!;
    const dx = (heights[i + 1]! - heights[i - 1]!) / (2 * CELL_SIZE);
    const dz = (heights[i + W]! - heights[i - W]!) / (2 * CELL_SIZE);
    const inv = 1 / Math.hypot(dx, 1, dz);
    const nx = -dx * inv;
    const ny = inv;
    const nz = -dz * inv;
    const shade = Math.max(0, (nx * sun[0]! + ny * sun[1]! + nz * sun[2]!) / sl);
    let c: [number, number, number];
    if (h < 0) {
      const t = Math.min(1, -h / 120);
      c = [40 - 25 * t, 110 - 60 * t, 160 - 50 * t];
    } else if (h < 3) c = [214, 199, 150];
    else if (ny < 0.72) c = [128, 120, 112];
    else if (h > 900) c = [238, 242, 246];
    else if (h > 350) c = [126, 116, 84];
    else c = [92 + h * 0.08, 132 - h * 0.05, 64];
    const f = flow[i]!;
    const light = 0.35 + 0.75 * shade;
    const o = (y * out + x) * 3;
    rgb[o] = Math.min(255, c[0] * light * (1 - 0.35 * f));
    rgb[o + 1] = Math.min(255, c[1] * light * (1 - 0.25 * f));
    rgb[o + 2] = Math.min(255, c[2] * light * (1 - 0.1 * f));
  }
}
const dir = path.join(ROOT, 'screenshots', 'preview');
mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${name}.png`);
writePng(file, out, out, rgb);
console.log(file);
