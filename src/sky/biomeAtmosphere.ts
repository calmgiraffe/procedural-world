/**
 * Biome fog at the camera: each biome's fog tint and density scale
 * (BIOME_ATMOSPHERE), blended by the biome weights under the camera and eased
 * toward that target over about 2 s, so crossing a border (or flying fast
 * over several) changes the haze smoothly.
 *
 * Pure module (no three). The easing depends on elapsed time only, not on
 * the frame rate (tests/biomes.test.ts).
 */
import { BIOME_ATMOSPHERE, BIOME_COUNT, BIOMES } from '../biomes/biomes.ts';

/** Seconds for the eased value to cover 95% of a step in its target. */
export const FOG_EASE_SECONDS = 2;

/**
 * One step of exponential easing, dx/dt = λ (target − x), with
 * λ = ln 20 / seconds95 (so 95% of a constant gap is covered after
 * `seconds95`), over `dt` seconds while the target moves linearly from
 * `from` (the previous frame's target) to `to`. Exact for targets that are
 * linear within each frame, so a camera crossing a border gives the same
 * result at any frame rate; for a constant target it reduces to
 * x + (to − x)(1 − e^(−λ dt)).
 */
export function easeStep(x: number, from: number, to: number, dt: number, seconds95: number = FOG_EASE_SECONDS): number {
  if (!(dt > 0)) return x;
  const ldt = (dt * Math.log(20)) / seconds95;
  const e = Math.exp(-ldt);
  // (1 − e) / (λ dt), with its limit 1 for tiny steps.
  const lag = ldt > 1e-6 ? (1 - e) / ldt : 1 - ldt / 2;
  return to - (to - from) * lag + (x - from) * e;
}

const TINT = BIOMES.map((b) => BIOME_ATMOSPHERE[b].fogTint);
const DENSITY = BIOMES.map((b) => BIOME_ATMOSPHERE[b].fogDensity);

/** The eased fog state: a tint (linear rgb multiplier) and a density scale. */
export class BiomeAtmosphere {
  readonly tint: [number, number, number] = [1, 1, 1];
  density = 1;
  /** Target of this update and of the previous one: tint rgb, density. */
  private readonly target = new Float64Array(4);
  private readonly previous = new Float64Array(4);
  private primed = false;

  /**
   * Eases toward the blend for biome weights `w` (BIOME_COUNT, sum 1) over
   * the `dt` seconds since the last update. The first update, and the first
   * after `snap()`, jumps straight there.
   */
  update(w: Float64Array, dt: number): void {
    const t = this.target;
    const p = this.previous;
    p.set(t);
    t.fill(0);
    for (let b = 0; b < BIOME_COUNT; b++) {
      const wb = w[b];
      if (wb === 0) continue;
      t[0] += wb * TINT[b][0];
      t[1] += wb * TINT[b][1];
      t[2] += wb * TINT[b][2];
      t[3] += wb * DENSITY[b];
    }
    if (!this.primed) {
      this.primed = true;
      p.set(t);
      for (let c = 0; c < 3; c++) this.tint[c] = t[c];
      this.density = t[3];
      return;
    }
    for (let c = 0; c < 3; c++) this.tint[c] = easeStep(this.tint[c], p[c], t[c], dt);
    this.density = easeStep(this.density, p[3], t[3], dt);
  }

  /** The next update jumps straight to its target (after a teleport). */
  snap(): void {
    this.primed = false;
  }
}
