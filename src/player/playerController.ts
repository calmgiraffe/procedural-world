import { Vector3 } from 'three';
import type { Input } from '../core/input.ts';
import type { PlayerMode } from '../core/debugTypes.ts';
import { FlyController } from './flyController.ts';
import { WalkController, type WalkWorld } from './walkController.ts';

const MAX_PITCH = Math.PI / 2 - 0.01;

/** Mouse look + the active movement mode. Position is the eye, in world space. */
export class PlayerController {
  readonly position = new Vector3(0, 60, 0);
  yaw = 0;
  pitch = -0.15;
  mode: PlayerMode = 'fly';
  sensitivity = 0.0022;
  readonly fly = new FlyController();
  readonly walk = new WalkController();

  look(input: Input): void {
    const { dx, dy } = input.takeMouse();
    this.yaw -= dx * this.sensitivity;
    this.pitch = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, this.pitch - dy * this.sensitivity));
  }

  setMode(mode: PlayerMode, world: WalkWorld): void {
    if (mode === this.mode) return;
    this.mode = mode;
    if (mode === 'walk') this.walk.enter(this.position, world);
    else this.fly.velocity.set(0, 0, 0);
  }

  update(dt: number, input: Input, world: WalkWorld): void {
    this.look(input);
    if (this.mode === 'walk') this.walk.update(dt, input, this.position, this.yaw, world);
    else this.fly.update(dt, input, this.position, this.yaw, this.pitch);
  }

  /** Stops all motion (after a teleport). */
  stop(): void {
    this.fly.velocity.set(0, 0, 0);
    this.walk.velocity.set(0, 0, 0);
    this.walk.grounded = false;
  }

  get velocity(): Vector3 {
    return this.mode === 'walk' ? this.walk.velocity : this.fly.velocity;
  }

  get speed(): number {
    return this.velocity.length();
  }

  /** What the HUD shows: fly, walk or swim. */
  get modeLabel(): string {
    if (this.mode === 'fly') return 'fly';
    return this.walk.swimming ? 'swim' : 'walk';
  }
}
