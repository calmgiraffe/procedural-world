import { Vector3 } from 'three';

/** Tilt of the sun's daily arc toward +z (south): noon elevation is 90° minus this. */
const ARC_TILT = (35 * Math.PI) / 180;

/**
 * The world clock. Hours run from 0 to 24. The clock is frozen by default
 * (always daytime; matches are short, so there is no day/night cycle); the
 * debug API's `setTime` can still move or run it for screenshots.
 */
export class TimeOfDay {
  hours: number;
  /** Game hours per real second. */
  speed = 0;
  fastForward = false;

  constructor(hours = 10.5) {
    this.hours = hours;
  }

  update(dt: number): void {
    const rate = this.fastForward ? 1 : this.speed;
    this.hours = (((this.hours + dt * rate) % 24) + 24) % 24;
  }

  get effectiveSpeed(): number {
    return this.fastForward ? 60 : this.speed * 60;
  }

  /** Unit vector toward the sun: rises in the east (+x), sets in the west (-x). */
  sunDirection(out: Vector3): Vector3 {
    return arcDirection(((this.hours - 12) / 24) * Math.PI * 2, ARC_TILT, out);
  }

  /** The moon runs roughly opposite the sun, on a slightly different arc. */
  moonDirection(out: Vector3): Vector3 {
    return arcDirection(((this.hours - 0.6) / 24) * Math.PI * 2, ARC_TILT * 0.7, out);
  }
}

function arcDirection(hourAngle: number, tilt: number, out: Vector3): Vector3 {
  const c = Math.cos(hourAngle);
  return out.set(-Math.sin(hourAngle), c * Math.cos(tilt), c * Math.sin(tilt)).normalize();
}

/** "HH:MM" */
export function formatHours(h: number): string {
  const total = Math.floor(h * 60 + 1e-6) % (24 * 60);
  const hh = Math.floor(total / 60);
  const mm = total % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}
