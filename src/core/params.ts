import { hashString } from './rng.ts';
import { ISLAND, normalizeIslandSize } from '../terrain/island.ts';

/** Startup options read from the page URL. */
export interface WorldParams {
  seed: number;
  /** Optional start time of day in hours [0, 24). */
  time: number | null;
  /** Optional start position (y may be omitted to start above the ground). */
  pos: { x: number; z: number; y: number | null } | null;
  /** Exposes `window.__world` and disables the click-to-start overlay. */
  debug: boolean;
  /** `?erosion=0` disables the erosion pass (for comparisons). */
  erosion: boolean;
  /**
   * Island size in m (`?island=3000`), clamped to the allowed range; `?island=0` is the
   * infinite world. Defaults to ISLAND.defaultSize.
   */
  island: number;
  /** Optional device-pixel-ratio override. */
  dpr: number | null;
  /** Rendering features (URL: shadows=0, reflections=1, hdr=0, msaa=N, vegetation=0), for comparisons. */
  quality: QualityParams;
}

export interface QualityParams {
  shadows: boolean;
  reflections: boolean;
  vegetation: boolean;
  hdr: boolean;
  msaa: number;
}

const MAX_SEED = 999_999_999;

export function randomSeed(): number {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return 1 + ((buf[0] ?? 1) % MAX_SEED);
}

/** Numeric seeds are used as-is; any other text is hashed, so `?seed=hello` works too. */
export function parseSeed(raw: string): number {
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isSafeInteger(n)) return n % (MAX_SEED + 1);
  }
  return hashString(trimmed) % (MAX_SEED + 1);
}

function parseNumber(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function readParams(search: string): { params: WorldParams; seedWasProvided: boolean } {
  const q = new URLSearchParams(search);
  const seedRaw = q.get('seed');
  const seedWasProvided = seedRaw !== null && seedRaw.trim() !== '';
  const seed = seedWasProvided && seedRaw !== null ? parseSeed(seedRaw) : randomSeed();

  let pos: WorldParams['pos'] = null;
  const posRaw = q.get('pos');
  if (posRaw) {
    const parts = posRaw.split(',').map((p) => Number(p));
    if (parts.length === 2 && parts.every(Number.isFinite)) {
      pos = { x: parts[0] ?? 0, z: parts[1] ?? 0, y: null };
    } else if (parts.length === 3 && parts.every(Number.isFinite)) {
      pos = { x: parts[0] ?? 0, y: parts[1] ?? 0, z: parts[2] ?? 0 };
    }
  }

  const time = parseNumber(q.get('time'));
  return {
    seedWasProvided,
    params: {
      seed,
      time: time === null ? null : ((time % 24) + 24) % 24,
      pos,
      debug: q.get('debug') === '1',
      erosion: q.get('erosion') !== '0',
      island: normalizeIslandSize(parseNumber(q.get('island')) ?? ISLAND.defaultSize),
      dpr: parseNumber(q.get('dpr')),
      quality: {
        shadows: q.get('shadows') !== '0',
        // The painted water needs no mirror: the planar reflection is opt-in.
        reflections: q.get('reflections') === '1',
        vegetation: q.get('vegetation') !== '0',
        hdr: q.get('hdr') !== '0',
        msaa: Math.max(0, Math.min(8, Math.round(parseNumber(q.get('msaa')) ?? 2))),
      },
    },
  };
}

/** Writes the seed into the address bar so the current world can be shared. */
export function writeSeedToUrl(seed: number): void {
  const url = new URL(window.location.href);
  url.searchParams.set('seed', String(seed));
  window.history.replaceState(null, '', url);
}
