import { Vector3 } from 'three';
import type { Input } from '../core/input.ts';

const MIN_SPEED = 4;
const MAX_SPEED = 600;
const SPRINT_MULTIPLIER = 6;

/**
 * Free-fly camera: WASD moves along the view direction, Space/Shift move
 * straight up/down, Ctrl sprints, the mouse wheel scales the base speed.
 */
export class FlyController {
  baseSpeed = 45;
  readonly velocity = new Vector3();
  private readonly wish = new Vector3();

  update(dt: number, input: Input, position: Vector3, yaw: number, pitch: number): void {
    const wheel = input.takeWheel();
    if (wheel !== 0) {
      this.baseSpeed = Math.min(MAX_SPEED, Math.max(MIN_SPEED, this.baseSpeed * Math.pow(1.2, -wheel)));
    }

    const fwd = (input.isDown('KeyW') ? 1 : 0) - (input.isDown('KeyS') ? 1 : 0);
    const strafe = (input.isDown('KeyD') ? 1 : 0) - (input.isDown('KeyA') ? 1 : 0);
    const lift =
      (input.isDown('Space') ? 1 : 0) - (input.isDown('ShiftLeft') || input.isDown('ShiftRight') ? 1 : 0);

    const cp = Math.cos(pitch);
    const sy = Math.sin(yaw);
    const cy = Math.cos(yaw);
    // Forward follows the full view direction; strafe stays horizontal.
    this.wish.set(
      -sy * cp * fwd + cy * strafe,
      Math.sin(pitch) * fwd + lift,
      -cy * cp * fwd - sy * strafe,
    );
    const len = this.wish.length();
    if (len > 1) this.wish.multiplyScalar(1 / len);
    const speed = this.baseSpeed * (input.sprint ? SPRINT_MULTIPLIER : 1);
    this.wish.multiplyScalar(speed);

    // Exponential smoothing gives a little inertia without feeling floaty.
    const k = 1 - Math.exp(-dt * 7);
    this.velocity.lerp(this.wish, k);
    position.addScaledVector(this.velocity, dt);
  }
}
